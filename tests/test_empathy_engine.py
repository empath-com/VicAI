import json
from unittest.mock import MagicMock, Mock, call

import pytest

from helpers.empathy import EmpathyEvaluationError, build_empathy_response, evaluate_empathy
from shared.evaluation_tool_specs import (
    CARE_CRITERIA, NURSE_CRITERIA, PRISM_CRITERIA, VALID_EMPATHY_TOOLS, get_schema_snapshot,
)


CRITERIA = {"CARE": CARE_CRITERIA, "NURSE": NURSE_CRITERIA, "PRISM": PRISM_CRITERIA}
REQUESTS = [
    {"point": "Explore the concern", "kind": "improve", "count": 3},
    {"point": "Affirm the concern", "kind": "done_well", "count": 2},
]


def judge_response(tool="CARE", requests=()):
    criteria = CRITERIA[tool.split("_")[0]]
    result = {
        **dict.fromkeys(criteria, 2),
        "judge_reasoning": {
            "evidence_summary": "The student invited the patient to share.",
            "overall_assessment": "The question was open.",
            "criterion_justifications": [{"criterion": k, "justification": "Limited evidence."} for k in criteria],
        },
        "feedback": {
            "strengths": ["Invites discussion."], "improvement_suggestions": ["Explore the concern."],
            "forward_target": "Explore the concern", "sample_requests": [r.copy() for r in requests],
        },
    }
    if "name" in criteria:  # NURSE includes emotion observations.
        result["emotional_cues"] = {"detected_emotions": [], "missed_emotions": []}
    tool_use = {"name": get_schema_snapshot(tool)["identifier"], "input": result}
    return {"stopReason": "tool_use", "output": {"message": {"content": [{"toolUse": tool_use}]}}}


def sample_response(request, **changes):
    samples = [{"suggested_response": f"How can I help? (Option {i})", "rationale": "Invites discussion."}
               for i in range(request["count"])]
    data = {"point": request["point"], "kind": request["kind"], "samples": samples, **changes}
    return {"stopReason": "end_turn", "output": {"message": {"content": [{"text": json.dumps(data)}]}}}


@pytest.fixture
def engine():
    conn, judge, sample, on_sample = MagicMock(), Mock(), Mock(), Mock()
    cursor = conn.cursor.return_value.__enter__.return_value
    cursor.fetchall.return_value = [
        ("target", "student", "Tell me more.", "Context only"),
        ("prior", "ai", "I am worried.", "Context only"),
    ]

    def run(**kwargs):
        opts = dict(judge_client=judge, judge_model="judge-id", sample_client=sample, sample_model="sample-id",
                    tool="CARE", prompt="Judge: {patient_context} {user_text}", on_sample=on_sample)
        return evaluate_empathy(conn, "target", **{**opts, **kwargs})
    return run, judge, sample, on_sample, cursor


@pytest.mark.parametrize("tool", VALID_EMPATHY_TOOLS)
def test_one_framework_call_no_samples(engine, tool):
    run, judge, sample, events, _ = engine
    judge.converse.return_value = judge_response(tool)
    evaluation = run(tool=tool)
    assert evaluation["feedback"]["samples"] == []
    assert evaluation["example_model"] == "sample-id"
    assert evaluation["judge_model"] == "judge-id"
    snapshot = get_schema_snapshot(tool)
    assert (evaluation["schema_identifier"], evaluation["schema_version"]) == (snapshot["identifier"], snapshot["version"])
    judge.converse.assert_called_once()
    kwargs = judge.converse.call_args.kwargs
    cfg = kwargs["toolConfig"]
    assert kwargs["modelId"] == "judge-id"
    assert cfg["toolChoice"] == {"tool": {"name": snapshot["identifier"]}}
    assert len(cfg["tools"]) == 1
    spec = cfg["tools"][0]["toolSpec"]
    assert spec["name"] == snapshot["identifier"]
    assert "example" not in json.dumps(spec).lower()
    assert ("required" in spec["inputSchema"]["json"]) == (snapshot["variant"] == "strict")
    sample.converse.assert_not_called()
    events.assert_not_called()


def test_one_batch_per_point_with_provenance(engine):
    run, judge, sample, events, _ = engine
    judge.converse.return_value = judge_response(requests=REQUESTS)
    sample.converse.side_effect = [sample_response(r) for r in REQUESTS]
    result = run()
    judge.converse.assert_called_once()
    assert sample.converse.call_count == len(REQUESTS)
    for batch, req, invocation in zip(result["feedback"]["samples"], REQUESTS, sample.converse.call_args_list, strict=True):
        kwargs = invocation.kwargs
        assert kwargs["modelId"] == batch["model"] == "sample-id"
        assert "toolConfig" not in kwargs
        prompt = kwargs["messages"][0]["content"][0]["text"]
        assert f"Find {req['count']} examples" in prompt
        assert ("what was done well" if req["kind"] == "done_well" else "improve this skill") in prompt
        assert all(t in prompt for t in (req["point"], "I am worried.", "Tell me more.", "Context only"))
        assert (batch["point"], batch["kind"], len(batch["samples"])) == (req["point"], req["kind"], req["count"])
    assert events.call_args_list == [call(0, 3, "running", None), call(0, 3, "succeeded", None),
                                     call(1, 2, "running", None), call(1, 2, "succeeded", None)]
    response = build_empathy_response(result)
    assert response["summary"] == {"criteria_hit": 20, "max_per_message": 50}
    assert response["empathy_evaluation"] == result
    assert REQUESTS[1]["point"] in response["empathy_feedback_markdown"]


