import { NextResponse } from 'next/server'
import { getGatewayMetrics } from '@/lib/supabase'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET() {
  return NextResponse.json(await getGatewayMetrics(), { headers: { 'cache-control': 'no-store' } })
}
