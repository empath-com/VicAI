from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from langchain_aws import ChatBedrock


@dataclass(frozen=True)
class TextModel:
    id: str
    region: str
    supports_temperature: bool

    def _chat_model(self, provider, streaming, temperature, *, converse=False) -> ChatBedrock:
        from langchain_aws import ChatBedrock

        return ChatBedrock(
            model_id=self.id,
            region_name=self.region,
            provider=provider,
            streaming=streaming,
            **self._temperature(temperature),
            beta_use_converse_api=converse,
        )

    def _temperature(self, temperature):
        return {"temperature": temperature} if self.supports_temperature else {}

    def _converse_kwargs(self, *, messages, system_prompt=None, excerpts=(), tools=None,
                         tool_choice=None, max_tokens=None, temperature=0):
        request = {"modelId": self.id, "messages": messages}
        system = "\n\n".join(filter(None, (system_prompt, "\n\n".join(excerpts))))
        if system:
            request["system"] = [{"text": system}]
        inference = self._temperature(temperature)
        if max_tokens is not None:
            inference["maxTokens"] = max_tokens
        if inference:
            request["inferenceConfig"] = inference
        if tools:
            request["toolConfig"] = {"tools": tools}
            if tool_choice is not None:
                request["toolConfig"]["toolChoice"] = tool_choice
        return request
