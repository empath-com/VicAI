import json
import unittest
from unittest.mock import Mock

from shared.empathy_samples import EmpathyEvaluationError, generate_samples


class EmpathySampleTests(unittest.TestCase):
    def setUp(self):
        self.request = {"point": "Acknowledge the concern", "kind": "improve", "count": 1}
        self.sample = {
            "suggested_response": "That sounds worrying. What concerns you most?",
            "rationale": "Acknowledges the concern and invites elaboration.",
        }
        self.result = {
            "point": self.request["point"],
            "kind": self.request["kind"],
            "samples": [self.sample],
        }
        self.client = Mock()

    def enrich(self, text, stop_reason="end_turn"):
        self.client.converse.return_value = {
            "output": {"message": {"content": [{"text": text}]}},
            "stopReason": stop_reason,
        }
        return generate_samples(
            self.client, "meta.llama3-70b-instruct-v1:0", self.request,
            "Client: I am worried.\nNurse: Tell me more.",
            "A patient discussing a concern.",
            practitioner_role="nurse", simulated_role="client",
        )

    def test_text_only_model_generates_samples_without_tool_use(self):
        result = self.enrich(json.dumps(self.result))

        self.assertEqual(result["samples"], [self.sample])
        self.assertEqual(result["model"], "meta.llama3-70b-instruct-v1:0")
        kwargs = self.client.converse.call_args.kwargs
        self.assertNotIn("toolConfig", kwargs)
        self.assertIn(json.dumps(self.result["point"]), kwargs["messages"][0]["content"][0]["text"])

    def test_accepts_json_code_fence(self):
        result = self.enrich(f"```json\n{json.dumps(self.result)}\n```")

        self.assertEqual(result["samples"], [self.sample])

    def test_rejects_malformed_or_non_object_json(self):
        for text in ("not JSON", "[]"):
            with self.subTest(text=text), self.assertRaises(ValueError):
                self.enrich(text)

    def test_rejects_wrong_point_kind_or_sample_count(self):
        for changes in ({"point": "Different point"}, {"kind": "done_well"}, {"samples": []}):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                self.enrich(json.dumps({**self.result, **changes}))

    def test_rejects_empty_sample_fields(self):
        for field in ("suggested_response", "rationale"):
            with self.subTest(field=field), self.assertRaises(ValueError):
                self.enrich(json.dumps({
                    **self.result,
                    "samples": [{**self.sample, field: " "}],
                }))

    def test_requires_complete_text_response(self):
        for reason in ("max_tokens", "content_filtered", "guardrail_intervened"):
            with self.subTest(reason=reason), self.assertRaisesRegex(ValueError, "Incomplete or malformed"):
                self.enrich(json.dumps(self.result), stop_reason=reason)

    def test_rechecks_grounding_on_both_sample_fields(self):
        for field, text in (("suggested_response", "You nodded."), ("rationale", 'They said "I am angry."')):
            with self.subTest(field=field), self.assertRaisesRegex(ValueError, "Unsupported"):
                self.enrich(json.dumps({**self.result, "samples": [{**self.sample, field: text}]}))

    def test_sanitizes_provider_errors(self):
        self.client.converse.side_effect = RuntimeError("private upstream text")
        with self.assertRaisesRegex(EmpathyEvaluationError, "^Sample model invocation failed$"):
            self.enrich(json.dumps(self.result))


if __name__ == "__main__":
    unittest.main()
