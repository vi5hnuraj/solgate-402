# SolGate

SolGate is an open-source HTTP 402 pay-per-call gateway and deterministic spending firewall for autonomous agents. This reference app uses Solana Devnet, SPL-USDC micropayments, Firecrawl and ElevenLabs, with a publisher telemetry console backed by Supabase.

> **Devnet demonstration, not a production custody product.** Use a disposable test wallet only. The optional `AGENT_PRIVATE_KEY` is held by the server and signs Devnet transfers when an operator explicitly runs the agent playground. Never fund it with mainnet assets or reuse a production secret. Production deployment also requires authentication for publisher controls, rate limiting, operational monitoring, and review of provider, legal, and payment risks.

## What it does

- Serves Firecrawl scraping and ElevenLabs text-to-speech behind a `$0.01` Devnet payment challenge.
- Rejects unknown tools and the `$5.00` attack-test tool before transaction verification or signing. The hard server policy is capped at `$0.05` per call.
- Verifies confirmed Devnet transactions, checks the configured merchant destination and minimum amount, and claims each transaction signature once using a unique database constraint.
- Records paid calls, policy blocks, failures, latency and payer information in Supabase. A bounded in-memory fallback keeps the UI usable when database credentials are absent.
- Refreshes publisher analytics every five seconds.

## Architecture

```mermaid
flowchart LR
  A[Autonomous agent] -->|POST without signature| G[SolGate gateway]
  G -->|403 policy block| A
  G -->|402 x402 invoice| A
  A -->|Devnet USDC or SOL transfer| S[Solana Devnet]
  A -->|Retry + transaction signature| G
  G --> V[Transaction verification + replay claim]
  V -->|Verified| F[Firecrawl or ElevenLabs]
  F --> G
  G --> D[(Supabase api_logs)]
  D --> M[Publisher metrics dashboard]
```

The gateway evaluates the endpoint allowlist and amount cap before issuing an invoice. The agent runner checks the returned invoice against its per-run budget, then signs only calls within budget. The gateway independently verifies the confirmed transaction before calling the upstream provider.

## Requirements

- Node.js 20.9+ (Node 22 LTS recommended) and pnpm.
- A connected Supabase project (the integration migration creates `public.api_logs`).
- A disposable Solana Devnet agent keypair and a merchant wallet.
- Firecrawl and ElevenLabs API credentials for live provider execution.

## Setup

1. Install dependencies:

   ```sh
   pnpm install
   ```

2. Copy `.env.example` to `.env.local` (or `.env.development.local`) and set:
   - `NEXT_PUBLIC_MERCHANT_WALLET` to the receiving wallet.
   - `AGENT_PRIVATE_KEY` to a **Devnet-only** base58 secret key.
   - `FIRECRAWL_API_KEY` and `ELEVENLABS_API_KEY` to enable paid API calls.
   - Supabase variables are injected by the Vercel Supabase integration. The server uses `SUPABASE_SERVICE_ROLE_KEY` only in server modules; do not publish it.

3. Fund the disposable agent wallet with Devnet SOL for transaction fees and either Devnet USDC or Devnet SOL for the small test payment. The SPL-USDC mint used here is `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU`.

4. Start the app:

   ```sh
   pnpm dev
   ```

5. Open the dashboard, select a provider, and run a request. The attack simulation asks for `$5.00`; it should receive HTTP 403 without signing or spending funds.

`NEXT_PUBLIC_SOLANA_RPC` is optional and defaults to `https://api.devnet.solana.com`. `SOLGATE_MAX_SPEND_PER_CALL` may lower the hard cap; server code clamps it to at most `$0.05`.

## API reference

### `POST /api/gateway/:tool`

Accepted tools: `scrape`, `voice`, and `rogue-drain`. The request JSON uses `{ "input": "..." }`.

- `scrape`: expects a public HTTP(S) URL and returns the Firecrawl response, Markdown and metadata.
- `voice`: expects text and returns a base64 `data:audio/mpeg` URI.
- `rogue-drain`: always rejected by the allowlist and spending firewall.

Without `x-payment-signature`, a valid, configured tool returns HTTP 402 and an `x-payment-required: x402-solana` header. Its JSON invoice contains `amount_usdc`, `recipient`, `mint`, and `network`. A confirmed signature in `x-payment-signature` is verified against the Devnet RPC and merchant destination. Reused signatures are rejected.

Policy violations return HTTP 403 with `policyLimit` and `requestedAmount`. Missing upstream credentials or merchant configuration return HTTP 503 before accepting payment. Provider failures return HTTP 502 and include the transaction reference so a publisher can reconcile the paid call.

### `POST /api/agent-run`

Request: `{ "tool": "scrape", "input": "https://solana.com", "maxBudgetUsdc": 0.05 }`.

Returns timestamped `trace` steps, `result`, `txSignature`, `explorerUrl`, and `status`. The agent checks its budget before signing and will stop without sending a transaction on a 403, a budget mismatch, a missing wallet, or an unavailable service.

### `GET /api/metrics`

Returns `totalRevenueUsdc`, `totalPaidCalls`, `totalBlockedCalls`, `conversionRate`, `avgLatencyMs`, and up to 15 recent audit log rows. Aggregates are calculated from the most recent 10,000 database rows; use a production rollup for larger histories.

## Database and security

`supabase/schema.sql` documents the `api_logs` structure. The connected Supabase migration was applied with row-level security enabled and all table access revoked from `anon` and `authenticated`; only server-side service-role calls can read or write gateway logs. Keep the service-role key out of client bundles and logs.

The transaction signature column is unique, which prevents a transaction from being claimed for more than one call (including concurrent requests). Transaction replay checks happen before acceptance; the unique insert provides the atomic race guard. Policy decisions use a server-side ceiling, not the browser slider. The slider changes only the agent's per-run approved budget.

## Development

```sh
pnpm dev       # development server
pnpm lint      # ESLint
pnpm build     # production build and TypeScript validation
```

## License

MIT © 2026 Vishnuraj. See [LICENSE](./LICENSE).
