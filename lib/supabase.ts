import { createClient, type SupabaseClient } from '@supabase/supabase-js'

export type GatewayStatus = 'BLOCKED_403' | 'PAID_200' | 'PAYMENT_INVALID' | 'PAYMENT_REQUIRED' | 'PROCESSING' | 'FAILED_502'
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
  payment_nonce?: string | null
  nonce_expires_at?: string | null
}

type GatewayEvent = Omit<GatewayLog, 'id' | 'created_at'> & { created_at?: string }
export type PaymentClaimResult = 'claimed' | 'replayed' | 'challenge_expired' | 'unavailable'

const memoryLogs: GatewayLog[] = []
let adminClient: SupabaseClient | null | undefined

function getAdminClient() {
  if (adminClient !== undefined) return adminClient
  const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY
  adminClient = url && key ? createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } }) : null
  return adminClient
}

function keepInMemory(row: GatewayLog) {
  if (row.tx_signature) {
    const index = memoryLogs.findIndex((item) => item.tx_signature === row.tx_signature)
    if (index >= 0) memoryLogs[index] = row
    else memoryLogs.unshift(row)
  } else {
    memoryLogs.unshift(row)
  }
  if (memoryLogs.length > 2_000) memoryLogs.length = 2_000
}

export async function logGatewayEvent(event: GatewayEvent): Promise<void> {
  const row: GatewayLog = { ...event, id: undefined, created_at: event.created_at ?? new Date().toISOString() }
  const client = getAdminClient()
  if (client) {
    if (row.tx_signature) {
      const { data, error } = await client.from('api_logs')
        .update({
          endpoint: row.endpoint,
          payer_wallet: row.payer_wallet,
          amount_usdc: row.amount_usdc,
          status: row.status,
          latency_ms: row.latency_ms,
          reason: row.reason,
        })
        .eq('tx_signature', row.tx_signature)
        .select('id')
        .maybeSingle()
      if (!error && data) return
      if (!error && !data) {
        const { error: insertError } = await client.from('api_logs').insert(row)
        if (!insertError) return
      }
    } else {
      const { error } = await client.from('api_logs').insert(row)
      if (!error) return
    }
  }
  keepInMemory(row)
}

export async function issuePaymentChallenge(input: {
  endpoint: string
  amountUsdc: number
  nonce: string
  expiresAt: string
}): Promise<boolean> {
  const client = getAdminClient()
  if (!client) return false

  const { error } = await client.from('api_logs').insert({
    endpoint: input.endpoint,
    payer_wallet: null,
    amount_usdc: input.amountUsdc,
    tx_signature: null,
    status: 'PAYMENT_REQUIRED',
    latency_ms: 0,
    reason: null,
    payment_nonce: input.nonce,
    nonce_expires_at: input.expiresAt,
  })
  return !error
}

export async function isPaymentSignatureUsed(signature: string) {
  const client = getAdminClient()
  if (client) {
    const { data, error } = await client.from('api_logs').select('id').eq('tx_signature', signature).limit(1).maybeSingle()
    if (!error) return Boolean(data)
  }
  return memoryLogs.some((entry) => entry.tx_signature === signature)
}

export async function claimPaymentSignature(
  signature: string,
  payer: string,
  amountUsdc: number,
  endpoint: string,
  nonce: string,
): Promise<PaymentClaimResult> {
  const client = getAdminClient()
  if (!client) return 'unavailable'

  const { data, error } = await client.from('api_logs')
    .update({
      payer_wallet: payer,
      amount_usdc: amountUsdc,
      tx_signature: signature,
      status: 'PROCESSING',
      latency_ms: 0,
      reason: null,
    })
    .eq('payment_nonce', nonce)
    .eq('endpoint', endpoint)
    .eq('status', 'PAYMENT_REQUIRED')
    .is('tx_signature', null)
    .gt('nonce_expires_at', new Date().toISOString())
    .select('id')
    .maybeSingle()

  if (error) return error.code === '23505' ? 'replayed' : 'unavailable'
  if (data) return 'claimed'
  return await isPaymentSignatureUsed(signature) ? 'replayed' : 'challenge_expired'
}

export async function getGatewayMetrics() {
  const client = getAdminClient()
  let rows: GatewayLog[] = memoryLogs
  let storage: 'supabase' | 'memory' = 'memory'
  if (client) {
    const { data, error } = await client.from('api_logs')
      .select('id,created_at,endpoint,payer_wallet,amount_usdc,tx_signature,status,latency_ms,reason,payment_nonce,nonce_expires_at')
      .order('created_at', { ascending: false })
      .limit(10_000)
    if (!error && data) {
      rows = data as GatewayLog[]
      storage = 'supabase'
    }
  }
  const paid = rows.filter((row) => row.status === 'PAID_200')
  const blocked = rows.filter((row) => row.status === 'BLOCKED_403')
  const challenges = rows.filter((row) => Boolean(row.payment_nonce))
  const converted = challenges.filter((row) => row.status === 'PAID_200').length
  const recentLogs = rows.slice(0, 15).map((row) => ({
    id: row.id,
    created_at: row.created_at,
    endpoint: row.endpoint,
    payer_wallet: row.payer_wallet,
    amount_usdc: row.amount_usdc,
    tx_signature: row.tx_signature,
    payment_nonce: row.payment_nonce ?? null,
    status: row.status,
    latency_ms: row.latency_ms,
    reason: row.reason,
  }))

  return {
    totalRevenueUsdc: paid.reduce((total, row) => total + Number(row.amount_usdc || 0), 0),
    totalPaidCalls: paid.length,
    totalBlockedCalls: blocked.length,
    conversionRate: challenges.length ? (converted / challenges.length) * 100 : 0,
    avgLatencyMs: paid.length ? Math.round(paid.reduce((total, row) => total + row.latency_ms, 0) / paid.length) : 0,
    recentLogs,
    storage,
  }
}
