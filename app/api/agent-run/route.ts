import { NextResponse } from 'next/server'
import { POST as gatewayPost } from '@/app/api/gateway/[tool]/route'
import { sendAgentPayment, getSolanaExplorerUrl } from '@/lib/solana'

export const runtime = 'nodejs'
const priceByTool = { scrape: 0.01, voice: 0.01, 'rogue-drain': 5 } as const

type Tool = keyof typeof priceByTool
type TraceStep = { time: string; title: string; detail: string; state: 'complete' | 'blocked' | 'pending' }
const step = (trace: TraceStep[], title: string, detail: string, state: TraceStep['state'] = 'complete') => {
  trace.push({ time: new Date().toISOString(), title, detail, state })
}

export async function POST(request: Request) {
  const trace: TraceStep[] = []
  let payload: { tool?: unknown; input?: unknown; maxBudgetUsdc?: unknown; requireUsdc?: unknown }
  try {
    payload = await request.json()
  } catch {
    return NextResponse.json({ error: 'Request body must be valid JSON.', trace }, { status: 400 })
  }
  const tool = typeof payload.tool === 'string' ? payload.tool as Tool : null
  const input = typeof payload.input === 'string' ? payload.input.trim() : ''
  const budget = Number(payload.maxBudgetUsdc)
  if (!tool || !Object.prototype.hasOwnProperty.call(priceByTool, tool) || !input || input.length > 12_000 || !Number.isFinite(budget) || budget < 0.01 || budget > 0.1) {
    return NextResponse.json({ error: 'Provide a supported tool, input, and a per-run budget from $0.01 to $0.10.', trace }, { status: 400 })
  }

  step(trace, 'Agent request', `POST /api/gateway/${tool} — no payment signature attached.`)
  const initialResponse = await gatewayPost(new Request(`http://solgate.local/api/gateway/${tool}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ input }),
  }), { params: Promise.resolve({ tool }) })
  const initial = await initialResponse.json().catch(() => ({}))
  if (initialResponse.status === 403) {
    step(trace, 'Spending firewall', `Blocked $${Number(initial.requestedAmount ?? priceByTool[tool]).toFixed(2)} request; hard limit is $${Number(initial.policyLimit ?? 0.05).toFixed(2)}. Nothing was signed.`, 'blocked')
    return NextResponse.json({ trace, result: initial, txSignature: null, explorerUrl: null, status: 'BLOCKED_403' })
  }
  if (initialResponse.status !== 402) {
    step(trace, 'Gateway unavailable', initial.error ?? `Gateway returned HTTP ${initialResponse.status}.`, 'blocked')
    return NextResponse.json({ trace, result: initial, txSignature: null, explorerUrl: null, status: initialResponse.status })
  }

  const invoice = Number(initial.amount_usdc)
  step(trace, 'HTTP 402 invoice', `x402-solana requests $${invoice.toFixed(2)} USDC on Solana Devnet.`)
  if (invoice > budget) {
    step(trace, 'Agent budget check', `Invoice exceeds this run's $${budget.toFixed(2)} budget; no transaction was signed.`, 'blocked')
    return NextResponse.json({ trace, result: { error: 'Invoice exceeds the agent-approved run budget.' }, txSignature: null, explorerUrl: null, status: 'BUDGET_EXCEEDED' })
  }
  step(trace, 'Policy approval', `Requested endpoint is allowlisted and $${invoice.toFixed(2)} is within the $0.05 gateway ceiling.`)

  let signature: string
  try {
    signature = await sendAgentPayment(invoice, String(initial.recipient), { requireUsdc: payload.requireUsdc === true })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Payment could not be signed.'
    step(trace, 'Payment not sent', message, 'blocked')
    return NextResponse.json({ trace, result: { error: message }, txSignature: null, explorerUrl: null, status: 'PAYMENT_NOT_SENT' })
  }
  const explorerUrl = getSolanaExplorerUrl(signature)
  step(trace, 'Solana transaction confirmed', signature)
  const paidResponse = await gatewayPost(new Request(`http://solgate.local/api/gateway/${tool}`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-payment-signature': signature, ...(payload.requireUsdc === true ? { 'x-payment-asset': 'usdc' } : {}) }, body: JSON.stringify({ input }),
  }), { params: Promise.resolve({ tool }) })
  const result = await paidResponse.json().catch(() => ({}))
  step(trace, paidResponse.ok ? 'Gateway returned 200 OK' : 'Paid request returned an error', paidResponse.ok ? 'Provider execution completed.' : result.error ?? `HTTP ${paidResponse.status}.`, paidResponse.ok ? 'complete' : 'blocked')
  return NextResponse.json({ trace, result, txSignature: signature, explorerUrl, status: paidResponse.status })
}
