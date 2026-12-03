from .catalogue import CATALOGUE_VERSION, ModelSelectionError, get_entry, list_for, require
from .implementations.amazon_nova import AmazonNova
from .implementations.anthropic_claude import AnthropicClaude
from .implementations.meta_llama import MetaLlama
from .implementations.nova_sonic import NovaSonic
from .resolver import Deployment

__all__ = ["CATALOGUE_VERSION", "ModelSelectionError", "get_entry", "list_for", "require",
           "get_text_model", "get_speech_model"]

_TEXT_MODELS = {
    "anthropic_claude": AnthropicClaude,
    "amazon_nova": AmazonNova,
    "meta_llama": MetaLlama,
}


def get_text_model(deployment: Deployment) -> AnthropicClaude | AmazonNova | MetaLlama:
    entry = require(deployment["key"])
    if entry["modality"] != "text":
        raise ModelSelectionError("Selected model is not a text model.")
    return _TEXT_MODELS[entry["implementation"]](
        deployment["id"], deployment["region"], entry["capabilities"]["temperature"],
    )


def get_speech_model(deployment: Deployment) -> NovaSonic:
    entry = require(deployment["key"], "voice_llm")
    return NovaSonic(deployment["id"], deployment["region"], tuple(entry.get("voice_ids", ())))
