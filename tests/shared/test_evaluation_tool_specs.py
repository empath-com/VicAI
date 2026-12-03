import json
from pathlib import Path
import unittest

from shared.evaluation_tool_specs import (
    EMPATHY_SCHEMA_VERSION,
    EMPATHY_TOOLS,
    get_care_tool_spec,
    get_nurse_tool_spec,
    get_prism_tool_spec,
    get_schema_snapshot,
)


TOOL_BUILDERS = (get_care_tool_spec, get_prism_tool_spec, get_nurse_tool_spec)


def test_admin_history_records_current_snapshot_version():
    # The admin Lambda and Python image ship independently.
    admin_version = Path(__file__).resolve().parents[2] / "cdk/lambda/adminFunction/routes/empathySchemaVersion.json"
    assert json.loads(admin_version.read_text()) == get_schema_snapshot("CARE")["version"]


def _contains_example_key(node):
    if isinstance(node, dict):
        return any(key == "example" or _contains_example_key(value) for key, value in node.items())
    if isinstance(node, list):
        return any(_contains_example_key(item) for item in node)
    return False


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

    def test_strict_requires_shared_summary_and_sample_requests(self):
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
                ["strengths", "improvement_suggestions", "forward_target", "sample_requests"],
            )
            self.assertEqual(
                properties["feedback"]["properties"]["sample_requests"]["items"]["required"],
                ["point", "kind", "count"],
            )
            self.assertNotIn("example", properties["feedback"]["properties"])

    def test_no_schema_contains_an_example_key_at_any_depth(self):
        for builder in TOOL_BUILDERS:
            for variant in ("strict", "relaxed"):
                with self.subTest(builder=builder.__name__, variant=variant):
                    self.assertFalse(_contains_example_key(builder(variant)))

    def test_schema_snapshots_cover_every_tool_at_current_version(self):
        self.assertEqual(
            set(EMPATHY_TOOLS),
            {"CARE", "CARE_RELAXED", "PRISM", "PRISM_RELAXED", "NURSE", "NURSE_RELAXED"},
        )
        for tool in EMPATHY_TOOLS:
            snapshot = get_schema_snapshot(tool)
            self.assertEqual(snapshot["version"], EMPATHY_SCHEMA_VERSION)
            self.assertNotEqual(EMPATHY_SCHEMA_VERSION, "1")
        with self.assertRaises(ValueError):
            get_schema_snapshot("carE")

    def test_relaxed_leaves_summary_and_feedback_optional(self):
        for builder in TOOL_BUILDERS:
            schema = _schema(builder, "relaxed")
            properties = schema["properties"]
            self.assertNotIn("required", schema)
            self.assertNotIn("required", properties["judge_reasoning"])
            self.assertNotIn("required", properties["feedback"])
            self.assertNotIn("required", properties["feedback"]["properties"]["sample_requests"])


if __name__ == "__main__":
    unittest.main()