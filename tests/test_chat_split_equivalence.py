"""Verify that the chat split preserves declarations, exports, and state ownership."""

import ast
from collections import Counter
from importlib import import_module
import json
from pathlib import Path
import subprocess
import sys
from unittest.mock import Mock

from fixtures import chat_pre_split
from helpers import streaming


_TESTS = Path(__file__).resolve().parent
_SRC = _TESTS.parent / "cdk" / "text_generation" / "src"
_HELPERS = _SRC / "helpers"
_MODULES = (
    "chat", "clients", "conversation", "debrief", "degraded",
    "guardrails", "matching", "streaming", "submissions",
)
_ROUTED_DECLARATIONS = {
    "get_bedrock_llm",  # Removed in favor of the registry.
    "decompose_message_intents", "match_message_to_questions", "run_matching_async",
    "get_response", "generate_streaming_response",  # Receive matching independently of chat.
    "generate_debrief", "generate_test_debrief",  # Receive the resolved models, prompt and run tracker.
    "generate_batch_rewrites",  # Reports debrief-model failures to the run tracker.
    # The guardrail call uses the published version and the stack region; the output filter screens replies.
    "apply_text_guardrail", "screen_reply", "check_text_guardrail", "rewrite_last_history_reply",
    "PASSED", "INTERVENED", "UNAVAILABLE", "_GUARDRAIL_FALLBACK", "_clients", "_runtime_client",
    # Voice-turn work: matching has an eligibility check, and callbacks carry the request ID and flags.
    # These are new declarations; existing functions are compared after _normalise instead.
    "has_key_questions", "set_stream_request_id", "_stream_request_id", "_stream_voice_turn", "_REQUEST_ID",
}
# Existing functions that voice-turn work touched only in the ways _Normalise removes.
_NORMALISED = {
    "save_message_to_db", "publish_to_appsync", "fetch_org_thresholds",
    "fetch_key_questions", "cache_key_questions", "get_cached_key_questions", "_load_stream_callback_token",
}
_LOG_METHODS = {"debug", "info", "warning", "error", "exception", "critical"}


def _is_log_call(node):
    call = node.value if isinstance(node, ast.Expr) else None
    return (
        isinstance(call, ast.Call) and isinstance(call.func, ast.Attribute)
        and isinstance(call.func.value, ast.Name) and call.func.value.id == "logger"
        and call.func.attr in _LOG_METHODS
    )


class _Normalise(ast.NodeTransformer):
    """Remove only what the voice-turn work intentionally changed, so the rest must match exactly.

    * log lines (they no longer carry student text or error bodies; see test_voice_context);
    * the guardrail's log-only error-code assignment;
    * in the callback fast path, the payload built for the request ID and its `json=` argument.
    """

    def __init__(self, function):
        self.function = function

    def _drop_logs(self, root):
        for parent in ast.walk(root):
            for field in ("body", "orelse", "finalbody"):
                items = getattr(parent, field, None)
                if isinstance(items, list):
                    setattr(parent, field, [n for n in items if not _is_log_call(n)])

    def visit_FunctionDef(self, node):
        if node.name != self.function:
            return node
        self._drop_logs(node)
        if node.name == "apply_text_guardrail":
            for parent in ast.walk(node):
                if isinstance(getattr(parent, "body", None), list):
                    parent.body = [
                        n for n in parent.body
                        if not (isinstance(n, ast.Assign) and any(isinstance(t, ast.Name) and t.id == "code" for t in n.targets))
                    ]
        if node.name == "publish_to_appsync":
            for branch in (n for n in ast.walk(node) if isinstance(n, ast.If)):
                if isinstance(branch.test, ast.Name) and branch.test.id == "_stream_callback_url":
                    branch.body = [self._fast_path(n) for n in branch.body]
        self.generic_visit(node)
        return node

    @staticmethod
    def _fast_path(node):
        if not isinstance(node, ast.Try):
            return node
        node.body = [
            n for n in node.body
            if not (isinstance(n, ast.Assign) and any(isinstance(t, ast.Name) and t.id == "payload" for t in n.targets))
            and not (isinstance(n, ast.If) and isinstance(n.test, ast.Name) and n.test.id == "_stream_request_id")
        ]
        for call in (n for n in ast.walk(node) if isinstance(n, ast.Call)):
            for keyword in call.keywords:
                if keyword.arg == "json":
                    keyword.value = ast.Constant("<payload>")
        return node


def _normalised(node):
    if isinstance(node, ast.FunctionDef) and node.name in _NORMALISED:
        return _Normalise(node.name).visit(node)
    return node


def _top_level(path):
    return ast.parse(path.read_text(encoding="utf-8"), filename=str(path)).body


def _routed(node):
    names = [getattr(node, "name", None)]
    if isinstance(node, ast.Assign):
        names += [t.id for t in node.targets if isinstance(t, ast.Name)]
    elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
        names.append(node.target.id)
    return any(name in _ROUTED_DECLARATIONS for name in names)


