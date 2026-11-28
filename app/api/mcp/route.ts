import { NextResponse } from 'next/server'
import { POST as gatewayPost } from '@/app/api/gateway/[tool]/route'

export const runtime = 'nodejs'

const protocolVersion = '2025-11-25'
const tools = [
  {
    name: 'firecrawl_scrape',
    title: 'Firecrawl Scrape',
    description: 'Scrape a public HTTP or HTTPS URL and return its Markdown content. Costs $0.01 USDC on Solana Devnet per call.',
    inputSchema: {
      type: 'object',
      properties: { url: { type: 'string', format: 'uri', description: 'Public HTTP or HTTPS URL to scrape.' } },
      required: ['url'],
      additionalProperties: false,
    },
  },
  {
    name: 'elevenlabs_tts',
    title: 'ElevenLabs Text to Speech',
    description: 'Synthesize text into playable audio, with an offline WAV fallback whenever ElevenLabs does not return HTTP 200 or is unreachable. Costs $0.01 USDC on Solana Devnet per call.',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string', minLength: 1, maxLength: 12000, description: 'Text to synthesize.' } },
      required: ['text'],
      additionalProperties: false,
    },
  },
] as const

type JsonRpcRequest = {
  jsonrpc?: unknown
  id?: unknown
  method?: unknown
  params?: unknown
}

function rpcResponse(id: unknown, result: unknown, status = 200) {
  return NextResponse.json({ jsonrpc: '2.0', id, result }, { status, headers: { 'cache-control': 'no-store' } })
}

function rpcError(id: unknown, code: number, message: string, status = 200, data?: unknown) {
  return NextResponse.json({ jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } }, { status, headers: { 'cache-control': 'no-store' } })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function toolFailure(id: unknown, status: number, message: string, data?: unknown) {
  return rpcResponse(id, { content: [{ type: 'text', text: message }], isError: true, ...(data === undefined ? {} : { structuredContent: data }) }, status)
}

export async function POST(request: Request) {
  if (Number(request.headers.get('content-length') ?? 0) > 64_000) return rpcError(null, -32700, 'Request body exceeds the 64 KB limit.', 413)

  let body: JsonRpcRequest
  try {
    body = await request.json()
  } catch {
    return rpcError(null, -32700, 'Parse error.', 400)
  }

  if (!isRecord(body) || body.jsonrpc !== '2.0' || typeof body.method !== 'string') {
    return rpcError(isRecord(body) ? body.id ?? null : null, -32600, 'Invalid JSON-RPC request.', 400)
  }
  const id = body.id
  if (id === undefined && body.method === 'notifications/initialized') return new Response(null, { status: 202, headers: { 'cache-control': 'no-store' } })
  if (typeof id !== 'string' && typeof id !== 'number' && id !== null) return rpcError(null, -32600, 'Invalid JSON-RPC id.', 400)

  if (body.method === 'initialize') {
    const params = isRecord(body.params) ? body.params : {}
    const requestedVersion = params.protocolVersion
    const supported = ['2025-11-25', '2025-06-18', '2024-11-05']
    const negotiatedVersion = typeof requestedVersion === 'string' && supported.includes(requestedVersion) ? requestedVersion : protocolVersion
    return rpcResponse(id, {
      protocolVersion: negotiatedVersion,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'solgate-x402-mcp', title: 'SolGate x402 Gateway', version: '1.0.0' },
      instructions: 'Tool calls require a confirmed Solana Devnet USDC payment. Unpaid calls return an HTTP 402 x402-solana challenge. The gateway hard cap is $0.05 USDC per call.',
    })
  }

  if (body.method === 'ping') return rpcResponse(id, {})
  if (body.method === 'tools/list') return rpcResponse(id, { tools })
  if (body.method !== 'tools/call') return rpcError(id, -32601, `Method not found: ${body.method}`)

  const params = isRecord(body.params) ? body.params : {}
  const toolName = params.name
  const args = isRecord(params.arguments) ? params.arguments : {}
  if (toolName !== 'firecrawl_scrape' && toolName !== 'elevenlabs_tts') {
    return toolFailure(id, 400, `Unknown tool: ${String(toolName ?? '')}`)
  }

  const input = toolName === 'firecrawl_scrape' ? args.url : args.text
  if (typeof input !== 'string' || !input.trim() || input.length > 12000) {
    return toolFailure(id, 400, toolName === 'firecrawl_scrape' ? 'The url argument must be a non-empty string of at most 12,000 characters.' : 'The text argument must be a non-empty string of at most 12,000 characters.')
  }

  const gatewayTool = toolName === 'firecrawl_scrape' ? 'scrape' : 'voice'
  const gatewayRequest = new Request(`http://solgate.local/api/gateway/${gatewayTool}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-solgate-transport': 'mcp',
      ...(request.headers.get('x-payment-signature') ? { 'x-payment-signature': request.headers.get('x-payment-signature')! } : {}),
      ...(request.headers.get('x-payment-nonce') ? { 'x-payment-nonce': request.headers.get('x-payment-nonce')! } : {}),
    },
    body: JSON.stringify({ input: input.trim() }),
  })
  const gatewayResponse = await gatewayPost(gatewayRequest, { params: Promise.resolve({ tool: gatewayTool }) })

  if (gatewayResponse.status === 402) {
    return new Response(gatewayResponse.body, { status: 402, statusText: gatewayResponse.statusText, headers: gatewayResponse.headers })
  }
  if (!gatewayResponse.ok) {
    const failure = await gatewayResponse.json().catch(() => ({})) as Record<string, unknown>
    return toolFailure(id, gatewayResponse.status, typeof failure.error === 'string' ? failure.error : `Gateway returned HTTP ${gatewayResponse.status}.`, failure)
  }

  const result = await gatewayResponse.json() as Record<string, unknown>
  const payment = isRecord(result.payment) ? result.payment : {}
  const explorerUrl = typeof payment.explorerUrl === 'string' ? payment.explorerUrl : undefined
  if (toolName === 'firecrawl_scrape') {
    const data = isRecord(result.data) ? result.data : {}
    const markdown = typeof data.markdown === 'string' ? data.markdown : JSON.stringify(result)
    const title = isRecord(data.metadata) && typeof data.metadata.title === 'string' ? data.metadata.title : 'Scraped page'
    const text = `${title}\n\n${markdown}${explorerUrl ? `\n\nDevnet settlement: ${explorerUrl}` : ''}`
    return rpcResponse(id, { content: [{ type: 'text', text }], structuredContent: result, isError: false })
  }

  const audio = typeof result.audio === 'string' ? result.audio : ''
  const audioMatch = /^data:(audio\/(?:mpeg|wav));base64,/.exec(audio)
  const content: Array<Record<string, unknown>> = []
  if (audioMatch) content.push({ type: 'audio', data: audio.slice(audioMatch[0].length), mimeType: audioMatch[1] })
  if (explorerUrl) content.push({ type: 'text', text: `Devnet settlement: ${explorerUrl}` })
  const response = rpcResponse(id, { content, structuredContent: result, isError: false })
  if (gatewayResponse.headers.get('x-audio-fallback') === 'true') response.headers.set('X-Audio-Fallback', 'true')
  return response
}
