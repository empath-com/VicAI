"""Exercise the API Gateway entry point, real scoring engine and persistence offline."""

import importlib
import json
import sqlite3
from contextlib import contextmanager
from unittest.mock import Mock

import pytest
import psycopg

from shared.evaluation_tool_specs import CARE_CRITERIA, get_schema_snapshot
from shared.models.resolver import chat_configuration


MID = "e16528f9-8c76-404d-9f8c-bb41833c9aa8"
EMAIL = "learner@example.test"
POINT = {"kind": "improve", "count": 1, "point": "Ask about concerns"}


class Database:
    """Relational in-memory double. Adapt PostgreSQL-only locking/JSON operations."""

    def __init__(self):
        self.sql = sqlite3.connect(":memory:", isolation_level=None)
        self.queries = []
        self.sql.executescript("""
            CREATE TABLE messages(message_id, chat_id, sender_type, message_content, empathy_evaluation);
            CREATE TABLE chats(chat_id, student_interaction_id, config_snapshot);
            CREATE TABLE student_interactions(student_interaction_id, enrollment_id, persona_id);
            CREATE TABLE enrollments(enrollment_id, user_id, simulation_group_id);
            CREATE TABLE personas(persona_id, simulation_group_id, base_model_key, voice_module_key, voice_model_key,
                    output_guardrail);
            CREATE TABLE users(user_id, user_email);
            CREATE TABLE organizations(organization_id, default_empathy_model_key, default_empathy_sample_model_key,
                    user_role, ai_persona, default_base_model_key, default_debrief_model_key,
                    default_output_guardrail);
            CREATE TABLE simulation_groups(simulation_group_id, organization_id, empathy_enabled, empathy_tool_override,
                    empathy_model_key, empathy_sample_model_key, empathy_prompt_override, debrief_model_key,
                    output_guardrail);
            CREATE TABLE empathy_prompt_history(history_id, organization_id, empathy_tool, prompt_content, created_at);
            CREATE TABLE model_runs(run_id PRIMARY KEY, message_id, chat_id, purpose, model_key, model_id,
                region, prompt_version, schema_version, sample_model_key, sample_point, sample_count,
                status, error, idempotency_key UNIQUE, created_at DEFAULT CURRENT_TIMESTAMP);
            INSERT INTO chats VALUES ('chat','si','{"unrelated":123}');
            INSERT INTO student_interactions VALUES ('si','enrollment','persona');
            INSERT INTO enrollments VALUES ('enrollment','user','group');
            INSERT INTO personas VALUES ('persona','group',NULL,NULL,NULL,NULL);
            INSERT INTO organizations VALUES ('org',NULL,NULL,NULL,NULL,NULL,NULL,NULL);
            INSERT INTO simulation_groups VALUES ('group','org',1,NULL,NULL,NULL,NULL,NULL,NULL);
        """)
        self.sql.execute("INSERT INTO messages VALUES (?,'chat','student','Tell me more.',NULL)", (MID,))
        self.sql.execute("INSERT INTO users VALUES ('user',?)", (EMAIL,))

    @contextmanager
    def transaction(self):
        self.sql.execute("BEGIN")
        with self.sql:
            yield

    @contextmanager
    def cursor(self):
        cursor = self.sql.cursor()
        db = self

        class Adapter:
            def execute(self, query, args=()):
                q = " ".join(query.split())
                db.queries.append(q)
                if "FROM messages target" in q:
                    return cursor.execute("SELECT message_id, sender_type, message_content, '' FROM messages "
                                          "WHERE message_id = ?", (args[2],))
                q = q.replace("FOR UPDATE OF m", "").replace("::text", "").replace("::uuid", "")
                q = q.replace("c.config_snapshot ? 'resolved'", "json_type(c.config_snapshot, '$.resolved') IS NOT NULL")
                q = q.replace("clock_timestamp() - interval '16 minutes'", "datetime('now','-16 minutes')")
                q = q.replace("jsonb_set(", "json_set(").replace("ARRAY[%s][]", "'$.' || %s")
                q = q.replace(", %s::jsonb) WHERE", ", json(%s)) WHERE").replace("::jsonb", "")
                q = q.replace("config_snapshot - %s", "json_remove(config_snapshot, '$.' || %s)")
                return cursor.execute(q.replace("%s", "?"), args)

            def fetchone(self):
                row = cursor.fetchone()
                if row is None:
                    return None
                return tuple(json.loads(x) if isinstance(x, str) and x.startswith("{") else x for x in row)

            fetchall = cursor.fetchall

            @property
            def rowcount(self):
                return cursor.rowcount

        try:
            yield Adapter()
        finally:
            cursor.close()