def test_equal_models_rejected_before_judge(engine):
    run, judge, sample, _, _ = engine
    with pytest.raises(EmpathyEvaluationError, match="Distinct"):
        run(sample_model="judge-id")
    judge.converse.assert_not_called()
    sample.converse.assert_not_called()


@pytest.mark.parametrize("failure", ["wrong_tool", "multiple_calls", "truncated", "extra", "missing", "score",
                                     "justifications", "duplicate_point", "count", "nonverbal", "name", "quote",
                                     "invalid_sequence"])
def test_no_fabricated_scores_and_no_retry_on_judge_failure(engine, failure):
    run, judge, sample, _, _ = engine
    response = judge_response("NURSE_RELAXED", REQUESTS)
    content = response["output"]["message"]["content"]
    payload = content[0]["toolUse"]["input"]
    feedback = payload["feedback"]
    if failure == "wrong_tool":
        content[0]["toolUse"]["name"] = "different"
    elif failure == "multiple_calls":
        content.extend(content[:])
    elif failure == "truncated":
        response["stopReason"] = "max_tokens"
    elif failure == "extra":
        feedback["example"] = {"suggested_response": "Do not accept."}
    elif failure == "missing":
        del payload["name"]
    elif failure == "score":
        payload["support"] = 5
    elif failure == "justifications":
        payload["judge_reasoning"]["criterion_justifications"].pop()
    elif failure == "duplicate_point":
        feedback["sample_requests"].append(REQUESTS[0])
    elif failure == "count":
        feedback["sample_requests"][0]["count"] = True
    elif failure == "invalid_sequence":
        judge.converse.side_effect = ValueError("Invalid sequence: toolUse")
    else:
        feedback["forward_target"] = {"nonverbal": "You smiled.", "name": "Recognize Matthew’s concern.",
                                      "quote": 'The student said "everything is fine".'}[failure]
    judge.converse.return_value = response
    with pytest.raises(EmpathyEvaluationError):
        run(tool="NURSE_RELAXED")
    judge.converse.assert_called_once()
    sample.converse.assert_not_called()


@pytest.mark.parametrize("failure", ["invalid_json", "refused", "truncated", "point", "kind", "count",
                                     "mixed_content", "missing_rationale", "ungrounded", "ungrounded_rationale",
                                     "provider"])
def test_required_sample_failure_has_visible_terminal_status_and_no_partial_result(engine, failure):
    run, judge, sample, events, _ = engine
    judge.converse.return_value = judge_response(requests=REQUESTS)
    first, second = REQUESTS
    bad = sample_response(second)
    if failure == "invalid_json":
        bad["output"]["message"]["content"][0]["text"] = "{"
    elif failure in ("refused", "truncated"):
        bad["stopReason"] = "guardrail_intervened" if failure == "refused" else "max_tokens"
    elif failure == "provider":
        bad = RuntimeError("secret output")
    elif failure == "point":
        bad = sample_response(second, point=first["point"])
    elif failure == "kind":
        bad = sample_response(second, kind=first["kind"])
    elif failure == "count":
        bad = sample_response(second, samples=[])
    elif failure == "mixed_content":
        bad["output"]["message"]["content"].append({"toolUse": {}})
    elif failure == "ungrounded_rationale":
        item = {"suggested_response": "What worries you most?", "rationale": "You made eye contact."}
        bad = sample_response(second, samples=[item] * second["count"])
    else:
        item = {"suggested_response": "You smiled.", "rationale": "" if failure == "missing_rationale" else "Support."}
        bad = sample_response(second, samples=[item] * second["count"])
    sample.converse.side_effect = [sample_response(first), bad]
    with pytest.raises(EmpathyEvaluationError) as err:
        run()
    assert str(err.value) and "secret output" not in str(err.value)
    assert events.call_args_list == [call(0, 3, "running", None), call(0, 3, "succeeded", None),
                                     call(1, 2, "running", None), call(1, 2, "failed", str(err.value))]
    assert sample.converse.call_count == 2
    judge.converse.assert_called_once()


def test_scoped_genrx2_query_and_recent_transcript_budget(engine):
    run, judge, _, _, cursor = engine
    judge.converse.return_value = judge_response()
    cursor.fetchall.return_value[-1] = ("prior", "ai", "older" + "x" * 6500, "Context only")
    run()
    sql, binds = cursor.execute.call_args.args
    assert binds == (6000, 1200, "target", 12)
    assert all(t in sql for t in ("JOIN chats", "JOIN student_interactions", "JOIN enrollments", "JOIN personas",
                                  "target.message_id = %s", "target.sender_type = 'student'",
                                  "m.chat_id = target.chat_id", "(m.sent_at, m.message_id) <= ",
                                  "ORDER BY m.sent_at DESC, m.message_id DESC", "LIMIT %s",
                                  "Begin the conversation as the", "SESSION COMPLETED"))
    assert not any(t in sql for t in ("sessions", "student_sent", "time_sent"))
    text = judge.converse.call_args.kwargs["messages"][0]["content"][0]["text"]
    transcript = text.split("TRANSCRIPT_START\n")[1].split("\nTRANSCRIPT_END")[0]
    assert len(transcript) == 6000 and transcript.endswith("Tell me more.")
    assert "older" not in transcript


def test_no_fallback_to_previous_message_if_target_filtered(engine):
    run, judge, _, _, cursor = engine
    cursor.fetchall.return_value.pop(0)
    with pytest.raises(EmpathyEvaluationError, match="requested student message"):
        run()
    judge.converse.assert_not_called()


def test_replay_preserves_older_record_without_inferred_scores():
    stored = {"judge_model": "historic", "really_listening": 2}
    assert build_empathy_response(stored) == {"empathy_evaluation": stored}
