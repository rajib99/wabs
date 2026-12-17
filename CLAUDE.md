# BiyeShadi.live — project brief

We are building BiyeShadi.live, a matrimonial matchmaking service run entirely over WhatsApp by an AI agent called "BS". Users arrive from Facebook ads, chat with BS in Bengali (text or voice), build a profile through conversation, get matched by a scoring engine (one proposal at a time: asked whether they want to see it, then shown details without a number, then BS relays questions between the sides), exchange photos only with mutual consent, and, once both sides are interested, whoever wants the other's number pays (price in settings, BDT 297) via bKash; an admin approves the claim and only the payer receives the number, followed by a call follow-up 12 hours later. A human admin verifies payments in a dashboard.

Stack: one Next.js 15 app (TypeScript, App Router), self-hosted Inngest for all background work and timers, Postgres 16 + pgvector via Drizzle ORM, all in Docker Compose on a 2 vCPU / 8 GB VPS; Cloudflare R2 for media; WhatsApp Cloud API; DeepSeek (`deepseek-chat`, OpenAI-compatible API) for conversation and extraction; Groq `whisper-large-v3` for Bengali speech-to-text; `multilingual-e5-small` on CPU for embeddings.

Rules:
- No AI inference runs on the VPS except embeddings.
- Any work over a few seconds runs as an Inngest function with steps.
- Put the LLM and transcriber behind interfaces (`LLMProvider`, `Transcriber`) so providers can be swapped by env.
- Build so the app runs end-to-end with no third-party secrets except DATABASE_URL and the LLM key: use a MockChannelAdapter, an /admin/simulator chat page, and a local file store in development, all selected by env vars; validate each secret only when its feature is first used.
- `users.phone` is the channel identity: E.164 on WhatsApp and the simulator, `fb:<PSID>` on Messenger. The number released after payment is always `users.contact_phone`, and only when `contact_phone_verified`. A typed number is approved automatically while the `auto_approve_numbers` setting is on (the owner's choice); when it is off, it needs an admin check.
- All user-facing text is Bengali.
- The LLM never decides matches; deterministic code does.
- Never send one user's phone number to another except through the payment flow.
- Follow the channel's messaging rules: no free-form sends outside its window (Messenger: 24h, then only approved non-promotional utility templates); never ask for full financial account numbers; never retry a send the platform refused (`PermanentSendError`).
- Never ask the same question more than `max_question_asks` times (3): then it is skipped, the next one is asked, and the replies are listed on `/admin/unclear`. Use `openQuestions`, which leaves skipped ones out. The age gate, consent and the contact number cannot be skipped.
- All config (questions, weights, thresholds, prices, messages) lives in the database and is editable from the admin panel, never hard-coded.

## Channels
`CHANNEL` selects the adapter behind `ChannelAdapter`: `mock` (simulator), `messenger` (Facebook Messenger, the live channel), and, kept but not in use, `whatsapp` (Cloud API) and `openwa` (unofficial gateway via `pnpm openwa`). Conversation, matching and payment code must stay channel-agnostic: anything specific to one channel goes in its adapter or behind a capability such as `enforcesServiceWindow`. Identity must come from the channel, never from text a user typed.

## Commands
- `pnpm db:migrate && pnpm db:seed` — set up the database
- `pnpm dev` + `pnpm dev:inngest` — app and Inngest dev server
- `pnpm openwa` — run the OpenWA gateway locally (first run clones and builds it)
- `pnpm test` — Vitest (needs Postgres + pgvector, uses `TEST_DATABASE_URL`)
- `pnpm simulate` — 20 synthetic users through the full flow (app and Inngest must be running)
- `pnpm eval:extraction` — 50-message extraction eval (needs `DEEPSEEK_API_KEY` for a meaningful score)
- `LLM_PROVIDER=mock` runs a deterministic rule-based LLM stand-in for development only.
