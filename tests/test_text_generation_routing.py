"""Exercise the handler, registry, warm SSM cache and provenance together offline."""

import importlib
import json
from copy import deepcopy
from hashlib import sha256
from types import SimpleNamespace
from unittest.mock import Mock, call

import langchain_aws
import pytest

from helpers import conversation, debrief, debrief_runs, matching, vectorstore
from shared.models import catalogue
from shared.models.resolver import chat_configuration
from test_empathy_endpoint import Database, DroppableConnection

ORIGINAL_GET_RESPONSE = conversation.get_response
ORIGINAL_STREAMING_RESPONSE = conversation.generate_streaming_response
ORIGINAL_GENERATE_DEBRIEF = debrief.generate_debrief


SONNET = "claude-sonnet-4-6"
NOVA = "nova-2-lite"
HAIKU = "claude-haiku-5-5"
US = "us.anthropic.claude-sonnet-4-6"
CA = "ca.amazon.nova-2-lite-v1:0"


@pytest.fixture
def routing(monkeypatch):
    models = catalogue._CATALOGUE["models"]
    # Qualify alternative keys only in this offline fixture.
    monkeypatch.setitem(models, NOVA, {**models[NOVA], "enabled": True})
    for key, original in (("alternative-judge", HAIKU), ("alternative-sample", SONNET)):
        monkeypatch.setitem(models, key, {**deepcopy(models[original]), "parameter": key})
    slots = {"bedrock_llm": "/sonnet", NOVA: "/nova"}
    for name in ("SM_DB_CREDENTIALS", "RDS_PROXY_ENDPOINT", "EMBEDDING_MODEL_PARAM", "TABLE_NAME_PARAM"):
        monkeypatch.setenv(name, "test")
    monkeypatch.setenv("REGION", "eu-west-1")
    monkeypatch.setenv("MODEL_PARAMETERS", json.dumps(slots))
    main = importlib.import_module("main")
    db = Database()
    db.sql.executescript("""
        INSERT INTO chats VALUES ('chat-b','si-b','{"unrelated":456}');
        INSERT INTO student_interactions VALUES ('si-b','enrollment','persona-b');
        INSERT INTO personas VALUES ('persona-b','group','nova-2-lite',NULL,NULL,NULL);
    """)
    ssm = Mock()
    ssm.get_parameter.side_effect = lambda *, Name, WithDecryption: {
        "Parameter": {"Value": {"/sonnet": US, "/nova": CA}[Name]},
    }
    main.get_parameter.cache_clear()
    monkeypatch.setattr(main, "ssm_client", ssm)
    monkeypatch.setattr(main, "REGION", "eu-west-1")
    monkeypatch.setattr(main, "initialize_constants", Mock())
    monkeypatch.setattr(main, "connect_to_db", lambda: db)
    monkeypatch.setattr(main, "authorize_generation", lambda connect, email, mode, session, group, persona, is_super_admin=False: (None, session))
    monkeypatch.setattr(main, "get_system_prompt", lambda _: "system")
    monkeypatch.setattr(main, "get_persona_details", lambda _: ("patient", 42, "prompt", False))
    monkeypatch.setattr(main, "get_secret", lambda _: dict.fromkeys(("dbname", "username", "password", "port")))
    monkeypatch.setattr(matching, "fetch_org_thresholds", lambda _: {"key_question_threshold": 0.6})
    monkeypatch.setattr(matching, "cache_key_questions", Mock())
    monkeypatch.setattr(matching, "get_cached_key_questions", Mock(return_value=[]))
    monkeypatch.setattr(vectorstore, "get_vectorstore_retriever", Mock())
    monkeypatch.setattr(conversation, "get_response", Mock(return_value={"llm_output": "answer"}))
    monkeypatch.setattr(langchain_aws, "ChatBedrock", lambda **kwargs: SimpleNamespace(**kwargs))

    def request(mode=None, *, chat="chat", persona="persona", body=None, **query):
        return main.handler({
            "requestContext": {"authorizer": {"email": "authorized"}},
            "queryStringParameters": {
                "simulation_group_id": "group", "session_id": chat, "patient_id": persona,
                **({"mode": mode} if mode else {}), **query,
            },
            "body": json.dumps(body or {}),
        }, None)

    yield db, main, request, ssm
    main.get_parameter.cache_clear()
    db.sql.close()


