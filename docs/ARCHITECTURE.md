# Architecture

```mermaid
flowchart LR
  Caller((Caller / Lead)) <--> PSTN[PSTN / Telnyx / BYOC SIP]
  PSTN -->|TeXML + Call Control webhooks| VE[voice_engine FastAPI :8000]
  VE <-->|Media stream| PIPE[Pipecat voice server<br/>STT - LLM - TTS]
  VE -->|/ws/cti events| UI[React client :5173]
  UI -->|/api/v1/*| BE[backend Express :4000]
  BE -->|POST /api/voice/dial| VE
  BE <--> DB[(Supabase / Postgres)]
  BE <--> STRIPE[Stripe]
  BE -.planned.-> CRM[Zoho / LeadSquared / Salesforce / HubSpot]
```

## Components

### backend (`backend/src`)
- `app.ts` – middleware stack (helmet, CORS, compression, raw-body capture for signature checks, tenant resolution, global rate limiter) and route mounting.
- `middleware/` – auth (staff/admin sessions, webhook replay prevention), tenant context (`AsyncLocalStorage`), security (rate limits, WhatsApp signature validation).
- `services/` – ai, rag, billing, booking, calendar, crm, compliance, audit, durable workflows, queue, idempotency, security (Telnyx webhook verification, encryption helpers), voice (Telnyx, SIP trunk, Gemini Live), messaging, whatsapp, etc.
- `routes/cti.routes.ts` – new Dial247 CTI API (dial, logs, status).
- Removed from the EnamelSoft source: clinical, patient, PMS bridge, clinic-profile admin routes, briefing, reputation, financial/operations workflow routes.

> Note: the tenant model is still named `clinicId` / `clinic-profile.service.ts` internally. It works as the tenant ID but should be renamed (`tenantId`, `TenantProfile`) and stripped of dental fields (providers, operatories, DDS credentials, fee schedules).

### voice_engine
- `main.py` – FastAPI app: `/health`, `/api/voice/dial`, `/api/voice/hangup/{id}`, `/api/voice/lines`, `/webhooks/telnyx/texml`, `/webhooks/telnyx/call-control`, `/ws/cti`.
- `voice_dialer.py` – Telnyx/Twilio helpers, E.164 normalization (defaults to `+91`).
- `india_caller_persona.py`, `business_guardrails.py` – general-purpose prompt builder and masking of card / Aadhaar / PAN numbers.
- `pipecat_voice_server.py` – real-time voice agent (Gemini Live via Pipecat). Still contains dental tools/prompts (booking, fee lookup, post-op) that must be replaced with generic tools.
- Copied but not yet wired in: `live_dialer_engine.py`, `multiline_switchboard.py`, `carrier_reputation_manager.py`, `sms_dispatcher.py`, `live_intercept.py`, `voicemail_sting.py`, `sales_coach.py`, `bant_meddic_scorer.py`, `crm.py`, `tenant_manager.py`, `auth_manager.py`. Several still reference dental concepts.

### client
Single-page workspace (`App.tsx`): dialer form (AI / Human / Hybrid), call log with summaries, status badges, and `MultiLineCallSwitchboard.tsx`.

## Call flows

**Outbound:** UI -> `POST /api/v1/cti/dial` (staff auth) -> E.164 normalize -> `POST voice_engine /api/voice/dial` -> call line registered, `call.started` broadcast on `/ws/cti`.

**Inbound:** Telnyx -> `POST /webhooks/telnyx/texml` -> line registered, `call.inbound_screen_pop` broadcast -> TeXML greets caller or streams to `TELNYX_MEDIA_WS_URL`.

## Current limitations (be aware)
- `voice_engine` dial does **not yet place a real Telnyx call**; it registers state and broadcasts events.
- `voice_engine` webhooks do **not yet verify Telnyx signatures** (the backend has `telnyx-webhook.service.ts` to port).
- Call logs and active lines are **in memory**; they are lost on restart and not tenant-isolated in the voice engine.
- `voice_engine` CORS is `*` and its endpoints are unauthenticated; the backend must be the only public entry, or add service-to-service auth.
