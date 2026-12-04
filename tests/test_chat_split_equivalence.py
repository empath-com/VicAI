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
}


def _top_level(path):
    return ast.parse(path.read_text(encoding="utf-8"), filename=str(path)).body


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
    original = _declarations(n for n in frozen if getattr(n, "name", None) not in _ROUTED_DECLARATIONS)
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
        split.update(_declarations(n for n in nodes if getattr(n, "name", None) not in _ROUTED_DECLARATIONS))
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
