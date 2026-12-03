"""Record one provenance row per debrief request, including previews."""

from contextlib import contextmanager
from hashlib import sha256
from uuid import uuid4

from .degraded import DegradedTracker


@contextmanager
def record_debrief_run(conn, chat_id, model, prompt):
    run_id = str(uuid4())
    with conn.cursor() as cur:
        cur.execute("""
            INSERT INTO model_runs (run_id, chat_id, purpose, model_key, model_id,
                                    region, prompt_version, status, idempotency_key)
            VALUES (%s, %s, 'debrief', %s, %s, %s, %s, 'running', %s)
        """, (run_id, chat_id, model["key"], model["id"], model["region"],
              sha256(prompt.encode()).hexdigest(), f"debrief:{chat_id}:{run_id}"))

    error = "Debrief generation failed"
    tracker = DegradedTracker()

    def finish(result):
        nonlocal error
        if "error" not in result and not tracker.is_degraded:
            error = None

    try:
        yield tracker, finish
    finally:
        with conn.cursor() as cur:
            cur.execute("""
                UPDATE model_runs SET status = %s, error = %s
                WHERE run_id = %s AND status = 'running'
            """, ("failed" if error else "succeeded", error, run_id))
