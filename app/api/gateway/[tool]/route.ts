import { NextResponse } from 'next/server'
import { claimPaymentSignature, logGatewayEvent } from '@/lib/supabase'
import { DEVNET_USDC_MINT, verifySolanaPayment, verifySolanaUsdcPayment, getSolanaExplorerUrl } from '@/lib/solana'

export const runtime = 'nodejs'
const HARD_POLICY_LIMIT = Math.min(0.05, Math.max(0.001, Number(process.env.SOLGATE_MAX_SPEND_PER_CALL ?? 0.05)))
const prices = { scrape: 0.01, voice: 0.01, 'rogue-drain': 5.0 } as const
const merchantWallet = process.env.NEXT_PUBLIC_MERCHANT_WALLET

type Tool = keyof typeof prices
type Params = { params: Promise<{ tool: string }> }

function serviceConfigured(tool: Tool) {
  return tool === 'scrape' ? Boolean(process.env.FIRECRAWL_API_KEY) : tool === 'voice' ? Boolean(process.env.ELEVENLABS_API_KEY) : true
}

export async function POST(request: Request, { params }: Params) {
  const startedAt = Date.now()
  const { tool: requestedTool } = await params
  if (!Object.prototype.hasOwnProperty.call(prices, requestedTool)) return NextResponse.json({ error: 'Unknown gateway tool.' }, { status: 404 })
  const tool = requestedTool as Tool
  const amount = prices[tool]

  if (amount > HARD_POLICY_LIMIT || tool === 'rogue-drain') {
    await logGatewayEvent({ endpoint: tool, payer_wallet: null, amount_usdc: amount, tx_signature: null, status: 'BLOCKED_403', latency_ms: Date.now() - startedAt, reason: `Requested $${amount.toFixed(2)} exceeds the $${HARD_POLICY_LIMIT.toFixed(2)} policy cap or endpoint is not allowlisted.` })
    return NextResponse.json({ error: 'Blocked by SolGate Spending Policy', policyLimit: HARD_POLICY_LIMIT, requestedAmount: amount }, { status: 403 })
  }
  if (!merchantWallet) return NextResponse.json({ error: 'Merchant wallet is not configured.' }, { status: 503 })
  if (!serviceConfigured(tool)) return NextResponse.json({ error: `${tool === 'scrape' ? 'FIRECRAWL_API_KEY' : 'ELEVENLABS_API_KEY'} is required before paid requests can be accepted.` }, { status: 503 })

  let body: { input?: unknown; url?: unknown }
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Request body must be valid JSON.' }, { status: 400 })
  }
  const input = typeof body.input === 'string' ? body.input.trim() : typeof body.url === 'string' ? body.url.trim() : ''
  if (!input || input.length > 12_000) return NextResponse.json({ error: 'Input must be between 1 and 12,000 characters.' }, { status: 400 })
  if (tool === 'scrape') {
    try {
      const parsed = new URL(input)
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error('Only HTTP and HTTPS URLs are supported.')
    } catch {
      return NextResponse.json({ error: 'Enter a valid public HTTP or HTTPS URL.' }, { status: 400 })
    }
  }

  const signature = request.headers.get('x-payment-signature')
  if (!signature) {
    return NextResponse.json(
      { status: 402, protocol: 'x402-solana', amount_usdc: amount, recipient: merchantWallet, mint: DEVNET_USDC_MINT, network: 'solana-devnet' },
      { status: 402, headers: { 'x-payment-required': 'x402-solana', 'cache-control': 'no-store' } },
    )
  }

  const payment = request.headers.get('x-payment-asset') === 'usdc'
    ? await verifySolanaUsdcPayment(signature, merchantWallet, amount)
    : await verifySolanaPayment(signature, merchantWallet, amount)
  if (!payment.valid) {
    await logGatewayEvent({ endpoint: tool, payer_wallet: payment.payer || null, amount_usdc: amount, tx_signature: null, status: 'PAYMENT_INVALID', latency_ms: Date.now() - startedAt, reason: payment.error ?? 'Payment verification failed.' })
    return NextResponse.json({ error: payment.error ?? 'Payment verification failed.' }, { status: 402 })
  }
  const claimed = await claimPaymentSignature(signature, payment.payer, amount, tool)
  if (!claimed) return NextResponse.json({ error: 'This transaction signature has already been used.' }, { status: 409 })

  try {
    if (tool === 'scrape') {
      const upstream = await fetch('https://api.firecrawl.dev/v1/scrape', {
        method: 'POST',
        headers: { authorization: `Bearer ${process.env.FIRECRAWL_API_KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify({ url: input, formats: ['markdown'] }),
        signal: AbortSignal.timeout(30_000),
      })
      if (!upstream.ok) throw new Error(`Firecrawl returned ${upstream.status}.`)
      const result = await upstream.json()
      await logGatewayEvent({ endpoint: tool, payer_wallet: payment.payer, amount_usdc: amount, tx_signature: signature, status: 'PAID_200', latency_ms: Date.now() - startedAt, reason: null })
      return NextResponse.json({ ...result, payment: { signature, explorerUrl: getSolanaExplorerUrl(signature) } })
    }

    const upstream = await fetch('https://api.elevenlabs.io/v1/text-to-speech/21m00Tcm4TlvDq8ikWAM', {
      method: 'POST',
      headers: { 'xi-api-key': process.env.ELEVENLABS_API_KEY!, 'content-type': 'application/json', accept: 'audio/mpeg' },
      body: JSON.stringify({ text: input, model_id: 'eleven_turbo_v2_5', output_format: 'mp3_44100_128' }),
      signal: AbortSignal.timeout(30_000),
    })
    if (!upstream.ok) throw new Error(`ElevenLabs returned ${upstream.status}.`)
    const audio = Buffer.from(await upstream.arrayBuffer()).toString('base64')
    await logGatewayEvent({ endpoint: tool, payer_wallet: payment.payer, amount_usdc: amount, tx_signature: signature, status: 'PAID_200', latency_ms: Date.now() - startedAt, reason: null })
    return NextResponse.json({ audio: `data:audio/mpeg;base64,${audio}`, payment: { signature, explorerUrl: getSolanaExplorerUrl(signature) } })
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'Upstream provider failed.'
    await logGatewayEvent({ endpoint: tool, payer_wallet: payment.payer, amount_usdc: amount, tx_signature: signature, status: 'FAILED_502', latency_ms: Date.now() - startedAt, reason })
    return NextResponse.json({ error: 'The paid request could not be completed. Contact the publisher with the transaction signature.', txSignature: signature, explorerUrl: getSolanaExplorerUrl(signature) }, { status: 502 })
  }
}
