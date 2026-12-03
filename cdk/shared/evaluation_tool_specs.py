import os


SCHEMA_VARIANT_STRICT = "strict"
SCHEMA_VARIANT_RELAXED = "relaxed"

CARE_TOOL_NAME_STRICT = "submit_empathy_evaluation"
CARE_TOOL_NAME_RELAXED = "submit_empathy_evaluation_relaxed"
PRISM_TOOL_NAME_STRICT = "submit_prism_evaluation"
PRISM_TOOL_NAME_RELAXED = "submit_prism_evaluation_relaxed"
NURSE_TOOL_NAME_STRICT = "submit_nurse_evaluation"
NURSE_TOOL_NAME_RELAXED = "submit_nurse_evaluation_relaxed"

CARE_CRITERIA = [
    "making_feel_at_ease",
    "letting_tell_story",
    "really_listening",
    "interested_in_whole_person",
    "understanding_concerns",
    "showing_care_compassion",
    "being_positive",
    "explaining_clearly",
    "helping_take_control",
    "making_plan_of_action",
]

PRISM_CRITERIA = ["prepare", "recognise", "interact", "self_assess", "master"]

NURSE_CRITERIA = ["name", "understand", "respect", "support", "explore"]

CARE_JUSTIFICATION_KEYS = [f"{k}_justification" for k in CARE_CRITERIA]
PRISM_JUSTIFICATION_KEYS = [f"{k}_justification" for k in PRISM_CRITERIA]
NURSE_JUSTIFICATION_KEYS = [f"{k}_justification" for k in NURSE_CRITERIA]

CARE_CRITERIA_LABELS = {
    "making_feel_at_ease": "1. Making you feel at ease",
    "letting_tell_story": "2. Letting you tell your story",
    "really_listening": "3. Really listening",
    "interested_in_whole_person": "4. Being interested in you as a whole person",
    "understanding_concerns": "5. Fully understanding your concerns",
    "showing_care_compassion": "6. Showing care and compassion",
    "being_positive": "7. Being positive",
    "explaining_clearly": "8. Explaining things clearly",
    "helping_take_control": "9. Helping you take control",
    "making_plan_of_action": "10. Making a plan of action with you",
}

PRISM_CRITERIA_LABELS = {
    "prepare": "P. Prepare — Orientation & framing",
    "recognise": "R. Recognise — Identifying patient cues",
    "interact": "I. Interact — Empathic engagement",
    "self_assess": "S. Self-Assess — In-conversation monitoring",
    "master": "M. Master — Integrated skill delivery",
}

NURSE_CRITERIA_LABELS = {
    "name": "N. Name — Recognize and acknowledge patient emotion",
    "understand": "U. Understand — Validate the emotional response",
    "respect": "R. Respect — Acknowledge patient strengths and effort",
    "support": "S. Support — Communicate partnership and support",
    "explore": "E. Explore — Use open-ended questions to deepen understanding",
}

# Version 2 removes feedback.example from every CARE/PRISM/NURSE tool schema;
# samples come only from the separate sample pass.
EMPATHY_SCHEMA_VERSION = "2"

EMPATHY_TOOLS = {
    "CARE": (CARE_TOOL_NAME_STRICT, SCHEMA_VARIANT_STRICT),
    "CARE_RELAXED": (CARE_TOOL_NAME_RELAXED, SCHEMA_VARIANT_RELAXED),
    "PRISM": (PRISM_TOOL_NAME_STRICT, SCHEMA_VARIANT_STRICT),
    "PRISM_RELAXED": (PRISM_TOOL_NAME_RELAXED, SCHEMA_VARIANT_RELAXED),
    "NURSE": (NURSE_TOOL_NAME_STRICT, SCHEMA_VARIANT_STRICT),
    "NURSE_RELAXED": (NURSE_TOOL_NAME_RELAXED, SCHEMA_VARIANT_RELAXED),
}
VALID_EMPATHY_TOOLS = tuple(EMPATHY_TOOLS)
DEFAULT_EMPATHY_TOOL = "CARE"


def get_schema_snapshot(empathy_tool: str) -> dict:
    """Return the identifier/variant/version recorded with prompts and runs for a tool."""
    if empathy_tool not in EMPATHY_TOOLS:
        raise ValueError(f"Unknown empathy tool: {empathy_tool!r}")
    identifier, variant = EMPATHY_TOOLS[empathy_tool]
    return {"identifier": identifier, "variant": variant, "version": EMPATHY_SCHEMA_VERSION}


