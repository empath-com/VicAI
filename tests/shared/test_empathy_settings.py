import unittest

from shared.completion import build_completion_instruction, finalize_completion_response
from shared.empathy_settings import resolve_empathy_settings


class FakeCursor:
    def __init__(self, row):
        self.row = row
        self.calls = []

    def execute(self, sql, params=None):
        self.calls.append((sql, params))

    def fetchone(self):
        return self.row


def row(enabled=True, tool=None, judge=None, sample=None, org_judge=None, org_sample=None):
    return (enabled, tool, judge, sample, org_judge, org_sample)


DEFAULTS = {"default_judge_model_key": "dep-judge", "default_sample_model_key": "dep-sample"}


class EmpathySettingsTests(unittest.TestCase):
    def resolve(self, data, **kwargs):
        cursor = FakeCursor(data)
        result = resolve_empathy_settings(cursor, "group-1", **{**DEFAULTS, **kwargs})
        self.assertEqual(cursor.calls[0][1], ("group-1",))
        return result

    def test_deployment_defaults(self):
        self.assertEqual(self.resolve(row()), (True, "CARE", "dep-judge", "dep-sample"))

    def test_organization_overrides_deployment(self):
        result = self.resolve(row(org_judge="org-judge", org_sample="org-sample"))
        self.assertEqual(result[2:], ("org-judge", "org-sample"))

    def test_group_overrides_organization_per_field(self):
        result = self.resolve(row(tool="NURSE_RELAXED", judge="g-judge", org_judge="org-judge", org_sample="org-sample"))
        self.assertEqual(result, (True, "NURSE_RELAXED", "g-judge", "org-sample"))

    def test_disabled_group_does_not_require_models(self):
        cursor = FakeCursor(row(enabled=False))
        self.assertEqual(resolve_empathy_settings(cursor, "g"), (False, "CARE", None, None))

    def test_every_valid_tool_is_accepted(self):
        for tool in ("CARE", "CARE_RELAXED", "PRISM", "PRISM_RELAXED", "NURSE", "NURSE_RELAXED"):
            self.assertEqual(self.resolve(row(tool=tool)).tool, tool)

    def test_unknown_tool_raises(self):
        for bad in ("care", "SOMETHING"):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                self.resolve(row(tool=bad))
        with self.assertRaises(ValueError):
            self.resolve(row(), default_tool="BOGUS")

    def test_disabled_group_does_not_validate_stale_configuration(self):
        self.assertEqual(self.resolve(row(enabled=False, tool=" BROKEN ", judge=" BAD ", sample="BAD")),
                         (False, "BROKEN", "BAD", "BAD"))

    def test_strips_tool_and_model_keys_before_validation(self):
        self.assertEqual(self.resolve(row(tool=" CARE ", judge=" judge ", org_sample=" sample ")),
                         (True, "CARE", "judge", "sample"))
        with self.assertRaisesRegex(ValueError, "must differ"):
            self.resolve(row(judge=" same ", sample="same"))

    def test_invalid_model_key_format_is_rejected(self):
        for key in ("@deployment-sample", "bad--key", "Bad-key", "-bad", "bad_1"):
            with self.subTest(key=key), self.assertRaisesRegex(ValueError, "model key format"):
                self.resolve(row(sample=key))

    def test_judge_equal_to_sample_raises_even_across_levels(self):
        with self.assertRaises(ValueError):
            self.resolve(row(judge="same", sample="same"))
        with self.assertRaises(ValueError):
            self.resolve(row(judge="same", org_sample="same"))

    def test_enabled_without_resolvable_models_raises(self):
        with self.assertRaises(ValueError):
            resolve_empathy_settings(FakeCursor(row()), "g")

    def test_missing_group_raises(self):
        with self.assertRaises(ValueError):
            resolve_empathy_settings(FakeCursor(None), "g")


class CompletionInstructionTests(unittest.TestCase):
    def test_uses_supplied_practitioner_label(self):
        for llm_completion in (True, False):
            self.assertIn("Student", build_completion_instruction("Student", llm_completion))
            self.assertNotIn("pharmacist", build_completion_instruction("Student", llm_completion))

    def test_blank_label_raises(self):
        with self.assertRaises(ValueError):
            build_completion_instruction(" ", True)

    def test_finalize_marks_session_completed(self):
        result = finalize_completion_response("Thanks, that helps. SESSION COMPLETED", True)
        self.assertTrue(result["llm_verdict"])


if __name__ == "__main__":
    unittest.main()
