import { NextResponse } from 'next/server'
import { POST as gatewayPost } from '@/app/api/gateway/[tool]/route'
import { POST as mcpPost } from '@/app/api/mcp/route'
import { sendAgentPayment, getSolanaExplorerUrl } from '@/lib/solana'

export const runtime = 'nodejs'
const priceByTool = { scrape: 0.01, voice: 0.01, firecrawl: 0.01, elevenlabs: 0.01, 'rogue-drain': 5 } as const

type Tool = keyof typeof priceByTool
type Transport = 'gateway' | 'mcp'
type TraceStep = { time: string; title: string; detail: string; state: 'complete' | 'blocked' | 'pending' }
const step = (trace: TraceStep[], title: string, detail: string, state: TraceStep['state'] = 'complete') => {
  trace.push({ time: new Date().toISOString(), title, detail, state })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function requestTool(transport: Transport, tool: Tool, input: string, headers: Record<string, string>) {
  if (transport === 'mcp') {
    if (tool === 'rogue-drain') throw new Error('The firewall demonstration is available through the HTTP gateway, not as an MCP tool.')
    const name = tool === 'scrape' || tool === 'firecrawl' ? 'firecrawl_scrape' : 'elevenlabs_tts'
    const args = name === 'firecrawl_scrape' ? { url: input } : { text: input }
    return mcpPost(new Request('http://solgate.local/api/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }))
  }

  return gatewayPost(new Request(`http://solgate.local/api/gateway/${tool}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ input }),
  }), { params: Promise.resolve({ tool }) })
}

export async function POST(request: Request) {
  const trace: TraceStep[] = []
  let payload: { tool?: unknown; input?: unknown; maxBudgetUsdc?: unknown; transport?: unknown; auditReference?: unknown }
  try {
    payload = await request.json()
  } catch {
    return NextResponse.json({ error: 'Request body must be valid JSON.', trace }, { status: 400 })
  }

  const tool = typeof payload.tool === 'string' && Object.prototype.hasOwnProperty.call(priceByTool, payload.tool)
    ? payload.tool as Tool
    : null
  const input = typeof payload.input === 'string' ? payload.input.trim() : ''
  const budget = Number(payload.maxBudgetUsdc)
  const transport: Transport = payload.transport === 'mcp' ? 'mcp' : 'gateway'
  const auditReference = typeof payload.auditReference === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(payload.auditReference)
    ? payload.auditReference
    : null

  if (!tool || (transport === 'mcp' && tool === 'rogue-drain') || !input || input.length > 12_000 || !Number.isFinite(budget) || budget < 0.01 || budget > 0.1) {
    return NextResponse.json({ error: 'Provide a supported tool, input, and a per-run budget from $0.01 to $0.10. MCP transport supports paid Firecrawl and ElevenLabs tools.' , trace }, { status: 400 })
  }

  const initialHeaders: Record<string, string> = auditReference ? { 'x-solgate-audit-reference': auditReference } : {}
  step(trace, transport === 'mcp' ? 'MCP tools/call' : 'Agent request', transport === 'mcp'
    ? 'POST /api/mcp · JSON-RPC tools/call without payment headers.'
    : `POST /api/gateway/${tool} · no payment signature attached.`)

  let initialResponse: Response
  try {
    initialResponse = await requestTool(transport, tool, input, initialHeaders)
  } catch (error) {
    const message = error instanceof Error ? error.message : 'The request could not be started.'
    step(trace, 'Gateway unavailable', message, 'blocked')
    return NextResponse.json({ trace, result: { error: message }, txSignature: null, explorerUrl: null, status: 'GATEWAY_UNAVAILABLE', auditReference })
  }

  const initialBody = await initialResponse.json().catch(() => ({})) as Record<string, unknown>
  if (initialResponse.status === 403) {
    step(trace, 'Spending firewall', `Blocked $${Number(initialBody.requestedAmount ?? priceByTool[tool]).toFixed(2)} request; hard limit is $${Number(initialBody.policyLimit ?? 0.05).toFixed(2)}. Nothing was signed.`, 'blocked')
    return NextResponse.json({ trace, result: initialBody, txSignature: null, explorerUrl: null, status: 'BLOCKED_403', auditReference })
  }
  if (initialResponse.status !== 402) {
    const mcpError = isRecord(initialBody.error) ? initialBody.error.message : null
    const message = typeof initialBody.error === 'string' ? initialBody.error : typeof mcpError === 'string' ? mcpError : `Gateway returned HTTP ${initialResponse.status}.`
    step(trace, 'Gateway unavailable', message, 'blocked')
    return NextResponse.json({ trace, result: initialBody, txSignature: null, explorerUrl: null, status: initialResponse.status, auditReference })
  }

  const invoice = Number(initialBody.amount_usdc)
  const nonce = typeof initialBody.nonce === 'string' ? initialBody.nonce : initialResponse.headers.get('x-payment-nonce')
  const recipient = typeof initialBody.recipient === 'string' ? initialBody.recipient : ''
  if (!Number.isFinite(invoice) || invoice <= 0 || !nonce || !recipient) {
    step(trace, 'Invalid payment challenge', 'The HTTP 402 response did not include a complete invoice, merchant, and replay nonce.', 'blocked')
    return NextResponse.json({ trace, result: { error: 'Incomplete payment challenge.' }, txSignature: null, explorerUrl: null, status: 'INVALID_CHALLENGE', auditReference })
  }

  step(trace, transport === 'mcp' ? 'MCP HTTP 402 invoice' : 'HTTP 402 invoice', `x402-solana requests $${invoice.toFixed(2)} USDC on Solana Devnet.`, 'complete')
  if (invoice > budget) {
    step(trace, 'Agent budget check', `Invoice exceeds this run's $${budget.toFixed(2)} budget; no transaction was signed.`, 'blocked')
    return NextResponse.json({ trace, result: { error: 'Invoice exceeds the agent-approved run budget.' }, txSignature: null, explorerUrl: null, status: 'BUDGET_EXCEEDED', auditReference })
  }
  if (invoice > 0.05) {
    step(trace, 'Policy approval', 'Invoice exceeds the $0.05 hard gateway ceiling; no payment will be signed.', 'blocked')
    return NextResponse.json({ trace, result: { error: 'Invoice exceeds the gateway policy ceiling.' }, txSignature: null, explorerUrl: null, status: 'POLICY_LIMIT' , auditReference })
  }
  step(trace, 'Policy approval', `Endpoint is allowlisted and $${invoice.toFixed(2)} is within the $0.05 gateway ceiling.`)

  let signature: string
  try {
    signature = await sendAgentPayment(invoice, recipient, nonce)
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Payment could not be signed.'
    step(trace, 'Payment not sent', message, 'blocked')
    return NextResponse.json({ trace, result: { error: message }, txSignature: null, explorerUrl: null, status: 'PAYMENT_NOT_SENT', auditReference })
  }

  const explorerUrl = getSolanaExplorerUrl(signature)
  step(trace, 'Nonce-bound Devnet USDC payment confirmed', `${signature} · nonce ${nonce.slice(0, 8)}…`)
  const paidResponse = await requestTool(transport, tool, input, {
    'x-payment-signature': signature,
    'x-payment-nonce': nonce,
    ...(auditReference ? { 'x-solgate-audit-reference': auditReference } : {}),
  })
  const paidBody = await paidResponse.json().catch(() => ({})) as Record<string, unknown>
  let result: Record<string, unknown> = paidBody
  if (transport === 'mcp' && isRecord(paidBody.result)) {
    const structured = paidBody.result.structuredContent
    result = isRecord(structured) ? structured : paidBody.result
    if (isRecord(paidBody.error)) result = { error: typeof paidBody.error.message === 'string' ? paidBody.error.message : 'MCP JSON-RPC request failed.' }
  }
  const mcpToolError = transport === 'mcp' && isRecord(paidBody.result) && paidBody.result.isError === true
  const success = paidResponse.ok && !mcpToolError
  const providerError = typeof result.error === 'string' ? result.error : `HTTP ${paidResponse.status}.`
  const audioFallback = paidResponse.headers.get('x-audio-fallback') === 'true'
  step(trace, transport === 'mcp' ? 'MCP tools/call completed' : 'Gateway returned 200 OK', success
    ? audioFallback
      ? 'ElevenLabs returned HTTP 401/402; offline TTS supplied a WAV after payment verification.'
      : (transport === 'mcp' ? 'JSON-RPC tools/call returned provider content.' : 'Provider execution completed.')
    : `Paid request returned an error: ${providerError}`, success ? 'complete' : 'blocked')

  const responseHeaders = new Headers()
  if (audioFallback) responseHeaders.set('X-Audio-Fallback', 'true')
  return NextResponse.json({ trace, result, txSignature: signature, explorerUrl, status: paidResponse.status, auditReference }, { headers: responseHeaders })
}
