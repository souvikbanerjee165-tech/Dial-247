# Roadmap & status

All 6 build phases are implemented and covered by automated smoke/unit tests.

## Completed Phases
- **Phase 1 — Clean Foundation & Security Lock-Down:** removed 10 dead dental backend services, archived 11 unwired Python scripts into `voice_engine/legacy/`, cleaned `voice_engine/requirements.txt`, enforced fail-closed auth & tenant isolation across `knowledge`, `cti`, and `integrations` routes, encrypted CRM secrets at rest (AES-256-GCM), fixed `X-Staff-Key` / `X-Staff-Api-Key` header handling, hardened `voice_engine` & `pipecat` auth/CORS, added Dockerfiles + `docker-compose.yml` + `Caddyfile`.
- **Phase 2 — Real Live Voice + Post-Call AI Loop:** pure-Python ITU-T G.711 μ-law ↔ PCM codec (`voice_engine/mulaw_codec.py`), dual-mode Telnyx/browser WebSocket serializer in `pipecat_voice_server.py`, SQLite-WAL `LineStore` (`voice_engine/line_store.py`), dual-channel MP3 recording start/webhooks + tenant-scoped playback endpoint (`/api/v1/cti/recordings/:callId/audio`), and real LLM/heuristic post-call summarizer (`call-summarizer.service.ts`).
- **Phase 3 — Production SaaS UI & Onboarding:** self-serve registration (`POST /api/v1/auth/register`), `/me`, `/logout`, `AuthGate.tsx`, `OnboardingWizard.tsx`, `ConversationsInbox.tsx`, `MissedCallsQueue.tsx`, rewritten live 4-channel `MultiLineCallSwitchboard.tsx`, `SettingsAndTeam.tsx`, `SecurityCenter.tsx` (SHA-256 audit chain + CSV export), and `LegalDpdpPage.tsx`.
- **Phase 4 — India Compliance, WhatsApp Templates & INR Billing:** `dnd-suppression.service.ts` (`403 DndSuppressed` + auto-opt-out), Meta WhatsApp template dispatch (`sendTemplateMessage`) + DLT SMS fallback metadata, `dpdp-privacy.service.ts` (`/dpdp/{export,erase,purge}`), and `india-billing.service.ts` (Starter/Growth/Scale INR plans, AI-minute metering, 18% CGST/SGST vs IGST, Razorpay order creation & HMAC-SHA256 verification).
- **Phase 5 — Outbound Scale, BYOC SIP & CRM Ecosystem:** `campaign-dialer.service.ts` (CSV dedupe + DND scrub + concurrency cap + retry scheduler + TRAI window check), `ivr-routing.service.ts` (DTMF menu + round-robin ACD queues), BYOC SIP trunk forwarding in `voice_engine/main.py`, Salesforce & HubSpot connectors, Zoho OAuth URL/code exchange, pre-call CRM contact lookup, Chrome Extension v2 (`MutationObserver` for SPA CRMs + tenant ID config), and `CampaignsAndIvrPage.tsx`.
- **Phase 6 — Human WebRTC Softphone & Operational Readiness:** `WebRtcSoftphone.tsx` (mic check, Mute/Hold, DTMF keypad, Supervisor `Listen / Whisper / Barge`), `/api/v1/cti/supervisor/:callId`, `/api/voice/supervisor/{call_id}`, `/api/v1/cti/metrics`, and automated tests across all phases.
- **Phase 7 — Live Runtime Glue (WS Tickets, Auto-Scheduler, IVR TeXML & DLT SMS):**
  - Short-lived (60s) tenant-bound HMAC-SHA256 browser WS ticket (`POST /api/v1/cti/ws-ticket` + `verify_ws_ticket` in `voice_engine/main.py` + `DialerConsole.tsx`) — never exposes `DIAL247_INTERNAL_SECRET` to the client.
  - Automated background scheduler (`background-scheduler.service.ts`) ticking running campaigns & running periodic DPDP retention sweeps (started in `server.ts`, disabled under `NODE_ENV=test`).
  - Live inbound TeXML `<Gather>` IVR menu and `POST /webhooks/telnyx/ivr-select` routing to round-robin ACD agents or AI stream (`/api/v1/cti/ivr/internal` & `/api/v1/cti/ivr/resolve`).
  - Real India DLT SMS gateway dispatcher (`dlt-sms.service.ts`, MSG91 Flow API + custom webhook fallback) wired into `post-call-orchestrator.service.ts`.
  - Updated `server.ts` startup banner to Dial247 India; added `phase7-runtime-glue.test.cjs` & `test_phase7_ws_ticket.py` (12/12 backend + 12/12 Python passing).

- **Phase 8 — Persistence, Polish & CI/CD:**
  - Added `supabase/migrations/20261219_phase8_campaigns_and_ivr.sql` (`dial_campaigns`, `ivr_queue_configs` with tenant RLS) and wired best-effort Supabase upsert sync into `campaign-dialer.service.ts`, `ivr-routing.service.ts`, and `india-billing.service.ts`.
  - Added `.github/workflows/ci.yml` running backend build/tests, client build, Python compile/tests, and Chrome extension manifest validation on push/PR to `main`.
  - Added Zoho OAuth `?code=` callback handler in `App.tsx` and switched `LeadsAnalytics.tsx` KPIs to live `GET /api/v1/cti/metrics`.
  - Generated Chrome extension PNG icons (`icon16.png`, `icon48.png`, `icon128.png`) and added inbound WebSocket screen-pop notifications using short-lived backend WS tickets (`manifest.json` bumped to `1.1.0`).
- **Phase 9 — Real Media & Production Hardening:**
  - Added cloud recording storage service (`recording-storage.service.ts`) supporting Supabase Storage uploads + expiring signed URLs with sanitized local disk fallback, wired into `GET /api/v1/cti/recordings/:callId/audio`.
  - Added printable Indian GST Tax Invoice HTML (`GET /api/v1/india-billing/invoices/:invoiceId/html`, `SAC 998314`, CGST/SGST/IGST split, tenant-isolated) and Razorpay Checkout.js loader in `BillingInrPage.tsx`.
  - Upgraded `WebRtcSoftphone.tsx` so Mute/Hold toggle real browser microphone `MediaStreamTrack.enabled` state.
  - Added `backend/tests/phase9-hardening.test.cjs` (13/13 backend + 12/12 Python tests passing).

## Before First Live Commercial Launch
- Populate real production `.env` secrets (`SUPABASE_*`, `TELNYX_*` or Indian BYOC SIP gateway, `WHATSAPP_*`, `MSG91_AUTH_KEY`, `RAZORPAY_*`, `DIAL247_INTERNAL_SECRET`, `PHI_ENCRYPTION_KEY`, `SIP_ENCRYPTION_KEY`).
- Apply SQL migrations in `supabase/migrations/` in chronological order and create the `dial247-recordings` bucket.
- Add `@telnyx/webrtc` or LiveKit SIP credentials if browser-to-PSTN agent audio conferencing is needed, run live Hinglish call QA, and complete legal review of DPDP/TRAI disclosures.

## Before First Live Commercial Customer
- Supply real production `.env` secrets (`SUPABASE_*`, `TELNYX_*` or Indian BYOC SIP credentials, `WHATSAPP_*`, `RAZORPAY_*`, `DIAL247_INTERNAL_SECRET`, `PHI_ENCRYPTION_KEY`, `SIP_ENCRYPTION_KEY`).
- Apply SQL migrations in `supabase/migrations/` in chronological order.
- Run a live end-to-end Hinglish test call over an Indian mobile network and have legal counsel review DPDP/TRAI disclosures.
