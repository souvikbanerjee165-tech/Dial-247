"""
Dial247 Ultra-Low Latency Voice Agent powered by Pipecat & Google Gemini Live.

Features:
- Sub-500ms conversational turn latency in English, Hinglish, and Hindi
- Live audio streaming (16kHz PCM in -> 24kHz PCM out)
- Native interruption / barge-in handling
- Dual-engine fallback: Vertex AI Service Account -> Gemini Live Direct API
- General-purpose India business tools: Knowledge Base RAG, lead capture,
  IST callback booking, instant WhatsApp follow-up, and warm human transfer
"""

import asyncio
import base64
import copy
import hmac
import json
import logging
import os
import re
import time
import urllib.request
from datetime import datetime
from typing import Any, Dict, Optional

from dotenv import load_dotenv
from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from loguru import logger
import uvicorn

_SENSITIVE_QUERY_LOG_RE = re.compile(
    r"([?&])(ticket|token|access_token|auth|authorization|key|apikey|api_key|secret|password|sig|signature)=([^&#\s\"']+)",
    re.IGNORECASE,
)


def sanitize_url_for_logs(value: str) -> str:
    return _SENSITIVE_QUERY_LOG_RE.sub(r"\1\2=[REDACTED]", value)


class SensitiveQueryLogFilter(logging.Filter):
    """Redacts one-time WS tickets and sensitive query parameters from uvicorn/stdlib logs."""

    def filter(self, record: logging.LogRecord) -> bool:
        if isinstance(record.msg, str):
            record.msg = sanitize_url_for_logs(record.msg)
        if record.args:
            if isinstance(record.args, tuple):
                record.args = tuple(
                    sanitize_url_for_logs(arg) if isinstance(arg, str) else arg
                    for arg in record.args
                )
            elif isinstance(record.args, dict):
                record.args = {
                    k: (sanitize_url_for_logs(v) if isinstance(v, str) else v)
                    for k, v in record.args.items()
                }
        return True


def install_sensitive_query_log_filter() -> None:
    log_filter = SensitiveQueryLogFilter()
    for logger_name in ("uvicorn", "uvicorn.access", "uvicorn.error"):
        target_logger = logging.getLogger(logger_name)
        if not any(isinstance(f, SensitiveQueryLogFilter) for f in target_logger.filters):
            target_logger.addFilter(log_filter)
        for handler in target_logger.handlers:
            if not any(isinstance(f, SensitiveQueryLogFilter) for f in handler.filters):
                handler.addFilter(log_filter)


def build_sanitized_uvicorn_log_config() -> Dict[str, Any]:
    log_config = copy.deepcopy(uvicorn.config.LOGGING_CONFIG)
    filters = log_config.setdefault("filters", {})
    filters["sensitive_query"] = {
        "()": "pipecat_voice_server.SensitiveQueryLogFilter",
    }
    for handler_cfg in log_config.get("handlers", {}).values():
        existing = list(handler_cfg.get("filters", []))
        if "sensitive_query" not in existing:
            existing.append("sensitive_query")
        handler_cfg["filters"] = existing
    return log_config


install_sensitive_query_log_filter()

try:
    from business_guardrails import business_guard
except ImportError:
    business_guard = None

try:
    from india_caller_persona import IndiaCallerPersona
except ImportError:
    IndiaCallerPersona = None

try:
    from langfuse_telemetry import langfuse_tracer
except ImportError:
    langfuse_tracer = None

from mulaw_codec import mulaw8k_b64_to_pcm16k, pcm_to_mulaw8k_b64

try:
    from pipecat.adapters.llm.schemas.function_schema import FunctionSchema
except ImportError:
    from pipecat.adapters.schemas.function_schema import FunctionSchema

