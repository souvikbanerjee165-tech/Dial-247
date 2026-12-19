"""
General-purpose India Business Caller Persona for Dial247.
Supports inbound reception, outbound qualification, appointment scheduling,
and customer support in English, Hinglish, and Hindi.
"""

from typing import Dict, Any


class IndiaCallerPersona:
    """Builds context-aware prompts and scripts for general-purpose Indian business calls."""

    @staticmethod
    def build_call_script(lead: Dict[str, Any]) -> str:
        company = lead.get("company") or lead.get("name") or "our team"
        contact = lead.get("contact_name") or lead.get("name") or "there"
        objective = lead.get("objective") or "assist with your inquiry and schedule a quick follow-up"
        language = lead.get("language") or "English / Hinglish"

        return (
            f"Namaste {contact}, this is the AI Voice Assistant calling from {company} via Dial247. "
            f"I am reaching out to {objective}. "
            f"Preferred language: {language}. Keep responses concise, warm, and natural for an Indian phone call."
        )

    @staticmethod
    def get_system_prompt(
        business_name: str = "Dial247 Business Desk",
        agent_name: str = "Aarav",
        objective: str = "answer customer questions, qualify leads, and book callbacks or meetings",
        language_hint: str = "English or Hinglish as preferred by the caller",
    ) -> str:
        return (
            f"You are {agent_name}, a polite, clear, and efficient AI voice agent for {business_name} in India. "
            f"Your primary goal is to {objective}. "
            f"Speak in {language_hint}. Keep each turn under 2-3 short sentences so conversation feels real-time. "
            "Confirm key details (name, callback number, preferred IST time slot) before ending the call."
        )
