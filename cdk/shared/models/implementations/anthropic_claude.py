from ._text import TextModel


class AnthropicClaude(TextModel):
    def chat_model(self, streaming, temperature=0):
        return self._chat_model("anthropic", streaming, temperature)

    def converse_kwargs(self, **kwargs):
        """Build a Converse request, including forced tool choice for judging."""
        return self._converse_kwargs(**kwargs)