CONVERSATION_ANALYTICS_METRICS = [
    "empathy_statements",
    "open_ended_questions",
    "affirmations",
    "missed_empathy_opportunities",
    "interruptions",
    "patient_centered_language",
    "jargon_usage",
]

CONVERSATION_RECOMMENDATION_TOPICS = [
    "empathy",
    "open_ended_questions",
    "affirmations",
    "patient_centered_language",
    "plain_language",
    "shared_decision_making",
]


def resolve_schema_variant(schema_variant: str | None = None) -> str:
    normalized = (schema_variant or os.getenv("EMPATHY_TOOL_SCHEMA_VARIANT", SCHEMA_VARIANT_STRICT)).strip().lower()
    return SCHEMA_VARIANT_RELAXED if normalized == SCHEMA_VARIANT_RELAXED else SCHEMA_VARIANT_STRICT


def get_care_tool_name(schema_variant: str | None = None) -> str:
    if resolve_schema_variant(schema_variant) == SCHEMA_VARIANT_RELAXED:
        return CARE_TOOL_NAME_RELAXED
    return CARE_TOOL_NAME_STRICT


def get_prism_tool_name(schema_variant: str | None = None) -> str:
    if resolve_schema_variant(schema_variant) == SCHEMA_VARIANT_RELAXED:
        return PRISM_TOOL_NAME_RELAXED
    return PRISM_TOOL_NAME_STRICT


def get_nurse_tool_name(schema_variant: str | None = None) -> str:
    if resolve_schema_variant(schema_variant) == SCHEMA_VARIANT_RELAXED:
        return NURSE_TOOL_NAME_RELAXED
    return NURSE_TOOL_NAME_STRICT


def _judge_reasoning_properties() -> dict:
    return {
        "type": "object",
        "properties": {
            "evidence_summary": {"type": "string"},
            "criterion_justifications": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "criterion": {"type": "string"},
                        "justification": {"type": "string"},
                    },
                    "required": ["criterion", "justification"],
                },
            },
            "overall_assessment": {"type": "string"},
        },
    }


def _feedback_properties() -> dict:
    return {
        "type": "object",
        "properties": {
            "strengths": {"type": "array", "items": {"type": "string"}},
            "improvement_suggestions": {"type": "array", "items": {"type": "string"}},
            "forward_target": {"type": "string"},
            "sample_requests": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "point": {"type": "string"},
                        "kind": {
                            "type": "string",
                            "enum": ["done_well", "improve"],
                        },
                        "count": {
                            "type": "integer",
                            "minimum": 1,
                            "maximum": 3,
                        },
                    },
                    "required": ["point", "kind", "count"],
                },
            },
        },
    }


def _care_base_properties() -> dict:
    return {
        "making_feel_at_ease": {"type": "integer", "minimum": 1, "maximum": 5},
        "letting_tell_story": {"type": "integer", "minimum": 1, "maximum": 5},
        "really_listening": {"type": "integer", "minimum": 1, "maximum": 5},
        "interested_in_whole_person": {"type": "integer", "minimum": 1, "maximum": 5},
        "understanding_concerns": {"type": "integer", "minimum": 1, "maximum": 5},
        "showing_care_compassion": {"type": "integer", "minimum": 1, "maximum": 5},
        "being_positive": {"type": "integer", "minimum": 1, "maximum": 5},
        "explaining_clearly": {"type": "integer", "minimum": 1, "maximum": 5},
        "helping_take_control": {"type": "integer", "minimum": 1, "maximum": 5},
        "making_plan_of_action": {"type": "integer", "minimum": 1, "maximum": 5},
        "judge_reasoning": _judge_reasoning_properties(),
        "feedback": _feedback_properties(),
    }


def _prism_base_properties() -> dict:
    return {
        "prepare": {"type": "integer", "minimum": 1, "maximum": 5},
        "recognise": {"type": "integer", "minimum": 1, "maximum": 5},
        "interact": {"type": "integer", "minimum": 1, "maximum": 5},
        "self_assess": {"type": "integer", "minimum": 1, "maximum": 5},
        "master": {"type": "integer", "minimum": 1, "maximum": 5},
        "judge_reasoning": _judge_reasoning_properties(),
        "feedback": _feedback_properties(),
    }


def _require_shared_summary(schema: dict) -> None:
    schema["properties"]["judge_reasoning"]["required"] = [
        "evidence_summary", "criterion_justifications", "overall_assessment"
    ]
    schema["properties"]["feedback"]["required"] = [
        "strengths", "improvement_suggestions", "forward_target", "sample_requests"
    ]


