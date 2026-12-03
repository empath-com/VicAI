from ._text import TextModel


class AmazonNova(TextModel):
    def chat_model(self, streaming, temperature=0):
        return self._chat_model("amazon", streaming, temperature, converse=True)

    def converse_kwargs(self, **kwargs):
        return self._converse_kwargs(**kwargs)
