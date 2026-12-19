# Roadmap & status

All 6 build phases are implemented and covered by automated smoke/unit tests.

## Completed Phases
- **Phase 1 — Clean Foundation & Security Lock-Down:** removed 10 dead dental backend services, archived 11 unwired Python scripts into `voice_engine/legacy/`, cleaned `voice_engine/requirements.txt`, enforced fail-closed auth & tenant isolation across `knowledge`, `cti`, and `integrations` routes, encrypted CRM secrets at rest (AES-256-GCM), fixed `X-Staff-Key` / `X-Staff-Api-Key` header handling, hardened `voice_engine` & `pipecat` auth/CORS, added Dockerfiles + `docker-compose.yml` + `Caddyfile`.
- **Phase 2 — Real Live Voice + Post-Call AI Loop:** pure-Python ITU-T G.711 μ-law ↔ PCM codec (`voice_engine/mulaw_codec.py`), dual-mode Telnyx/browser WebSocket serializer in `pipecat_voice_server.py`, SQLite-WAL `LineStore` (`voice_engine/line_store.py`), dual-channel MP3 recording start/webhooks + tenant-scoped playback endpoint (`/api/v1/cti/recordings/:callId/audio`), and real LLM/heuristic post-call summarizer (`call-summarizer.service.ts`).
- **Phase 3 — Production SaaS UI & Onboarding:** self-serve registration (`POST /api/v1/auth/register`), `/me`, `/logout`, `AuthGate.tsx`, `OnboardingWizard.tsx`, `ConversationsInbox.tsx`, `MissedCallsQueue.tsx`, rewritten live 4-channel `MultiLineCallSwitchboard.tsx`, `SettingsAndTeam.tsx`, `SecurityCenter.tsx` (SHA-256 audit chain + CSV export), and `LegalDpdpPage.tsx`.
- **Phase 4 — India Compliance, WhatsApp Templates & INR Billing:** `dnd-suppression.service.ts` (`403 DndSuppressed` + auto-opt-out), Meta WhatsApp template dispatch (`sendTemplateMessage`) + DLT SMS fallback metadata, `dpdp-privacy.service.ts` (`/dpdp/{export,erase,purge}`), and `india-billing.service.ts` (Starter/Growth/Scale INR plans, AI-minute metering, 18% CGST/SGST vs IGST, Razorpay order creation & HMAC-SHA256 verification).
- **Phase 5 — Outbound Scale, BYOC SIP & CRM Ecosystem:** `campaign-dialer.service.ts` (CSV dedupe + DND scrub + concurrency cap + retry scheduler + TRAI window check), `ivr-routing.service.ts` (DTMF menu + round-robin ACD queues), BYOC SIP trunk forwarding in `voice_engine/main.py`, Salesforce & HubSpot connectors, Zoho OAuth URL/code exchange, pre-call CRM contact lookup, Chrome Extension v2 (`MutationObserver` for SPA CRMs + tenant ID config), and `CampaignsAndIvrPage.tsx`.
- **Phase 6 — Human WebRTC Softphone & Operational Readiness:** `WebRtcSoftphone.tsx` (mic check, Mute/Hold, DTMF keypad, Supervisor `Listen / Whisper / Barge`), `/api/v1/cti/supervisor/:callId`, `/api/voice/supervisor/{call_id}`, `/api/v1/cti/metrics`, and automated tests across all phases.

## Before First Live Commercial Customer
- Supply real production `.env` secrets (`SUPABASE_*`, `TELNYX_*` or Indian BYOC SIP credentials, `WHATSAPP_*`, `RAZORPAY_*`, `DIAL247_INTERNAL_SECRET`, `PHI_ENCRYPTION_KEY`, `SIP_ENCRYPTION_KEY`).
- Apply SQL migrations in `supabase/migrations/` in chronological order.
- Run a live end-to-end Hinglish test call over an Indian mobile network and have legal counsel review DPDP/TRAI disclosures.