def get_care_tool_spec(schema_variant: str | None = None, *, practitioner_role="pharmacist") -> dict:
    variant = resolve_schema_variant(schema_variant)
    strict = variant == SCHEMA_VARIANT_STRICT
    tool_name = get_care_tool_name(variant)
    schema = {"type": "object", "properties": _care_base_properties()}
    if strict:
        schema["required"] = [
            "making_feel_at_ease", "letting_tell_story", "really_listening",
            "interested_in_whole_person", "understanding_concerns", "showing_care_compassion",
            "being_positive", "explaining_clearly", "helping_take_control", "making_plan_of_action",
            "judge_reasoning", "feedback",
        ]
        _require_shared_summary(schema)

    description = (
        f"Evaluate the {practitioner_role} using 10 CARE criteria and return structured scores with reasoning."
        if strict
        else f"CARE scoring schema for {practitioner_role}."
    )
    return {"toolSpec": {"name": tool_name, "description": description, "inputSchema": {"json": schema}}}


def get_prism_tool_spec(schema_variant: str | None = None, *, practitioner_role="pharmacist") -> dict:
    variant = resolve_schema_variant(schema_variant)
    strict = variant == SCHEMA_VARIANT_STRICT
    tool_name = get_prism_tool_name(variant)
    schema = {"type": "object", "properties": _prism_base_properties()}
    if strict:
        schema["required"] = ["prepare", "recognise", "interact", "self_assess", "master", "judge_reasoning", "feedback"]
        _require_shared_summary(schema)

    description = (
        f"Evaluate the {practitioner_role} using PRISM (5 dimensions) and return structured scores with reasoning."
        if strict
        else f"PRISM scoring schema for {practitioner_role}."
    )
    return {"toolSpec": {"name": tool_name, "description": description, "inputSchema": {"json": schema}}}


def _nurse_base_properties() -> dict:
    return {
        "name": {"type": "integer", "minimum": 1, "maximum": 4},
        "understand": {"type": "integer", "minimum": 1, "maximum": 4},
        "respect": {"type": "integer", "minimum": 1, "maximum": 4},
        "support": {"type": "integer", "minimum": 1, "maximum": 4},
        "explore": {"type": "integer", "minimum": 1, "maximum": 4},
        "emotional_cues": {
            "type": "object",
            "properties": {
                "detected_emotions": {"type": "array", "items": {"type": "string"}},
                "missed_emotions": {"type": "array", "items": {"type": "string"}},
            },
        },
        "judge_reasoning": _judge_reasoning_properties(),
        "feedback": _feedback_properties(),
    }


def get_nurse_tool_spec(schema_variant: str | None = None, *, practitioner_role="pharmacist") -> dict:
    variant = resolve_schema_variant(schema_variant)
    strict = variant == SCHEMA_VARIANT_STRICT
    tool_name = get_nurse_tool_name(variant)
    schema = {"type": "object", "properties": _nurse_base_properties()}
    if strict:
        schema["required"] = [
            "name", "understand", "respect", "support", "explore", "emotional_cues",
            "judge_reasoning", "feedback",
        ]
        schema["properties"]["emotional_cues"]["required"] = ["detected_emotions", "missed_emotions"]
        _require_shared_summary(schema)

    description = (
        f"Evaluate the {practitioner_role} using the NURSE framework (5 empathic communication domains, scored 1–4) "
        "and return structured scores, emotional cue detection, and actionable feedback."
        if strict
        else f"NURSE empathic communication scoring schema for {practitioner_role}."
    )
    return {"toolSpec": {"name": tool_name, "description": description, "inputSchema": {"json": schema}}}


def get_conversation_analytics_tool_spec() -> dict:
    metric_properties = {
        key: {"type": "integer", "minimum": 0, "maximum": 1000}
        for key in CONVERSATION_ANALYTICS_METRICS
    }
    return {
        "toolSpec": {
            "name": "submit_conversation_analytics",
            "description": "Return the fixed terminal analytics counts for a completed healthcare conversation.",
            "inputSchema": {
                "json": {
                    "type": "object",
                    "properties": {
                        "metrics": {
                            "type": "object",
                            "properties": metric_properties,
                            "required": CONVERSATION_ANALYTICS_METRICS,
                        },
                        "recommendation_topics": {
                            "type": "array",
                            "items": {"type": "string", "enum": CONVERSATION_RECOMMENDATION_TOPICS},
                        },
                        "communication_score": {"type": "integer", "minimum": 0, "maximum": 100},
                        "objective_achieved": {"type": "boolean"},
                    },
                    "required": [
                        "metrics",
                        "recommendation_topics",
                        "communication_score",
                        "objective_achieved",
                    ],
                }
            },
        }
    }
