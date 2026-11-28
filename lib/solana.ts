import bs58 from 'bs58'
import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
  sendAndConfirmTransaction,
} from '@solana/web3.js'
import { isPaymentSignatureUsed } from '@/lib/supabase'
import {
  createTransferInstruction,
  getAssociatedTokenAddress,
  getOrCreateAssociatedTokenAccount,
} from '@solana/spl-token'

export const DEVNET_USDC_MINT = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU'
const MEMO_PROGRAM_ID = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr')
const connection = new Connection(process.env.NEXT_PUBLIC_SOLANA_RPC || 'https://api.devnet.solana.com', 'confirmed')
const explorer = (signature: string) => `https://explorer.solana.com/tx/${encodeURIComponent(signature)}?cluster=devnet`
const USDC_DECIMALS = 6

function hasPaymentMemo(instructions: readonly unknown[], nonce: string) {
  return instructions.some((instruction) => {
    if (!instruction || typeof instruction !== 'object') return false
    const item = instruction as { program?: unknown; programId?: PublicKey | string; parsed?: unknown; data?: string }
    const programId = item.programId instanceof PublicKey ? item.programId.toBase58() : item.programId
    if (programId !== MEMO_PROGRAM_ID.toBase58() && item.program !== 'spl-memo') return false

    if (typeof item.parsed === 'string') return item.parsed === nonce
    if (item.parsed && typeof item.parsed === 'object') {
      const parsed = item.parsed as { info?: unknown }
      if (parsed.info === nonce) return true
      if (parsed.info && typeof parsed.info === 'object' && 'memo' in parsed.info) {
        return (parsed.info as { memo?: unknown }).memo === nonce
      }
    }
    if (typeof item.data === 'string') {
      try {
        return Buffer.from(bs58.decode(item.data)).toString('utf8') === nonce
      } catch {
        return false
      }
    }
    return false
  })
}

export async function verifySolanaUsdcPayment(
  signature: string,
  expectedRecipient: string,
  amountUsdc: number,
  nonce: string,
) {
  const result = { valid: false, payer: '', explorerUrl: explorer(signature), error: undefined as string | undefined }
  try {
    if (!signature || signature.length > 100) throw new Error('Invalid transaction signature.')
    if (!/^[A-Za-z0-9_-]{24,128}$/.test(nonce)) throw new Error('A valid payment challenge nonce is required.')
    if (await isPaymentSignatureUsed(signature)) throw new Error('This transaction signature has already been used.')

    const recipient = new PublicKey(expectedRecipient)
    const transaction = await connection.getParsedTransaction(signature, {
      commitment: 'confirmed',
      maxSupportedTransactionVersion: 0,
    })
    if (!transaction?.meta || transaction.meta.err) throw new Error('Transaction is not confirmed or failed on-chain.')

    const signer = transaction.transaction.message.accountKeys.find((account) => account.signer)
    if (!signer) throw new Error('Payment transaction has no signer.')
    result.payer = signer.pubkey.toBase58()

    if (!hasPaymentMemo(transaction.transaction.message.instructions, nonce)) {
      throw new Error('Transaction does not contain the issued payment nonce.')
    }

    const mint = DEVNET_USDC_MINT
    const preBalances = transaction.meta.preTokenBalances ?? []
    const postBalances = transaction.meta.postTokenBalances ?? []
    const paid = postBalances.reduce((total, balance) => {
      if (balance.mint !== mint || balance.owner !== recipient.toBase58()) return total
      const before = preBalances.find((item) => item.accountIndex === balance.accountIndex && item.mint === mint)
      const delta = BigInt(balance.uiTokenAmount.amount) - BigInt(before?.uiTokenAmount.amount ?? '0')
      return total + (delta > BigInt(0) ? delta : BigInt(0))
    }, BigInt(0))
    const expected = BigInt(Math.round(amountUsdc * 10 ** USDC_DECIMALS))
    if (paid !== expected) {
      throw new Error(`Expected exactly ${amountUsdc.toFixed(2)} Devnet USDC to the merchant wallet.`)
    }
    result.valid = true
  } catch (error) {
    result.error = error instanceof Error ? error.message : 'Unable to verify Devnet USDC payment.'
  }
  return result
}

export async function sendAgentPayment(amountUsdc: number, merchant: string, nonce: string) {
  const encodedKey = process.env.AGENT_PRIVATE_KEY
  if (!encodedKey) throw new Error('Agent wallet is not configured. Add AGENT_PRIVATE_KEY to enable live Devnet payments.')
  if (!Number.isFinite(amountUsdc) || amountUsdc <= 0 || amountUsdc > 0.05) throw new Error('Agent payment exceeds the hard-coded $0.05 USDC transaction ceiling.')
  if (!/^[A-Za-z0-9_-]{24,128}$/.test(nonce)) throw new Error('A valid payment challenge nonce is required.')

  const wallet = Keypair.fromSecretKey(bs58.decode(encodedKey))
  const recipient = new PublicKey(merchant)
  const mint = new PublicKey(DEVNET_USDC_MINT)
  const sourceTokenAccounts = await connection.getParsedTokenAccountsByOwner(wallet.publicKey, { mint })
  const requiredAmount = BigInt(Math.round(amountUsdc * 10 ** USDC_DECIMALS))
  const source = sourceTokenAccounts.value.find((account) => BigInt(account.account.data.parsed.info.tokenAmount.amount) >= requiredAmount)
  if (!source) throw new Error('The agent wallet needs enough Devnet USDC to pay this invoice. SOL is not accepted for USDC-denominated challenges.')

  const destination = await getOrCreateAssociatedTokenAccount(connection, wallet, mint, recipient)
  const transaction = new Transaction().add(
    createTransferInstruction(source.pubkey, destination.address, wallet.publicKey, requiredAmount),
    new TransactionInstruction({ keys: [], programId: MEMO_PROGRAM_ID, data: Buffer.from(nonce, 'utf8') }),
  )
  return await sendAndConfirmTransaction(connection, transaction, [wallet], { commitment: 'confirmed' })
}

export { explorer as getSolanaExplorerUrl, getAssociatedTokenAddress }
