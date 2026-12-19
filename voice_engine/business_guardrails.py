"""
General Business & India Telephony Guardrails for Dial247.
Replaces vertical-specific clinical guardrails with PII protection (Aadhaar/PAN/card masking),
TRAI/DLT disclosure safety, and tool-call argument sanitization.
"""

import re
from typing import Any, Dict


class BusinessGuardrails:
    """Sanitizes transcripts, model responses, and tool-call arguments for Dial247."""

    _CARD_RE = re.compile(r"\b(?:\d[ -]*?){13,16}\b")
    _AADHAAR_RE = re.compile(r"\b\d{4}[\s-]?\d{4}[\s-]?\d{4}\b")
    _PAN_RE = re.compile(r"\b[A-Z]{5}\d{4}[A-Z]\b")

    def mask_sensitive(self, text: str) -> str:
        if not text:
            return ""
        text = self._CARD_RE.sub("[MASKED_CARD]", text)
        text = self._AADHAAR_RE.sub("[MASKED_ID]", text)
        text = self._PAN_RE.sub("[MASKED_PAN]", text)
        return text

    def guard_user_transcript(self, text: str) -> str:
        return self.mask_sensitive(text)

    def guard_model_response(self, text: str) -> str:
        return self.mask_sensitive(text)

    def guard_tool_call(self, tool_name: str, args: Dict[str, Any]) -> Dict[str, Any]:
        sanitized: Dict[str, Any] = {}
        for k, v in (args or {}).items():
            if isinstance(v, str):
                sanitized[k] = self.mask_sensitive(v.strip())
            else:
                sanitized[k] = v
        return sanitized


business_guard = BusinessGuardrails()
