import unittest

from evaluation_tool_specs import (
    get_care_tool_spec,
    get_nurse_tool_spec,
    get_prism_tool_spec,
)


TOOL_BUILDERS = (get_care_tool_spec, get_prism_tool_spec, get_nurse_tool_spec)


def _schema(builder, variant):
    return builder(variant)["toolSpec"]["inputSchema"]["json"]


def _shape_without_required(schema):
    if isinstance(schema, dict):
        return {
            key: _shape_without_required(value)
            for key, value in schema.items()
            if key != "required"
        }
    if isinstance(schema, list):
        return [_shape_without_required(item) for item in schema]
    return schema


class EvaluationToolSpecContractTests(unittest.TestCase):
    def test_reasoning_and_feedback_shapes_match_across_tools_and_variants(self):
        schemas = [
            _schema(builder, variant)
            for builder in TOOL_BUILDERS
            for variant in ("strict", "relaxed")
        ]
        expected_reasoning = _shape_without_required(
            schemas[0]["properties"]["judge_reasoning"]
        )
        expected_feedback = _shape_without_required(
            schemas[0]["properties"]["feedback"]
        )

        for schema in schemas:
            self.assertEqual(
                _shape_without_required(schema["properties"]["judge_reasoning"]),
                expected_reasoning,
            )
            self.assertEqual(
                _shape_without_required(schema["properties"]["feedback"]),
                expected_feedback,
            )

    def test_strict_requires_shared_summary_and_example_details(self):
        for builder in TOOL_BUILDERS:
            schema = _schema(builder, "strict")
            properties = schema["properties"]
            self.assertIn("judge_reasoning", schema["required"])
            self.assertIn("feedback", schema["required"])
            self.assertEqual(
                properties["judge_reasoning"]["required"],
                ["evidence_summary", "criterion_justifications", "overall_assessment"],
            )
            self.assertEqual(
                properties["feedback"]["required"],
                ["strengths", "improvement_suggestions", "forward_target", "example"],
            )
            self.assertEqual(
                properties["feedback"]["properties"]["example"]["required"],
                ["suggested_response", "rationale"],
            )

    def test_relaxed_leaves_summary_and_feedback_optional(self):
        for builder in TOOL_BUILDERS:
            schema = _schema(builder, "relaxed")
            properties = schema["properties"]
            self.assertNotIn("required", schema)
            self.assertNotIn("required", properties["judge_reasoning"])
            self.assertNotIn("required", properties["feedback"])
            self.assertNotIn(
                "required", properties["feedback"]["properties"]["example"]
            )


if __name__ == "__main__":
    unittest.main()