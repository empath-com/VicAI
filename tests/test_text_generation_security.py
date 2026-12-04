"""Verify text-generation authorization and trusted callback routing offline."""

from contextlib import contextmanager
import importlib
import json
import sqlite3
import sys
from unittest.mock import Mock, call
from uuid import UUID

import psycopg
import pytest
from botocore.exceptions import ClientError

from helpers import conversation, debrief, matching, streaming, vectorstore


GROUP = str(UUID(int=1))
PERSONA = str(UUID(int=2))
CHAT = str(UUID(int=3))
OTHER = str(UUID(int=4))
MESSAGE = str(UUID(int=5))
OTHER_PERSONA = str(UUID(int=6))
NO_ORG_GROUP = str(UUID(int=7))
NO_ORG_PERSONA = str(UUID(int=8))
PLAYGROUND = "test-1700000000000-abc123"


@pytest.fixture
def db():
    # Execute the authorization joins against fixture data; adapt PostgreSQL
    # array membership and UUID adaptation for this in-memory SQLite fixture.
    sql = sqlite3.connect(":memory:")
    sql.executescript("""
        CREATE TABLE users(user_id, user_email, organization_id, roles);
        INSERT INTO users VALUES
            ('1', 'student', 'a', '["student"]'),
            ('2', 'other_student', 'a', '["student"]'),
            ('3', 'creator', 'a', '["instructor"]'),
            ('4', 'assigned', 'a', '["instructor"]'),
            ('5', 'enrolled', 'a', '["instructor"]'),
            ('6', 'other_instructor', 'a', '["instructor"]'),
            ('7', 'admin', 'a', '["admin"]'),
            ('8', 'other_admin', 'b', '["admin","instructor"]'),
            ('9', 'moved', 'b', '["instructor"]'),
            ('10', 'dual', NULL, '["admin","instructor"]');
        CREATE TABLE simulation_groups(simulation_group_id, organization_id, created_by);
        CREATE TABLE personas(persona_id, simulation_group_id);
        CREATE TABLE group_instructors(simulation_group_id, user_id);
        CREATE TABLE enrollments(enrollment_id, user_id, simulation_group_id, enrollment_type);
        CREATE TABLE student_interactions(student_interaction_id, persona_id, enrollment_id);
        CREATE TABLE chats(chat_id, student_interaction_id);
        CREATE TABLE messages(message_id, chat_id);
    """)
    for query, params in [
        ("INSERT INTO simulation_groups VALUES (?, 'a', '3')", (GROUP,)),
        ("INSERT INTO simulation_groups VALUES (?, 'a', '3')", (OTHER,)),
        ("INSERT INTO simulation_groups VALUES (?, NULL, '10')", (NO_ORG_GROUP,)),
        ("INSERT INTO personas VALUES (?, ?)", (NO_ORG_PERSONA, NO_ORG_GROUP)),
        ("INSERT INTO group_instructors VALUES (?, '9')", (GROUP,)),
        ("INSERT INTO personas VALUES (?, ?)", (PERSONA, GROUP)),
        ("INSERT INTO personas VALUES (?, ?)", (OTHER_PERSONA, OTHER)),
        ("INSERT INTO group_instructors VALUES (?, '4'), (?, '8')", (GROUP, GROUP)),
        ("INSERT INTO enrollments VALUES ('1', '1', ?, 'student'), ('2', '5', ?, 'instructor')", (GROUP, GROUP)),
        ("INSERT INTO student_interactions VALUES ('1', ?, '1')", (PERSONA,)),
        ("INSERT INTO chats VALUES (?, '1')", (CHAT,)),
        ("INSERT INTO messages VALUES (?, ?), (?, ?)", (MESSAGE, CHAT, OTHER, OTHER)),
    ]:
        sql.execute(query, params)

    @contextmanager
    def cursor():
        cur = sql.cursor()

        def execute(query, params):
            query = query.replace("%s", "?")
            for role in ("admin", "instructor"):
                query = query.replace(f"'{role}' = ANY(u.roles)", f"'{role}' IN (SELECT value FROM json_each(u.roles))")
            cur.execute(query, tuple(str(p) if isinstance(p, UUID) else p for p in params))

        def fetchone():
            row = cur.fetchone()
            if row is not None and len(row) == 3:
                return (row[0], UUID(row[1]), UUID(row[2]))
            return row

        try:
            yield Mock(execute=execute, fetchone=fetchone)
        finally:
            cur.close()

    yield Mock(cursor=cursor)
    sql.close()


