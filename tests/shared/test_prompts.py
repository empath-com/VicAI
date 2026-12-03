import unittest

from shared.prompts import (
    EMPATHY_PROMPT_SUFFIX,
    get_default_empathy_prompt,
    get_default_system_prompt,
    get_empathy_prompt,
    get_system_prompt,
)

GROUP_A, GROUP_B = "group-a", "group-b"
ORG_A, ORG_B = "org-a", "org-b"


def prompt(label):
    return f"{label} {{patient_context}} {{user_text}}"


class FakeCursor:
    """Answers the shared.prompts queries from in-memory tables and records every call."""

    def __init__(self, groups=None, history=None, organizations=None):
        self.groups = groups or {}  # group_id -> (override, organization_id)
        self.history = history or []  # (organization_id, content), oldest first
        self.organizations = organizations or {}  # org_id -> system_prompt
        self.calls = []
        self._row = None

    def execute(self, sql, params=None):
        self.calls.append((sql, params))
        assert "%s" in sql or not params, "parameters must be bound, not interpolated"
        if "FROM simulation_groups" in sql:
            self._row = self.groups.get(params[0])
        elif "FROM empathy_prompt_history" in sql:
            org = params[0] if params else None
            matches = [c for o, c in self.history if o == org]
            self._row = (matches[-1],) if matches else None
        elif "FROM organizations" in sql:
            value = self.organizations.get(params[0])
            self._row = (value,) if params[0] in self.organizations else None
        else:
            raise AssertionError(f"unexpected SQL: {sql}")

    def fetchone(self):
        return self._row


class EmpathyPromptTests(unittest.TestCase):
    def history(self):
        return [(None, prompt("global-old")), (None, prompt("global")), (ORG_A, prompt("org-a-old")),
                (ORG_A, prompt("org-a")), (ORG_B, prompt("org-b"))]

    def resolve(self, group, groups=None):
        cursor = FakeCursor(
            groups=groups or {GROUP_A: (None, ORG_A), GROUP_B: (None, ORG_B)}, history=self.history()
        )
        return get_empathy_prompt(cursor, group), cursor

    def test_group_override_wins(self):
        result, _ = self.resolve(GROUP_A, {GROUP_A: (prompt("override"), ORG_A)})
        self.assertEqual(result, prompt("override") + EMPATHY_PROMPT_SUFFIX)

    def test_latest_organization_prompt_before_global(self):
        result, _ = self.resolve(GROUP_A)
        self.assertEqual(result, prompt("org-a") + EMPATHY_PROMPT_SUFFIX)

    def test_organizations_are_isolated(self):
        self.assertIn("org-b", self.resolve(GROUP_B)[0])
        self.assertNotIn("org-a", self.resolve(GROUP_B)[0])

    def test_global_seed_when_organization_has_no_history(self):
        result, cursor = self.resolve(GROUP_A, {GROUP_A: (None, "org-without-history")})
        self.assertEqual(result, prompt("global") + EMPATHY_PROMPT_SUFFIX)
        self.assertTrue(all("org-b" not in str(params) for _, params in cursor.calls))

    def test_group_without_organization_uses_global_only(self):
        result, _ = self.resolve(GROUP_A, {GROUP_A: (None, None)})
        self.assertEqual(result, prompt("global") + EMPATHY_PROMPT_SUFFIX)

    def test_builtin_default_when_nothing_stored(self):
        cursor = FakeCursor(groups={GROUP_A: (" ", ORG_A)})
        self.assertEqual(get_empathy_prompt(cursor, GROUP_A), get_default_empathy_prompt())
        self.assertEqual(get_empathy_prompt(FakeCursor(), "missing"), get_default_empathy_prompt())

    def test_prompt_without_placeholders_falls_back_to_default(self):
        cursor = FakeCursor(groups={GROUP_A: ("no placeholders", ORG_A)})
        self.assertEqual(get_empathy_prompt(cursor, GROUP_A), get_default_empathy_prompt())

    def test_sql_is_parameterised(self):
        _, cursor = self.resolve(GROUP_A)
        for sql, params in cursor.calls:
            self.assertNotIn(ORG_A, sql)
            self.assertNotIn(GROUP_A, sql)


class SystemPromptTests(unittest.TestCase):
    def test_default_matches_text_generation_default(self):
        from helpers.conversation import get_default_system_prompt as text_generation_default

        self.assertEqual(get_default_system_prompt("{patient_name}"), text_generation_default("{patient_name}"))

    def test_none_organization_is_default_without_db_access(self):
        cursor = FakeCursor()
        self.assertEqual(get_system_prompt(cursor, None), get_default_system_prompt("{patient_name}"))
        self.assertEqual(cursor.calls, [])

    def test_organization_prompt_then_default(self):
        cursor = FakeCursor(organizations={ORG_A: "Org A prompt", ORG_B: "  "})
        self.assertEqual(get_system_prompt(cursor, ORG_A), "Org A prompt")
        self.assertEqual(get_system_prompt(cursor, ORG_B), get_default_system_prompt("{patient_name}"))
        self.assertEqual(get_system_prompt(cursor, "unknown"), get_default_system_prompt("{patient_name}"))
        self.assertTrue(all(params for _, params in cursor.calls))


if __name__ == "__main__":
    unittest.main()
