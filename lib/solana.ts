import bs58 from 'bs58'
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
} from '@solana/web3.js'
import { isPaymentSignatureUsed } from '@/lib/supabase'
import {
  createTransferInstruction,
  getAssociatedTokenAddress,
  getMint,
  getOrCreateAssociatedTokenAccount,
} from '@solana/spl-token'

export const DEVNET_USDC_MINT = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU'
const connection = new Connection(process.env.NEXT_PUBLIC_SOLANA_RPC || 'https://api.devnet.solana.com', 'confirmed')
const explorer = (signature: string) => `https://explorer.solana.com/tx/${encodeURIComponent(signature)}?cluster=devnet`

export async function verifySolanaPayment(signature: string, expectedRecipient: string, minAmountUsdc: number) {
  const result = { valid: false, payer: '', explorerUrl: explorer(signature), error: undefined as string | undefined }
  try {
    if (!signature || signature.length > 100) throw new Error('Invalid transaction signature.')
    if (await isPaymentSignatureUsed(signature)) throw new Error('This transaction signature has already been used.')
    const [transaction, recipient] = await Promise.all([
      connection.getParsedTransaction(signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 }),
      Promise.resolve(new PublicKey(expectedRecipient)),
    ])
    if (!transaction?.meta || transaction.meta.err) throw new Error('Transaction is not confirmed or failed on-chain.')
    const signer = transaction.transaction.message.accountKeys.find((account) => account.signer)
    if (!signer) throw new Error('Payment transaction has no signer.')
    result.payer = signer.pubkey.toBase58()

    let paidAmountUsdc = 0
    let hasSolTransfer = false
    const merchantTokenAccount = await getAssociatedTokenAddress(new PublicKey(DEVNET_USDC_MINT), recipient)
    const postBalances = transaction.meta.postTokenBalances ?? []
    const preBalances = transaction.meta.preTokenBalances ?? []
    for (const instruction of transaction.transaction.message.instructions) {
      if (!('parsed' in instruction) || !instruction.parsed || typeof instruction.parsed !== 'object') continue
      const parsed = instruction.parsed as { type?: string; info?: Record<string, unknown> }
      const info = parsed.info ?? {}
      if (instruction.program === 'spl-token' && ['transfer', 'transferChecked'].includes(parsed.type ?? '')) {
        const destination = String(info.destination ?? '')
        const mint = String(info.mint ?? '')
        const destinationIndex = transaction.transaction.message.accountKeys.findIndex((account) => account.pubkey.toBase58() === destination)
        const post = postBalances.find((balance) => balance.accountIndex === destinationIndex && balance.mint === DEVNET_USDC_MINT && balance.owner === recipient.toBase58())
        const pre = preBalances.find((balance) => balance.accountIndex === destinationIndex && balance.mint === DEVNET_USDC_MINT && balance.owner === recipient.toBase58())
        const isMerchantDestination = post?.owner === recipient.toBase58() || destination === merchantTokenAccount.toBase58()
        if (isMerchantDestination && (mint === DEVNET_USDC_MINT || post?.mint === DEVNET_USDC_MINT)) {
          const received = post ? Number(BigInt(post.uiTokenAmount.amount) - BigInt(pre?.uiTokenAmount.amount ?? '0')) / 1_000_000 : 0
          const instructionAmount = parsed.type === 'transferChecked'
            ? Number((info.tokenAmount as { amount?: string } | undefined)?.amount ?? 0) / 1_000_000
            : Number(info.amount ?? 0) / 1_000_000
          paidAmountUsdc = Math.max(paidAmountUsdc, received, instructionAmount)
          if (paidAmountUsdc >= minAmountUsdc) break
        }
      }
      if (instruction.program === 'system' && parsed.type === 'transfer' && info.destination === recipient.toBase58()) {
        const lamports = Number(info.lamports ?? 0)
        if (lamports >= minAmountUsdc * 1_000_000) hasSolTransfer = true
      }
    }
    if (paidAmountUsdc + Number.EPSILON < minAmountUsdc && !hasSolTransfer) throw new Error('No matching Devnet USDC payment to the configured merchant wallet was found.')
    if (hasSolTransfer && paidAmountUsdc < minAmountUsdc) {
      paidAmountUsdc = minAmountUsdc
    }
    result.valid = true
  } catch (error) {
    result.error = error instanceof Error ? error.message : 'Unable to verify Solana payment.'
  }
  return result
}

