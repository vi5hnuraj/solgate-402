-- SolGate execution and firewall audit log.
-- This schema is provisioned through the connected Supabase migration.
create table if not exists public.api_logs (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  endpoint text not null,
  payer_wallet text,
  amount_usdc numeric(20, 9) not null default 0,
  tx_signature text unique,
  status text not null check (status in ('BLOCKED_403', 'PAID_200', 'PAYMENT_INVALID', 'PAYMENT_REQUIRED', 'PROCESSING', 'FAILED_502')),
  latency_ms integer not null default 0 check (latency_ms >= 0),
  reason text,
  payment_nonce text,
  nonce_expires_at timestamptz
);
create unique index if not exists api_logs_payment_nonce_key
  on public.api_logs (payment_nonce)
  where payment_nonce is not null;
create index if not exists api_logs_created_at_desc_idx
  on public.api_logs (created_at desc);
alter table public.api_logs enable row level security;
revoke all on table public.api_logs from anon, authenticated;
grant select, insert, update on table public.api_logs to service_role;
grant usage, select on sequence public.api_logs_id_seq to service_role;
