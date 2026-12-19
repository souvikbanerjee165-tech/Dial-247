"""
Dial247 India AI Cloud Telephony & CTI Voice Engine (FastAPI).
Unifies:
- Telnyx Call Control v2 Outbound, Hangup, Transfer & Recording API
- Telnyx TeXML Inbound Receiver & Call Control Webhook (Ed25519 verified)
- Persistent SQLite-backed active call state (LineStore)
- India (+91) E.164 Normalization, PII Guardrails & Real-Time Transcript Sync
- Real-Time CTI WebSocket for Screen Pops & Backend Post-Call Auto-Logging
"""

import asyncio
import base64
import hashlib
import hmac
import json
import logging
import os
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

from fastapi import FastAPI, Header, HTTPException, Request, Response, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

from business_guardrails import business_guard
from india_caller_persona import IndiaCallerPersona
from line_store import LineStore
from security import verify_telnyx_webhook
from voice_dialer import clean_phone_e164, get_telnyx_api_key, get_telnyx_connection_id, get_telnyx_from_phone

logger = logging.getLogger("dial247.voice_engine")
logging.basicConfig(level=logging.INFO)

BACKEND_URL = os.getenv("BACKEND_URL", "http://127.0.0.1:4000").rstrip("/")
INTERNAL_SECRET = os.getenv("DIAL247_INTERNAL_SECRET", "").strip()
IS_PRODUCTION = os.getenv("NODE_ENV", "").strip().lower() == "production" or os.getenv("APP_ENV", "").strip().lower() == "production"
STRICT_INTERNAL_AUTH = IS_PRODUCTION or os.getenv("STRICT_INTERNAL_AUTH", "false").lower() in ("1", "true", "yes")
ALLOWED_ORIGINS = [
    o.strip()
    for o in os.getenv(
        "ALLOWED_ORIGINS",
        "http://localhost:5173,http://127.0.0.1:5173,http://localhost:4000,http://127.0.0.1:4000",
    ).split(",")
    if o.strip()
]

