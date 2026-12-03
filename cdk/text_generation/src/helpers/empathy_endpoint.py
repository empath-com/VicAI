"""Own authorization, retry configuration and pass-level persistence for the REST scorer."""

import hashlib
import json
import logging
import os
from uuid import UUID, uuid4

from shared.empathy_settings import resolve_empathy_settings
from shared.evaluation_tool_specs import get_schema_snapshot
from shared.prompts import DEFAULT_PRACTITIONER_ROLE, DEFAULT_SIMULATED_ROLE, get_empathy_prompt

from .empathy import EmpathyEvaluationError, build_empathy_response, evaluate_empathy


_JUDGE = "claude-haiku-5-5"
_SONNET = "claude-sonnet-4-6"
# Not a valid stored catalogue key; distinguishes inheritance from an explicit
# Sonnet selection when the deployment's purpose-specific SSM default differs.
_INHERITED_SAMPLE = "@deployment-sample"
_MODEL_PARAMETERS = {
    _JUDGE: "EMPATHY_MODEL_PARAM",
    _SONNET: "BEDROCK_LLM_PARAM",
    _INHERITED_SAMPLE: "EMPATHY_SAMPLE_MODEL_PARAM",
}


def _deployment(key, get_parameter, region):
    if key not in _MODEL_PARAMETERS:
        raise ValueError(f"Unsupported empathy model key: {key}")
    model_id = get_parameter(os.environ[_MODEL_PARAMETERS[key]])
    if not model_id or not model_id.strip():
        raise ValueError("Empty empathy model deployment")
    return {
        "key": _SONNET if key == _INHERITED_SAMPLE else key,
        "id": model_id,
        "region": "us-east-1" if model_id.startswith("us.") else region,
    }


def _configuration(cur, group_id, org_id, get_parameter, region):
    cur.execute("SELECT user_role, ai_persona FROM organizations WHERE organization_id = %s", (org_id,))
    user_role, ai_persona = cur.fetchone() or (None, None)
    roles = dict(practitioner_role=(user_role or "").strip() or DEFAULT_PRACTITIONER_ROLE,
                 simulated_role=(ai_persona or "").strip() or DEFAULT_SIMULATED_ROLE)
    prompt, tool = get_empathy_prompt(cur, group_id, **roles)
    settings = resolve_empathy_settings(
        cur, group_id, default_tool=tool, use_tool_override=False,
        default_judge_model_key=_JUDGE, allow_deployment_sample=True,
    )
    if not settings.enabled:
        return None
    judge = _deployment(settings.judge_model_key, get_parameter, region)
    sample = _deployment(settings.sample_model_key or _INHERITED_SAMPLE, get_parameter, region)
    # Two regional profiles for the same foundation model aren't two models.
    def foundation_id(deployment):
        model_id = deployment["id"]
        return model_id[3:] if model_id.startswith(("ca.", "us.")) else model_id

    if judge["key"] == sample["key"] or foundation_id(judge) == foundation_id(sample):
        raise ValueError("Empathy judge and sample models must differ")
    return dict(tool=settings.tool, schema=get_schema_snapshot(settings.tool),
                judge=judge, sample=sample, prompt=prompt,
                **roles,
                prompt_version=hashlib.sha256(prompt.encode()).hexdigest())


def _insert_run(cur, chat_id, message_id, job, *, point=None, count=None):
    config = job["config"]
    model = config["judge" if point is None else "sample"]
    run_id = job["run_id"] if point is None else str(uuid4())
    suffix = "judge" if point is None else f"sample:{point}"
    cur.execute("""
        INSERT INTO model_runs (run_id, chat_id, message_id, purpose, model_key, model_id,
            region, prompt_version, schema_version, sample_model_key, sample_point, sample_count,
            status, idempotency_key)
        VALUES (%s, %s, %s, 'empathy_evaluation', %s, %s, %s, %s, %s, %s, %s, %s, 'running', %s)
    """, (run_id, chat_id, message_id, model["key"], model["id"], model["region"],
          config["prompt_version"], config["schema"]["version"], config["sample"]["key"],
          point, count, f'{job["key"]}:{job["attempt"]}:{suffix}'))
    return run_id


