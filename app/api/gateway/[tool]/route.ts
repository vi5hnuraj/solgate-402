import { randomBytes } from 'node:crypto'
import { NextResponse } from 'next/server'
import { claimPaymentSignature, issuePaymentChallenge, logGatewayEvent } from '@/lib/supabase'
import { DEVNET_USDC_MINT, verifySolanaUsdcPayment, getSolanaExplorerUrl } from '@/lib/solana'

export const runtime = 'nodejs'
const POLICY_LIMIT_USDC = 0.05
const CHALLENGE_TTL_MS = 5 * 60_000
const prices = { scrape: 0.01, voice: 0.01, firecrawl: 0.01, elevenlabs: 0.01, 'rogue-drain': 5.0 } as const
const aliases = { firecrawl: 'scrape', elevenlabs: 'voice' } as const
const merchantWallet = process.env.NEXT_PUBLIC_MERCHANT_WALLET

type Tool = 'scrape' | 'voice' | 'rogue-drain'
type Params = { params: Promise<{ tool: string }> }

function canonicalTool(tool: keyof typeof prices): Tool {
  if (tool in aliases) return aliases[tool as keyof typeof aliases]
  return tool as Tool
}

function serviceConfigured(tool: Tool) {
  return tool === 'scrape' ? Boolean(process.env.FIRECRAWL_API_KEY) : tool === 'voice' ? Boolean(process.env.ELEVENLABS_API_KEY) : true
}

async function createChallenge(paymentEndpoint: string, amountUsdc: number) {
  if (!merchantWallet) return NextResponse.json({ error: 'Merchant wallet is not configured.' }, { status: 503 })

  const nonce = randomBytes(24).toString('base64url')
  const expiresAt = new Date(Date.now() + CHALLENGE_TTL_MS).toISOString()
  const persisted = await issuePaymentChallenge({ endpoint: paymentEndpoint, amountUsdc, nonce, expiresAt })
  if (!persisted) {
    return NextResponse.json({ error: 'Payment challenges cannot be issued until durable Supabase logging is available.' }, { status: 503 })
  }

  return NextResponse.json(
    {
      status: 402,
      protocol: 'x402-solana',
      amount_usdc: amountUsdc,
      recipient: merchantWallet,
      mint: DEVNET_USDC_MINT,
      network: 'solana-devnet',
      nonce,
      expires_at: expiresAt,
    },
    { status: 402, headers: { 'x-payment-required': 'x402-solana', 'x-payment-nonce': nonce, 'cache-control': 'no-store' } },
  )
}

