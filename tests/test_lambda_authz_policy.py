"""Verify the standalone Python Lambdas authorize callers before touching S3, DynamoDB or files."""

import hashlib
import importlib.util
import json
import sqlite3
import sys
import types
from pathlib import Path
from unittest.mock import MagicMock
from uuid import UUID

import pytest

LAMBDAS = Path(__file__).resolve().parents[1] / "cdk" / "lambda"
CORS = Path(__file__).resolve().parents[1] / "cdk" / "layers" / "cors" / "python"
DIRECTORIES = ["getFilesFunction", "getProfilePictures", "generatePreSignedURL",
               "deleteFile", "deletePatient", "deleteLastMessage"]

GROUP = str(UUID(int=1))
PERSONA = str(UUID(int=2))
CHAT = str(UUID(int=3))
OTHER_GROUP = str(UUID(int=4))
OTHER_PERSONA = str(UUID(int=5))
NO_ORG_GROUP = str(UUID(int=6))
NO_ORG_PERSONA = str(UUID(int=7))
MISSING = str(UUID(int=99))


class Connection:
    """Run the PostgreSQL authorization SQL against SQLite fixture data."""

    closed = False

    def __init__(self, sql, fail=False):
        self.sql, self.fail = sql, fail
        self.rollbacks = 0

    def cursor(self):
        conn = self

        class Cursor:
            def __init__(self):
                self.cur = conn.sql.cursor()

            def execute(self, query, params=None):
                if conn.fail:
                    raise RuntimeError("database down")
                for role in ("admin", "instructor", "student"):
                    query = query.replace(f"'{role}' = ANY(u.roles)",
                                          f"'{role}' IN (SELECT value FROM json_each(u.roles))")
                if isinstance(params, dict):
                    query = query.replace("%(", ":").replace(")s", "")
                self.cur.execute(query, params or ())

            def fetchone(self):
                return self.cur.fetchone()

            def close(self):
                self.cur.close()

        return Cursor()

    def rollback(self):
        self.rollbacks += 1


@pytest.fixture
def sql():
    db = sqlite3.connect(":memory:")
    db.executescript("""
        CREATE TABLE users(user_id, user_email, organization_id, roles);
        INSERT INTO users VALUES
            ('1', 'student', 'a', '["student"]'),
            ('2', 'outsider', 'a', '["student"]'),
            ('3', 'creator', 'a', '["instructor"]'),
            ('4', 'assigned', 'a', '["instructor"]'),
            ('5', 'admin_a', 'a', '["admin"]'),
            ('6', 'admin_b', 'b', '["admin"]'),
            ('7', 'moved', 'b', '["instructor"]'),
            ('8', 'dual', NULL, '["admin","instructor"]'),
            ('9', 'enrolled_instructor', 'a', '["instructor"]'),
            ('10', 'student_b', 'b', '["student"]');
        CREATE TABLE simulation_groups(simulation_group_id, organization_id, created_by);
        CREATE TABLE personas(persona_id, simulation_group_id);
        CREATE TABLE group_instructors(simulation_group_id, user_id);
        CREATE TABLE enrollments(enrollment_id, user_id, simulation_group_id, enrollment_type);
        CREATE TABLE student_interactions(student_interaction_id, persona_id, enrollment_id);
        CREATE TABLE chats(chat_id, student_interaction_id);
    """)
    for query, params in [
        ("INSERT INTO simulation_groups VALUES (?, 'a', '3'), (?, 'a', '3'), (?, NULL, '8')",
         (GROUP, OTHER_GROUP, NO_ORG_GROUP)),
        ("INSERT INTO personas VALUES (?, ?), (?, ?), (?, ?)",
         (PERSONA, GROUP, OTHER_PERSONA, OTHER_GROUP, NO_ORG_PERSONA, NO_ORG_GROUP)),
        ("INSERT INTO group_instructors VALUES (?, '4'), (?, '7')", (GROUP, GROUP)),
        ("INSERT INTO enrollments VALUES ('1', '1', ?, 'student'), ('2', '9', ?, 'instructor')", (GROUP, GROUP)),
        ("INSERT INTO student_interactions VALUES ('1', ?, '1')", (PERSONA,)),
        ("INSERT INTO chats VALUES (?, '1')", (CHAT,)),
    ]:
        db.execute(query, params)
    yield db
    db.close()