def _finish(cur, run_id, status, error=None):
    cur.execute("""
        UPDATE model_runs SET status = %s, error = %s WHERE run_id = %s AND status = 'running'
    """, (status, error, run_id))
    if cur.rowcount != 1:
        raise RuntimeError("Evaluation run is no longer active")


def score_message(conn, message_id, email, force, *, get_parameter, client_for_region, region):
    # Short transactions: serialize claims, not slow Bedrock requests. Preserve a
    # private snapshot only while a job is pending/retryable. Different messages'
    # updates to the same chat merge in PostgreSQL (no read/modify/write in Python).
    slot = f"empathy_pending:{message_id}"
    with conn.transaction(), conn.cursor() as cur:
        cur.execute("""
            SELECT m.chat_id, m.sender_type, m.message_content, m.empathy_evaluation,
                   u.user_email, e.simulation_group_id, g.organization_id, g.empathy_enabled
            FROM messages m
            JOIN chats c ON c.chat_id = m.chat_id
            JOIN student_interactions si ON si.student_interaction_id = c.student_interaction_id
            JOIN enrollments e ON e.enrollment_id = si.enrollment_id
            JOIN users u ON u.user_id = e.user_id
            JOIN simulation_groups g ON g.simulation_group_id = e.simulation_group_id
            WHERE m.message_id = %s FOR UPDATE OF m
        """, (message_id,))
        row = cur.fetchone()
        if not row:
            return 404, {"error": "Message not found"}
        chat_id, sender, content, stored, owner, group, org, enabled = row
        if email != owner:
            return 403, {"error": "Not authorized for this message"}
        if sender != "student":
            return 422, {"error": "Only student messages can be evaluated"}
        if not enabled:
            return 200, {"empathy_evaluation": None, "skipped": "empathy_disabled"}
        if (content or "").strip().startswith("Begin the conversation as the"):
            return 200, {"skipped": True, "reason": "Initial trigger message is not scored"}
        if stored and not force:
            return 200, build_empathy_response(stored)

        # A terminated Lambda cannot clear its claim. The grace period exceeds
        # Lambda's maximum 15-minute invocation, so takeover never overlaps it.
        cur.execute("""
            SELECT c.config_snapshot -> %s::text, r.status,
                   r.created_at > clock_timestamp() - interval '16 minutes'
            FROM chats c LEFT JOIN model_runs r
              ON r.run_id = ((c.config_snapshot -> %s::text)->>'run_id')::uuid
            WHERE c.chat_id = %s
        """, (slot, slot, chat_id))
        pending, status, active = cur.fetchone()
        if pending and status == "running":
            if active:
                return 409, {"status": "running", "run_id": pending["run_id"],
                             "error": "Evaluation already in progress"}
            cur.execute("""
                UPDATE model_runs SET status = 'failed', error = 'Evaluation interrupted'
                WHERE message_id = %s AND purpose = 'empathy_evaluation' AND status = 'running'
                  AND idempotency_key LIKE %s
            """, (message_id, f'{pending["key"]}:{pending["attempt"]}:%'))

        if pending and not force:
            config = pending["config"]
            if config["schema"] != get_schema_snapshot(config["tool"]):
                return 409, {"error": "Pinned schema changed; use force=true for a new evaluation"}
            key, attempt = pending["key"], pending["attempt"] + 1
        else:
            try:
                config = _configuration(cur, group, org, get_parameter, region)
            except ValueError as exc:
                return 422, {"error": str(exc)}
            if not config:
                return 200, {"empathy_evaluation": None, "skipped": "empathy_disabled"}
            key = f"empathy:{message_id}:{uuid4()}" if force else f"empathy:{message_id}"
            attempt = 1
        job = dict(config=config, key=key, attempt=attempt, run_id=str(uuid4()))
        _insert_run(cur, chat_id, message_id, job)
        cur.execute("""
            UPDATE chats SET config_snapshot = jsonb_set(COALESCE(config_snapshot, '{}'::jsonb),
                ARRAY[%s]::text[], %s::jsonb) WHERE chat_id = %s
        """, (slot, json.dumps(job), chat_id))

    sample_ids = {}

    def on_sample(point, count, status, error):
        with conn.cursor() as cur:
            if status == "running":
                sample_ids[point] = _insert_run(cur, chat_id, message_id, job, point=point, count=count)
            else:
                _finish(cur, sample_ids[point], status, error)

    judge, sample = config["judge"], config["sample"]
    try:
        evaluation = evaluate_empathy(
            conn, message_id, judge_client=client_for_region(judge["region"]), judge_model=judge["id"],
            sample_client=client_for_region(sample["region"]), sample_model=sample["id"],
            tool=config["tool"], prompt=config["prompt"], on_sample=on_sample,
            practitioner_role=config.get("practitioner_role", DEFAULT_PRACTITIONER_ROLE),
            simulated_role=config.get("simulated_role", DEFAULT_SIMULATED_ROLE),
        )
        evaluation.update(run_id=job["run_id"], judge_model=judge["id"], example_model=sample["id"],
                          schema_identifier=config["schema"]["identifier"], schema_version=config["schema"]["version"],
                          sample_run_ids={str(i): rid for i, rid in sample_ids.items()})
        response = build_empathy_response(evaluation)
    except Exception as exc:
        error = str(exc) if isinstance(exc, EmpathyEvaluationError) else "Evaluation failed"
        with conn.transaction(), conn.cursor() as cur:
            _finish(cur, job["run_id"], "failed", error)
            for run_id in sample_ids.values():
                cur.execute("UPDATE model_runs SET status = 'failed', error = %s "
                            "WHERE run_id = %s AND status = 'running'", (error, run_id))
        return 502, {"status": "failed", "error": error, "run_id": job["run_id"]}

    with conn.transaction(), conn.cursor() as cur:
        # Match the claim transaction's lock order (message before chat).
        cur.execute("UPDATE messages SET empathy_evaluation = %s::jsonb WHERE message_id = %s",
                    (json.dumps(evaluation), message_id))
        _finish(cur, job["run_id"], "succeeded")
        cur.execute("UPDATE chats SET config_snapshot = config_snapshot - %s::text WHERE chat_id = %s",
                    (slot, chat_id))
    return 200, response


