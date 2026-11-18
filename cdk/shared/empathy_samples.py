import logging


logger = logging.getLogger(__name__)

SAMPLE_TOOL_NAME = "submit_empathy_samples"
MAX_SAMPLE_REQUESTS = 10
MAX_SAMPLES_PER_REQUEST = 3


def get_empathy_samples_tool_spec() -> dict:
    return {
        "toolSpec": {
            "name": SAMPLE_TOOL_NAME,
            "description": "Return transcript-grounded response samples for one coaching point.",
            "inputSchema": {
                "json": {
                    "type": "object",
                    "properties": {
                        "point": {"type": "string"},
                        "kind": {"type": "string", "enum": ["done_well", "improve"]},
                        "samples": {
                            "type": "array",
                            "items": {
                                "type": "object",
                                "properties": {
                                    "suggested_response": {"type": "string"},
                                    "rationale": {"type": "string"},
                                },
                                "required": ["suggested_response", "rationale"],
                            },
                            "minItems": 1,
                            "maxItems": MAX_SAMPLES_PER_REQUEST,
                        },
                    },
                    "required": ["point", "kind", "samples"],
                }
            },
        }
    }


def _sample_requests(evaluation: dict) -> list[dict]:
    feedback = evaluation.get("feedback")
    if not isinstance(feedback, dict):
        raise ValueError("Empathy feedback must be an object")

    requests = feedback.get("sample_requests") or []
    if not isinstance(requests, list):
        raise ValueError("Empathy sample_requests must be an array")
    if len(requests) > MAX_SAMPLE_REQUESTS:
        raise ValueError(f"Empathy evaluation requested more than {MAX_SAMPLE_REQUESTS} sample points")

    normalized = []
    for request in requests:
        if not isinstance(request, dict):
            raise ValueError("Each empathy sample request must be an object")
        point = request.get("point")
        kind = request.get("kind")
        count = request.get("count")
        if not isinstance(point, str) or not point.strip():
            raise ValueError("Empathy sample request point is missing")
        if kind not in {"done_well", "improve"}:
            raise ValueError(f"Invalid empathy sample request kind: {kind}")
        if not isinstance(count, int) or isinstance(count, bool):
            raise ValueError("Empathy sample request count must be an integer")
        if count < 1 or count > MAX_SAMPLES_PER_REQUEST:
            raise ValueError(
                f"Empathy sample request count must be between 1 and {MAX_SAMPLES_PER_REQUEST}"
            )
        normalized.append({"point": point.strip(), "kind": kind, "count": count})
    return normalized


def _extract_samples(response: dict, expected_point: str, expected_kind: str, expected_count: int) -> list[dict]:
    content_blocks = response.get("output", {}).get("message", {}).get("content", [])
    tool_input = next(
        (
            block.get("toolUse", {}).get("input")
            for block in content_blocks
            if block.get("toolUse", {}).get("name") == SAMPLE_TOOL_NAME
        ),
        None,
    )
    if not isinstance(tool_input, dict):
        raise ValueError(f"Sample model did not return {SAMPLE_TOOL_NAME}")
    if tool_input.get("point") != expected_point or tool_input.get("kind") != expected_kind:
        raise ValueError("Sample model returned a different coaching point")

    raw_samples = tool_input.get("samples")
    if not isinstance(raw_samples, list) or len(raw_samples) != expected_count:
        raise ValueError(
            f"Sample model returned {len(raw_samples) if isinstance(raw_samples, list) else 0} samples; "
            f"expected {expected_count}"
        )

    samples = []
    for sample in raw_samples:
        if not isinstance(sample, dict):
            raise ValueError("Sample model returned a malformed sample")
        suggested_response = sample.get("suggested_response")
        rationale = sample.get("rationale")
        if not isinstance(suggested_response, str) or not suggested_response.strip():
            raise ValueError("Sample response is missing")
        if not isinstance(rationale, str) or not rationale.strip():
            raise ValueError("Sample rationale is missing")
        samples.append({
            "suggested_response": suggested_response.strip(),
            "rationale": rationale.strip(),
        })
    return samples


def enrich_empathy_evaluation(
    evaluation: dict,
    transcript: str,
    patient_context: str,
    bedrock_client,
) -> dict:
    requests = _sample_requests(evaluation)
    if not requests:
        evaluation.setdefault("feedback", {}).setdefault("samples", [])
        return evaluation

    model_id = bedrock_client.get("model_id")
    if not model_id:
        raise ValueError("Sample model ID is missing")
    client = bedrock_client.get("client")
    if client is None:
        raise ValueError("Sample model client is missing")

    enriched = []
    for request in requests:
        action = "identify examples of what was done well" if request["kind"] == "done_well" else "find examples for how to improve"
        prompt = f"""Find {request["count"]} examples for this empathy coaching point: {request["point"]}

For this point, {action}. Ground every sample only in the transcript and patient context below. Do not invent symptoms, names, events, or non-verbal behavior. A suggested response is coaching material, not a transcript quote. Return exactly {request["count"]} samples.

PATIENT_CONTEXT:
{patient_context}

TRANSCRIPT_START
{transcript}
TRANSCRIPT_END
"""
        response = client.converse(
            modelId=model_id,
            messages=[{"role": "user", "content": [{"text": prompt}]}],
            toolConfig={
                "tools": [get_empathy_samples_tool_spec()],
                "toolChoice": {"tool": {"name": SAMPLE_TOOL_NAME}},
            },
            inferenceConfig={"temperature": 0.1, "maxTokens": 1000},
        )
        samples = _extract_samples(
            response,
            expected_point=request["point"],
            expected_kind=request["kind"],
            expected_count=request["count"],
        )
        enriched.append({
            "point": request["point"],
            "kind": request["kind"],
            "samples": samples,
            "model": model_id,
        })
        logger.info("Generated %s empathy samples for %s", len(samples), request["point"])

    evaluation["feedback"]["samples"] = enriched
    evaluation["example_model"] = model_id
    return evaluation
