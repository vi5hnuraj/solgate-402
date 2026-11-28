import { NextResponse } from 'next/server'
import { DEVNET_USDC_MINT } from '@/lib/solana'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET() {
  const recipient = process.env.NEXT_PUBLIC_MERCHANT_WALLET ?? null
  if (!recipient) {
    return NextResponse.json({ error: 'Merchant wallet is not configured.' }, {
      status: 503,
      headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
    })
  }

  return NextResponse.json({
    schema_version: '1.0.0',
    protocol: 'x402-solana',
    network: 'solana-devnet',
    currency: {
      symbol: 'USDC',
      mint: DEVNET_USDC_MINT,
      decimals: 6,
    },
    recipient,
    policy: { max_amount_usdc: 0.05 },
    endpoints: [
      { method: 'POST', path: '/api/gateway/firecrawl', price_usdc: 0.01, currency: 'USDC' },
      { method: 'POST', path: '/api/gateway/elevenlabs', price_usdc: 0.01, currency: 'USDC' },
      { method: 'POST', path: '/api/mcp', price_usdc: 0.01, currency: 'USDC', transport: 'mcp' },
    ],
    challenge: {
      status: 402,
      protocol: 'x402-solana',
      payment_signature_header: 'x-payment-signature',
      nonce_header: 'x-payment-nonce',
      nonce_memo_required: true,
      nonce_ttl_seconds: 300,
    },
  }, {
    headers: {
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  })
}
