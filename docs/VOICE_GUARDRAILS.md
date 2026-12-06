# Voice guardrails: the gap and the decision needed

Status 2026-12-06. Owner decision needed before students use Nova Sonic voice.

## Summary

Typed chat and the `voice_tts` voice mode screen what students say before the model is called, and refuse to continue if the screening service fails. Neither screens the patient's reply (see "Text path" below). The Nova Sonic mode (`voice_llm`, the default voice mode) **effectively has no content guardrail today**: it is either switched off, calls the wrong region, or runs too late to stop anything. The patient-role instructions in the prompt are the only protection in that mode.

## How each path behaves

| Path | Student input | Patient reply | If the guardrail service fails |
|---|---|---|---|
| Typed chat | Screened before the model is called; blocked turns are not answered or saved | **Not screened** (the model call has no guardrail and no output check runs) | Fails closed (one retry, then a neutral "unable to process" reply) |
| `voice_tts` (Transcribe, text model, Polly) | Same text-chat path; the refusal is shown but not spoken | **Not screened** (same as typed chat) | Fails closed |
| `voice_llm` via AgentCore (what staging runs) | Not screened: the runtime is not given the guardrail ID, so the check is skipped | Not screened | Not applicable (never called) |
| `voice_llm` via the socket server's local child | Screened, but the result is ignored: the turn is saved and Sonic has already answered | Text transcript replaced if blocked; **audio already streamed is not stopped** | Fails open (conversation continues) |

## Text path

The text-chat Lambda screens only the student's message (`apply_text_guardrail(query, "INPUT")`). The guardrail defines output filters and an output refusal message, and the helper's docstring describes output screening, but nothing calls it with `OUTPUT` and the Bedrock model call does not attach the guardrail. Patient replies are constrained only by the role rules appended to the system prompt. Any fix below should add output screening to text as well.

## Why (Sonic)

1. **Missing setting.** The AgentCore runtime's environment does not include the guardrail ID, so `_apply_guardrail` returns "passed" immediately.
2. **Wrong region.** The Sonic code calls the guardrail in `us-east-1`; the guardrail is created in the stack's region (`ca-central-1`). Every call would error and, by design, fail open.
3. **Timing.** Sonic is speech-to-speech: it hears the audio and starts answering before a final transcript exists. A transcript check cannot prevent a reply that is already being spoken. The input check only logs; the output check only edits the text.
4. **Draft version.** All callers use the guardrail's `DRAFT` version rather than a published version.

## What it means

- The patient's voice reply can contain content the guardrail would have blocked in typed chat, and the student hears it.
- Saved voice transcripts may show a replaced reply while the student heard the original.
- The proposal (Phase 5, item 9) says unsupported safety policies must be marked incompatible rather than claimed as parity. Today the product does not say so anywhere.

## Options

| Option | Effort | Effect |
|---|---|---|
| A. Accept for staging only | None | Fine for internal testing; not for students. Record the decision. |
| B. Make the existing checks work | Small | Pass the guardrail ID to AgentCore, call it in the guardrail's region, use a published version, fail closed. Catches violations after the fact: end the turn, stop audio, replace the saved text, warn. Does not prevent the first spoken words. |
| C. B plus output buffering | Medium | Hold Sonic audio until its text for that sentence has passed the check (adds latency, measured in the 5d bake-off). Closest to typed-chat safety. |
| D. Policy flag per group | Small, with B | Groups that require screening get `voice_tts` only; Sonic is offered only where B (or C) is acceptable. Matches the proposal's "mark incompatible" rule. |

## Recommendation

Do **B + D** now, and add output screening to the text path (which `voice_tts` inherits): fix the setting, region, version and fail-closed behaviour, stop audio and end the turn on an intervention, and let groups that need strict screening use `voice_tts` only. Evaluate **C** in the 5d bake-off with real latency numbers. Until B ships, treat Sonic voice as staging-only.

## Decision needed

1. Is Sonic voice without effective screening acceptable on staging until B ships? (Recommended: yes, staging only.)
2. Approve B + D as the fix, and C as a bake-off candidate?
3. Should strict screening be the default for new groups (Sonic opt-in) or opt-in (Sonic default)?