def target(model):
    return model.model_id, model.region_name, model.streaming


def pin(db, chat):
    with db.cursor() as cur:
        config = chat_configuration(cur, chat)
    db.sql.execute("UPDATE chats SET config_snapshot=json_set(config_snapshot,'$.resolved',json(?)) WHERE chat_id=?",
                   (json.dumps(config), chat))
    return config


def test_interleaved_warm_chat_requests_keep_model_and_retriever_local(routing):
    _, _, request, ssm = routing
    observed = []

    def respond(**kwargs):
        model = kwargs["llm"]
        assert vectorstore.get_vectorstore_retriever.call_args.kwargs["llm"] is model
        observed.append(target(model))
        if len(observed) == 1:
            assert request("chat", chat="chat-b", persona="persona-b", stream="true")["statusCode"] == 200
            observed.append(target(model))
        return {"llm_output": "answer"}

    conversation.get_response.side_effect = respond
    assert request()["statusCode"] == 200
    assert observed == [(US, "us-east-1", False), (CA, "ca-central-1", True), (US, "us-east-1", False)]
    assert request()["statusCode"] == 200
    assert ssm.get_parameter.call_args_list == [
        call(Name="/sonnet", WithDecryption=True), call(Name="/nova", WithDecryption=True),
    ]


def test_pinned_and_live_chat_resolution_and_disabled_error(routing, monkeypatch):
    db, main, request, _ = routing
    pinned = pin(db, "chat")
    db.sql.execute("UPDATE organizations SET default_empathy_model_key='alternative-judge', default_base_model_key='nova-2-lite'")
    db.sql.execute("UPDATE simulation_groups SET empathy_sample_model_key='alternative-sample', debrief_model_key='nova-2-lite'")
    db.sql.execute("UPDATE personas SET base_model_key=NULL WHERE persona_id='persona-b'")
    with db.cursor() as cur:
        assert chat_configuration(cur, "chat") == pinned
        assert chat_configuration(cur, "chat-b")["models"] == {
            "base": NOVA, "debrief": NOVA, "empathy_judge": "alternative-judge",
            "empathy_sample": "alternative-sample",
        }
    for key, expected in (("chat", US), ("chat-b", CA)):
        assert request(chat=key)["statusCode"] == 200
        assert conversation.get_response.call_args.kwargs["llm"].model_id == expected

    db.sql.execute("UPDATE simulation_groups SET debrief_model_key=NULL, empathy_sample_model_key=NULL")
    db.sql.execute("UPDATE organizations SET default_empathy_model_key=NULL")
    assert request(chat="chat-b")["statusCode"] == 200
    assert conversation.get_response.call_args.kwargs["llm"].model_id == CA
    assert request(chat="chat")["statusCode"] == 200
    assert conversation.get_response.call_args.kwargs["llm"].model_id == US

    monkeypatch.setitem(catalogue._CATALOGUE["models"], SONNET, {**catalogue.get_entry(SONNET), "enabled": False})
    publish = Mock()
    monkeypatch.setattr(main, "publish_to_appsync", publish)
    response = request(stream="true")
    message = "Selected model is disabled."
    assert (response["statusCode"], json.loads(response["body"])) == (422, {"error": message})
    publish.assert_called_once_with("chat", {"type": "error", "content": message})
    assert conversation.get_response.call_count == 4


def test_matching_resolves_catalogue_default_not_persona_base(routing, monkeypatch):
    db, main, request, _ = routing
    pin(db, "chat-b")
    monkeypatch.setattr(main, "message_belongs_to_chat", Mock(return_value=True))
    match = Mock()
    monkeypatch.setattr(matching, "match_message_to_questions", match)
    assert request("match", chat="chat-b", persona="persona-b",
                   body={"message_id": "m", "message_content": "hello"})["statusCode"] == 200
    assert target(match.call_args.kwargs["matching_llm"]) == (US, "us-east-1", False)


