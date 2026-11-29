# SolGate integrations

This guide describes the integrations actually used by the current Devnet demo. See [`.env.example`](../.env.example) for variable names; never commit real credentials or wallet secrets.

## Solana Devnet and USDC

- The app uses `@solana/web3.js` for parsed transaction lookup, keypairs, transfers, memos, and confirmation, plus `@solana/spl-token` for associated token accounts and USDC transfers.
- The supported payment asset is Devnet USDC, mint `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU`, with six decimals. Devnet SOL is needed for transaction fees only; SOL is not accepted for the invoice.
- `NEXT_PUBLIC_SOLANA_RPC` optionally selects the RPC URL and defaults to `https://api.devnet.solana.com`. Keep it on Devnet: the mint and generated Explorer links are Devnet-specific.
- `NEXT_PUBLIC_MERCHANT_WALLET` is the receiving wallet. `AGENT_PRIVATE_KEY` is a base58-encoded, disposable Devnet keypair used by the server-side demo runner to sign payments. Never use a mainnet key or expose this variable to client code.
- A paid request carries its confirmed transaction signature and the nonce memo through `x-payment-signature` and `x-payment-nonce`. The gateway verifies the Devnet transaction, exact USDC amount received by the configured merchant, and nonce memo before claiming the challenge.

## Firecrawl

- `FIRECRAWL_API_KEY` is read only by the server gateway.
- The `scrape` / `firecrawl` gateway tool costs `$0.01` USDC per call and accepts an HTTP(S) URL.
- After payment verification and atomic challenge claim, the server calls `POST https://api.firecrawl.dev/v1/scrape` with the URL and `formats: ["markdown"]`.
- The gateway returns Firecrawl’s JSON response with payment signature and Devnet Explorer URL metadata. The key is required before the gateway issues a payment challenge for this tool.

## ElevenLabs and offline TTS fallback

- `ELEVENLABS_API_KEY` is read only by the server gateway.
- The `voice` / `elevenlabs` tool costs `$0.01` USDC per call and accepts non-empty text up to 12,000 characters.
- After payment verification and atomic challenge claim, the server requests MP3 audio from ElevenLabs using model `eleven_flash_v2_5` and voice ID `21m00Tcm4TlvDq8ikWAM`.
- If the request fails, returns a non-200 status, or returns empty audio, the server attempts to synthesize WAV audio with the installed `text2wav` package in a worker thread. This is a fallback, not a guarantee that offline synthesis will succeed.
- Successful provider audio is returned as a base64 `data:audio/mpeg` URI; fallback audio is returned as `data:audio/wav` with the `X-Audio-Fallback` response header.

## Supabase

- The server client in `lib/supabase.ts` uses `SUPABASE_URL` (or `NEXT_PUBLIC_SUPABASE_URL`) together with `SUPABASE_SERVICE_ROLE_KEY` (or `SUPABASE_SECRET_KEY`). Keep the service credential server-side; do not send it to the browser.
- `supabase/schema.sql` documents `public.api_logs` fields for timestamps, endpoint, payer wallet, amount, transaction signature, status, latency, reason, payment nonce, and expiry. It enables RLS, revokes table access from `anon` and `authenticated`, and grants table and sequence access to `service_role`.
- A unique constraint protects transaction signatures; a partial unique index protects non-null payment nonces. Challenge claims use a conditional update so only one request can claim a still-pending, unexpired challenge for the matching endpoint.
- The metrics route reads up to 10,000 recent rows and calculates paid revenue and calls, blocked calls, challenge conversion, average latency for paid calls, and recent events. If Supabase event logging is unavailable, the UI can use bounded in-memory metrics; new challenges and payment claims do not fall back to memory and fail closed.

## Local setup

1. Install dependencies with `pnpm install`.
2. Copy `.env.example` to `.env.local` and configure the Devnet merchant wallet, disposable agent key, required provider credentials, and Supabase values.
3. Fund the agent wallet with Devnet SOL for fees and Devnet USDC for payments.
4. Start the Next.js app with `pnpm dev`.

The spending ceiling is hard-coded in the server at `$0.05` per call; no environment-variable override is currently implemented. This integration setup is for a Devnet demonstration, not a production payment or custody deployment.
