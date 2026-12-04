import io
import json
from datetime import datetime, timedelta, timezone
from unittest.mock import MagicMock

import pytest

from helpers.conversation_analytics import MAX_TRANSCRIPT_CHARS, RUBRIC_VERSION, TOOL_NAME, handle
from shared.evaluation_tool_specs import CONVERSATION_ANALYTICS_METRICS


CHAT = "60000000-0000-4000-8000-000000000001"


@pytest.fixture
def worker(monkeypatch):
    monkeypatch.setenv("CONVERSATION_ANALYTICS_MODEL_PARAM", "/test/analytics")
    conn, client = MagicMock(), MagicMock()
    cur = conn.cursor.return_value.__enter__.return_value
    cur.fetchone.return_value = (2, 60)
    cur.rowcount = 1
    start = datetime(2026, 1, 1, tzinfo=timezone.utc)
    cur.fetchall.return_value = [
        ("student", "private opening", start),
        ("ai", "private answer", start + timedelta(seconds=30)),
    ]
    metrics = dict.fromkeys(CONVERSATION_ANALYTICS_METRICS, 1)
    payload = {"metrics": metrics, "recommendation_topics": ["empathy", "empathy", "private output"],
               "communication_score": 80, "objective_achieved": True, "extra": "private output"}
    client.converse.return_value = {
        "output": {"message": {"content": [{"toolUse": {"name": TOOL_NAME, "input": payload}}]}},
    }
    get_parameter = MagicMock(return_value="us.amazon.nova-lite-v1:0")
    region_client = MagicMock(return_value=client)
    deps = dict(connect=lambda: conn, get_parameter=get_parameter,
                client_for_region=region_client, region="ca-central-1")
    return conn, cur, client, deps


@pytest.mark.parametrize("configured", [False, True])
def test_analytics_alias_records_provenance_and_replaces_only_aggregates(worker, monkeypatch, configured):
    conn, cur, client, deps = worker
    if configured:
        monkeypatch.setenv("MODEL_PARAMETERS", json.dumps({"conversation_analytics": "/configured/analytics"}))
        deps["get_parameter"].return_value = "ca.amazon.nova-lite-v1:0"
    else:
        monkeypatch.delenv("MODEL_PARAMETERS", raising=False)
    assert handle({"session_id": CHAT}, **deps) == {"chat_id": CHAT, "status": "completed"}
    deps["get_parameter"].assert_called_once_with("/configured/analytics" if configured else "/test/analytics")
    deps["client_for_region"].assert_called_once_with("ca-central-1" if configured else "us-east-1")
    request = client.converse.call_args.kwargs
    assert request["modelId"] == deps["get_parameter"].return_value
    assert request["toolConfig"]["toolChoice"] == {"tool": {"name": TOOL_NAME}}
    assert request["inferenceConfig"] == {"temperature": 0, "maxTokens": 800}
    assert "Practitioner: private opening\nPatient: private answer" in request["messages"][0]["content"][0]["text"]
    queries = [call.args for call in cur.execute.call_args_list]
    transcript_query = next(sql for sql, _ in queries if "FROM messages" in sql)
    assert "ORDER BY sent_at, CASE WHEN sender_type = 'student' THEN 0 ELSE 1 END, message_id" in transcript_query
    for clause in (r"message_content ~ '\S'", "Begin the conversation", "POSITION('SESSION COMPLETED'"):
        assert clause in transcript_query
    assert next(params for sql, params in queries if "INSERT INTO model_runs" in sql)[2] == "nova-lite"
    snapshot = next(params for sql, params in queries if "INSERT INTO conversation_analytics_snapshots" in sql)
    assert snapshot[:-1] == (CHAT, RUBRIC_VERSION, 1, 30, 60, 80, True)
    assert json.loads(snapshot[-1]) == {"rubric_version": RUBRIC_VERSION, "transcript_truncated": False}
    assert any("DELETE FROM conversation_metric_counts" in sql for sql, _ in queries)
    assert any("DELETE FROM conversation_recommendation_topics" in sql for sql, _ in queries)
    metric_rows, topic_rows = [call.args[1] for call in cur.executemany.call_args_list]
    assert metric_rows == [(CHAT, metric, 1) for metric in CONVERSATION_ANALYTICS_METRICS]
    assert topic_rows == [(CHAT, "empathy")]
    assert "private" not in repr(cur.mock_calls)
    assert conn.transaction.call_count == 2


