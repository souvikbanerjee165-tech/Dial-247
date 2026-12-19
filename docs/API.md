# API reference

## Backend `http://localhost:4000`

Auth for protected routes: staff/admin session or `X-Staff-Key` (`X-Staff-Api-Key` also accepted) via `requireStaffOrDoctorAuth`, scoped to an authorized tenant (`X-Clinic-Id` with `ADMIN_API_KEY` or a tenant-scoped signed session token). Internal service callbacks from `voice_engine` authenticate with `X-Dial247-Internal-Secret` matching `DIAL247_INTERNAL_SECRET`.

### CTI (`/api/v1/cti`)

| Method | Path | Auth | Description |
|---|---|---|---|
| GET | `/status` | none | Product/region info (`region: IN`, `timezone: Asia/Kolkata`, `currency: INR`), plus live `traiWindowOpen` and `istHour`. |
| POST | `/dial` | staff | Start an outbound call. Enforces TRAI 09:00–21:00 IST window unless `isTransactional` or `overrideQuietHours` is set. |
| POST | `/hangup/:callId` | staff | End an active line in `voice_engine`, persist call log, and trigger post-call WhatsApp & CRM sync. |
| POST | `/transfer/:callId` | staff | Warm-transfer an active line to `transferTo`. |
| GET | `/logs` | staff | Persistent call logs for the tenant (stored via `JsonCollection` + Supabase `cti_call_logs`). |
| POST | `/logs` | staff or internal secret | Record/update a call log, upsert CRM lead, send WhatsApp follow-up if enabled, and sync enabled external CRMs. |
| POST | `/whatsapp-followup` | staff or internal secret | Send an immediate WhatsApp follow-up message using `WhatsAppService`. |
| POST | `/recordings/:callId` | staff or internal secret | Attach recording URL or local audio file metadata for a call (tenant-scoped). |
| GET | `/recordings/:callId/audio` | staff | Authenticated, tenant-scoped recording audio stream/redirect (`403 CrossTenantForbidden` across tenants). |
| GET / POST | `/playbooks` | staff | List (auto-seeded with 5 India presets) or upsert AI agent playbooks. |
| GET / PUT | `/compliance` | staff | Get or update TRAI/DLT settings and Indian BYOC SIP carrier config. |

`POST /dial` body:
```json
{
  "toNumber": "98765 43210",
  "fromNumber": "+918045678900",
  "mode": "ai",
  "contactName": "Rohan Sharma",
  "playbookId": "pb_default_1",
  "isTransactional": false
}
```
`mode`: `ai` | `human` | `hybrid`. Numbers are normalized to E.164 (`98765 43210` -> `+919876543210`).

### External CRM Integrations (`/api/v1/integrations`)

| Method | Path | Auth | Description |
|---|---|---|---|
| GET | `/` | staff | List `zoho`, `leadsquared`, `google_sheets`, and `webhook` configurations (secrets masked). |
| PUT | `/:provider` | staff | Enable/disable and save credentials/URLs for a provider. |
| POST | `/:provider/test` | staff | Trigger a test call sync to verify connectivity. |

### Inherited SaaS & Knowledge Routes
`/api/v1/{chat,training,revenue,auth,voice,onboarding,audit,followup,sms,billing,compliance,durable,knowledge,calendar,crm,webhook,whatsapp/webhook}` and `/health`.

## Voice engine `http://localhost:8000`

| Method | Path | Auth | Description |
|---|---|---|---|
| GET | `/health` | none | Status, `telnyx_configured`, active line count. |
| POST | `/api/voice/dial` | internal secret (if set) | Dispatches Telnyx Call Control v2 `POST /v2/calls` (or `sandbox_active` fallback) and broadcasts `call.started`. |
| POST | `/api/voice/hangup/{call_id}` | internal secret (if set) | Hangs up live Telnyx call, broadcasts `call.ended`, and posts completed summary to backend `/api/v1/cti/logs`. |
| POST | `/api/voice/transfer/{call_id}` | internal secret (if set) | Transfers live call to `transfer_to` and broadcasts `call.transferred`. |
| POST | `/api/voice/recording/{call_id}/start` | internal secret (if set) | Starts dual-channel MP3 call recording via Telnyx. |
| POST | `/api/voice/transcript/{call_id}` | internal secret (if set) | Appends PII-masked transcript turn onto the persisted `LineStore` line. |
| GET | `/api/voice/lines` | internal secret (if set) | List active lines from SQLite `LineStore` (supports `tenant_id` filter). |
| POST | `/webhooks/telnyx/texml` | Ed25519 signature | Inbound TeXML; verifies `verify_telnyx_webhook`, broadcasts `call.inbound_screen_pop`, returns XML greeting or `<Connect><Stream>`. |
| POST | `/webhooks/telnyx/call-control` | Ed25519 signature | Telnyx Call Control v2 events; verifies signature, auto-logs `call.hangup` to backend, and broadcasts to CTI clients. |
| WS | `/ws/cti` | none | Event stream: `cti.connected`, `call.started`, `call.inbound_screen_pop`, `call.transferred`, `call.ended`, `telnyx.<event_type>`. |
