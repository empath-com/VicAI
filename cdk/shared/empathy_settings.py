"""Resolve per-group empathy evaluation settings.

Precedence: simulation group -> organization defaults -> deployment defaults
supplied by the caller. Invalid values raise instead of falling back silently.
"""

import re
from typing import NamedTuple, Optional

from .evaluation_tool_specs import DEFAULT_EMPATHY_TOOL, VALID_EMPATHY_TOOLS

_MODEL_KEY = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")


class EmpathySettings(NamedTuple):
    enabled: bool
    tool: str
    judge_model_key: Optional[str]
    sample_model_key: Optional[str]


def _blank_to_none(value):
    return str(value).strip() or None if value is not None else None


def validate_empathy_tool(tool: str) -> str:
    if tool not in VALID_EMPATHY_TOOLS:
        raise ValueError(f"Unknown empathy tool: {tool!r}; expected one of {', '.join(VALID_EMPATHY_TOOLS)}")
    return tool


def resolve_empathy_settings(
    cursor,
    simulation_group_id,
    *,
    default_tool: str = DEFAULT_EMPATHY_TOOL,
    default_judge_model_key: Optional[str] = None,
    default_sample_model_key: Optional[str] = None,
    allow_deployment_sample: bool = False,
    use_tool_override: bool = True,
) -> EmpathySettings:
    cursor.execute(
        "SELECT g.empathy_enabled, g.empathy_tool_override, g.empathy_model_key, "
        "g.empathy_sample_model_key, o.default_empathy_model_key, o.default_empathy_sample_model_key "
        "FROM simulation_groups g "
        "LEFT JOIN organizations o ON o.organization_id = g.organization_id "
        "WHERE g.simulation_group_id = %s LIMIT 1",
        (simulation_group_id,),
    )
    row = cursor.fetchone()
    if not row:
        raise ValueError(f"Simulation group not found: {simulation_group_id}")
    enabled, tool_override, group_judge, group_sample, org_judge, org_sample = row

    tool = (_blank_to_none(tool_override) if use_tool_override else None) or _blank_to_none(default_tool) or DEFAULT_EMPATHY_TOOL
    judge = _blank_to_none(group_judge) or _blank_to_none(org_judge) or _blank_to_none(default_judge_model_key)
    sample = _blank_to_none(group_sample) or _blank_to_none(org_sample) or _blank_to_none(default_sample_model_key)

    if not enabled:
        return EmpathySettings(False, tool, judge, sample)
    validate_empathy_tool(tool)
    if any(key is not None and not _MODEL_KEY.fullmatch(key) for key in (judge, sample)):
        raise ValueError("Invalid empathy model key format")
    if judge is not None and judge == sample:
        raise ValueError(f"Empathy judge and sample models must differ (both {judge!r})")
    if judge is None or (sample is None and not allow_deployment_sample):
        raise ValueError("Empathy is enabled but the judge or sample model key could not be resolved")
    return EmpathySettings(True, tool, judge, sample)