def load(directory, monkeypatch, name=None):
    """Import a Lambda from its own directory, as its asset package would."""
    for module in ("psycopg2", "rsa", "aws_lambda_powertools", "botocore.signers"):
        monkeypatch.setitem(sys.modules, module, MagicMock())
    logger = MagicMock()
    logger.inject_lambda_context = lambda function=None, **kwargs: function if function else (lambda f: f)
    monkeypatch.setitem(sys.modules, "aws_lambda_powertools",
                        types.SimpleNamespace(Logger=lambda *a, **k: logger))
    boto3 = sys.modules.get("boto3") or types.ModuleType("boto3")
    monkeypatch.setitem(sys.modules, "boto3", boto3)
    monkeypatch.setattr(boto3, "client", lambda *a, **k: MagicMock(), raising=False)
    for key, value in {"REGION": "ca-central-1", "BUCKET": "bucket", "SM_DB_CREDENTIALS": "secret",
                       "RDS_PROXY_ENDPOINT": "proxy", "CLOUDFRONT_DOMAIN": "cf.example",
                       "CLOUDFRONT_KEY_PAIR_ID": "key", "SM_CLOUDFRONT_PRIVATE_KEY": "pk",
                       "TABLE_NAME_PARAM": "table"}.items():
        monkeypatch.setenv(key, value)
    monkeypatch.delitem(sys.modules, "authz_policy", raising=False)
    monkeypatch.delitem(sys.modules, "cors_helper", raising=False)
    monkeypatch.syspath_prepend(str(CORS))
    monkeypatch.syspath_prepend(str(LAMBDAS / directory))
    spec = importlib.util.spec_from_file_location(f"lambda_{directory}", LAMBDAS / directory / f"{name or directory}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    monkeypatch.delitem(sys.modules, "authz_policy", raising=False)
    return module


def event(resource, email, groups=None, **query):
    authorizer = {"email": email}
    if groups is not None:
        authorizer["cognitoGroups"] = json.dumps(groups)
    return {"resource": resource, "path": resource, "queryStringParameters": query,
            "requestContext": {"authorizer": authorizer}}


@pytest.fixture
def authz(monkeypatch):
    monkeypatch.delitem(sys.modules, "authz_policy", raising=False)
    monkeypatch.syspath_prepend(str(LAMBDAS / "deleteFile"))
    import authz_policy
    yield authz_policy
    monkeypatch.delitem(sys.modules, "authz_policy", raising=False)


def test_policy_copies_are_byte_identical():
    digests = {d: hashlib.sha256((LAMBDAS / d / "authz_policy.py").read_bytes()).hexdigest() for d in DIRECTORIES}
    assert len(set(digests.values())) == 1, digests


@pytest.mark.parametrize("email,groups,allowed", [
    ("creator", None, True),
    ("assigned", None, True),
    ("enrolled_instructor", None, True),
    ("admin_a", None, True),
    ("admin_b", None, False),
    ("moved", None, False),
    ("student", None, False),
    ("outsider", None, False),
    ("nobody", ["superadmin"], True),
    ("admin_b", ["superadmin"], True),
    ("admin_b", ["not-super"], False),
    ("", ["superadmin"], False),
])
def test_staff_access(authz, sql, email, groups, allowed):
    caller = authz.caller_from_event(event("/instructor/x", email, groups))
    assert authz.authorize_staff(Connection(sql), caller, GROUP, PERSONA) is allowed


def test_staff_access_to_organization_less_group_keeps_creator_admin(authz, sql):
    dual = authz.caller_from_event(event("/instructor/x", "dual"))
    assert authz.authorize_staff(Connection(sql), dual, NO_ORG_GROUP, NO_ORG_PERSONA)
    other = authz.caller_from_event(event("/instructor/x", "admin_b"))
    assert not authz.authorize_staff(Connection(sql), other, NO_ORG_GROUP, NO_ORG_PERSONA)


@pytest.mark.parametrize("group,persona", [
    (GROUP, OTHER_PERSONA), (OTHER_GROUP, PERSONA), (GROUP, MISSING), (MISSING, PERSONA),
    ("not-a-uuid", PERSONA), (GROUP, "not-a-uuid"), (GROUP, "' OR 1=1 --"),
])
def test_persona_must_belong_to_group(authz, sql, group, persona):
    caller = authz.caller_from_event(event("/instructor/x", "creator"))
    assert not authz.authorize_staff(Connection(sql), caller, group, persona)
    super_admin = authz.caller_from_event(event("/instructor/x", "nobody", ["superadmin"]))
    assert not authz.authorize_staff(Connection(sql), super_admin, group, persona)


@pytest.mark.parametrize("email,groups,allowed", [
    ("student", None, True),
    ("enrolled_instructor", None, True),
    ("outsider", None, False),
    ("student_b", None, False),
    ("admin_a", None, True),
    ("admin_b", None, False),
    ("nobody", ["superadmin"], True),
])
def test_student_access(authz, sql, email, groups, allowed):
    caller = authz.caller_from_event(event("/student/x", email, groups))
    assert authz.authorize_student(Connection(sql), caller, GROUP, PERSONA) is allowed


def test_route_area_decides_policy_and_unknown_routes_are_denied(authz, sql):
    student = event("/student/get_all_files", "student")
    assert authz.route_area(student) == "student"
    assert authz.authorize_for_route(Connection(sql), authz.caller_from_event(student), GROUP, PERSONA)
    staff = event("/instructor/get_all_files", "student")
    assert not authz.authorize_for_route(Connection(sql), authz.caller_from_event(staff), GROUP, PERSONA)
    unknown = authz.caller_from_event(event("/other/files", "creator"))
    assert not authz.authorize_for_route(Connection(sql), unknown, GROUP, PERSONA)


def test_database_errors_fail_closed_and_roll_back(authz, sql):
    conn = Connection(sql, fail=True)
    caller = authz.caller_from_event(event("/instructor/x", "nobody", ["superadmin"]))
    assert not authz.authorize_staff(conn, caller, GROUP, PERSONA)
    assert conn.rollbacks == 1


@pytest.mark.parametrize("email,groups,allowed", [
    ("student", None, True),
    ("admin_a", None, True),
    ("admin_b", None, False),
    ("outsider", None, False),
    ("creator", None, False),
    ("nobody", ["superadmin"], True),
])
def test_session_owner_or_admin(authz, sql, email, groups, allowed):
    caller = authz.caller_from_event(event("/student/delete_last_message", email, groups))
    assert authz.authorize_session_owner_or_admin(Connection(sql), caller, CHAT) is allowed


def test_session_check_rejects_unknown_and_malformed_sessions(authz, sql):
    caller = authz.caller_from_event(event("/student/x", "nobody", ["superadmin"]))
    assert not authz.authorize_session_owner_or_admin(Connection(sql), caller, MISSING)
    assert not authz.authorize_session_owner_or_admin(Connection(sql), caller, "x")


def wire(module, sql, monkeypatch):
    conn = Connection(sql)
    monkeypatch.setattr(module, "connect_to_db", lambda: conn)
    for client in [name for name in ("s3", "dynamodb_client") if hasattr(module, name)]:
        monkeypatch.setattr(module, client, MagicMock())
    return conn


def body(response):
    return json.loads(response["body"])


def test_get_files_hides_answer_keys_from_students(sql, monkeypatch):
    module = load("getFilesFunction", monkeypatch)
    wire(module, sql, monkeypatch)
    monkeypatch.setattr(module, "generate_presigned_url", lambda bucket, key: f"url:{key}")
    monkeypatch.setattr(module, "get_file_metadata_from_db", lambda *a: (None, None, None))
    monkeypatch.setattr(module, "list_files_in_s3_prefix",
                        lambda bucket, prefix: ["key.pdf"] if prefix.endswith("/answer_key/") else [])
    query = {"simulation_group_id": GROUP, "persona_id": PERSONA}
    student = body(module.lambda_handler(event("/student/get_all_files", "student", **query), None))
    assert student["answer_key_files"] == {}
    staff = module.lambda_handler(event("/instructor/get_all_files", "creator", **query), None)
    assert list(body(staff)["answer_key_files"]) == ["key.pdf"]
    denied = module.lambda_handler(event("/instructor/get_all_files", "student", **query), None)
    assert denied["statusCode"] == 403
    foreign = module.lambda_handler(event("/student/get_all_files", "student_b", **query), None)
    assert foreign["statusCode"] == 403
    mismatch = dict(query, persona_id=OTHER_PERSONA)
    assert module.lambda_handler(event("/student/get_all_files", "student", **mismatch), None)["statusCode"] == 403


def test_get_profile_pictures_requires_group_access(sql, monkeypatch):
    module = load("getProfilePictures", monkeypatch)
    wire(module, sql, monkeypatch)
    fetch = MagicMock(return_value=[PERSONA])
    monkeypatch.setattr(module, "fetch_persona_ids", fetch)
    monkeypatch.setattr(module, "generate_presigned_url", lambda bucket, key: "url")
    query = {"simulation_group_id": GROUP}
    assert module.lambda_handler(event("/student/get_profile_pictures", "student_b", **query), None)["statusCode"] == 403
    fetch.assert_not_called()
    assert module.lambda_handler(event("/student/get_profile_pictures", "student", **query), None)["statusCode"] == 200
    fetch.assert_called_once()


@pytest.mark.parametrize("directory,query", [
    ("generatePreSignedURL", {"patient_id": PERSONA, "file_type": "pdf", "file_name": "a", "folder_type": "documents"}),
    ("deleteFile", {"persona_id": PERSONA, "file_type": "pdf", "file_name": "a", "folder_type": "documents"}),
    ("deletePatient", {"persona_id": PERSONA}),
])
@pytest.mark.parametrize("email,groups", [
    ("student", None), ("outsider", None), ("admin_b", None), ("moved", None), ("nobody", None),
])
def test_staff_lambdas_deny_before_any_side_effect(directory, query, email, groups, sql, monkeypatch):
    module = load(directory, monkeypatch)
    wire(module, sql, monkeypatch)
    response = module.lambda_handler(
        event("/instructor/x", email, groups, simulation_group_id=GROUP, **query), None)
    assert response["statusCode"] == 403
    assert not module.s3.method_calls


def test_delete_patient_rejects_persona_from_another_group(sql, monkeypatch):
    module = load("deletePatient", monkeypatch)
    wire(module, sql, monkeypatch)
    module.s3.list_objects_v2.return_value = {}
    mismatch = event("/instructor/delete_patient", "nobody", ["superadmin"],
                     simulation_group_id=GROUP, persona_id=OTHER_PERSONA)
    assert module.lambda_handler(mismatch, None)["statusCode"] == 403
    module.s3.list_objects_v2.assert_not_called()
    allowed = event("/instructor/delete_patient", "assigned", simulation_group_id=GROUP, persona_id=PERSONA)
    assert module.lambda_handler(allowed, None)["statusCode"] == 200
    module.s3.list_objects_v2.assert_called_once()


@pytest.mark.parametrize("email,groups,status", [
    ("student", None, 200),
    ("admin_a", None, 200),
    ("nobody", ["superadmin"], 200),
    ("admin_b", None, 403),
    ("outsider", None, 403),
    ("creator", None, 403),
])
def test_delete_last_message_owner_admin_or_super_admin(email, groups, status, sql, monkeypatch):
    module = load("deleteLastMessage", monkeypatch)
    wire(module, sql, monkeypatch)
    monkeypatch.setattr(module, "get_parameter", lambda name: "table")
    module.dynamodb_client.get_item.return_value = {"Item": {}}
    response = module.lambda_handler(event("/student/delete_last_message", email, groups, session_id=CHAT), None)
    if status == 403:
        assert response["statusCode"] == 403
        module.dynamodb_client.get_item.assert_not_called()
    else:
        assert response["statusCode"] == 400  # authorized, then no stored history
        module.dynamodb_client.get_item.assert_called_once()