@pytest.mark.parametrize("mode,field", [
    ("test_system_prompt", "base_model_key"), ("test_debrief", "debrief_model_key"),
])
@pytest.mark.parametrize("key", ["unknown", "llama3-70b", HAIKU, None])
def test_invalid_playground_override_fails_before_deployment(routing, mode, field, key):
    db, _, request, ssm = routing
    response = request(mode, body={field: key, "debrief_prompt": "preview"})
    assert response["statusCode"] == 400
    assert set(json.loads(response["body"])) == {"error"}
    ssm.get_parameter.assert_not_called()
    assert db.sql.execute("SELECT COUNT(*) FROM model_runs").fetchone() == (0,)


def test_playground_base_override_does_not_change_live_selection(routing):
    db, _, request, _ = routing
    for body, expected in (({"base_model_key": NOVA}, CA), ({}, US)):
        assert request("test_system_prompt", chat="test-123-a", body=body)["statusCode"] == 200
        assert conversation.get_response.call_args.kwargs["llm"].model_id == expected
    assert db.sql.execute("SELECT config_snapshot FROM chats WHERE chat_id='chat'").fetchone() == ('{"unrelated":123}',)


def test_debrief_and_preview_record_prompt_deployment_and_status(routing, monkeypatch):
    db, _, request, _ = routing
    pin(db, "chat")
    db.sql.execute("UPDATE simulation_groups SET debrief_model_key='nova-2-lite'")
    before = db.sql.execute("SELECT * FROM chats").fetchall()
    prompt_config = "Saved debrief rubric"
    monkeypatch.setattr(debrief, "fetch_debrief_prompt", lambda _: prompt_config)

    def generate(**kwargs):
        llm = kwargs["llm"]
        assert db.sql.execute("SELECT model_id, status FROM model_runs ORDER BY rowid DESC LIMIT 1").fetchone() == (
            llm.model_id, "running",
        )
        return {"summary": "unchanged response"}

    production = Mock(side_effect=generate)
    preview = Mock(side_effect=generate)
    monkeypatch.setattr(debrief, "generate_debrief", production)
    monkeypatch.setattr(debrief, "generate_test_debrief", preview)
    assert request("debrief", patient_mode="full_assessment")["statusCode"] == 200
    assert production.call_args.kwargs["matching_llm"].model_id == US
    preview_prompt = "Preview rubric"
    response = request("test_debrief", body={"debrief_prompt": preview_prompt, "debrief_model_key": NOVA})
    assert json.loads(response["body"]) == {"summary": "unchanged response"}
    assert request("test_debrief", body={"debrief_prompt": preview_prompt})["statusCode"] == 200
    assert production.call_args.kwargs["debrief_prompt"] == prompt_config
    assert preview.call_args.kwargs["debrief_prompt"] == preview_prompt
    production.side_effect = RuntimeError("private database contents")
    failed = request("debrief")
    assert (failed["statusCode"], json.loads(failed["body"])) == (500, {"error": "Internal server error"})

    rows = db.sql.execute("SELECT purpose, model_key, model_id, region, prompt_version, status, "
                          "idempotency_key FROM model_runs ORDER BY rowid").fetchall()
    saved_hash = sha256(prompt_config.encode()).hexdigest()
    preview_hash = sha256(preview_prompt.encode()).hexdigest()
    assert [row[:-1] for row in rows] == [
        ("debrief", SONNET, US, "us-east-1", saved_hash, "succeeded"),
        ("debrief", NOVA, CA, "ca-central-1", preview_hash, "succeeded"),
        ("debrief", SONNET, US, "us-east-1", preview_hash, "succeeded"),
        ("debrief", SONNET, US, "us-east-1", saved_hash, "failed"),
    ]
    assert len({row[-1] for row in rows}) == 4
    assert db.sql.execute("SELECT * FROM chats").fetchall() == before