export async function POST(request: Request, { params }: Params) {
  const startedAt = Date.now()
  const { tool: requestedTool } = await params
  if (!Object.prototype.hasOwnProperty.call(prices, requestedTool)) {
    return NextResponse.json({ error: 'Unknown gateway tool.' }, { status: 404 })
  }

  const endpoint = requestedTool as keyof typeof prices
  const tool = canonicalTool(endpoint)
  const amount = prices[endpoint]
  const paymentEndpoint = request.headers.get('x-solgate-transport') === 'mcp' ? 'mcp' : endpoint
  const auditReference = request.headers.get('x-solgate-audit-reference')
  const safeAuditReference = auditReference && /^[A-Za-z0-9_-]{1,80}$/.test(auditReference) ? auditReference : null

  if (amount > POLICY_LIMIT_USDC || tool === 'rogue-drain') {
    const reason = `Requested $${amount.toFixed(2)} exceeds the $${POLICY_LIMIT_USDC.toFixed(2)} policy cap or endpoint is not allowlisted.${safeAuditReference ? ` Audit reference: ${safeAuditReference}.` : ''}`
    await logGatewayEvent({ endpoint: paymentEndpoint, payer_wallet: null, amount_usdc: amount, tx_signature: null, status: 'BLOCKED_403', latency_ms: Date.now() - startedAt, reason })
    return NextResponse.json({ error: 'Blocked by SolGate Spending Policy', policyLimit: POLICY_LIMIT_USDC, requestedAmount: amount }, { status: 403 })
  }
  if (!merchantWallet) return NextResponse.json({ error: 'Merchant wallet is not configured.' }, { status: 503 })
  if (!serviceConfigured(tool)) {
    return NextResponse.json({ error: `${tool === 'scrape' ? 'FIRECRAWL_API_KEY' : 'ELEVENLABS_API_KEY'} is required before paid requests can be accepted.` }, { status: 503 })
  }

  let body: { input?: unknown; url?: unknown; text?: unknown }
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Request body must be valid JSON.' }, { status: 400 })
  }
  const input = typeof body.input === 'string'
    ? body.input.trim()
    : typeof body.url === 'string'
      ? body.url.trim()
      : typeof body.text === 'string'
        ? body.text.trim()
        : ''
  if (!input || input.length > 12_000) {
    return NextResponse.json({ error: 'Input must be between 1 and 12,000 characters.' }, { status: 400 })
  }
  if (tool === 'scrape') {
    try {
      const parsed = new URL(input)
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error('Unsupported protocol.')
    } catch {
      return NextResponse.json({ error: 'Enter a valid public HTTP or HTTPS URL.' }, { status: 400 })
    }
  }

  const signature = request.headers.get('x-payment-signature')
  const nonce = request.headers.get('x-payment-nonce')
  if (!signature || !nonce) return createChallenge(paymentEndpoint, amount)

  const payment = await verifySolanaUsdcPayment(signature, merchantWallet, amount, nonce)
  if (!payment.valid) {
    await logGatewayEvent({ endpoint: paymentEndpoint, payer_wallet: payment.payer || null, amount_usdc: amount, tx_signature: null, status: 'PAYMENT_INVALID', latency_ms: Date.now() - startedAt, reason: payment.error ?? 'Payment verification failed.' })
    return NextResponse.json({ error: payment.error ?? 'Payment verification failed.' }, { status: 402 })
  }

  const claim = await claimPaymentSignature(signature, payment.payer, amount, paymentEndpoint, nonce)
  if (claim === 'replayed') {
    return NextResponse.json({ error: 'This transaction signature has already been used.' }, { status: 409 })
  }
  if (claim === 'challenge_expired') {
    return NextResponse.json({ error: 'This payment challenge is expired, already settled, or does not match the requested endpoint. Request a new HTTP 402 invoice.' }, { status: 402 })
  }
  if (claim === 'unavailable') {
    return NextResponse.json({ error: 'The payment could not be atomically claimed. Durable Supabase storage is required.' }, { status: 503 })
  }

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
      await logGatewayEvent({ endpoint: paymentEndpoint, payer_wallet: payment.payer, amount_usdc: amount, tx_signature: signature, status: 'PAID_200', latency_ms: Date.now() - startedAt, reason: null })
      return NextResponse.json({ ...result, payment: { signature, explorerUrl: getSolanaExplorerUrl(signature) } })
    }

    const upstream = await fetch('https://api.elevenlabs.io/v1/text-to-speech/21m00Tcm4TlvDq8ikWAM', {
      method: 'POST',
      headers: { 'xi-api-key': process.env.ELEVENLABS_API_KEY!, 'content-type': 'application/json', accept: 'audio/mpeg' },
      body: JSON.stringify({ text: input, model_id: 'eleven_flash_v2_5', output_format: 'mp3_44100_128' }),
      signal: AbortSignal.timeout(30_000),
    })
    if (!upstream.ok) throw new Error(`ElevenLabs returned ${upstream.status}.`)
    const audio = Buffer.from(await upstream.arrayBuffer()).toString('base64')
    await logGatewayEvent({ endpoint: paymentEndpoint, payer_wallet: payment.payer, amount_usdc: amount, tx_signature: signature, status: 'PAID_200', latency_ms: Date.now() - startedAt, reason: null })
    return NextResponse.json({ audio: `data:audio/mpeg;base64,${audio}`, payment: { signature, explorerUrl: getSolanaExplorerUrl(signature) } })
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'Upstream provider failed.'
    await logGatewayEvent({ endpoint: paymentEndpoint, payer_wallet: payment.payer, amount_usdc: amount, tx_signature: signature, status: 'FAILED_502', latency_ms: Date.now() - startedAt, reason })
    return NextResponse.json({ error: 'The paid request could not be completed. Contact the publisher with the transaction signature.', txSignature: signature, explorerUrl: getSolanaExplorerUrl(signature) }, { status: 502 })
  }
}