def judge_response(**kwargs):
    scores = dict.fromkeys(CARE_CRITERIA, 3)
    scores.update(
        judge_reasoning={"evidence_summary": "An invitation.", "overall_assessment": "Supportive.",
                         "criterion_justifications": [{"criterion": k, "justification": "Limited evidence."}
                                                      for k in CARE_CRITERIA]},
        feedback={"strengths": [], "forward_target": "Ask about concerns.",
                  "improvement_suggestions": [POINT["point"]], "sample_requests": [POINT.copy()]},
    )
    name = kwargs["toolConfig"]["toolChoice"]["tool"]["name"]
    return {"stopReason": "tool_use", "output": {"message": {"content": [{"toolUse": {"name": name, "input": scores}}]}}}


@pytest.fixture
def api(monkeypatch):
    for key in ("SM_DB_CREDENTIALS", "RDS_PROXY_ENDPOINT", "BEDROCK_LLM_PARAM",
                "EMPATHY_MODEL_PARAM", "EMBEDDING_MODEL_PARAM", "TABLE_NAME_PARAM"):
        monkeypatch.setenv(key, key)
    monkeypatch.setenv("REGION", "ca-central-1")
    monkeypatch.delenv("MODEL_PARAMETERS", raising=False)
    main = importlib.import_module("main")
    db = Database()
    judge = Mock()
    judge.converse.side_effect = judge_response
    sample = Mock()
    payload = dict(POINT, samples=[{"suggested_response": "What concerns you?", "rationale": "Invites detail."}])
    sample.converse.return_value = {"stopReason": "end_turn", "output": {"message": {"content": [
        {"text": json.dumps(payload)}]}}}
    ids = {"BEDROCK_LLM_PARAM": "us.sample-sonnet", "EMPATHY_MODEL_PARAM": "ca.judge"}
    fetch = Mock(side_effect=ids.__getitem__)
    monkeypatch.setattr(main, "get_parameter", fetch)
    monkeypatch.setattr(main, "REGION", "ca-central-1")
    monkeypatch.setattr(main, "bedrock_runtime", judge)
    monkeypatch.setattr(main.boto3, "client", Mock(return_value=sample))
    monkeypatch.setattr(main, "connect_to_db", lambda: db)
    monkeypatch.setattr(main, "initialize_constants", Mock(side_effect=AssertionError("Entered chat dispatch")))

    def call(*, email=EMAIL, path_key="resource", **params):
        event = {path_key: "/stage/student/empathy_evaluation", "requestContext": {"authorizer": {"email": email}},
                 "queryStringParameters": {"message_id": MID, **params}}
        result = main.handler(event, None)
        return result["statusCode"], json.loads(result["body"])

    yield db, call, judge, sample, fetch, ids
    db.sql.close()


@pytest.mark.parametrize("params,status", [
    ({"email": "other@example.test", "student_email": EMAIL}, 403),
    ({"email": None}, 401),
    ({"message_id": "not-a-uuid"}, 400),
    ({"message_id": "a9b91ddf-1ff9-43b1-b0f2-4c72c5d53e11"}, 404),
])
def test_authorized_owner_and_message_required(api, params, status):
    db, call, judge, sample, fetch, _ = api
    assert call(**params)[0] == status
    db.sql.execute("UPDATE messages SET sender_type='ai'")
    assert call()[0] == 422
    assert not (judge.converse.called or sample.converse.called or fetch.called)


def test_disabled_and_kickoff_do_not_resolve_invalid_config(api):
    db, call, _, _, fetch, _ = api
    db.sql.execute("UPDATE simulation_groups SET empathy_enabled=0, empathy_tool_override='BROKEN'")
    assert call() == (200, {"empathy_evaluation": None, "skipped": "empathy_disabled"})
    db.sql.execute("UPDATE simulation_groups SET empathy_enabled=1")
    db.sql.execute("UPDATE messages SET message_content='Begin the conversation as the patient'")
    assert call()[1]["skipped"] is True
    fetch.assert_not_called()


def test_invalid_catalogue_selection_or_equal_deployment_rejected(api):
    db, call, judge, sample, _, ids = api
    db.sql.execute("UPDATE organizations SET default_empathy_sample_model_key='unknown-key'")
    assert call()[0] == 422
    db.sql.execute("UPDATE simulation_groups SET empathy_sample_model_key='claude-sonnet-4-6'")
    ids["BEDROCK_LLM_PARAM"] = ids["EMPATHY_MODEL_PARAM"]
    assert call()[0] == 422
    ids["BEDROCK_LLM_PARAM"] = "us.judge"
    assert call()[0] == 422
    assert not (judge.converse.called or sample.converse.called)


