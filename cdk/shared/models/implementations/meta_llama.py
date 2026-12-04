from ._text import TextModel

# Generation is not yet routed through frame_prompt/invoke_body (with max_gen_len);
# a meta_llama catalogue entry must not be enabled until this is True.
GENERATION_WIRED = False


def frame_prompt(system_prompt, excerpts, history, user_message):
    """Frame text excerpts and (user|assistant, text) turns for Llama 3 Instruct."""
    def turn(role, text):
        return f"<|start_header_id|>{role}<|end_header_id|>\n\n{text}<|eot_id|>"

    parts = ["<|begin_of_text|>", turn("system", system_prompt)]
    documents = "\n\n".join(excerpts)
    if documents:
        parts.append(turn("documents", documents))
    for role, content in history:
        if role not in ("user", "assistant"):
            raise ValueError("Llama history must contain user or assistant turns.")
        parts.append(turn(role, content))
    parts.extend((turn("user", user_message), "<|start_header_id|>assistant<|end_header_id|>\n\n"))
    return "".join(parts)


class MetaLlama(TextModel):
    def chat_model(self, streaming, temperature=0):
        return self._chat_model("meta", streaming, temperature)

    def invoke_body(self, *, system_prompt, excerpts=(), history=(), user_message,
                    max_tokens=None, temperature=0):
        body = {"prompt": frame_prompt(system_prompt, excerpts, history, user_message),
                **self._temperature(temperature)}
        if max_tokens is not None:
            body["max_gen_len"] = max_tokens
        return body
