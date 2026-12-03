import io
import json
from datetime import datetime, timedelta, timezone
from unittest.mock import MagicMock

import pytest

from helpers.conversation_analytics import RUBRIC_VERSION, TOOL_NAME, handle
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
    client.invoke_model.return_value = {"body": io.StringIO(json.dumps({
        "output": {"message": {"content": [{"toolUse": {"name": TOOL_NAME, "input": payload}}]}},
    }))}
    get_parameter = MagicMock(return_value="us.amazon.nova-lite-v1:0")
    region_client = MagicMock(return_value=client)
    deps = dict(connect=lambda: conn, get_parameter=get_parameter,
                client_for_region=region_client, region="ca-central-1")
    return conn, cur, client, deps


def test_analytics_alias_records_provenance_and_replaces_only_aggregates(worker):
    conn, cur, client, deps = worker
    assert handle({"session_id": CHAT}, **deps) == {"chat_id": CHAT, "status": "completed"}
    deps["get_parameter"].assert_called_once_with("/test/analytics")
    deps["client_for_region"].assert_called_once_with("us-east-1")
    request = client.invoke_model.call_args.kwargs
    assert request["modelId"] == "us.amazon.nova-lite-v1:0"
    body = json.loads(request["body"])
    assert body["toolConfig"]["toolChoice"] == {"tool": {"name": TOOL_NAME}}
    assert "Practitioner: private opening\nPatient: private answer" in body["messages"][0]["content"][0]["text"]
    queries = [call.args for call in cur.execute.call_args_list]
    assert "ORDER BY sent_at, sender_type" in next(sql for sql, _ in queries if "FROM messages" in sql)
    assert "nova-lite" in next(sql for sql, _ in queries if "INSERT INTO model_runs" in sql)
    snapshot = next(params for sql, params in queries if "INSERT INTO conversation_analytics_snapshots" in sql)
    assert snapshot == (CHAT, RUBRIC_VERSION, 1, 30, 60, 80, True, json.dumps({"rubric_version": RUBRIC_VERSION}))
    assert any("DELETE FROM conversation_metric_counts" in sql for sql, _ in queries)
    assert any("DELETE FROM conversation_recommendation_topics" in sql for sql, _ in queries)
    metric_rows, topic_rows = [call.args[1] for call in cur.executemany.call_args_list]
    assert metric_rows == [(CHAT, metric, 1) for metric in CONVERSATION_ANALYTICS_METRICS]
    assert topic_rows == [(CHAT, "empathy")]
    assert "private" not in repr(cur.mock_calls)
    assert conn.transaction.call_count == 2


def test_analytics_skips_when_no_eligible_claim(worker):
    _, cur, client, deps = worker
    cur.fetchone.return_value = None
    assert handle({"chat_id": CHAT}, **deps) == {"chat_id": CHAT, "status": "skipped"}
    sql = cur.execute.call_args.args[0]
    assert "e.enrollment_type <> 'preview' AND g.analytics_enabled" in sql
    assert "j.status IN ('pending', 'failed')" in sql
    client.invoke_model.assert_not_called()
    cur.fetchall.assert_not_called()


def test_invalid_tool_output_marks_job_and_run_failed_without_replacing_snapshot(worker):
    _, cur, client, deps = worker
    client.invoke_model.return_value = {"body": io.StringIO('{"irrelevant":"private error"}')}
    with pytest.raises(RuntimeError, match="model call or tool validation failed"):
        handle({"chat_id": CHAT}, **deps)
    queries = [call.args for call in cur.execute.call_args_list]
    assert not any("INSERT INTO conversation_analytics_snapshots" in sql for sql, _ in queries)
    assert "SET status = 'failed', last_error" in queries[-2][0]
    assert "UPDATE model_runs SET status = 'failed', error" in queries[-1][0]
    assert "private" not in repr(cur.mock_calls)
