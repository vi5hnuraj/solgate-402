import { SolgateDashboard } from '@/components/solgate-dashboard'

export default function Page() {
  return <SolgateDashboard merchantWallet={process.env.NEXT_PUBLIC_MERCHANT_WALLET} />
}