def test_pass_provenance_replay_and_force(api):
    db, call, judge, sample, fetch, ids = api
    status, result = call(path_key="path")
    assert status == 200, result
    ev = result["empathy_evaluation"]
    assert set(result) == {"empathy_evaluation", "summary", "empathy_feedback_markdown"}
    assert result["summary"] == {"criteria_hit": 30, "max_per_message": 50}
    assert (ev["judge_model"], ev["example_model"]) == (ids["EMPATHY_MODEL_PARAM"], ids["BEDROCK_LLM_PARAM"])
    snapshot = get_schema_snapshot("CARE")
    assert (ev["schema_identifier"], ev["schema_version"]) == (snapshot["identifier"], snapshot["version"])
    rows = db.sql.execute("SELECT run_id, purpose, model_key, region, sample_point, sample_count, status "
                          "FROM model_runs ORDER BY rowid").fetchall()
    assert rows == [(ev["run_id"], "empathy_evaluation", "claude-haiku-5-5", "ca-central-1", None, None, "succeeded"),
                    (ev["sample_run_ids"]["0"], "empathy_evaluation", "claude-sonnet-4-6", "us-east-1", 0, 1, "succeeded")]
    assert db.sql.execute("SELECT DISTINCT sample_model_key FROM model_runs").fetchall() == [("claude-sonnet-4-6",)]
    assert json.loads(db.sql.execute("SELECT config_snapshot FROM chats").fetchone()[0]) == {"unrelated": 123}
    fetch.reset_mock()
    assert call() == (200, result)
    fetch.assert_not_called()
    judge.converse.assert_called_once()
    sample.converse.assert_called_once()
    db.sql.execute("UPDATE organizations SET default_empathy_sample_model_key='claude-sonnet-4-6'")
    _, forced = call(force="true")
    assert forced["empathy_evaluation"]["run_id"] != ev["run_id"]
    assert forced["empathy_evaluation"]["example_model"] == ids["BEDROCK_LLM_PARAM"]
    assert db.sql.execute("SELECT COUNT(DISTINCT idempotency_key) FROM model_runs").fetchone() == (4,)
    assert not any(word in " ".join(db.queries).lower() for word in ("sessions", "student_sent", "time_sent"))


def test_failed_samples_visible_pinned_retry_and_concurrent_claim(api):
    db, call, judge, sample, fetch, ids = api
    sample_success = sample.converse.return_value
    sample.converse.return_value = {"stopReason": "end_turn", "output": {"message": {"content": [{"text": "{}"}]}}}
    concurrent = []

    def overlap(**kwargs):
        concurrent.append(call(force="true"))
        return judge_response(**kwargs)

    judge.converse.side_effect = overlap
    status, failed = call()
    assert status == 502 and failed["status"] == "failed"
    assert concurrent[0][0] == 409 and concurrent[0][1]["run_id"] == failed["run_id"]
    assert db.sql.execute("SELECT status, error FROM model_runs").fetchall() == [
        ("failed", failed["error"]), ("failed", failed["error"])]
    assert db.sql.execute("SELECT empathy_evaluation FROM messages").fetchone() == (None,)
    ids["EMPATHY_MODEL_PARAM"] = "ca.changed"
    db.sql.execute("UPDATE simulation_groups SET empathy_tool_override='PRISM', "
                   "empathy_prompt_override='New rubric {patient_context} {user_text}'")
    judge.converse.side_effect = judge_response
    sample.converse.return_value = sample_success
    fetch.reset_mock()
    status, body = call()
    assert status == 200 and body["empathy_evaluation"]["judge_model"] == "ca.judge"
    fetch.assert_not_called()
    assert body["empathy_evaluation"]["run_id"] != failed["run_id"]
    assert judge.converse.call_count == sample.converse.call_count == 2


