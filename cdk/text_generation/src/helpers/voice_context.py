"""Server-side voice runtime context for the socket server.

Served only to callers presenting the shared stream-callback secret, so the
browser (which can reach the same API route with its own token) never sees
model IDs or other server-only fields.
"""

import hmac

from helpers import streaming
from helpers.polly_voices import PollyVoiceError, resolve_polly_voice
from shared.models import ModelSelectionError, require
from shared.models.resolver import chat_configuration, deployment

# Nova Sonic is not served from the Lambda region; the resolver's prefix rule
# would pick that region for an unprefixed ID.
SPEECH_REGIONS = {"nova_sonic": "us-east-1"}


def stream_callback_token():
    """The shared secret the socket server also holds (loaded once at cold start)."""
    return streaming._stream_callback_token


class VoiceContextError(Exception):
    """A failure whose message is safe to show to the student."""

    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def caller_is_trusted(headers, expected_token):
    """Constant-time check of the x-callback-token header; fails closed without a configured secret."""
    if not expected_token:
        return False
    supplied = next((v for k, v in (headers or {}).items() if k.lower() == "x-callback-token"), "")
    return bool(supplied) and hmac.compare_digest(str(supplied).encode(), str(expected_token).encode())


def _voice_id(persona_voice_id, entry):
    voice_id = (persona_voice_id or "").strip().lower()
    if voice_id and voice_id not in entry.get("voice_ids", ()):
        raise VoiceContextError(422, "This patient's voice is not supported by the selected speech model.")
    return voice_id


def _deployed_id_matches(entry, model_id):
    """The deployed ID must be one of the entry's enumerated full IDs."""
    allowed = entry.get("allowed_model_ids") or [entry["default_model_id"]]
    return isinstance(model_id, str) and model_id in allowed


def _is_off(toggle):
    """Same NULL semantics as the student voice route: only an explicit false disables."""
    return toggle is not None and not toggle


def _resolve_voice_llm(context, voice, *, persona_voice_id, get_parameter, region, voice_region):
    entry = require(voice["model"], "voice_llm")
    resolved = deployment(voice["model"], get_parameter, region)
    if not _deployed_id_matches(entry, resolved["id"]):
        raise VoiceContextError(422, "The speech model deployment does not match the selected model.")
    context["model"] = {
        "key": voice["model"],
        "label": entry["label"],
        "implementation": entry["implementation"],
        "enabled": True,
        "id": resolved["id"],
        "region": SPEECH_REGIONS.get(entry["implementation"], resolved["region"]),
        "voice_ids": list(entry.get("voice_ids", ())),
    }
    context["voice_id"] = _voice_id(persona_voice_id, entry)


def _resolve_voice_tts(context, voice, *, persona_voice_id, get_parameter, region, voice_region):
    context["voice_id"] = (persona_voice_id or "").strip()
    try:
        context["polly"] = resolve_polly_voice(persona_voice_id, voice_region or region)
    except PollyVoiceError as exc:
        raise VoiceContextError(422, str(exc)) from exc


# One entry per voice module key (the keys the socket server registers in voice/modules/index.js).
# A resolver adds that module's own fields to the shared context.
MODULE_RESOLVERS = {
    "voice_llm": _resolve_voice_llm,
    "voice_tts": _resolve_voice_tts,
}


def build_voice_context(cur, *, session_id, group_id, persona_id, get_parameter, region, voice_region=None):
    """Resolve prompts, pinned voice module/model and voice ID for an already-authorized chat.

    voice_region is the socket server's Polly/Transcribe region; voice_tts resolves its Polly voice and
    engine for that region (the Lambda's own region when absent).
    """
    try:
        config = chat_configuration(cur, session_id)
        voice = config["voice"]
        cur.execute(
            """
            SELECT p.persona_name, p.persona_prompt, p.voice_persona_prompt, p.llm_completion, p.voice_id,
                   g.system_prompt, p.voice_enabled, g.admin_voice_enabled, g.instructor_voice_enabled
            FROM personas p
            JOIN simulation_groups g ON g.simulation_group_id = p.simulation_group_id
            WHERE p.persona_id = %s AND p.simulation_group_id = %s
            """,
            (persona_id, group_id),
        )
        row = cur.fetchone()
        if row is None:
            raise VoiceContextError(404, "Patient or simulation group not found")
        (name, persona_prompt, voice_prompt, llm_completion, persona_voice_id, system_prompt,
         persona_voice_enabled, admin_voice_enabled, instructor_voice_enabled) = row
        if _is_off(persona_voice_enabled):
            raise VoiceContextError(403, "Voice is turned off for this patient.")
        if _is_off(admin_voice_enabled) or _is_off(instructor_voice_enabled):
            raise VoiceContextError(403, "Voice is turned off for this group.")

        context = {
            "session_id": session_id,
            "patient_name": name or "",
            "patient_prompt": voice_prompt or persona_prompt or "",
            "system_prompt": system_prompt or "",
            "llm_completion": bool(llm_completion),
            "output_guardrail": config["output_guardrail"],
            "module": voice["module"],
            "model": None,
            "voice_id": "",
        }
        resolver = MODULE_RESOLVERS.get(voice["module"])
        if resolver is None:
            raise VoiceContextError(422, "Selected voice module is not recognized.")
        resolver(
            context, voice, persona_voice_id=persona_voice_id, get_parameter=get_parameter,
            region=region, voice_region=voice_region,
        )
        return context
    except ModelSelectionError as exc:
        raise VoiceContextError(422, str(exc)) from exc