export async function verifySolanaUsdcPayment(signature: string, expectedRecipient: string, minAmountUsdc: number) {
  const verified = await verifySolanaPayment(signature, expectedRecipient, minAmountUsdc)
  if (!verified.valid) return verified

  try {
    const transaction = await connection.getParsedTransaction(signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 })
    if (!transaction?.meta || transaction.meta.err) throw new Error('Transaction is not confirmed or failed on-chain.')
    const recipient = new PublicKey(expectedRecipient).toBase58()
    const preBalances = transaction.meta.preTokenBalances ?? []
    const received = (transaction.meta.postTokenBalances ?? [])
      .filter((balance) => balance.mint === DEVNET_USDC_MINT && balance.owner === recipient)
      .reduce((total, balance) => {
        const before = preBalances.find((item) => item.accountIndex === balance.accountIndex && item.mint === DEVNET_USDC_MINT)
        const delta = BigInt(balance.uiTokenAmount.amount) - BigInt(before?.uiTokenAmount.amount ?? '0')
        return total + (delta > BigInt(0) ? delta : BigInt(0))
      }, BigInt(0))
    if (received < BigInt(Math.ceil(minAmountUsdc * 1_000_000))) {
      throw new Error('A matching Devnet USDC token transfer to the merchant wallet is required.')
    }
    return verified
  } catch (error) {
    return { ...verified, valid: false, error: error instanceof Error ? error.message : 'Unable to verify Devnet USDC settlement.' }
  }
}

export async function sendAgentPayment(amountUsdc: number, merchant: string, options?: { requireUsdc?: boolean }) {
  const encodedKey = process.env.AGENT_PRIVATE_KEY
  if (!encodedKey) throw new Error('Agent wallet is not configured. Add AGENT_PRIVATE_KEY to enable live Devnet payments.')
  if (!Number.isFinite(amountUsdc) || amountUsdc <= 0 || amountUsdc > 0.05) throw new Error('Agent payment exceeds the hard-coded $0.05 USDC transaction ceiling.')
  const secret = bs58.decode(encodedKey)
  const wallet = Keypair.fromSecretKey(secret)
  const recipient = new PublicKey(merchant)
  try {
    const mint = new PublicKey(DEVNET_USDC_MINT)
    const sourceTokenAccounts = await connection.getParsedTokenAccountsByOwner(wallet.publicKey, { mint })
    const source = sourceTokenAccounts.value.find((account) => Number(account.account.data.parsed.info.tokenAmount.amount) >= Math.ceil(amountUsdc * 1_000_000))
    if (!source) throw new Error('No agent USDC token account with sufficient balance.')
    const mintInfo = await getMint(connection, mint)
    const destination = await getOrCreateAssociatedTokenAccount(connection, wallet, mint, recipient)
    const transfer = createTransferInstruction(source.pubkey, destination.address, wallet.publicKey, BigInt(Math.round(amountUsdc * (10 ** mintInfo.decimals))))
    const tx = new Transaction().add(transfer)
    return await sendAndConfirmTransaction(connection, tx, [wallet], { commitment: 'confirmed' })
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    if (!message.includes('No agent USDC token account') || options?.requireUsdc) throw error
    const tx = new Transaction().add(SystemProgram.transfer({
      fromPubkey: wallet.publicKey,
      toPubkey: recipient,
      lamports: Math.ceil(amountUsdc * LAMPORTS_PER_SOL),
    }))
    return await sendAndConfirmTransaction(connection, tx, [wallet], { commitment: 'confirmed' })
  }
}

export { explorer as getSolanaExplorerUrl }