MODEL = {"key": SONNET, "id": US, "region": "us-east-1"}


def run_status(db):
    return db.sql.execute("SELECT status, error FROM model_runs").fetchall()


def test_debrief_run_reacquires_dropped_connection_without_stranding_running(routing):
    db, _, _, _ = routing
    connections = []

    def connect():
        connections.append(DroppableConnection(db))
        return connections[-1]

    with debrief_runs.record_debrief_run(connect, "chat", MODEL, "prompt") as (tracker, finish):
        for connection in connections:
            connection.dead = True
        finish({"summary": "ok"})
    assert run_status(db) == [("succeeded", None)]


def test_debrief_provenance_failure_is_logged_and_does_not_raise(routing, caplog):
    db, _, _, _ = routing
    connections = []

    def connect():
        connections.append(DroppableConnection(db, dead=len(connections) == 1))
        return connections[-1]

    with debrief_runs.record_debrief_run(connect, "chat", MODEL, "private prompt") as (_, finish):
        finish({"summary": "ok"})
    assert "Could not record debrief run status (Error)" in caplog.text
    assert "private prompt" not in caplog.text and "UPDATE" not in caplog.text
    assert run_status(db) == [("running", None)]


def test_debrief_exception_marks_run_failed_via_fresh_connection(routing):
    db, _, _, _ = routing
    connections = []

    def connect():
        connections.append(DroppableConnection(db))
        return connections[-1]

    with pytest.raises(RuntimeError):
        with debrief_runs.record_debrief_run(connect, "chat", MODEL, "prompt"):
            for connection in connections:
                connection.dead = True
            raise RuntimeError("boom")
    assert run_status(db) == [("failed", "Debrief generation failed")]


@pytest.mark.parametrize("component,result,status", [
    ("match_submissions", {"summary": "ok"}, "succeeded"),
    ("evaluate_rationales_parallel", {"summary": "ok"}, "succeeded"),
    ("generate_batch_rewrites", {"summary": "ok"}, "failed"),
    ("generate_debrief_llm", {"summary": "ok"}, "failed"),
    (None, {"error": "No chat transcript found"}, "failed"),
])
def test_debrief_run_status_reflects_only_the_debrief_model(routing, component, result, status):
    db, _, _, _ = routing
    with debrief_runs.record_debrief_run(lambda: db, "chat", MODEL, "prompt") as (tracker, finish):
        if component:
            tracker.record(component, "failure")
        finish(result)
    assert run_status(db)[0][0] == status


def test_batch_rewrite_llm_failure_is_visible_to_the_tracker():
    tracker = debrief_runs._RunTracker()
    llm = Mock()
    llm.invoke.side_effect = RuntimeError("down")
    candidate = {"message_content": "m", "question_id": "q", "question_text": "t",
                 "evaluation_criteria": "c", "similarity_score": 0.9}
    assert debrief.generate_batch_rewrites([candidate], llm, tracker=tracker) == []
    assert tracker.debrief_model_failed


@pytest.mark.parametrize("call", [
    lambda: ORIGINAL_GET_RESPONSE(
        query="hello", patient_name="p", llm=Mock(), history_aware_retriever=Mock(), table_name="t",
        session_id="s", system_prompt="s", patient_age="1", patient_prompt="p", llm_completion=False,
        embeddings_model=Mock(), ddb_table_name="t", output_guardrail=False),
    lambda: ORIGINAL_STREAMING_RESPONSE(
        Mock(), "hello", "s", "p", "1", "p", embeddings_model=Mock(), ddb_table_name="t", output_guardrail=False),
    lambda: ORIGINAL_GENERATE_DEBRIEF(
        "s", "g", "p", Mock(), "prompt", embeddings_model=Mock(), ddb_table_name="t",
        patient_mode="full_assessment"),
])
def test_matching_required_without_matching_llm_raises(call):
    with pytest.raises(ValueError, match="matching_llm is required"):
        call()
