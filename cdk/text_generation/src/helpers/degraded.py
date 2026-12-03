"""Track and report degraded debrief evaluation."""

import threading
from concurrent.futures import Future

from helpers.clients import logger


class DegradedTracker:
    """Accumulates degradation reasons throughout the debrief pipeline.

    Each helper that catches an exception and returns a fallback value should
    call tracker.record(...) so the final debrief response can indicate
    whether the evaluation is trustworthy or was impacted by transient errors.
    """

    def __init__(self):
        self._reasons: list[dict] = []
        self._lock = threading.Lock()

    def record(self, component: str, reason: str, impact: str = "score_may_be_affected"):
        """Record a degradation event.

        Args:
            component: Which function/step failed (e.g. 'match_submissions').
            reason: Short description (e.g. 'embedding_service_unavailable').
            impact: Severity hint for the frontend:
                - 'score_may_be_affected': scoring accuracy impacted
                - 'data_incomplete': non-scoring data missing (e.g. rewrites)
                - 'persistence_failed': results not saved to DB
        """
        with self._lock:
            self._reasons.append({
                "component": component,
                "reason": reason,
                "impact": impact,
            })
            logger.warning(f"⚠️ Degraded: [{component}] {reason} (impact={impact})")

    @property
    def is_degraded(self) -> bool:
        return len(self._reasons) > 0

    @property
    def score_affected(self) -> bool:
        """True if any recorded degradation may have impacted the score."""
        return any(r["impact"] == "score_may_be_affected" for r in self._reasons)

    def to_dict(self) -> dict:
        """Return the evaluation integrity metadata for inclusion in the debrief response."""
        return {
            "evaluation_complete": not self.score_affected,
            "degraded": self.is_degraded,
            "degraded_reasons": list(self._reasons),
        }


# =============================================================================
# SPEED OPTIMIZATION — Parallel Helpers
# =============================================================================


def safe_result(future: Future, default=None, task_name: str = "", tracker: DegradedTracker = None):
    """Extract result from a future, returning default on any exception."""
    try:
        return future.result(timeout=30)
    except Exception as e:
        logger.error(f"Parallel task '{task_name}' failed: {e}")
        if tracker:
            # Determine impact based on task name
            impact = "score_may_be_affected" if task_name in (
                "summary", "dtp_matching", "rec_matching", "rationale_eval"
            ) else "data_incomplete"
            tracker.record(f"parallel_task_{task_name}", f"task_failed: {type(e).__name__}", impact)
        return default
