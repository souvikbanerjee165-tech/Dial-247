# Customer onboarding checklist

Split into **platform prerequisites (you, once)** and **per-customer steps**.

## A. Platform prerequisites (before the first customer)
- [ ] Database: port `supabase/migrations/` from the EnamelSoft project; add tables for call logs, numbers, DLT templates, CRM connections; enable row-level tenant isolation.
- [ ] Persist CTI call logs and voice-engine line state (currently in memory).
- [ ] Wire `voice_engine` dial to the Telnyx Call Control API (`POST /v2/calls`) and bridge audio to the Pipecat server.
- [ ] Verify Telnyx webhook signatures (Ed25519) on `/webhooks/telnyx/*`; authenticate backend -> voice_engine calls.
- [ ] Replace dental tools/prompts in `pipecat_voice_server.py` with generic tools (lead capture, booking, transfer, FAQ/RAG).
- [ ] Rename `clinic*` tenant concepts to `tenant*` and remove dental fields.
- [ ] Restore and adapt the EnamelSoft SaaS pages: sign-up, onboarding, settings, security center, knowledge base, AI training, leads, conversations, missed calls, analytics.
- [ ] At least one CRM connector (Zoho or LeadSquared) with OAuth and call auto-logging.
- [ ] Agent softphone (WebRTC) if human/hybrid calling is sold.
- [ ] India billing: INR, GST invoicing, Razorpay or Stripe India.
- [ ] Legal: Terms, Privacy Policy (DPDP), DPA, call-recording consent language.
- [ ] Deployment: Docker/Compose for backend + voice_engine + Pipecat, HTTPS/WSS reverse proxy (Caddy), object storage for recordings, monitoring/alerts, backups.
- [ ] Decide telephony model: Telnyx numbers (KYC + 12-month term), BYOC SIP, or a local India partner.

## B. Per-customer steps
1. **Commercial**: plan, pricing (INR, GST), contract/DPA.
2. **Tenant creation**: create tenant, admin user, API keys; set timezone `Asia/Kolkata`, language(s).
3. **Telephony**: either provision numbers (submit KYC + local address proof, wait for approval) or add the customer's SIP trunk (BYOC) and test inbound + outbound.
4. **Compliance**: capture DLT entity/header/template IDs if sending SMS; load DND scrub policy; set calling hours; configure consent and recording disclosure.
5. **Agent setup**: business profile, greeting, languages, knowledge base documents/FAQs, call objectives, escalation/transfer numbers, guardrails.
6. **CRM connection**: authorize OAuth (Zoho/LeadSquared/etc.), map fields, send a test call and confirm the log, recording, and summary appear.
7. **Test plan**: inbound call, outbound call, transfer to human, missed call, after-hours, objection/FAQ handling, Hinglish speech.
8. **Go-live**: pilot with limited volume, monitor transcripts and cost per minute, tune prompts, then raise limits.
9. **Ongoing**: weekly call review, usage/billing report, number/DLT renewals.
