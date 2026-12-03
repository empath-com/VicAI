from dataclasses import dataclass


@dataclass(frozen=True)
class NovaSonic:
    id: str
    region: str
    voice_ids: tuple[str, ...]
    protocol: str = "InvokeModelWithBidirectionalStream"
