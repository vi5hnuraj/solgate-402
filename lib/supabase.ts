import { createClient, type SupabaseClient } from '@supabase/supabase-js'

export type GatewayStatus = 'BLOCKED_403' | 'PAID_200' | 'PAYMENT_INVALID' | 'PROCESSING' | 'FAILED_502'
export type GatewayLog = {
  id?: number
  created_at: string
  endpoint: string
  payer_wallet: string | null
  amount_usdc: number
  tx_signature: string | null
  status: GatewayStatus
  latency_ms: number
  reason: string | null
}

type GatewayEvent = Omit<GatewayLog, 'id' | 'created_at'> & { created_at?: string }

const memoryLogs: GatewayLog[] = []
let adminClient: SupabaseClient | null | undefined

function getAdminClient() {
  if (adminClient !== undefined) return adminClient
  const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY
  adminClient = url && key ? createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } }) : null
  return adminClient
}

export async function logGatewayEvent(event: GatewayEvent): Promise<void> {
  const row: GatewayLog = { ...event, id: undefined, created_at: event.created_at ?? new Date().toISOString() }
  const client = getAdminClient()
  if (client) {
    const { error } = row.tx_signature
      ? await client.from('api_logs').upsert(row, { onConflict: 'tx_signature' })
      : await client.from('api_logs').insert(row)
    if (!error) return
  }
  if (row.tx_signature) {
    const index = memoryLogs.findIndex((item) => item.tx_signature === row.tx_signature)
    if (index >= 0) memoryLogs[index] = row
    else memoryLogs.unshift(row)
  } else {
    memoryLogs.unshift(row)
  }
  if (memoryLogs.length > 2_000) memoryLogs.length = 2_000
}

export async function isPaymentSignatureUsed(signature: string) {
  const client = getAdminClient()
  if (client) {
    const { data, error } = await client.from('api_logs').select('id').eq('tx_signature', signature).limit(1).maybeSingle()
    if (!error) return Boolean(data)
  }
  return memoryLogs.some((entry) => entry.tx_signature === signature)
}

export async function claimPaymentSignature(signature: string, payer: string, amountUsdc: number, endpoint: string) {
  const client = getAdminClient()
  if (client) {
    const { error } = await client.from('api_logs').insert({
      endpoint,
      payer_wallet: payer,
      amount_usdc: amountUsdc,
      tx_signature: signature,
      status: 'PROCESSING',
      latency_ms: 0,
      reason: null,
    })
    if (!error) return true
    if (error.code === '23505') return false
  }
  if (memoryLogs.some((entry) => entry.tx_signature === signature)) return false
  await logGatewayEvent({ endpoint, payer_wallet: payer, amount_usdc: amountUsdc, tx_signature: signature, status: 'PROCESSING', latency_ms: 0, reason: null })
  return true
}

export async function getGatewayMetrics() {
  const client = getAdminClient()
  let rows: GatewayLog[] = memoryLogs
  if (client) {
    const { data, error } = await client.from('api_logs')
      .select('id,created_at,endpoint,payer_wallet,amount_usdc,tx_signature,status,latency_ms,reason')
      .order('created_at', { ascending: false })
      .limit(10_000)
    if (!error && data) rows = data as GatewayLog[]
  }
  const paid = rows.filter((row) => row.status === 'PAID_200')
  const blocked = rows.filter((row) => row.status === 'BLOCKED_403')
  const converted = paid.length
  const attempts = converted + blocked.length
  return {
    totalRevenueUsdc: paid.reduce((total, row) => total + Number(row.amount_usdc || 0), 0),
    totalPaidCalls: paid.length,
    totalBlockedCalls: blocked.length,
    conversionRate: attempts ? (converted / attempts) * 100 : 0,
    avgLatencyMs: paid.length ? Math.round(paid.reduce((total, row) => total + row.latency_ms, 0) / paid.length) : 0,
    recentLogs: rows.slice(0, 15),
  }
}