app = FastAPI(
    title="Dial247 Voice & CTI Engine (India)",
    version="1.2.0",
    description="General-purpose India-first AI Dialer, Inbound Receiver, Switchboard & CTI Engine powered by Telnyx.",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS or ["http://localhost:5173"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


class DialRequest(BaseModel):
    call_id: Optional[str] = None
    tenant_id: str = "default"
    to_number: str
    from_number: Optional[str] = None
    mode: str = "ai"  # ai | human | hybrid
    contact_name: str = "Customer"
    playbook_id: Optional[str] = None
    objective: Optional[str] = None
    system_prompt: Optional[str] = None
    transfer_number: Optional[str] = None
    enable_recording: bool = True
    byoc_carrier: Optional[str] = None
    byoc_sip_uri: Optional[str] = None


class TransferRequest(BaseModel):
    transfer_to: str


class SupervisorRequest(BaseModel):
    mode: str = "listen"  # listen | whisper | barge


class TranscriptAppendRequest(BaseModel):
    role: str = "caller"
    text: str


line_store = LineStore()
cti_clients: List[WebSocket] = []


def _verify_internal_secret(header_val: Optional[str]) -> None:
    if not INTERNAL_SECRET:
        if STRICT_INTERNAL_AUTH:
            raise HTTPException(status_code=503, detail="DIAL247_INTERNAL_SECRET must be configured in production.")
        return
    if not header_val or not hmac.compare_digest(header_val.strip(), INTERNAL_SECRET):
        raise HTTPException(status_code=401, detail="Invalid internal service secret.")


def verify_ws_ticket(ticket: str, tenant_id: Optional[str] = None, now_ts: Optional[int] = None) -> tuple[bool, Optional[str]]:
    """
    Verifies a short-lived HMAC-SHA256 browser ticket issued by backend POST /api/v1/cti/ws-ticket.
    Returns (is_valid, ticket_tenant_id).
    """
    if not ticket or "." not in ticket:
        return False, None
    payload_b64, sig = ticket.split(".", 1)
    if INTERNAL_SECRET:
        expected = hmac.new(INTERNAL_SECRET.encode("utf-8"), payload_b64.encode("utf-8"), hashlib.sha256).hexdigest()
        if not hmac.compare_digest(sig.strip(), expected):
            return False, None
    elif STRICT_INTERNAL_AUTH:
        return False, None

    try:
        padded = payload_b64 + "=" * (-len(payload_b64) % 4)
        data = json.loads(base64.urlsafe_b64decode(padded.encode("ascii")).decode("utf-8"))
        exp = int(data.get("e", 0))
        tk_tenant = str(data.get("t", "")).strip()
        current = int(now_ts if now_ts is not None else time.time())
        if not tk_tenant or exp < current:
            return False, None
        if tenant_id and tk_tenant != tenant_id:
            return False, None
        return True, tk_tenant
    except Exception:
        return False, None


def _http_json_sync(url: str, method: str = "POST", payload: Optional[Dict[str, Any]] = None, headers: Optional[Dict[str, str]] = None) -> Dict[str, Any]:
    body_bytes = json.dumps(payload or {}).encode("utf-8") if payload is not None else None
    req = urllib.request.Request(url, data=body_bytes, method=method, headers=headers or {})
    try:
        with urllib.request.urlopen(req, timeout=8) as resp:
            raw = resp.read().decode("utf-8")
            return {"ok": True, "status": resp.status, "data": json.loads(raw) if raw else {}}
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8", errors="ignore")
        return {"ok": False, "status": err.code, "error": raw[:300]}
    except Exception as exc:
        return {"ok": False, "status": 0, "error": str(exc)}


async def _telnyx_api_call(path: str, payload: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    api_key = get_telnyx_api_key()
    if not api_key:
        return {"ok": False, "sandbox": True, "error": "TELNYX_API_KEY not configured"}
    headers = {
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
    }
    url = f"https://api.telnyx.com/v2{path}"
    return await asyncio.to_thread(_http_json_sync, url, "POST", payload or {}, headers)


async def _notify_backend_call_completed(line: Dict[str, Any], trigger_whatsapp: bool = True) -> None:
    headers = {"Content-Type": "application/json"}
    if INTERNAL_SECRET:
        headers["X-Dial247-Internal-Secret"] = INTERNAL_SECRET

    transcript_text = str(line.get("transcript") or "").strip()
    payload = {
        "id": line.get("call_id"),
        "tenantId": line.get("tenant_id", "default"),
        "direction": line.get("direction", "outbound"),
        "fromNumber": line.get("from_number", ""),
        "toNumber": line.get("to_number", ""),
        "contactName": line.get("contact_name", "Customer"),
        "agentMode": line.get("mode", "ai"),
        "playbookId": line.get("playbook_id"),
        "status": "completed",
        "durationSec": line.get("duration_sec", 0),
        "transcript": transcript_text or None,
        "summary": line.get("summary") or None,
        "recordingUrl": line.get("recording_url") or None,
        "triggerWhatsapp": trigger_whatsapp,
    }
    await asyncio.to_thread(_http_json_sync, f"{BACKEND_URL}/api/v1/cti/logs", "POST", payload, headers)


async def _notify_backend_recording(call_id: str, tenant_id: str, recording_url: str) -> None:
    headers = {"Content-Type": "application/json"}
    if INTERNAL_SECRET:
        headers["X-Dial247-Internal-Secret"] = INTERNAL_SECRET

    payload = {"tenantId": tenant_id, "recordingUrl": recording_url}
    await asyncio.to_thread(
        _http_json_sync,
        f"{BACKEND_URL}/api/v1/cti/recordings/{call_id}",
        "POST",
        payload,
        headers,
    )


async def broadcast_cti_event(event: Dict[str, Any]) -> None:
    dead: List[WebSocket] = []
    payload = json.dumps(event)
    for ws in cti_clients:
        try:
            await ws.send_text(payload)
        except Exception:
            dead.append(ws)
    for ws in dead:
        if ws in cti_clients:
            cti_clients.remove(ws)


@app.get("/health")
async def health() -> Dict[str, Any]:
    return {
        "status": "ok",
        "service": "dial247-voice-engine",
        "region": "IN",
        "timezone": "Asia/Kolkata",
        "telnyx_configured": bool(get_telnyx_api_key() and get_telnyx_connection_id()),
        "active_lines": line_store.count(),
        "state_backend": "sqlite-wal",
    }


@app.post("/api/voice/dial")
async def initiate_dial(
    req: DialRequest,
    x_dial247_internal_secret: Optional[str] = Header(default=None),
) -> Dict[str, Any]:
    _verify_internal_secret(x_dial247_internal_secret)

    to_e164 = clean_phone_e164(req.to_number)
    if not to_e164 or len(to_e164) < 10:
        raise HTTPException(status_code=400, detail="Invalid Indian or E.164 phone number.")

    from_e164 = clean_phone_e164(req.from_number) or get_telnyx_from_phone() or "+918000000000"
    call_id = req.call_id or f"d247_{int(datetime.now(timezone.utc).timestamp() * 1000)}"
    prompt = req.system_prompt or IndiaCallerPersona.get_system_prompt(
        objective=req.objective or "assist with customer inquiries, qualify leads, and schedule callbacks"
    )

    api_key = get_telnyx_api_key()
    conn_id = get_telnyx_connection_id()
    call_control_id: Optional[str] = None
    call_status = "sandbox_active"

    if api_key and conn_id:
        is_byoc = bool(req.byoc_carrier and req.byoc_carrier != "telnyx" and req.byoc_sip_uri)
        telnyx_to = to_e164
        if is_byoc and req.byoc_sip_uri:
            host = req.byoc_sip_uri.replace("sip:", "").split("@")[-1].strip()
            if host:
                telnyx_to = f"sip:{to_e164}@{host}"

        telnyx_payload: Dict[str, Any] = {
            "connection_id": conn_id,
            "to": telnyx_to,
            "from": from_e164,
            "client_state": call_id,
        }
        stream_url = os.getenv("TELNYX_MEDIA_WS_URL", "").strip()
        if stream_url:
            sep = "&" if "?" in stream_url else "?"
            token_qs = f"&token={INTERNAL_SECRET}" if INTERNAL_SECRET else ""
            telnyx_payload["stream_url"] = (
                f"{stream_url}{sep}call_id={call_id}&tenant_id={req.tenant_id}"
                f"&phone={to_e164}{token_qs}"
            )
            telnyx_payload["stream_track"] = "both_tracks"

        telnyx_res = await _telnyx_api_call("/calls", telnyx_payload)
        if telnyx_res.get("ok"):
            call_control_id = telnyx_res.get("data", {}).get("data", {}).get("call_control_id")
            call_status = "ringing"
            if req.enable_recording and call_control_id:
                asyncio.create_task(
                    _telnyx_api_call(
                        f"/calls/{call_control_id}/actions/record_start",
                        {"format": "mp3", "channels": "dual"},
                    )
                )
        else:
            logger.warning(f"Telnyx Call Control dispatch fallback to sandbox: {telnyx_res.get('error')}")
            call_status = "telnyx_error_sandbox"

    line_state = {
        "call_id": call_id,
        "call_control_id": call_control_id,
        "tenant_id": req.tenant_id,
        "direction": "outbound",
        "to_number": to_e164,
        "from_number": from_e164,
        "contact_name": req.contact_name,
        "playbook_id": req.playbook_id,
        "mode": req.mode,
        "status": call_status,
        "started_at": datetime.now(timezone.utc).isoformat(),
        "transfer_number": req.transfer_number,
        "recording_enabled": req.enable_recording,
        "recording_url": None,
        "transcript": "",
        "prompt_preview": business_guard.mask_sensitive(prompt[:160]),
    }
    line_store.upsert_line(line_state)
    await broadcast_cti_event({"type": "call.started", "data": line_state})

    return {"success": True, "status": call_status, "line": line_state}


@app.post("/api/voice/hangup/{call_id}")
async def hangup_call(
    call_id: str,
    x_dial247_internal_secret: Optional[str] = Header(default=None),
) -> Dict[str, Any]:
    _verify_internal_secret(x_dial247_internal_secret)

    line = line_store.pop_line(call_id)
    if not line:
        raise HTTPException(status_code=404, detail="Active call line not found.")

    ccid = line.get("call_control_id")
    if ccid and get_telnyx_api_key():
        await _telnyx_api_call(f"/calls/{ccid}/actions/hangup", {})

    started_dt = datetime.fromisoformat(line["started_at"])
    ended_dt = datetime.now(timezone.utc)
    line["duration_sec"] = max(1, int((ended_dt - started_dt).total_seconds()))
    line["status"] = "completed"
    line["ended_at"] = ended_dt.isoformat()

    await broadcast_cti_event({"type": "call.ended", "data": line})
    asyncio.create_task(_notify_backend_call_completed(line, trigger_whatsapp=True))
    return {"success": True, "line": line}


@app.post("/api/voice/transfer/{call_id}")
async def transfer_call(
    call_id: str,
    req: TransferRequest,
    x_dial247_internal_secret: Optional[str] = Header(default=None),
) -> Dict[str, Any]:
    _verify_internal_secret(x_dial247_internal_secret)

    line = line_store.get_line(call_id)
    if not line:
        raise HTTPException(status_code=404, detail="Active call line not found.")

    target_e164 = clean_phone_e164(req.transfer_to)
    if not target_e164:
        raise HTTPException(status_code=400, detail="Invalid transfer_to number.")

    ccid = line.get("call_control_id")
    if ccid and get_telnyx_api_key():
        await _telnyx_api_call(f"/calls/{ccid}/actions/transfer", {"to": target_e164})

    line["status"] = "transferred"
    line["transferred_to"] = target_e164
    line["updated_at"] = datetime.now(timezone.utc).isoformat()
    line_store.upsert_line(line)
    await broadcast_cti_event({"type": "call.transferred", "data": line})
    return {"success": True, "line": line}


@app.post("/api/voice/supervisor/{call_id}")
async def set_supervisor_mode(
    call_id: str,
    req: SupervisorRequest,
    x_dial247_internal_secret: Optional[str] = Header(default=None),
) -> Dict[str, Any]:
    _verify_internal_secret(x_dial247_internal_secret)
    if req.mode not in ("listen", "whisper", "barge"):
        raise HTTPException(status_code=400, detail="mode must be listen, whisper, or barge.")
    line = line_store.get_line(call_id)
    if not line:
        raise HTTPException(status_code=404, detail="Active call line not found.")
    line["supervisor_mode"] = req.mode
    line["updated_at"] = datetime.now(timezone.utc).isoformat()
    line_store.upsert_line(line)
    await broadcast_cti_event({"type": "supervisor.mode_changed", "data": line})
    return {"success": True, "mode": req.mode, "line": line}


@app.post("/api/voice/recording/{call_id}/start")
async def start_recording(
    call_id: str,
    x_dial247_internal_secret: Optional[str] = Header(default=None),
) -> Dict[str, Any]:
    _verify_internal_secret(x_dial247_internal_secret)

    line = line_store.get_line(call_id)
    if not line:
        raise HTTPException(status_code=404, detail="Active call line not found.")
    ccid = line.get("call_control_id")
    if ccid and get_telnyx_api_key():
        res = await _telnyx_api_call(
            f"/calls/{ccid}/actions/record_start",
            {"format": "mp3", "channels": "dual"},
        )
        return {"success": bool(res.get("ok")), "detail": res}
    return {"success": True, "sandbox": True, "message": "Recording flagged in sandbox mode."}


@app.post("/api/voice/transcript/{call_id}")
async def append_transcript(
    call_id: str,
    req: TranscriptAppendRequest,
    x_dial247_internal_secret: Optional[str] = Header(default=None),
) -> Dict[str, Any]:
    _verify_internal_secret(x_dial247_internal_secret)

    line = line_store.get_line(call_id)
    if not line:
        raise HTTPException(status_code=404, detail="Active call line not found.")
    safe_text = business_guard.mask_sensitive(req.text.strip())
    if safe_text:
        role_label = "Caller" if req.role.lower() in ("caller", "user") else "AI"
        existing = str(line.get("transcript") or "")
        line["transcript"] = f"{existing}\n{role_label}: {safe_text}".strip()
        line["updated_at"] = datetime.now(timezone.utc).isoformat()
        line_store.upsert_line(line)
    return {"success": True, "call_id": call_id}


@app.get("/api/voice/lines")
async def list_active_lines(
    x_dial247_internal_secret: Optional[str] = Header(default=None),
    tenant_id: Optional[str] = None,
) -> Dict[str, Any]:
    _verify_internal_secret(x_dial247_internal_secret)
    lines = line_store.list_lines(tenant_id=tenant_id)
    return {"success": True, "count": len(lines), "lines": lines}


@app.post("/webhooks/telnyx/texml")
async def telnyx_inbound_texml(request: Request) -> Response:
    """Telnyx TeXML Inbound Receiver (Ed25519 verified)."""
    raw_body = await request.body()
    ok, reason = verify_telnyx_webhook(request.headers, raw_body)
    if not ok:
        raise HTTPException(status_code=401, detail=reason)

    form_or_json: Dict[str, Any] = {}
    try:
        form_or_json = dict(await request.form())
    except Exception:
        try:
            form_or_json = json.loads(raw_body.decode("utf-8")) if raw_body else {}
        except Exception:
            form_or_json = {}

    caller = clean_phone_e164(str(form_or_json.get("From", ""))) or "Unknown"
    called = clean_phone_e164(str(form_or_json.get("To", ""))) or "Dial247"
    call_sid = str(form_or_json.get("CallSid") or f"in_{int(datetime.now(timezone.utc).timestamp())}")
    tenant_id = str(form_or_json.get("tenant_id") or os.getenv("DEFAULT_TENANT_ID", "dial247-default"))

    line_state = {
        "call_id": call_sid,
        "call_control_id": str(form_or_json.get("CallControlId") or call_sid),
        "tenant_id": tenant_id,
        "direction": "inbound",
        "from_number": caller,
        "to_number": called,
        "contact_name": "Inbound Caller",
        "mode": "ai",
        "status": "in_progress",
        "transcript": "",
        "recording_url": None,
        "started_at": datetime.now(timezone.utc).isoformat(),
    }
    line_store.upsert_line(line_state)
    await broadcast_cti_event({"type": "call.inbound_screen_pop", "data": line_state})

    ws_url = os.getenv("TELNYX_MEDIA_WS_URL", "").strip()
    ivr_greeting = "Namaste! Welcome to Dial247. Press 1 for Sales, Press 2 for Support, or stay on the line for our AI assistant."
    try:
        hdrs = {"X-Dial247-Internal-Secret": INTERNAL_SECRET} if INTERNAL_SECRET else {}
        ivr_res = await asyncio.to_thread(
            _http_json_sync,
            f"{BACKEND_URL}/api/v1/cti/ivr/internal?tenant_id={tenant_id}",
            "GET",
            None,
            hdrs,
        )
        if ivr_res.get("ok") and ivr_res.get("data", {}).get("ivr", {}).get("greeting"):
            ivr_greeting = str(ivr_res["data"]["ivr"]["greeting"]).replace("&", "and").replace("<", "").replace(">", "")
    except Exception:
        pass

    if ws_url:
        sep = "&" if "?" in ws_url else "?"
        token_qs = f"&amp;token={INTERNAL_SECRET}" if INTERNAL_SECRET else ""
        full_ws = f"{ws_url}{sep}call_id={call_sid}&amp;tenant_id={tenant_id}&amp;phone={caller}{token_qs}"
        texml = (
            '<?xml version="1.0" encoding="UTF-8"?>'
            "<Response>"
            f'<Gather numDigits="1" timeout="5" action="/webhooks/telnyx/ivr-select?tenant_id={tenant_id}">'
            f"<Say>{ivr_greeting}</Say>"
            "</Gather>"
            f'<Connect><Stream url="{full_ws}" bidirectionalMode="rtp" /></Connect>'
            "</Response>"
        )
    else:
        texml = (
            '<?xml version="1.0" encoding="UTF-8"?>'
            "<Response>"
            f'<Gather numDigits="1" timeout="5" action="/webhooks/telnyx/ivr-select?tenant_id={tenant_id}">'
            f"<Say>{ivr_greeting}</Say>"
            "</Gather>"
            "<Say>Please stay on the line for an assistant.</Say>"
            '<Pause length="2" />'
            "</Response>"
        )
    return Response(content=texml, media_type="application/xml")


@app.post("/webhooks/telnyx/ivr-select")
async def telnyx_ivr_select(request: Request) -> Response:
    """Handles DTMF keypress from TeXML <Gather> and routes to ACD agent or AI stream."""
    raw_body = await request.body()
    ok, reason = verify_telnyx_webhook(request.headers, raw_body)
    if not ok:
        raise HTTPException(status_code=401, detail=reason)

    form_or_json: Dict[str, Any] = {}
    try:
        form_or_json = dict(await request.form())
    except Exception:
        try:
            form_or_json = json.loads(raw_body.decode("utf-8")) if raw_body else {}
        except Exception:
            form_or_json = {}

    digit = str(form_or_json.get("Digits") or form_or_json.get("digit") or "0").strip()
    tenant_id = str(request.query_params.get("tenant_id") or os.getenv("DEFAULT_TENANT_ID", "dial247-default"))

    hdrs = {"Content-Type": "application/json"}
    if INTERNAL_SECRET:
        hdrs["X-Dial247-Internal-Secret"] = INTERNAL_SECRET
    resolved = await asyncio.to_thread(
        _http_json_sync,
        f"{BACKEND_URL}/api/v1/cti/ivr/resolve",
        "POST",
        {"tenantId": tenant_id, "digit": digit},
        hdrs,
    )
    agent = resolved.get("data", {}).get("assignedAgent") if resolved.get("ok") else None
    if agent and agent.get("phone"):
        target = clean_phone_e164(str(agent["phone"]))
        texml = (
            '<?xml version="1.0" encoding="UTF-8"?>'
            "<Response>"
            f"<Say>Connecting you to {agent.get('name', 'an advisor')}.</Say>"
            f"<Dial>{target}</Dial>"
            "</Response>"
        )
        return Response(content=texml, media_type="application/xml")

    ws_url = os.getenv("TELNYX_MEDIA_WS_URL", "").strip()
    if ws_url:
        sep = "&" if "?" in ws_url else "?"
        token_qs = f"&amp;token={INTERNAL_SECRET}" if INTERNAL_SECRET else ""
        texml = (
            '<?xml version="1.0" encoding="UTF-8"?>'
            "<Response>"
            "<Say>Connecting you to our AI assistant now.</Say>"
            f'<Connect><Stream url="{ws_url}{sep}tenant_id={tenant_id}{token_qs}" bidirectionalMode="rtp" /></Connect>'
            "</Response>"
        )
        return Response(content=texml, media_type="application/xml")

    return Response(
        content='<?xml version="1.0" encoding="UTF-8"?><Response><Say>Thank you for calling Dial247.</Say></Response>',
        media_type="application/xml",
    )


@app.post("/webhooks/telnyx/call-control")
async def telnyx_call_control_webhook(request: Request) -> Dict[str, Any]:
    """Handles Telnyx Call Control v2 events (Ed25519 verified), recordings & post-call auto-logging."""
    raw_body = await request.body()
    ok, reason = verify_telnyx_webhook(request.headers, raw_body)
    if not ok:
        raise HTTPException(status_code=401, detail=reason)

    payload = json.loads(raw_body.decode("utf-8")) if raw_body else {}
    event_data = payload.get("data", {})
    event_type = event_data.get("event_type", "unknown")
    ev_payload = event_data.get("payload", {})
    call_control_id = ev_payload.get("call_control_id", "")

    if event_type == "call.recording.saved":
        rec_urls = ev_payload.get("recording_urls") or {}
        recording_url = rec_urls.get("mp3") or rec_urls.get("wav") or ev_payload.get("public_recording_urls", {}).get("mp3")
        matched = line_store.find_by_control_id(call_control_id)
        if recording_url and matched:
            matched["recording_url"] = recording_url
            matched["updated_at"] = datetime.now(timezone.utc).isoformat()
            line_store.upsert_line(matched)
            asyncio.create_task(
                _notify_backend_recording(matched["call_id"], matched.get("tenant_id", "default"), recording_url)
            )
        elif recording_url and ev_payload.get("client_state"):
            asyncio.create_task(
                _notify_backend_recording(str(ev_payload["client_state"]), os.getenv("DEFAULT_TENANT_ID", "dial247-default"), recording_url)
            )

    if event_type == "call.hangup":
        matched = line_store.find_by_control_id(call_control_id)
        if matched:
            line = line_store.pop_line(matched["call_id"]) or matched
            started_dt = datetime.fromisoformat(line["started_at"])
            ended_dt = datetime.now(timezone.utc)
            line["duration_sec"] = max(1, int((ended_dt - started_dt).total_seconds()))
            line["status"] = "completed"
            line["ended_at"] = ended_dt.isoformat()
            asyncio.create_task(_notify_backend_call_completed(line, trigger_whatsapp=True))

    await broadcast_cti_event({
        "type": f"telnyx.{event_type}",
        "call_control_id": call_control_id,
        "payload": ev_payload,
    })
    return {"received": True, "event_type": event_type}


@app.websocket("/ws/cti")
async def cti_websocket(websocket: WebSocket) -> None:
    ticket = (websocket.query_params.get("ticket") or "").strip()
    token = (
        websocket.query_params.get("token")
        or websocket.headers.get("x-dial247-internal-secret")
        or ""
    ).strip()
    requested_tenant = websocket.query_params.get("tenant_id") or None
    authed_tenant = requested_tenant

    if ticket:
        ok, tk_tenant = verify_ws_ticket(ticket, tenant_id=requested_tenant)
        if not ok:
            await websocket.close(code=1008, reason="Invalid or expired WS ticket")
            return
        authed_tenant = tk_tenant
    elif INTERNAL_SECRET:
        if not token or not hmac.compare_digest(token, INTERNAL_SECRET):
            await websocket.close(code=1008, reason="Unauthorized")
            return
    elif STRICT_INTERNAL_AUTH:
        await websocket.close(code=1011, reason="Internal secret not configured")
        return

    tenant_filter = authed_tenant
    await websocket.accept()
    cti_clients.append(websocket)
    try:
        await websocket.send_text(json.dumps({
            "type": "cti.connected",
            "active_lines": line_store.list_lines(tenant_id=tenant_filter),
        }))
        while True:
            await websocket.receive_text()
    except WebSocketDisconnect:
        if websocket in cti_clients:
            cti_clients.remove(websocket)
