import importlib.util
import sys
import types
import unittest
from pathlib import Path
from unittest import mock


CDK_ROOT = Path(__file__).resolve().parents[1]
TEXT_GEN_SRC = CDK_ROOT / "text_generation" / "src"


def stub_module(name, **attrs):
    module = types.ModuleType(name)
    module.__dict__.update(attrs)
    return module


def load_module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class FakeChatBedrock:
    def __init__(self, **kwargs):
        self.kwargs = kwargs


class FakeChain:
    def __init__(self, chunks=None, fail=False, answer=""):
        self.chunks = chunks or []
        self.fail = fail
        self.answer = answer

    def stream(self, *_args, **_kwargs):
        if self.fail:
            yield {"answer": "partial"}
            raise RuntimeError("stream broke")
        for chunk in self.chunks:
            yield {"answer": chunk}

    def invoke(self, *_args, **_kwargs):
        return {"answer": self.answer}


class StreamSequencingTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        stubs = {
            "requests": stub_module("requests", Session=mock.MagicMock),
            "helpers.conversation": stub_module(
                "helpers.conversation", save_message_to_db=mock.MagicMock(return_value="m1")
            ),
        }
        cls._modules = mock.patch.dict(sys.modules, stubs)
        cls._modules.start()
        sys.path.insert(0, str(TEXT_GEN_SRC))
        cls.streaming = importlib.import_module("helpers.streaming")

    @classmethod
    def tearDownClass(cls):
        sys.path.remove(str(TEXT_GEN_SRC))
        for name in [n for n in sys.modules if n == "helpers" or n.startswith("helpers.")]:
            sys.modules.pop(name, None)
        cls._modules.stop()

    def run_stream(self, chain):
        published = []
        with mock.patch.object(self.streaming, "publish_to_appsync",
                               side_effect=lambda _sid, data: published.append(data)):
            self.streaming.generate_streaming_response(
                chain, "How are you?", "s1", "Pat", "40", "", "g1", message_id="m0",
            )
        return published

    def test_chunks_carry_stream_id_and_sequential_seq(self):
        published = self.run_stream(FakeChain(chunks=["a" * 80, "b" * 80, "tail"]))
        start = next(e for e in published if e["type"] == "start")
        chunks = [e for e in published if e["type"] == "chunk"]
        end = next(e for e in published if e["type"] == "end")

        self.assertEqual([c["seq"] for c in chunks], list(range(len(chunks))))
        self.assertTrue(all(c["stream_id"] == start["stream_id"] for c in chunks))
        self.assertEqual(end["stream_id"], start["stream_id"])
        self.assertEqual(end["chunk_count"], len(chunks))
        self.assertEqual(end["content"], "".join(c["content"] for c in chunks))

    def test_fallback_restarts_under_new_stream_id(self):
        published = self.run_stream(FakeChain(fail=True, answer="Full fallback reply."))
        starts = [e for e in published if e["type"] == "start"]
        end = next(e for e in published if e["type"] == "end")
        fallback_chunk = [e for e in published if e["type"] == "chunk"][-1]

        self.assertEqual(len(starts), 2)
        self.assertNotEqual(starts[0]["stream_id"], starts[1]["stream_id"])
        self.assertEqual(fallback_chunk, {"type": "chunk", "content": "Full fallback reply.",
                                          "stream_id": starts[1]["stream_id"], "seq": 0})
        self.assertEqual(end["stream_id"], starts[1]["stream_id"])
        self.assertEqual(end["chunk_count"], 1)


class LlamaMaxGenLenTests(unittest.TestCase):
    def setUp(self):
        stubs = {"langchain_aws": stub_module("langchain_aws", ChatBedrock=FakeChatBedrock)}
        self._modules = mock.patch.dict(sys.modules, stubs)
        self._modules.start()
        self.addCleanup(self._modules.stop)

    def test_llama_gets_max_gen_len_in_both_factories(self):
        for path in ("text_generation/src/helpers/llm.py", "socket-server/helpers/llm.py"):
            with self.subTest(path=path):
                llm = load_module("llm_under_test", CDK_ROOT / path)
                for model_id in ("meta.llama3-70b-instruct-v1:0", "us.meta.llama3-3-70b-instruct-v1:0"):
                    kwargs = llm.get_bedrock_llm(model_id).kwargs["model_kwargs"]
                    self.assertEqual(kwargs["max_gen_len"], llm.LLAMA_MAX_GEN_LEN)

                kwargs = llm.get_bedrock_llm("amazon.nova-pro-v1:0").kwargs["model_kwargs"]
                self.assertNotIn("max_gen_len", kwargs)

    def test_max_gen_len_defaults_to_1024_and_is_overridable(self):
        path = CDK_ROOT / "text_generation/src/helpers/llm.py"
        with mock.patch.dict("os.environ", {}, clear=False):
            import os
            os.environ.pop("LLAMA_MAX_GEN_LEN", None)
            self.assertEqual(load_module("llm_default", path).LLAMA_MAX_GEN_LEN, 1024)
        with mock.patch.dict("os.environ", {"LLAMA_MAX_GEN_LEN": "2048"}):
            self.assertEqual(load_module("llm_override", path).LLAMA_MAX_GEN_LEN, 2048)


if __name__ == "__main__":
    unittest.main()
