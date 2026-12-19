# Configuration

Backend config lives in `backend/.env` (template: `backend/.env.example`, inherited from EnamelSoft). Never commit real secrets.

## Backend (port 4000)

| Variable | Notes |
|---|---|
| `PORT`, `NODE_ENV`, `ALLOWED_ORIGINS` | Server and CORS. |
| `ADMIN_API_KEY`, `STAFF_API_KEY` | Auth secrets. Generate: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` |
| `PATIENT_JWT_SECRET` | Legacy name; patient auth was removed. Still read by config, rename/remove in cleanup. |
| `SIP_ENCRYPTION_KEY`, `SIP_ENCRYPTION_KEY_ID`, `SIP_ENCRYPTION_PREVIOUS_KEYS` | Encrypts SIP trunk credentials at rest. Required in production; must differ from other secrets. |
| `PHI_ENCRYPTION_KEY`, `PHI_ENCRYPTION_KEY_ID`, `PHI_ENCRYPTION_PREVIOUS_KEYS` | At-rest encryption of stored session/profile data (name is a dental legacy). Required in production. |
| `DEEPSEEK_API_KEY`, `GROQ_API_KEY`, `CEREBRAS_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, `OPENAI_API_KEY`, `LLM_PROVIDER` | LLM provider chain with fallback. |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | Database and pgvector. |
| `WHATSAPP_*` | WhatsApp Cloud API (optional channel). |
| `TELNYX_API_KEY`, `TELNYX_PUBLIC_KEY`, `TELNYX_PREVIOUS_PUBLIC_KEYS`, `TELNYX_WEBHOOK_TOLERANCE_SECONDS` | Telnyx auth and Ed25519 webhook verification. |
| `HIPAA_STRICT_MODE`, `OPENAI_BAA_ENABLED`, `AUDIO_RETENTION_TTL_SECONDS` | Dental/HIPAA legacy. Review: set a generic data-retention policy for India (DPDP Act) instead. |
| `VOICE_ENGINE_URL` | Where backend reaches `voice_engine` (default `http://127.0.0.1:8000`). |
| `TELNYX_FROM_PHONE` | Default caller ID for outbound calls. |

## Voice engine (port 8000)

Read via `python-dotenv` (`voice_engine/.env`) and optionally the `SettingsManager`:

| Variable | Notes |
|---|---|
| `TELNYX_API_KEY`, `TELNYX_CONNECTION_ID`, `TELNYX_FROM_PHONE` | Telnyx Call Control. Without a key the engine runs in sandbox mode (`sandbox_active`). |
| `TELNYX_MEDIA_WS_URL` | `wss://` URL of the Pipecat/media WebSocket for inbound AI calls. |
| `GOOGLE_API_KEY` / `GEMINI_API_KEY` | Gemini Live / TTS. |
| `TWILIO_*` | Optional alternate carrier. |

## Client (port 5173)

`VITE_API_URL` (optional) overrides the API base. In dev, Vite proxies `/api` to `http://localhost:4000`.

## Telnyx portal setup
1. Create a Call Control / TeXML application; set webhook URLs to `https://<public-host>/webhooks/telnyx/call-control` and `/webhooks/telnyx/texml` (voice_engine must be reachable; use a tunnel for local dev).
2. Copy the account **public key** into `TELNYX_PUBLIC_KEY`.
3. Create an outbound voice profile and assign numbers to the application.
4. For India numbers see [INDIA_AND_INTEGRATIONS.md](INDIA_AND_INTEGRATIONS.md).