def handle(event, *, connect, get_parameter, client_for_region, region, origin):
    params = event.get("queryStringParameters") or {}
    email = ((event.get("requestContext") or {}).get("authorizer") or {}).get("email")
    force = str(params.get("force", "false")).lower()
    if event.get("httpMethod", "POST") != "POST":
        status, body = 405, {"error": "Use POST for empathy evaluation"}
    elif not email:
        status, body = 401, {"error": "Authenticated email required"}
    elif force not in ("true", "false"):
        status, body = 400, {"error": "force must be true or false"}
    else:
        try:
            message_id = str(UUID(str(params.get("message_id") or "")))
        except ValueError:
            status, body = 400, {"error": "A valid message_id is required"}
        else:
            try:
                status, body = score_message(connect(), message_id, email, force == "true",
                                             get_parameter=get_parameter, client_for_region=client_for_region,
                                             region=region)
            except Exception as exc:
                # Database exceptions may include transcript/prompt SQL parameters.
                logging.getLogger(__name__).error("Empathy endpoint failed (%s)", type(exc).__name__)
                status, body = 500, {"error": "Internal server error"}
    return {"statusCode": status, "body": json.dumps(body),
            "headers": {"Content-Type": "application/json", "Access-Control-Allow-Origin": origin,
                        "Access-Control-Allow-Headers": "*", "Access-Control-Allow-Methods": "*"}}
