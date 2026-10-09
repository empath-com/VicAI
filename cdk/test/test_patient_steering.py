import ast
import unittest
from pathlib import Path
from types import SimpleNamespace


CDK_ROOT = Path(__file__).resolve().parents[1]
RULE = "Never invent new information. Follow the guidance when answering."
NOTE = "[LLM Steering: Never invent new information, follow the guidance when answering]"


def get_function(path, name):
    module = ast.parse((CDK_ROOT / path).read_text(encoding="utf-8"))
    return next(node for node in ast.walk(module) if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name == name)


def get_assignment(function, name):
    return next(node.value for node in ast.walk(function) if isinstance(node, ast.Assign)
                and any(isinstance(target, ast.Name) and target.id == name for target in node.targets))


def render(template, **values):
    return eval(compile(ast.Expression(template), "<patient prompt>", "eval"), {"__builtins__": {}}, values)


class PatientSteeringTests(unittest.TestCase):
    def test_llama_answer_prompts_keep_rule_with_custom_admin_prompt(self):
        for path, function_name in (
            ("text_generation/src/helpers/conversation.py", "get_response"),
            ("socket-server/rag_chain.py", "_build_chain"),
        ):
            with self.subTest(path=path):
                function = get_function(path, function_name)
                prompt = render(
                    get_assignment(function, "final_system_prompt"),
                    role="patient", pro="pharmacist", patient_name="Pat",
                    system_prompt="Custom admin prompt", group_prompt="Group rules",
                    patient_prompt="Patient details", completion_string="Completion rules",
                )
                self.assertIn("Custom admin prompt", prompt)
                self.assertIn("Patient details", prompt)
                self.assertLess(prompt.index("Completion rules"), prompt.index(RULE))
                self.assertEqual(prompt.count(RULE), 1)

                message_templates = get_assignment(function, "qa_prompt").args[0].elts
                self.assertEqual(message_templates[2].elts[0].value, "human")
                self.assertEqual(message_templates[2].elts[1].value, "{input}\n\n" + NOTE)
                self.assertEqual(message_templates[1].func.id, "MessagesPlaceholder")

    def test_text_query_is_still_sent_and_saved_raw(self):
        function = get_function("text_generation/src/helpers/conversation.py", "get_response")
        calls = [node for node in ast.walk(function) if isinstance(node, ast.Call) and isinstance(node.func, ast.Name)]
        for name in ("generate_response", "generate_streaming_response"):
            call = next(node for node in calls if node.func.id == name)
            self.assertEqual(call.args[1].id, "query")
        save = next(node for node in calls if node.func.id == "save_message_to_db" and node.args[1].value is True)
        self.assertEqual(save.args[2].id, "query")

        streaming = get_function("text_generation/src/helpers/streaming.py", "generate_streaming_response")
        saves = [node for node in ast.walk(streaming) if isinstance(node, ast.Call)
                 and isinstance(node.func, ast.Name) and node.func.id == "save_message_to_db"]
        self.assertTrue(any(node.args[2].id == "query" for node in saves))

    def test_voice_llama_and_tts_keep_raw_text(self):
        for name, invocation in (("call_llama_rag", "invoke"), ("stream_llama_rag", "astream")):
            with self.subTest(name=name):
                function = get_function("socket-server/rag_chain.py", name)
                call = next(node for node in ast.walk(function) if isinstance(node, ast.Call)
                            and isinstance(node.func, ast.Attribute) and node.func.attr == invocation)
                self.assertEqual(call.args[0].values[0].id, "user_text")

        inject = get_function("socket-server/voice_runtime.py", "_inject_response")
        content = [value for node in ast.walk(inject) if isinstance(node, ast.Dict)
                   for key, value in zip(node.keys, node.values)
                   if isinstance(key, ast.Constant) and key.value == "content"
                   and isinstance(value, ast.Name)]
        self.assertTrue(any(value.id == "text" for value in content))

    def test_nova_system_rule_follows_chat_context(self):
        function = get_function("socket-server/voice_runtime.py", "start_session")
        nova = SimpleNamespace(get_system_prompt=lambda: "Custom admin prompt", _chat_context="Prior user turn")
        prompt = render(get_assignment(function, "system_prompt"), self=nova)
        self.assertIn("Custom admin prompt", prompt)
        self.assertLess(prompt.index("Prior user turn"), prompt.index(RULE))
        self.assertTrue(prompt.strip().endswith(RULE))
        self.assertNotIn(NOTE, prompt)


if __name__ == "__main__":
    unittest.main()