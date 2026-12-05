"""Explicit Amazon Polly voice table for the voice_tts mode.

Source: `aws polly describe-voices` run on 2026-12-05 for ca-central-1 and us-east-1 (English and es-US voices
only). Engine availability is per voice and per region, so the choice is made here, once: the first engine in
ENGINE_PREFERENCE that the region offers for the voice. A persona voice ID names the Polly voice of the same
name; there are no aliases and no runtime fallback to another voice or engine. An unknown voice, a voice the
region does not offer, or a region missing from this table is a visible error.

To support another region, add its `describe-voices` output to _ENGINE_VOICES; nothing is inferred.
"""

import re

# Long-form is deliberately left out: it is not a conversational engine.
ENGINE_PREFERENCE = ("generative", "neural", "standard")

_REGION = re.compile(r"^[a-z]{2}(?:-[a-z]+)+-\d$")

# Polly voice name -> language code.
_LANGUAGES = {
    "Danielle": "en-US", "Joanna": "en-US", "Ruth": "en-US", "Lupe": "es-US", "Jasmine": "en-SG",
    "Salli": "en-US", "Matthew": "en-US", "Aria": "en-NZ", "Ayanda": "en-ZA", "Brian": "en-GB",
    "Amy": "en-GB", "Russell": "en-AU", "Olivia": "en-AU", "Stephen": "en-US", "Kajal": "en-IN",
    "Niamh": "en-IE", "Kenneth": "en-US", "Nate": "en-US", "Tiffany": "en-US", "Pedro": "es-US",
    "Carlos": "es-US", "Arjun": "en-IN", "Kiara": "en-IN", "Curtis": "en-AU", "Gregory": "en-US",
    "Kevin": "en-US", "Kimberly": "en-US", "Kendra": "en-US", "Justin": "en-US", "Joey": "en-US",
    "Ivy": "en-US", "Emma": "en-GB", "Arthur": "en-GB", "Penelope": "es-US", "Miguel": "es-US",
    "Geraint": "en-GB-WLS", "Raveena": "en-IN", "Aditi": "en-IN", "Nicole": "en-AU", "Patrick": "en-US",
}

_CA_CENTRAL_1 = {
    "generative": (
        "Danielle Joanna Ruth Lupe Jasmine Salli Matthew Aria Brian Amy Russell Olivia Stephen Niamh Kenneth "
        "Nate Tiffany Carlos Arjun Kiara Curtis"
    ),
    "neural": (
        "Danielle Gregory Joanna Ruth Lupe Jasmine Kevin Salli Matthew Kimberly Kendra Justin Joey Ivy Aria "
        "Ayanda Emma Brian Amy Olivia Stephen Kajal Niamh Arthur Pedro"
    ),
    "standard": (
        "Joanna Lupe Penelope Miguel Geraint Salli Matthew Kimberly Kendra Justin Joey Ivy Raveena Aditi Emma "
        "Brian Amy Russell Nicole"
    ),
}

_US_EAST_1 = {
    "generative": (
        "Danielle Joanna Ruth Lupe Jasmine Salli Matthew Aria Ayanda Brian Amy Russell Olivia Stephen Kajal "
        "Niamh Kenneth Nate Tiffany Pedro Carlos Arjun Kiara Curtis"
    ),
    "neural": _CA_CENTRAL_1["neural"],
    "standard": _CA_CENTRAL_1["standard"],
}

# region -> engine -> voice names that region offers for that engine
_ENGINE_VOICES = {
    region: {engine: frozenset(names.split()) for engine, names in engines.items()}
    for region, engines in {"ca-central-1": _CA_CENTRAL_1, "us-east-1": _US_EAST_1}.items()
}

_BY_KEY = {name.lower(): name for name in _LANGUAGES}


class PollyVoiceError(ValueError):
    """A voice that cannot be used with Polly in the configured region; the message is student-safe."""


def resolve_polly_voice(voice_id, region):
    """Return {voice_id, engine, language_code, region} for a persona voice ID, or raise PollyVoiceError."""
    key = (voice_id or "").strip().lower()
    if not key:
        raise PollyVoiceError("This patient has no voice selected.")
    if not isinstance(region, str) or not _REGION.match(region):
        raise PollyVoiceError("The speech region is not configured.")
    engines = _ENGINE_VOICES.get(region)
    if engines is None:
        raise PollyVoiceError(f"Text-to-speech is not configured for {region}.")
    name = _BY_KEY.get(key)
    if name is None:
        raise PollyVoiceError(f"This patient's voice '{key}' is not supported for text-to-speech.")
    engine = next((e for e in ENGINE_PREFERENCE if name in engines.get(e, ())), None)
    if engine is None:
        raise PollyVoiceError(f"The voice {name} is not available in {region}. Choose another voice.")
    return {"voice_id": name, "engine": engine, "language_code": _LANGUAGES[name], "region": region}