def test_fresh_and_forced_empathy_runs_use_chat_pin(api):
    db, call, judge, sample, fetch, ids = api
    with db.cursor() as cur:
        config = chat_configuration(cur, "chat")
    db.sql.execute("UPDATE chats SET config_snapshot=json_set(config_snapshot,'$.resolved',json(?))",
                   (json.dumps(config),))
    db.sql.execute("UPDATE simulation_groups SET empathy_model_key='invalid-live-judge'")
    db.sql.execute("UPDATE organizations SET default_empathy_sample_model_key='invalid-live-sample'")

    for params in ({}, {"force": "true"}):
        status, response = call(**params)
        assert status == 200
        evaluation = response["empathy_evaluation"]
        assert (evaluation["judge_model"], evaluation["example_model"]) == (
            ids["EMPATHY_MODEL_PARAM"], ids["BEDROCK_LLM_PARAM"],
        )
    assert judge.converse.call_count == sample.converse.call_count == 2
    assert {args[0] for args, _ in fetch.call_args_list} == set(ids)


def test_organization_roles_and_prompt_tool_are_used_together(api):
    db, call, judge, sample, _, _ = api
    db.sql.execute("UPDATE organizations SET user_role='Nursing Student', ai_persona='Client'")
    db.sql.execute("UPDATE simulation_groups SET empathy_tool_override='PRISM', empathy_prompt_override='Invalid'")
    db.sql.execute("INSERT INTO empathy_prompt_history VALUES "
                   "('history','org','CARE','Judge a {practitioner_role}: {patient_context} {user_text}',CURRENT_TIMESTAMP)")
    assert call()[0] == 200
    request = judge.converse.call_args.kwargs
    assert "Judge a Nursing Student" in request["system"][0]["text"]
    assert "Nursing Student" in request["toolConfig"]["tools"][0]["toolSpec"]["description"]
    assert "Nursing Student: Tell me more." in sample.converse.call_args.kwargs["messages"][0]["content"][0]["text"]


def test_abandoned_claim_is_recovered(api):
    db, call, judge, sample, _, _ = api
    # Model a hard invocation timeout, outside the normal Exception failure path.
    sample.converse.side_effect = KeyboardInterrupt
    with pytest.raises(KeyboardInterrupt):
        call()
    assert call()[0] == 409
    db.sql.execute("UPDATE model_runs SET created_at=datetime('now','-17 minutes')")
    sample.converse.side_effect = None
    assert call()[0] == 200
    assert db.sql.execute("SELECT status FROM model_runs ORDER BY rowid").fetchall() == [
        ("failed",), ("failed",), ("succeeded",), ("succeeded",)]
    assert judge.converse.call_count == sample.converse.call_count == 2


def test_failed_force_keeps_last_completed_evaluation(api):
    _, call, _, sample, _, _ = api
    stored = call()
    sample.converse.return_value = {}
    assert call(force="true")[0] == 502
    assert call() == stored
    assert sample.converse.call_count == 2


class DroppableConnection:
    """Delegates to the database until the pooled connection is dropped."""

    def __init__(self, db, dead=False):
        self.db, self.dead = db, dead

    def _check(self):
        if self.dead:
            raise psycopg.Error("connection is lost")

    def cursor(self):
        self._check()
        return self.db.cursor()

    def transaction(self):
        self._check()
        return self.db.transaction()


def test_dropped_connection_during_bedrock_is_reacquired(api, monkeypatch):
    db, call, judge, sample, _, _ = api
    connections = []

    def connect():
        connections.append(DroppableConnection(db))
        return connections[-1]

    def drop_then_judge(**kwargs):
        for connection in connections:
            connection.dead = True
        return judge_response(**kwargs)

    monkeypatch.setattr(importlib.import_module("main"), "connect_to_db", connect)
    judge.converse.side_effect = drop_then_judge
    status, body = call()
    assert status == 200, body
    assert len(connections) > 1 and all(c.dead for c in connections[:2])
    assert db.sql.execute("SELECT status FROM model_runs").fetchall() == [("succeeded",), ("succeeded",)]


def test_persistence_failure_marks_runs_failed_via_fresh_connection(api, monkeypatch):
    db, call, _, _, _, _ = api
    connections = []

    def connect():
        # Calls: claim, context load, sample running, sample finished, final persistence, cleanup.
        connections.append(DroppableConnection(db, dead=len(connections) == 4))
        return connections[-1]

    monkeypatch.setattr(importlib.import_module("main"), "connect_to_db", connect)
    status, body = call()
    assert status == 502 and body["status"] == "failed"
    assert len(connections) == 6
    assert db.sql.execute("SELECT status FROM model_runs").fetchall() == [("failed",), ("succeeded",)]
    assert db.sql.execute("SELECT empathy_evaluation FROM messages").fetchone() == (None,)
    # The pending snapshot stays so a retry can reuse the pinned configuration.
    assert "empathy_pending" in db.sql.execute("SELECT config_snapshot FROM chats").fetchone()[0]
    assert "connection is lost" not in json.dumps(body)