from pipecat.frames.frames import (
    EndFrame,
    Frame,
    InputAudioRawFrame,
    InputTextRawFrame,
    InterruptionFrame,
    LLMRunFrame,
    OutputAudioRawFrame,
    TextFrame,
)
from pipecat.pipeline.pipeline import Pipeline
from pipecat.pipeline.worker import PipelineParams, PipelineWorker, ProcessorUnusablePolicy
from pipecat.processors.aggregators.llm_context import LLMContext
from pipecat.processors.aggregators.llm_response_universal import (
    AssistantTurnStoppedMessage,
    LLMContextAggregatorPair,
    UserTurnMessageAddedMessage,
)
from pipecat.serializers.base_serializer import FrameSerializer
from pipecat.services.google.gemini_live.llm import GeminiLiveLLMService
from pipecat.services.google.gemini_live.vertex.llm import GeminiLiveVertexLLMService
from pipecat.services.llm_service import FunctionCallParams
from pipecat.transports.websocket.fastapi import (
    FastAPIWebsocketParams,
    FastAPIWebsocketTransport,
)
from pipecat.workers.runner import WorkerRunner

load_dotenv(override=True)

GCP_PROJECT = os.getenv("GOOGLE_CLOUD_PROJECT_ID", "dial247-india")
GCP_LOCATION = os.getenv("GOOGLE_CLOUD_LOCATION", "asia-south1")
PORT = int(os.getenv("PIPECAT_PORT", "8765"))
BUSINESS_NAME = os.getenv("DEFAULT_BUSINESS_NAME", "Dial247 Business Desk")
AGENT_NAME = os.getenv("DEFAULT_AGENT_NAME", "Aarav")
TRANSFER_NUMBER = os.getenv("DEFAULT_TRANSFER_NUMBER", "+918000000001")
BACKEND_URL = os.getenv("BACKEND_URL", "http://127.0.0.1:4000").rstrip("/")
INTERNAL_SECRET = os.getenv("DIAL247_INTERNAL_SECRET", "").strip()
IS_PRODUCTION = os.getenv("NODE_ENV", "").strip().lower() == "production" or os.getenv("APP_ENV", "").strip().lower() == "production"
ALLOWED_ORIGINS = [
    o.strip()
    for o in os.getenv(
        "ALLOWED_ORIGINS",
        "http://localhost:5173,http://127.0.0.1:5173,http://localhost:4000,http://127.0.0.1:4000",
    ).split(",")
    if o.strip()
]
VERTEX_KEY_PATH = os.getenv("VERTEX_KEY_PATH", "")

