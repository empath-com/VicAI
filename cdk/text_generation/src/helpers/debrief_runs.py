"""Record one provenance row per debrief request, including previews."""

import logging
from contextlib import contextmanager
from hashlib import sha256
from uuid import uuid4

from .degraded import DegradedTracker

_log = logging.getLogger(__name__)

# Failures of a call to the debrief model itself, as opposed to matching/submission warnings.
_DEBRIEF_MODEL_COMPONENTS = frozenset({
    "generate_debrief_llm", "generate_guidance_questions", "generate_batch_rewrites",
})


class _RunTracker(DegradedTracker):
    debrief_model_failed = False

    def record(self, component, reason, impact="score_may_be_affected"):
        if component in _DEBRIEF_MODEL_COMPONENTS:
            self.debrief_model_failed = True
        super().record(component, reason, impact)


@contextmanager
def record_debrief_run(connect, chat_id, model, prompt):
    """`connect` returns a live connection; it is called again after the slow model work."""
    run_id = str(uuid4())
    with connect().cursor() as cur:
        cur.execute("""
            INSERT INTO model_runs (run_id, chat_id, purpose, model_key, model_id,
                                    region, prompt_version, status, idempotency_key)
            VALUES (%s, %s, 'debrief', %s, %s, %s, %s, 'running', %s)
        """, (run_id, chat_id, model["key"], model["id"], model["region"],
              sha256(prompt.encode()).hexdigest(), f"debrief:{chat_id}:{run_id}"))

    error = "Debrief generation failed"
    tracker = _RunTracker()

    def finish(result):
        # Status reflects the debrief model only; matching/submission degradations
        # stay visible in the debrief's evaluation_integrity, not here.
        nonlocal error
        if "error" in result:
            error = "Debrief returned an error"
        elif tracker.debrief_model_failed:
            error = "Debrief model call failed"
        else:
            error = None

    try:
        yield tracker, finish
    finally:
        try:
            with connect().cursor() as cur:
                cur.execute("""
                    UPDATE model_runs SET status = %s, error = %s
                    WHERE run_id = %s AND status = 'running'
                """, ("failed" if error else "succeeded", error, run_id))
        except Exception as exc:
            # Never log SQL parameters; provenance must not change the debrief result.
            _log.error("Could not record debrief run status (%s)", type(exc).__name__)