def test_anthropic_analytics_default_uses_converse_without_temperature(worker, monkeypatch):
    from shared.models import catalogue

    _, _, client, deps = worker
    haiku = dict(catalogue._CATALOGUE["models"]["claude-haiku-5-5"], purposes=["analytics"])
    monkeypatch.setitem(catalogue._CATALOGUE["models"], "claude-haiku-5-5", haiku)
    monkeypatch.setitem(catalogue._CATALOGUE["defaults"], "analytics", "claude-haiku-5-5")
    monkeypatch.setenv("MODEL_PARAMETERS", json.dumps({"empathy_judge": "/configured/haiku"}))
    deps["get_parameter"].return_value = "us.anthropic.claude-haiku-5"
    assert handle({"chat_id": CHAT}, **deps)["status"] == "completed"
    deps["client_for_region"].assert_called_once_with("us-east-1")
    request = client.converse.call_args.kwargs
    assert request["modelId"] == "us.anthropic.claude-haiku-5"
    assert request["inferenceConfig"] == {"maxTokens": 800}
    assert request["toolConfig"]["toolChoice"] == {"tool": {"name": TOOL_NAME}}
    assert request["toolConfig"]["tools"][0]["toolSpec"]["name"] == TOOL_NAME
    assert set(request) == {"modelId", "messages", "system", "inferenceConfig", "toolConfig"}


def test_analytics_skips_when_no_eligible_claim(worker):
    _, cur, client, deps = worker
    cur.fetchone.return_value = None
    cur.rowcount = 0
    assert handle({"chat_id": CHAT}, **deps) == {"chat_id": CHAT, "status": "skipped"}
    sql, params = cur.execute.call_args_list[0].args
    assert "e.enrollment_type = 'student' AND g.analytics_enabled AND j.attempts < %s" in sql
    assert params == (CHAT, 3)
    assert "interval '6 minutes'" in sql
    client.converse.assert_not_called()
    cur.fetchall.assert_not_called()


def test_invalid_tool_output_marks_job_and_run_failed_without_replacing_snapshot(worker):
    conn, cur, client, deps = worker
    reconnected = MagicMock()
    retry_cur = reconnected.cursor.return_value.__enter__.return_value
    deps["connect"] = MagicMock(side_effect=[conn, reconnected])
    client.converse.return_value = {"output": {"message": {"content": [{"text": "private error"}]}}}
    with pytest.raises(RuntimeError, match="model call or tool validation failed"):
        handle({"chat_id": CHAT}, **deps)
    queries = [call.args for call in cur.execute.call_args_list]
    assert not any("INSERT INTO conversation_analytics_snapshots" in sql for sql, _ in queries)
    failed = [call.args for call in retry_cur.execute.call_args_list]
    assert "SET status = 'failed', last_error" in failed[0][0]
    assert "UPDATE model_runs SET status = 'failed', error" in failed[1][0]
    assert "private" not in repr(failed)


def test_ineligible_job_is_marked_failed_without_a_model_call(worker):
    _, cur, client, deps = worker
    cur.fetchone.return_value = None
    assert handle({"chat_id": CHAT}, **deps)["status"] == "failed"
    sql, params = cur.execute.call_args.args
    assert "e.enrollment_type <> 'student' OR NOT g.analytics_enabled" in sql
    assert params[0].startswith("Permanent:")
    client.converse.assert_not_called()


def test_empty_transcript_is_terminal_without_a_model_call(worker):
    _, cur, client, deps = worker
    cur.fetchall.return_value = []
    assert handle({"chat_id": CHAT}, **deps)["status"] == "failed"
    assert any("Permanent: Completed chat has no conversation transcript" in call.args[1]
               for call in cur.execute.call_args_list)
    client.converse.assert_not_called()


def test_transcript_bound_preserves_recent_messages_and_marks_snapshot(worker):
    _, cur, client, deps = worker
    start = datetime(2026, 1, 1, tzinfo=timezone.utc)
    cur.fetchall.return_value = [("student", "old " * MAX_TRANSCRIPT_CHARS, start),
                                 ("student", "recent question", start + timedelta(seconds=10)),
                                 ("ai", "recent answer", start + timedelta(seconds=10))]
    assert handle({"chat_id": CHAT}, **deps)["status"] == "completed"
    prompt = client.converse.call_args.kwargs["messages"][0]["content"][0]["text"]
    transcript = prompt.split("TRANSCRIPT_START\n", 1)[1].split("\nTRANSCRIPT_END", 1)[0]
    assert transcript == "Practitioner: recent question\nPatient: recent answer"
    snapshot = next(params for sql, params in (call.args for call in cur.execute.call_args_list)
                    if "INSERT INTO conversation_analytics_snapshots" in sql)
    assert snapshot[2:4] == (2, 10)
    assert json.loads(snapshot[-1])["transcript_truncated"] is True
