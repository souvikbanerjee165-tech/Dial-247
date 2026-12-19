# Dial247

India-first, general-purpose AI Cloud Telephony platform: AI + human **dialer**, inbound **receiver**, live **switchboard**, and **CRM CTI** (call logging, summaries, screen pops). Telephony via Telnyx (plus BYOC SIP planned).

> **Status: early foundation (not production-ready).** See [docs/ROADMAP.md](docs/ROADMAP.md) for what is done vs. missing before onboarding a customer.

## Repository layout

| Folder | Stack | Purpose |
|---|---|---|
| `backend/` | Node.js, TypeScript, Express | SaaS API: multi-tenancy, auth, rate limiting, Stripe billing, AI/RAG, calendar/booking, CRM, SMS, compliance, audit, durable workflows, and the new CTI routes (`/api/v1/cti`). Ported from EnamelSoft with dental modules removed. |
| `voice_engine/` | Python, FastAPI | Telephony/voice layer: dial/hangup API, Telnyx inbound TeXML and Call Control webhooks, CTI WebSocket, Pipecat voice server, dialer/switchboard modules (from Lead Gen Scrapper), India persona + PII guardrails. |
| `client/` | React, Vite, Tailwind | Dial247 workspace UI (currently a single-screen dialer + call log + `MultiLineCallSwitchboard`). |
| `telnyx-reference/` | Python | Original `demo-python-telnyx` examples, kept for reference only. |
| `docs/` | Markdown | Documentation. |

## Quick start (local)

Prereqs: Node 20+, Python 3.11+, a Supabase project (optional for first boot), Telnyx account (optional; sandbox mode works without it).

```powershell
# 1. Backend (port 4000)
cd backend
copy .env.example .env      # fill in secrets, see docs/CONFIGURATION.md
npm.cmd install
npm.cmd run dev:backend

# 2. Voice engine (port 8000)
cd ..\voice_engine
python -m venv .venv ; .\.venv\Scripts\Activate.ps1
pip install -r requirements.txt fastapi uvicorn
uvicorn main:app --reload --port 8000

# 3. Client (port 5173, proxies /api -> :4000)
cd ..\client
npm.cmd install
npm.cmd run dev
```

On Windows PowerShell, use `npm.cmd` / `npx.cmd` if script execution is disabled.

## Documentation

- [Architecture](docs/ARCHITECTURE.md)
- [Configuration & environment variables](docs/CONFIGURATION.md)
- [API reference](docs/API.md)
- [India telephony, compliance & CRM integrations](docs/INDIA_AND_INTEGRATIONS.md)
- [Customer onboarding checklist](docs/ONBOARDING.md)
- [Roadmap & known gaps](docs/ROADMAP.md)