def _declarations(nodes):
    return Counter(
        ast.dump(node)
        for node in nodes
        if not isinstance(node, (ast.Import, ast.ImportFrom))
        and not (
            isinstance(node, ast.Expr)
            and isinstance(node.value, ast.Constant)
            and isinstance(node.value.value, str)
        )
    )


def test_original_declarations_moved_exactly_once():
    frozen = _top_level(Path(chat_pre_split.__file__))
    # Preserve the existing callback hardening.
    publish = next(node for node in frozen if isinstance(node, ast.FunctionDef) and node.name == "publish_to_appsync")
    callback = next(
        node for node in ast.walk(publish) if isinstance(node, ast.Call)
        and any(kw.arg == "timeout" for kw in node.keywords)
    )
    callback.keywords.append(ast.keyword(arg="allow_redirects", value=ast.Constant(False)))
    # Intentional: the JWT prefix is no longer logged.
    token_getter = next(node for node in frozen if isinstance(node, ast.FunctionDef) and node.name == "get_cognito_token")
    branch = next(node for node in token_getter.body if isinstance(node, ast.If))
    branch.body = [node for node in branch.body if not isinstance(node, ast.Expr)]
    original = _declarations(_normalised(n) for n in frozen if not _routed(n))
    split = Counter()
    for module in _MODULES:
        nodes = _top_level(_HELPERS / f"{module}.py")
        if module == "streaming":
            # This formatter came from main.handler, not the frozen chat module.
            nodes = [
                node for node in nodes if not (
                    isinstance(node, ast.FunctionDef) and node.name == "format_streaming_response"
                )
            ]
        split.update(_declarations(_normalised(n) for n in nodes if not _routed(n)))
    assert split == original


def test_both_chat_imports_preserve_the_public_api():
    public = {name for name in dir(chat_pre_split) if not name.startswith("_")} - {"get_bedrock_llm"}
    bare = import_module("chat")
    packaged = import_module("helpers.chat")
    for shim in (bare, packaged):
        assert {name for name in dir(shim) if not name.startswith("_")} == public
    for name in public:
        assert getattr(bare, name) is getattr(packaged, name), name


def test_module_level_state_has_one_owner():
    # Check all assignments conservatively, including locks, caches, constants
    # and state initially set to None but rebound later.
    assignments = Counter()
    for module in _MODULES:
        for node in _top_level(_HELPERS / f"{module}.py"):
            if isinstance(node, ast.Assign):
                targets = node.targets
            elif isinstance(node, ast.AnnAssign):
                targets = [node.target]
            else:
                continue
            assignments.update(
                name.id
                for target in targets
                for name in ast.walk(target)
                if isinstance(name, ast.Name) and isinstance(name.ctx, ast.Store)
            )
    assert not {name: count for name, count in assignments.items() if count > 1}


def test_legacy_setter_configures_the_callback_publisher(monkeypatch):
    requests = Mock()
    monkeypatch.setitem(sys.modules, "requests", requests)
    monkeypatch.setattr(streaming, "_stream_callback_url", None)
    monkeypatch.setattr(streaming, "_stream_callback_token", "test-token")
    import_module("chat").set_stream_callback_url("http://socket")

    data = {"type": "chunk", "content": "Hello"}
    streaming.publish_to_appsync("session", data)

    requests.post.assert_called_once_with(
        "http://socket/stream-callback",
        json={"session_id": "session", "data": data},
        headers={"x-callback-token": "test-token"},
        timeout=5,
        allow_redirects=False,
    )


def test_streaming_response_preserves_the_lambda_envelope():
    response = {"llm_output": "Hello"}
    result = streaming.format_streaming_response(response, "https://example.test")

    assert result == {
        "statusCode": 200,
        "headers": {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "Access-Control-Allow-Headers": "*",
            "Access-Control-Allow-Origin": "https://example.test",
            "Access-Control-Allow-Methods": "*",
        },
        "body": json.dumps(response),
        "isBase64Encoded": False,
    }


def test_lambda_imports_from_src_without_a_helpers_path():
    # Mirror COPY src/ ${LAMBDA_TASK_ROOT} and CMD ["main.handler"].
    subprocess.run(
        [
            sys.executable, "-I", "-c",
            """
import inspect
import os
import runpy
import sys
from typing import get_type_hints

initial_path = sys.path[:]
runpy.run_path(sys.argv[1])
sys.path[:] = [os.getcwd(), *initial_path, sys.argv[2]]
for key in (
    "SM_DB_CREDENTIALS", "REGION", "RDS_PROXY_ENDPOINT",
    "EMBEDDING_MODEL_PARAM", "TABLE_NAME_PARAM",
):
    os.environ[key] = "test"
os.environ.pop("SM_STREAM_CALLBACK_SECRET", None)

import main
from helpers import conversation, debrief, submissions, vectorstore
assert callable(main.handler)
for module in (conversation, debrief, submissions):
    for member in vars(module).values():
        if inspect.isfunction(member) and member.__module__ == module.__name__:
            get_type_hints(member)
""",
            str(_TESTS / "conftest.py"),
            # Stands in for shared/ copied beside main.py in the image (see the Dockerfile).
            str(_SRC.parent.parent),
        ],
        cwd=_SRC,
        check=True,
    )