@pytest.fixture
def app(monkeypatch, db):
    from contextlib import nullcontext
    from helpers import debrief_runs

    for key in ("SM_DB_CREDENTIALS", "REGION", "RDS_PROXY_ENDPOINT", "BEDROCK_LLM_PARAM",
                "EMBEDDING_MODEL_PARAM", "TABLE_NAME_PARAM"):
        monkeypatch.setenv(key, "test")
    main = importlib.import_module("main")
    for module, name, result in [
        (main, "initialize_constants", None),
        (main, "connect_to_db", db),
        (main, "_selected_key", "claude-sonnet-4-6"),
        (main, "_text_deployment", {"key": "claude-sonnet-4-6", "id": "test", "region": "test"}),
        (main, "get_text_model", Mock()),
        (debrief, "fetch_debrief_prompt", "system"),
        (debrief_runs, "record_debrief_run", nullcontext((None, Mock()))),
        (main, "get_system_prompt", "system"),
        (main, "get_persona_details", ("patient", 42, "prompt", False)),
        (main, "get_secret", dict.fromkeys(("dbname", "username", "password", "port"))),
        (conversation, "get_response", {"llm_output": "answer"}),
        (vectorstore, "get_vectorstore_retriever", None),
        (matching, "fetch_org_thresholds", {"key_question_threshold": 0.6}),
        (matching, "cache_key_questions", None),
        (matching, "get_cached_key_questions", []),
        (matching, "match_message_to_questions", None),
        (debrief, "generate_debrief", {}),
        (debrief, "generate_test_debrief", {}),
    ]:
        monkeypatch.setattr(module, name, Mock(return_value=result))
    monkeypatch.setattr(main, "_socket_callback_url", None)
    monkeypatch.setattr(streaming, "_stream_callback_url", None)
    monkeypatch.setattr(streaming.get_cognito_token, "current_token", None, raising=False)
    return main


def event(mode=None, email="student", **query):
    session = PLAYGROUND if mode == "test_system_prompt" else CHAT
    params = {"session_id": session, "simulation_group_id": GROUP, "patient_id": PERSONA, **query}
    if mode is not None:
        params["mode"] = mode
    body = {"message_id": MESSAGE, "message_content": "hello"} if mode == "match" else {"debrief_prompt": "test"}
    return {
        "requestContext": {"authorizer": {"email": email, "userId": "cognito-sub"}},
        "queryStringParameters": params,
        "body": json.dumps(body),
    }


@pytest.mark.parametrize("mode", [None, "chat", "match", "debrief", "unknown-mode"])
@pytest.mark.parametrize("email,query,status", [
    ("student", {}, 200),
    ("other_student", {}, 403),
    ("student", {"simulation_group_id": OTHER}, 403),
    ("student", {"patient_id": OTHER}, 403),
    ("student", {"session_id": OTHER}, 404),
])
def test_student_modes(app, mode, email, query, status):
    response = app.handler(event(mode, email, **query), None)
    assert response["statusCode"] == status
    if status != 200:
        assert json.loads(response["body"]) == {"error": "Chat not found" if status == 404 else "Forbidden"}
        app.initialize_constants.assert_not_called()
        return
    target = {"match": matching.match_message_to_questions, "debrief": debrief.generate_debrief}.get(
        mode, conversation.get_response
    )
    assert target.call_args.kwargs["session_id"] == CHAT


@pytest.mark.parametrize("mode", ["test_debrief", "test_system_prompt"])
@pytest.mark.parametrize("email,status", [
    ("creator", 200), ("assigned", 200), ("enrolled", 200), ("admin", 200),
    ("other_instructor", 403), ("other_admin", 403), ("student", 403),
])
def test_playground_roles(app, mode, email, status):
    response = app.handler(event(mode, email), None)
    assert response["statusCode"] == status
    target = debrief.generate_test_debrief if mode == "test_debrief" else conversation.get_response
    if status == 200:
        session_id = target.call_args.kwargs["session_id"]
        if mode == "test_debrief":
            assert session_id == CHAT
        else:
            assert session_id.startswith("playground-")
    else:
        app.initialize_constants.assert_not_called()
        target.assert_not_called()


@pytest.mark.parametrize("mode,query,status", [
    ("test_debrief", {"session_id": OTHER}, 404),
    ("test_debrief", {"patient_id": OTHER}, 403),
    ("test_debrief", {"simulation_group_id": OTHER}, 403),
    ("test_debrief", {"simulation_group_id": OTHER, "patient_id": OTHER_PERSONA}, 403),
    ("test_system_prompt", {"session_id": CHAT}, 403),
    ("test_system_prompt", {"patient_id": OTHER}, 403),
    ("test_system_prompt", {"simulation_group_id": OTHER}, 403),
])
def test_playground_rejects_out_of_scope_resources(app, mode, query, status):
    assert app.handler(event(mode, "creator", **query), None)["statusCode"] == status
    app.initialize_constants.assert_not_called()


