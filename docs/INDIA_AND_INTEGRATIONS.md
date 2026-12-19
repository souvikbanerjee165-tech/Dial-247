# India telephony, compliance & CRM integrations

> Summary of research done during planning. Regulations and prices change; verify with Telnyx, TRAI/DoT and your telecom counsel before launch.

## Numbers and carriers
- **Telnyx India numbers** require business KYC and proof of address inside the specific telecom district (Mission Control > Numbers > Requirements). Aadhaar is not the primary route for businesses. Expect a **12-month minimum commitment**. Check live requirements via `GET /requirements`.
- Telnyx voice pricing: Voice API fee about **\$0.002/min** plus a destination-specific SIP rate (check `GET /v2/public/pricing?primitive=sip_trunking` for India).
- Domestic India calling is normally delivered by NSO-backed providers (Exotel, Ozonetel, MyOperator, Plivo India, Airtel/Jio SIP). **Recommended: support BYOC** so customers plug in their own Indian SIP trunk, and use Telnyx mainly for international (US/UK/UAE) traffic.

## Compliance checklist (TRAI / DoT)
- **DLT registration** (entity, sender ID/header, approved templates) for any commercial SMS or voice alerts.
- **DND / NCPR scrubbing** of promotional call lists.
- **Calling window** for promotional calls: 9:00-21:00 IST. Enforce in the dialer.
- **Consent logs** for outbound communication.
- **CLI accuracy**: present only numbers you are authorized to use; no spoofing.
- **Recording and data**: follow the DPDP Act 2023 (consent, retention, deletion). Replace the HIPAA-oriented settings inherited from EnamelSoft with a generic retention policy.
- Notify callers that the call is AI-assisted/recorded.

## Business model notes
- Do not compete on minutes or basic virtual numbers. Sell AI voice agents + CRM automation; bill SaaS + AI usage (INR, GST invoices; Razorpay or Stripe India).
- Strong segments: real estate, clinics, edtech, fintech, auto dealers, and Indian BPOs/agencies calling international markets.

## CRM integrations
Unlike dental PMS systems (Dentrix, Open Dental), these CRMs are cloud SaaS with open OAuth 2.0 + REST APIs, so no paid middleware (like NexHealth) is needed.

| CRM | Integration path | Cost / caveats |
|---|---|---|
| **Zoho CRM** | OAuth 2.0 + REST (Leads/Contacts/Calls/Notes); optional PhoneBridge for in-CRM click-to-call & screen pop | No fee from Zoho for the API. Customer needs a paid CRM edition. |
| **LeadSquared** | REST API + telephony/activity APIs and webhooks | API access depends on the customer's plan. |
| **Salesforce** | OAuth + REST (Lead/Contact/Task). Open CTI for softphone panel | API needs Enterprise+ (or Professional with API add-on). AppExchange listing needs security review/fees. **Open CTI is scheduled to retire Feb 28, 2028.** |
| **HubSpot** | OAuth + Calling Extensions SDK | Public app listing review. |
| Any web CRM | Chrome extension for click-to-call and screen pop | Fallback. |

Planned data written to the CRM per call: direction, numbers, duration, recording URL, transcript, AI summary, sentiment, outcome, next step. **None of these connectors are implemented yet.**
