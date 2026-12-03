import json
import unittest
from unittest.mock import Mock

from shared.empathy_samples import enrich_empathy_evaluation


class EmpathySampleTests(unittest.TestCase):
    def setUp(self):
        self.request = {"point": "Acknowledge the concern", "kind": "improve", "count": 1}
        self.evaluation = {"feedback": {"sample_requests": [self.request]}}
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
        return enrich_empathy_evaluation(
            self.evaluation,
            "Patient: I am worried.\nPharmacist: Tell me more.",
            "A patient discussing a concern.",
            {"client": self.client, "model_id": "meta.llama3-70b-instruct-v1:0"},
        )

    def test_text_only_model_generates_samples_without_tool_use(self):
        result = self.enrich(json.dumps(self.result))

        self.assertEqual(result["feedback"]["samples"][0]["samples"], [self.sample])
        self.assertEqual(result["example_model"], "meta.llama3-70b-instruct-v1:0")
        kwargs = self.client.converse.call_args.kwargs
        self.assertNotIn("toolConfig", kwargs)
        self.assertIn(json.dumps(self.result["point"]), kwargs["messages"][0]["content"][0]["text"])

    def test_accepts_json_code_fence(self):
        result = self.enrich(f"```json\n{json.dumps(self.result)}\n```")

        self.assertEqual(result["feedback"]["samples"][0]["samples"], [self.sample])

    def test_rejects_malformed_or_non_object_json(self):
        for text in ("not JSON", "[]"):
            with self.subTest(text=text), self.assertRaises(ValueError):
                self.enrich(text)
        self.assertNotIn("samples", self.evaluation["feedback"])

    def test_rejects_wrong_point_kind_or_sample_count(self):
        for changes in ({"point": "Different point"}, {"kind": "done_well"}, {"samples": []}):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                self.enrich(json.dumps({**self.result, **changes}))
        self.assertNotIn("samples", self.evaluation["feedback"])

    def test_rejects_empty_sample_fields(self):
        for field in ("suggested_response", "rationale"):
            with self.subTest(field=field), self.assertRaises(ValueError):
                self.enrich(json.dumps({
                    **self.result,
                    "samples": [{**self.sample, field: " "}],
                }))

    def test_rejects_truncated_response(self):
        with self.assertRaisesRegex(ValueError, "truncated"):
            self.enrich(json.dumps(self.result), stop_reason="max_tokens")


if __name__ == "__main__":
    unittest.main()