app = FastAPI(title="Dial247 Pipecat Voice Service", version="1.1.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS or ["http://localhost:5173"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


def _post_backend_json(path: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    headers = {"Content-Type": "application/json"}
    if INTERNAL_SECRET:
        headers["X-Dial247-Internal-Secret"] = INTERNAL_SECRET
    req = urllib.request.Request(
        f"{BACKEND_URL}{path}",
        data=json.dumps(payload).encode("utf-8"),
        method="POST",
        headers=headers,
    )
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            raw = resp.read().decode("utf-8")
            return json.loads(raw) if raw else {}
    except Exception as exc:
        logger.warning(f"Backend bridge call {path} failed: {exc}")
        return {"error": str(exc)}


class Dial247WebsocketSerializer(FrameSerializer):
    """
    Dual-mode serializer bridging BOTH:
    1. Telnyx Media Streaming JSON (8 kHz G.711 mu-law base64 <-> 16 kHz / 24 kHz PCM)
    2. Browser WebSocket JSON (audio_pcm / audio_chunk)
    """

    def __init__(self, session_id: Optional[str] = None):
        super().__init__()
        self.session_id = session_id
        self._first_token_recorded = False
        self.telnyx_mode = False
        self.stream_id: Optional[str] = None

    async def serialize(self, frame: Frame) -> str | bytes | None:
        if isinstance(frame, OutputAudioRawFrame):
            if not self._first_token_recorded and self.session_id and langfuse_tracer:
                langfuse_tracer.record_first_token(self.session_id)
                self._first_token_recorded = True

            if self.telnyx_mode:
                payload_b64 = pcm_to_mulaw8k_b64(frame.audio, sample_rate=frame.sample_rate or 24000)
                if not payload_b64:
                    return None
                return json.dumps({
                    "event": "media",
                    "stream_id": self.stream_id or self.session_id or "dial247-stream",
                    "media": {"payload": payload_b64},
                })

            return json.dumps({
                "type": "audio_chunk",
                "data": base64.b64encode(frame.audio).decode("ascii"),
                "sampleRate": frame.sample_rate,
                "mimeType": f"audio/pcm;rate={frame.sample_rate}",
            })
        if isinstance(frame, InterruptionFrame):
            if self.telnyx_mode:
                return json.dumps({
                    "event": "clear",
                    "stream_id": self.stream_id or self.session_id or "dial247-stream",
                })
            return json.dumps({"type": "interrupted"})
        if isinstance(frame, TextFrame):
            if not self._first_token_recorded and self.session_id and langfuse_tracer:
                langfuse_tracer.record_first_token(self.session_id)
                self._first_token_recorded = True
            if self.telnyx_mode:
                return None
            guarded_response = business_guard.guard_model_response(frame.text) if business_guard else frame.text
            return json.dumps({
                "type": "transcript_chunk",
                "role": "assistant",
                "text": guarded_response,
            })
        if isinstance(frame, EndFrame):
            return json.dumps({"event": "stop"} if self.telnyx_mode else {"type": "turn_complete"})
        return None

    async def deserialize(self, data: str | bytes) -> Frame | None:
        if isinstance(data, bytes):
            return InputAudioRawFrame(audio=data, sample_rate=16000, num_channels=1)

        if isinstance(data, str):
            try:
                payload = json.loads(data)

                # --- Telnyx Media Streaming Protocol ---
                event = payload.get("event")
                if event:
                    if event == "start":
                        self.telnyx_mode = True
                        self.stream_id = payload.get("stream_id") or payload.get("start", {}).get("stream_id")
                        return None
                    if event == "media":
                        self.telnyx_mode = True
                        if not self.stream_id:
                            self.stream_id = payload.get("stream_id")
                        media_b64 = payload.get("media", {}).get("payload")
                        if media_b64:
                            pcm16k = mulaw8k_b64_to_pcm16k(media_b64)
                            if pcm16k:
                                return InputAudioRawFrame(audio=pcm16k, sample_rate=16000, num_channels=1)
                        return None
                    if event == "stop":
                        return EndFrame()
                    return None

                # --- Browser JSON Protocol ---
                msg_type = payload.get("type")

                if msg_type == "audio_pcm" and "data" in payload:
                    b64_str = payload["data"].strip()
                    pad = len(b64_str) % 4
                    if pad:
                        b64_str += "=" * (4 - pad)
                    pcm_bytes = base64.b64decode(b64_str)
                    rate = payload.get("sample_rate", 16000)
                    return InputAudioRawFrame(audio=pcm_bytes, sample_rate=rate, num_channels=1)

                if msg_type == "text_input" and "text" in payload:
                    raw_text = payload["text"]
                    guarded_input = business_guard.guard_user_transcript(raw_text) if business_guard else raw_text
                    return InputTextRawFrame(text=guarded_input)

                if msg_type == "simulate_event":
                    sim = payload.get("event")
                    if sim == "voicemail":
                        return InputTextRawFrame(text="[BEEP] Please leave your message after the tone. [BEEP]")
                    if sim == "agree_callback":
                        return InputTextRawFrame(text="Yes, tomorrow at 4 PM IST works well. Please send details on WhatsApp.")
                    if sim == "ask_transfer":
                        return InputTextRawFrame(text="Please connect me to a human advisor.")
            except Exception as exc:
                logger.warning(f"Error deserializing message: {exc}")
        return None


def _mask_phone(phone: Optional[str]) -> str:
    digits = "".join(ch for ch in (phone or "") if ch.isdigit())
    return "****" if len(digits) < 4 else f"****{digits[-4:]}"


# --- Universal Dial247 Business Tools ---
async def search_knowledge_base_tool(params: FunctionCallParams, tenant_id: str = "default"):
    query = str(params.arguments.get("query", "")).strip()
    if not query:
        await params.result_callback({"chunks": [], "note": "No query provided."})
        return
    res = await asyncio.to_thread(
        _post_backend_json,
        "/api/v1/knowledge/query",
        {"query": query, "businessId": tenant_id, "limit": 3},
    )
    await params.result_callback({"knowledge": res.get("chunks", []), "query": query})


async def capture_lead_tool(params: FunctionCallParams, websocket: Optional[WebSocket] = None):
    args = business_guard.guard_tool_call("capture_lead", params.arguments) if business_guard else params.arguments
    payload = {
        "contact_name": args.get("contact_name", "Customer"),
        "intent": args.get("intent", "General Inquiry"),
        "budget_inr": args.get("budget_inr", ""),
        "timeline": args.get("timeline", ""),
        "notes": args.get("notes", ""),
    }
    if websocket:
        try:
            await websocket.send_text(json.dumps({"type": "call_outcome", "outcome": "lead_captured", **payload}))
        except Exception:
            pass
    await params.result_callback({"status": "captured", **payload})


async def book_callback_tool(params: FunctionCallParams, websocket: Optional[WebSocket] = None):
    args = business_guard.guard_tool_call("book_callback", params.arguments) if business_guard else params.arguments
    name = args.get("contact_name", "Customer")
    slot = args.get("slot_time_ist", "Tomorrow 4:00 PM IST")
    topic = args.get("topic", "Follow-up Consultation")
    code = f"D247-{int(datetime.now().timestamp()) % 100000}"

    if websocket:
        try:
            await websocket.send_text(json.dumps({
                "type": "call_outcome",
                "outcome": "callback_booked",
                "confirmationCode": code,
                "contactName": name,
                "slot": slot,
                "topic": topic,
            }))
        except Exception:
            pass

    await params.result_callback({
        "status": "confirmed",
        "confirmation_code": code,
        "contact_name": name,
        "slot_time_ist": slot,
        "topic": topic,
    })


async def send_whatsapp_followup_tool(
    params: FunctionCallParams,
    websocket: Optional[WebSocket] = None,
    caller_phone: str = "",
    tenant_id: str = "default",
):
    args = business_guard.guard_tool_call("send_whatsapp_followup", params.arguments) if business_guard else params.arguments
    phone = args.get("phone") or caller_phone
    summary = args.get("message") or "Thank you for speaking with us."
    name = args.get("contact_name", "Customer")

    res = await asyncio.to_thread(
        _post_backend_json,
        "/api/v1/cti/whatsapp-followup",
        {"tenantId": tenant_id, "phone": phone, "contactName": name, "summary": summary, "businessName": BUSINESS_NAME},
    )
    if websocket:
        try:
            await websocket.send_text(json.dumps({
                "type": "call_outcome",
                "outcome": "whatsapp_followup",
                "sent": bool(res.get("sent")),
                "phone": _mask_phone(phone),
            }))
        except Exception:
            pass
    await params.result_callback({"status": "dispatched" if res.get("sent") else "queued", "detail": res})


async def transfer_to_human_tool(params: FunctionCallParams, websocket: Optional[WebSocket] = None, transfer_number: str = TRANSFER_NUMBER):
    reason = params.arguments.get("reason", "Caller requested a human specialist")
    if websocket:
        try:
            await websocket.send_text(json.dumps({
                "type": "call_outcome",
                "outcome": "transferred",
                "transferTo": transfer_number,
                "reason": reason,
            }))
        except Exception:
            pass
    await params.result_callback({
        "status": "transfer_initiated",
        "transfer_to": transfer_number,
        "instruction": "Inform the caller they are being connected to a human specialist now.",
    })


async def handle_voicemail_amd_tool(params: FunctionCallParams, websocket: Optional[WebSocket] = None, caller_info: Optional[dict] = None):
    info = caller_info or {}
    name = info.get("contact_name", "there")
    msg = f"Namaste {name}, this is {AGENT_NAME} calling from {BUSINESS_NAME}. We tried reaching you regarding your inquiry and have sent details on WhatsApp."
    if websocket:
        try:
            await websocket.send_text(json.dumps({
                "type": "call_outcome",
                "outcome": "voicemail_left",
                "voicemailText": msg,
            }))
        except Exception:
            pass
    await params.result_callback({"status": "voicemail_delivered", "message": msg, "action": "end_call"})


def build_tools(
    websocket: Optional[WebSocket] = None,
    caller_info: Optional[dict] = None,
    session_id: Optional[str] = None,
    tenant_id: str = "default",
    caller_phone: str = "",
    transfer_number: str = TRANSFER_NUMBER,
):
    async def _kb(params: FunctionCallParams):
        t0 = time.time()
        await search_knowledge_base_tool(params, tenant_id=tenant_id)
        if session_id and langfuse_tracer:
            langfuse_tracer.record_tool_call(session_id, "search_knowledge_base", (time.time() - t0) * 1000.0)

    async def _capture(params: FunctionCallParams):
        t0 = time.time()
        await capture_lead_tool(params, websocket)
        if session_id and langfuse_tracer:
            langfuse_tracer.record_tool_call(session_id, "capture_lead", (time.time() - t0) * 1000.0)

    async def _book(params: FunctionCallParams):
        t0 = time.time()
        await book_callback_tool(params, websocket)
        if session_id and langfuse_tracer:
            langfuse_tracer.record_tool_call(session_id, "book_callback", (time.time() - t0) * 1000.0)

    async def _whatsapp(params: FunctionCallParams):
        t0 = time.time()
        await send_whatsapp_followup_tool(params, websocket, caller_phone=caller_phone, tenant_id=tenant_id)
        if session_id and langfuse_tracer:
            langfuse_tracer.record_tool_call(session_id, "send_whatsapp_followup", (time.time() - t0) * 1000.0)

    async def _transfer(params: FunctionCallParams):
        t0 = time.time()
        await transfer_to_human_tool(params, websocket, transfer_number=transfer_number)
        if session_id and langfuse_tracer:
            langfuse_tracer.record_tool_call(session_id, "transfer_to_human", (time.time() - t0) * 1000.0)

    async def _amd(params: FunctionCallParams):
        t0 = time.time()
        await handle_voicemail_amd_tool(params, websocket, caller_info)
        if session_id and langfuse_tracer:
            langfuse_tracer.record_tool_call(session_id, "handle_voicemail_amd", (time.time() - t0) * 1000.0)

    return [
        FunctionSchema(
            name="search_knowledge_base",
            description="Search the company knowledge base for pricing in INR, product specs, policies, or FAQs.",
            properties={"query": {"type": "string", "description": "Search query"}},
            required=["query"],
            handler=_kb,
        ),
        FunctionSchema(
            name="capture_lead",
            description="Save caller intent, budget in INR, timeline, and qualification notes.",
            properties={
                "contact_name": {"type": "string", "description": "Caller name"},
                "intent": {"type": "string", "description": "What the caller wants"},
                "budget_inr": {"type": "string", "description": "Budget in INR if mentioned"},
                "timeline": {"type": "string", "description": "Decision or callback timeline"},
                "notes": {"type": "string", "description": "Concise summary"},
            },
            required=["intent"],
            handler=_capture,
        ),
        FunctionSchema(
            name="book_callback",
            description="Schedule a callback or meeting slot in IST.",
            properties={
                "contact_name": {"type": "string", "description": "Caller name"},
                "slot_time_ist": {"type": "string", "description": "Preferred date and time in IST"},
                "topic": {"type": "string", "description": "Meeting topic"},
            },
            required=["slot_time_ist"],
            handler=_book,
        ),
        FunctionSchema(
            name="send_whatsapp_followup",
            description="Send an instant WhatsApp message with brochure, summary, or payment/location link.",
            properties={
                "contact_name": {"type": "string", "description": "Caller name"},
                "phone": {"type": "string", "description": "Caller phone number"},
                "message": {"type": "string", "description": "Concise follow-up message"},
            },
            required=["message"],
            handler=_whatsapp,
        ),
        FunctionSchema(
            name="transfer_to_human",
            description="Warm-transfer the call to a human team member.",
            properties={"reason": {"type": "string", "description": "Reason for human transfer"}},
            required=[],
            handler=_transfer,
        ),
        FunctionSchema(
            name="handle_voicemail_amd",
            description="Leave a concise voicemail when an answering machine beep is detected.",
            properties={},
            required=[],
            handler=_amd,
        ),
    ]


SYSTEM_INSTRUCTION = (
    IndiaCallerPersona.get_system_prompt(business_name=BUSINESS_NAME, agent_name=AGENT_NAME)
    if IndiaCallerPersona
    else f"You are {AGENT_NAME}, a helpful AI voice assistant for {BUSINESS_NAME} in India. Speak concisely in English or Hinglish."
)


@app.get("/health")
async def health_check():
    return {
        "status": "healthy",
        "framework": "pipecat",
        "engine": "google-gemini-live",
        "region": "IN",
        "business": BUSINESS_NAME,
        "port": PORT,
    }


def create_llm_service(tools, instruction: Optional[str] = None):
    sys_prompt = instruction or SYSTEM_INSTRUCTION
    if VERTEX_KEY_PATH and os.path.exists(VERTEX_KEY_PATH):
        try:
            return GeminiLiveVertexLLMService(
                credentials_path=VERTEX_KEY_PATH,
                project_id=GCP_PROJECT,
                location=GCP_LOCATION,
                settings=GeminiLiveVertexLLMService.Settings(
                    system_instruction=sys_prompt,
                    voice="Kore",
                    model="google/gemini-live-2.5-flash-native-audio",
                ),
                tools=tools,
            )
        except Exception as exc:
            logger.warning(f"Vertex init fallback ({exc})")

    return GeminiLiveLLMService(
        api_key=os.getenv("GEMINI_API_KEY"),
        settings=GeminiLiveLLMService.Settings(
            system_instruction=sys_prompt,
            voice="Kore",
            model="gemini-2.0-flash-exp",
        ),
        tools=tools,
    )


@app.websocket("/ws")
@app.websocket("/api/v1/voice/live-ws")
async def websocket_voice_endpoint(websocket: WebSocket):
    token = (
        websocket.query_params.get("token")
        or websocket.headers.get("x-dial247-internal-secret")
        or ""
    ).strip()
    if INTERNAL_SECRET:
        if not token or not hmac.compare_digest(token, INTERNAL_SECRET):
            await websocket.close(code=1008, reason="Unauthorized")
            return
    elif IS_PRODUCTION:
        await websocket.close(code=1011, reason="Internal secret not configured")
        return

    await websocket.accept()
    query = websocket.query_params
    tenant_id = query.get("tenant_id", "default")
    call_id = query.get("call_id", f"d247-{int(datetime.now().timestamp() * 1000)}")
    contact_name = query.get("contact_name", "Customer")
    caller_phone = query.get("phone", "")
    objective = query.get("objective", "assist with inquiry, qualify lead, and offer WhatsApp follow-up")
    transfer_number = query.get("transfer_number", TRANSFER_NUMBER)
    session_id = call_id
    transcript_turns = []
    started_ts = datetime.now().timestamp()

    base_instruction = (
        IndiaCallerPersona.get_system_prompt(business_name=BUSINESS_NAME, agent_name=AGENT_NAME, objective=objective)
        if IndiaCallerPersona
        else SYSTEM_INSTRUCTION
    )
    instruction = (
        f"{base_instruction}\n"
        "INDIA TELEPHONY PACING: Keep responses to 1-2 short spoken sentences. "
        "Understand Indian English and code-switched Hinglish naturally, interpret amounts in lakhs/crores/INR, "
        "and repeat spoken phone digits clearly when confirming callbacks."
    )
    initial_developer_prompt = (
        f"Greet {contact_name} warmly as {AGENT_NAME} from {BUSINESS_NAME} in 1 short sentence (English/Hinglish) and ask how you can help."
    )

    await websocket.send_text(json.dumps({
        "type": "session_ready",
        "businessName": BUSINESS_NAME,
        "agentName": AGENT_NAME,
        "tenantId": tenant_id,
        "engine": "Dial247 Pipecat + Gemini Live",
    }))

    serializer = Dial247WebsocketSerializer(session_id=session_id)
    transport = FastAPIWebsocketTransport(
        websocket=websocket,
        params=FastAPIWebsocketParams(
            audio_in_enabled=True,
            audio_out_enabled=True,
            add_wav_header=False,
            serializer=serializer,
        ),
    )

    tools = build_tools(
        websocket,
        caller_info={"contact_name": contact_name},
        session_id=session_id,
        tenant_id=tenant_id,
        caller_phone=caller_phone,
        transfer_number=transfer_number,
    )
    llm = create_llm_service(tools, instruction)
    context = LLMContext([{"role": "developer", "content": initial_developer_prompt}])
    user_aggregator, assistant_aggregator = LLMContextAggregatorPair(context)

    pipeline = Pipeline([
        transport.input(),
        user_aggregator,
        llm,
        transport.output(),
        assistant_aggregator,
    ])
    worker = PipelineWorker(
        pipeline,
        params=PipelineParams(enable_metrics=True, enable_usage_metrics=True),
        processor_unusable_policy=ProcessorUnusablePolicy.END,
    )
    runner = WorkerRunner(handle_sigint=False)
    await runner.add_workers(worker)

    @transport.event_handler("on_client_connected")
    async def on_client_connected(_transport, _client):
        await worker.queue_frames([LLMRunFrame()])

    @transport.event_handler("on_client_disconnected")
    async def on_client_disconnected(_transport, _client):
        await runner.cancel()

    @user_aggregator.event_handler("on_user_turn_message_added")
    async def on_user_speech(_aggregator, message: UserTurnMessageAddedMessage):
        serializer._first_token_recorded = False
        safe_text = business_guard.guard_user_transcript(message.content or "") if business_guard else (message.content or "")
        if safe_text:
            transcript_turns.append(f"Caller: {safe_text}")
        if not serializer.telnyx_mode:
            try:
                await websocket.send_text(json.dumps({"type": "transcript_chunk", "role": "caller", "text": safe_text}))
            except Exception:
                pass

    @assistant_aggregator.event_handler("on_assistant_turn_stopped")
    async def on_assistant_speech(_aggregator, message: AssistantTurnStoppedMessage):
        safe_text = business_guard.guard_model_response(message.content or "") if business_guard else (message.content or "")
        if safe_text:
            transcript_turns.append(f"AI: {safe_text}")
        if not serializer.telnyx_mode:
            try:
                await websocket.send_text(json.dumps({"type": "transcript_chunk", "role": "assistant", "text": safe_text}))
            except Exception:
                pass

    try:
        await runner.run()
    except WebSocketDisconnect:
        pass
    finally:
        if transcript_turns:
            duration_sec = max(1, int(datetime.now().timestamp() - started_ts))
            await asyncio.to_thread(
                _post_backend_json,
                "/api/v1/cti/logs",
                {
                    "id": call_id,
                    "tenantId": tenant_id,
                    "direction": "inbound" if not caller_phone else "outbound",
                    "fromNumber": caller_phone or "Unknown",
                    "toNumber": os.getenv("TELNYX_FROM_PHONE", "+918000000000"),
                    "contactName": contact_name,
                    "agentMode": "ai",
                    "status": "completed",
                    "durationSec": duration_sec,
                    "transcript": "\n".join(transcript_turns),
                    "triggerWhatsapp": True,
                },
            )
        await runner.cancel()


if __name__ == "__main__":
    uvicorn.run(
        "pipecat_voice_server:app",
        host="0.0.0.0",
        port=PORT,
        reload=False,
        log_config=build_sanitized_uvicorn_log_config(),
    )