def test_playground_denies_instructor_moved_to_another_organization(app):
    # 'moved' is still in group_instructors but now belongs to organization b.
    assert app.handler(event("test_system_prompt", "moved"), None)["statusCode"] == 403
    app.initialize_constants.assert_not_called()


def test_playground_allows_admin_creator_of_organization_less_group(app):
    request = event("test_system_prompt", "dual", simulation_group_id=NO_ORG_GROUP, patient_id=NO_ORG_PERSONA)
    assert app.handler(request, None)["statusCode"] == 200


@pytest.mark.parametrize("email", ["claim_only", "other_admin"])
def test_playground_allows_super_admin_claim(app, email):
    request = event("test_system_prompt", email)
    request["requestContext"]["authorizer"]["cognitoGroups"] = json.dumps(["superadmin"])
    assert app.handler(request, None)["statusCode"] == 200


def test_playground_ignores_malformed_super_admin_claim(app):
    request = event("test_system_prompt", "other_admin")
    request["requestContext"]["authorizer"]["cognitoGroups"] = "not json"
    assert app.handler(request, None)["statusCode"] == 403


def test_playground_does_not_share_history_between_callers(app):
    for email in ("creator", "assigned", "creator"):
        assert app.handler(event("test_system_prompt", email), None)["statusCode"] == 200
    first, second, repeat = (c.kwargs["session_id"] for c in conversation.get_response.call_args_list)
    assert first == repeat != second


def test_match_rejects_message_outside_owned_chat(app):
    request = event("match")
    request["body"] = json.dumps({"message_id": OTHER, "message_content": "hello"})
    assert app.handler(request, None)["statusCode"] == 403
    matching.fetch_org_thresholds.assert_not_called()
    matching.match_message_to_questions.assert_not_called()


def test_missing_identity_and_db_failure_fail_closed(app):
    assert app.handler(event(email=None), None)["statusCode"] == 403
    app.connect_to_db.assert_not_called()
    app.connect_to_db.side_effect = psycopg.Error("database unavailable")
    assert app.handler(event(), None)["statusCode"] == 403
    app.initialize_constants.assert_not_called()


def test_async_debrief_does_not_require_api_authorization(app):
    from helpers import debrief_runs

    request = event("debrief")
    del request["requestContext"]
    assert app.handler(request, None)["statusCode"] == 200
    # Run provenance receives the connect callable; API authorization never connects.
    app.connect_to_db.assert_not_called()
    assert debrief_runs.record_debrief_run.call_args.args[0] is app.connect_to_db
    assert debrief.generate_debrief.call_args.kwargs["session_id"] == CHAT


@pytest.mark.parametrize("value", ["trusted", "missing", "empty"])
def test_socket_stream_uses_only_trusted_callback(app, monkeypatch, caplog, value):
    param = "/Test/SocketCallbackUrl"
    monkeypatch.setenv("SOCKET_CALLBACK_URL_PARAM", param)
    monkeypatch.delenv("APPSYNC_GRAPHQL_URL", raising=False)
    monkeypatch.setattr(streaming, "_stream_callback_token", "callback-test-token")
    ssm = Mock()
    if value == "missing":
        ssm.get_parameter.side_effect = ClientError({"Error": {"Code": "ParameterNotFound"}}, "GetParameter")
    else:
        ssm.get_parameter.return_value = {"Parameter": {"Value": "http://socket.internal" if value == "trusted" else " "}}
    monkeypatch.setattr(app, "ssm_client", ssm)
    requests = Mock()
    monkeypatch.setitem(sys.modules, "requests", requests)
    data = {"type": "chunk", "content": "answer"}

    def generate(**kwargs):
        assert kwargs["stream"] is True
        streaming.publish_to_appsync(kwargs["session_id"], data)
        return {"llm_output": "answer"}

    conversation.get_response.side_effect = generate
    request = event(stream="true", stream_callback_url="https://untrusted.invalid")
    request["headers"] = {"Authorization": "Bearer student-token"}
    assert app.handler(request, None)["statusCode"] == 200
    assert app.handler(request, None)["statusCode"] == 200
    if value == "trusted":
        ssm.get_parameter.assert_called_once_with(Name=param)
        assert requests.post.call_args_list == [call(
            "http://socket.internal/stream-callback",
            json={"session_id": CHAT, "data": data},
            headers={"x-callback-token": "callback-test-token"},
            timeout=5,
            allow_redirects=False,
        )] * 2
        requests.post.reset_mock()
        del request["queryStringParameters"]["stream_callback_url"]
        assert app.handler(request, None)["statusCode"] == 200
    else:
        assert "Trusted socket callback URL unavailable" in caplog.text
        assert "callback-test-token" not in caplog.text
    requests.post.assert_not_called()
