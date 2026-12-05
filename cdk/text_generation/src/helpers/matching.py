"""Session question matching and cached instructor embeddings."""

import json
import math
import struct
import threading
import time

import boto3
from boto3.dynamodb.types import Binary

from helpers.clients import _get_db_connection, logger
from helpers.degraded import DegradedTracker


# Track active matching threads per session so the debrief can wait for them
_matching_threads_lock = threading.Lock()
_matching_threads: dict[str, list[threading.Thread]] = {}  # session_id -> [threads]

# Default threshold value used when an organization has no custom configuration.
# Matches the legacy hardcoded SUBMISSION_MATCH_THRESHOLD value.
DEFAULT_MATCH_THRESHOLD = 0.55

# Tier offsets below the active key-question threshold.
# "Moderate" matches (threshold − offset → threshold) count toward the score
# but are flagged as rewrite candidates. "Low" matches (threshold − offset →
# moderate boundary) are logged for analytics but do NOT count as addressed.
# These gaps reflect embedding similarity distribution in clinical text:
# 0.10 captures semantically equivalent but differently-phrased questions,
# 0.25 captures topic-adjacent questions that share clinical domain vocabulary.
_MODERATE_TIER_OFFSET = 0.10
_LOW_TIER_OFFSET = 0.25


def fetch_org_thresholds(simulation_group_id: str, tracker: DegradedTracker = None) -> dict:
    """Fetch organization-level matching thresholds for a simulation group.

    Resolves organization_id via the simulation_groups table, then reads
    threshold columns from the organizations table.

    Returns:
        {
            "key_question_threshold": float,
            "dtp_threshold": float,
            "recommendation_threshold": float,
        }
    All values are resolved (NULL → DEFAULT_MATCH_THRESHOLD).
    """
    defaults = {
        "key_question_threshold": DEFAULT_MATCH_THRESHOLD,
        "dtp_threshold": DEFAULT_MATCH_THRESHOLD,
        "recommendation_threshold": DEFAULT_MATCH_THRESHOLD,
    }

    try:
        conn = _get_db_connection()
    except Exception as e:
        logger.error("DB connection failure fetching org thresholds (%s)", type(e).__name__)
        if tracker:
            tracker.record("fetch_org_thresholds", f"db_connection_failed: {type(e).__name__}", "score_may_be_affected")
        return defaults

    try:
        cursor = conn.cursor()
        cursor.execute(
            """
            SELECT o.key_question_threshold, o.dtp_threshold, o.recommendation_threshold
            FROM organizations o
            JOIN simulation_groups sg ON sg.organization_id = o.organization_id
            WHERE sg.simulation_group_id = %s
            """,
            (simulation_group_id,),
        )
        row = cursor.fetchone()
        cursor.close()
        conn.close()

        if row is None:
            logger.warning(
                f"No organization found for simulation_group_id={simulation_group_id}; using default thresholds"
            )
            return defaults

        return {
            "key_question_threshold": float(row[0]) if row[0] is not None else DEFAULT_MATCH_THRESHOLD,
            "dtp_threshold": float(row[1]) if row[1] is not None else DEFAULT_MATCH_THRESHOLD,
            "recommendation_threshold": float(row[2]) if row[2] is not None else DEFAULT_MATCH_THRESHOLD,
        }
    except Exception as e:
        logger.error("Error fetching org thresholds for simulation_group_id=%s (%s)", simulation_group_id, type(e).__name__)
        if tracker:
            tracker.record("fetch_org_thresholds", f"query_failed: {type(e).__name__}", "score_may_be_affected")
        try:
            conn.close()
        except Exception:
            pass
        return defaults


def fetch_key_questions(simulation_group_id: str, persona_id: str, tracker: DegradedTracker = None) -> list[dict]:
    """Fetch key questions assigned to this persona/group from simulation_group_questions + question_bank."""
    try:
        conn = _get_db_connection()
        cursor = conn.cursor()
        cursor.execute("""
            SELECT qb.question_id, qb.question_text, qb.evaluation_criteria, qb.is_mandatory, qb.weight,
                   sgq.weight_override
            FROM "simulation_group_questions" sgq
            JOIN "question_bank" qb ON sgq.question_id = qb.question_id
            JOIN "simulation_groups" sg ON sg.simulation_group_id = sgq.simulation_group_id
            WHERE sgq.simulation_group_id = %s
              AND (sgq.persona_id = %s OR sgq.persona_id IS NULL)
              AND qb.is_active = TRUE
              AND qb.organization_id = sg.organization_id
            ORDER BY sgq."order" NULLS LAST, qb.question_text
        """, (simulation_group_id, persona_id))
        rows = cursor.fetchall()
        cursor.close()
        conn.close()
        logger.info(f"Fetched {len(rows)} key questions for group={simulation_group_id}, persona={persona_id}")
        return [{
            "question_id": str(r[0]),
            "question_text": r[1],
            "evaluation_criteria": r[2],
            "is_mandatory": r[3],
            "weight": r[5] if r[5] is not None else r[4],  # weight_override takes precedence
        } for r in rows]
    except Exception as e:
        logger.error("Error fetching key questions (%s)", type(e).__name__)
        if tracker:
            tracker.record("fetch_key_questions", f"db_error: {type(e).__name__}", "score_may_be_affected")
        return []


def has_key_questions(simulation_group_id: str, persona_id: str, cursor) -> bool:
    """True when matching has questions to match against (same assignment rules as fetch_key_questions).

    Runs on the caller's cursor (the handler's warm connection) inside a short transaction so the
    statement timeout is bounded and never leaks to later queries. Fails open: if the check cannot run,
    matching is scheduled as before.
    """
    try:
        with cursor.connection.transaction():
            cursor.execute("SET LOCAL statement_timeout = 2000")
            cursor.execute("""
                SELECT EXISTS (
                    SELECT 1
                    FROM "simulation_group_questions" sgq
                    JOIN "question_bank" qb ON sgq.question_id = qb.question_id
                    JOIN "simulation_groups" sg ON sg.simulation_group_id = sgq.simulation_group_id
                    WHERE sgq.simulation_group_id = %s
                      AND (sgq.persona_id = %s OR sgq.persona_id IS NULL)
                      AND qb.is_active = TRUE
                      AND qb.organization_id = sg.organization_id
                )
            """, (simulation_group_id, persona_id))
            row = cursor.fetchone()
        return bool(row[0]) if row else True
    except Exception as e:
        logger.warning("Could not check for key questions (%s); matching stays enabled", type(e).__name__)
        return True


def cache_key_questions(
    session_id: str,
    simulation_group_id: str,
    persona_id: str,
    embeddings_model,
    table_name: str,
) -> list[dict]:
    """
    Fetch key questions from PostgreSQL, compute embeddings, store in DynamoDB.
    Called once per session on the first message.
    Returns the list of questions with embeddings.
    """
    from datetime import datetime, timezone

    # 1. Fetch key questions from PostgreSQL
    questions = fetch_key_questions(simulation_group_id, persona_id)

    # 2. Handle empty question lists
    if not questions:
        logger.info(f"No key questions for group={simulation_group_id}, persona={persona_id}. Caching empty list.")
        try:
            dynamodb = boto3.resource("dynamodb")
            table = dynamodb.Table(table_name)
            table.put_item(Item={
                "SessionId": f"QCACHE#{session_id}",
                "questions": [],
                "cache_version": 3,
                "cached_at": datetime.now(timezone.utc).isoformat(),
                "expireAt": int(time.time()) + (7 * 24 * 60 * 60),
            })
        except Exception as e:
            logger.error("Failed to cache empty question list in DynamoDB (%s)", type(e).__name__)
        return []

    # 3. Compute embeddings in a single batch call to avoid per-question throttling
    #    Use embed_symmetric (search_query input_type) so that cached question
    #    embeddings live in the same vector space as student message intents.
    cached_questions = []
    try:
        texts = [q["question_text"] for q in questions]
        if hasattr(embeddings_model, "embed_symmetric"):
            embeddings = embeddings_model.embed_symmetric(texts)
        else:
            embeddings = embeddings_model.embed_documents(texts)
        for q, embedding in zip(questions, embeddings):
            cached_questions.append({
                "question_id": q["question_id"],
                "question_text": q["question_text"],
                "evaluation_criteria": q["evaluation_criteria"],
                "is_mandatory": q["is_mandatory"],
                "weight": q["weight"],
                "embedding": embedding,
            })
    except Exception as e:
        logger.error("Batch embedding failed, falling back to per-question (%s)", type(e).__name__)
        for q in questions:
            try:
                embedding = embeddings_model.embed_query(q["question_text"])
                cached_questions.append({
                    "question_id": q["question_id"],
                    "question_text": q["question_text"],
                    "evaluation_criteria": q["evaluation_criteria"],
                    "is_mandatory": q["is_mandatory"],
                    "weight": q["weight"],
                    "embedding": embedding,
                })
            except Exception as e2:
                logger.error("Failed to compute embedding for question %s (%s)", q["question_id"], type(e2).__name__)

    # 4. Store in DynamoDB
    try:
        dynamodb = boto3.resource("dynamodb")
        table = dynamodb.Table(table_name)

        # Convert floats in embeddings to Decimal for DynamoDB compatibility
        from decimal import Decimal
        serializable_questions = []
        for cq in cached_questions:
            serializable_questions.append({
                "question_id": cq["question_id"],
                "question_text": cq["question_text"],
                "evaluation_criteria": cq["evaluation_criteria"],
                "is_mandatory": cq["is_mandatory"],
                "weight": Decimal(str(cq["weight"])) if cq["weight"] is not None else None,
                "embedding": Binary(struct.pack(f'{len(cq["embedding"])}d', *cq["embedding"])),
            })

        table.put_item(Item={
            "SessionId": f"QCACHE#{session_id}",
            "questions": serializable_questions,
            "cache_version": 3,  # v3 = organization-scoped evaluation inputs
            "cached_at": datetime.now(timezone.utc).isoformat(),
            "expireAt": int(time.time()) + (7 * 24 * 60 * 60),
        })
        logger.info(f"✅ Cached {len(cached_questions)} key questions for session={session_id}")
    except Exception as e:
        logger.error("Failed to cache key questions in DynamoDB (%s)", type(e).__name__)

    return cached_questions


def get_cached_key_questions(
    session_id: str,
    table_name: str,
) -> list[dict] | None:
    """
    Read cached key questions + embeddings from DynamoDB.
    Returns the list of question dicts with embeddings, or None on cache miss/failure.
    """
    from decimal import Decimal

    try:
        dynamodb = boto3.resource("dynamodb")
        table = dynamodb.Table(table_name)
        response = table.get_item(Key={"SessionId": f"QCACHE#{session_id}"})

        item = response.get("Item")
        if item is None:
            logger.info(f"Cache miss for session={session_id}")
            return None

        # Reject caches predating organization-scoped evaluation inputs.
        cache_version = item.get("cache_version", 1)
        if cache_version < 3:
            logger.info(f"Stale cache (v{cache_version}) for session={session_id}, will re-embed")
            return None

        questions = item.get("questions", [])

        # Convert Decimal values back to native Python floats
        result = []
        for q in questions:
            result.append({
                "question_id": q["question_id"],
                "question_text": q["question_text"],
                "evaluation_criteria": q.get("evaluation_criteria"),
                "is_mandatory": q.get("is_mandatory", False),
                "weight": float(q["weight"]) if q.get("weight") is not None else None,
                "embedding": list(struct.unpack(f'{len(bytes(q["embedding"])) // 8}d', bytes(q["embedding"]))) if q.get("embedding") else [],
            })

        logger.info(f"✅ Retrieved {len(result)} cached key questions for session={session_id}")
        return result

    except Exception as e:
        logger.warning("Failed to read cached key questions from DynamoDB (%s)", type(e).__name__)
        return None


# =============================================================================
# INSTRUCTOR DTP / RECOMMENDATION EMBEDDING CACHE
# =============================================================================
# Instructor-defined DTPs and recommendations are static per group+persona —
# they don't change between student sessions. We embed them once (lazily on
# first student conclude) and cache the vectors in DynamoDB to avoid repeated
# Cohere API calls. At debrief time, only the student's submissions need
# embedding (one API call), then matching is pure cosine similarity math.
#
# This mirrors the key question caching pattern (QCACHE#) but uses different
# key prefixes (DTPCACHE#, RECCACHE#) since the cache lifetime is per
# group+persona rather than per session.
# =============================================================================


def fetch_instructor_dtps(simulation_group_id: str, persona_id: str) -> list[dict]:
    """Fetch instructor DTPs assigned to this group/persona from simulation_group_dtps JOIN dtp_bank."""
    try:
        conn = _get_db_connection()
        cursor = conn.cursor()
        cursor.execute("""
            SELECT db.dtp_id, db.expected_dtp_text, db.evaluation_criteria
            FROM "simulation_group_dtps" sgd
            JOIN "dtp_bank" db ON sgd.dtp_id = db.dtp_id
            JOIN "simulation_groups" sg ON sg.simulation_group_id = sgd.simulation_group_id
            WHERE sgd.simulation_group_id = %s
              AND (sgd.persona_id = %s OR sgd.persona_id IS NULL)
              AND db.is_active = TRUE
              AND db.organization_id = sg.organization_id
            ORDER BY sgd.sort_order, db.title
        """, (simulation_group_id, persona_id))
        rows = cursor.fetchall()
        cursor.close()
        conn.close()
        logger.info(f"Fetched {len(rows)} instructor DTPs for group={simulation_group_id}, persona={persona_id}")
        return [{
            "dtp_id": str(r[0]),
            "expected_dtp_text": r[1],
            "evaluation_criteria": r[2],
        } for r in rows]
    except Exception as e:
        logger.error(f"Error fetching instructor DTPs: {e}")
        return []


def fetch_instructor_recommendations(simulation_group_id: str, persona_id: str) -> list[dict]:
    """Fetch instructor recommendations assigned to this group/persona from simulation_group_recommendations JOIN recommendations_bank."""
    try:
        conn = _get_db_connection()
        cursor = conn.cursor()
        cursor.execute("""
            SELECT rb.recommendation_id, rb.recommendation_text, rb.rationale, rb.evaluation_criteria
            FROM "simulation_group_recommendations" sgr
            JOIN "recommendations_bank" rb ON sgr.recommendation_id = rb.recommendation_id
            JOIN "simulation_groups" sg ON sg.simulation_group_id = sgr.simulation_group_id
            WHERE sgr.simulation_group_id = %s
              AND (sgr.persona_id = %s OR sgr.persona_id IS NULL)
              AND rb.is_active = TRUE
              AND rb.organization_id = sg.organization_id
            ORDER BY sgr.sort_order, rb.title
        """, (simulation_group_id, persona_id))
        rows = cursor.fetchall()
        cursor.close()
        conn.close()
        logger.info(f"Fetched {len(rows)} instructor recommendations for group={simulation_group_id}, persona={persona_id}")
        return [{
            "recommendation_id": str(r[0]),
            "recommendation_text": r[1],
            "rationale": r[2],
            "evaluation_criteria": r[3],
        } for r in rows]
    except Exception as e:
        logger.error(f"Error fetching instructor recommendations: {e}")
        return []


def cache_instructor_dtp_embeddings(
    simulation_group_id: str,
    persona_id: str,
    embeddings_model,
    table_name: str,
) -> list[dict]:
    """
    Fetch instructor DTPs from PostgreSQL, batch-embed all expected_dtp_text
    values (one Cohere v4 call), and store in DynamoDB.
    Returns the list of DTPs with embeddings.
    """
    from datetime import datetime, timezone
    from decimal import Decimal

    dtps = fetch_instructor_dtps(simulation_group_id, persona_id)

    cache_key = f"DTPCACHE_ORG2#{simulation_group_id}#{persona_id}"

    if not dtps:
        logger.info(f"No instructor DTPs for group={simulation_group_id}, persona={persona_id}. Caching empty list.")
        try:
            dynamodb = boto3.resource("dynamodb")
            table = dynamodb.Table(table_name)
            table.put_item(Item={
                "SessionId": cache_key,
                "items": [],
                "cached_at": datetime.now(timezone.utc).isoformat(),
                "expireAt": int(time.time()) + (7 * 24 * 60 * 60),
            })
        except Exception as e:
            logger.error(f"Failed to cache empty DTP list in DynamoDB: {e}")
        return []

    # Batch-embed all DTP texts in one API call
    dtp_texts = [d["expected_dtp_text"] for d in dtps]
    try:
        embeddings = embeddings_model.embed_documents(dtp_texts)
    except Exception as e:
        logger.error(f"Failed to batch-embed instructor DTPs: {e}")
        return []

    cached_dtps = []
    for dtp, embedding in zip(dtps, embeddings):
        cached_dtps.append({
            "dtp_id": dtp["dtp_id"],
            "expected_dtp_text": dtp["expected_dtp_text"],
            "evaluation_criteria": dtp["evaluation_criteria"],
            "embedding": embedding,
        })

    # Store in DynamoDB
    try:
        dynamodb = boto3.resource("dynamodb")
        table = dynamodb.Table(table_name)

        serializable_items = []
        for item in cached_dtps:
            serializable_items.append({
                "dtp_id": item["dtp_id"],
                "expected_dtp_text": item["expected_dtp_text"],
                "evaluation_criteria": item["evaluation_criteria"],
                "embedding": Binary(struct.pack(f'{len(item["embedding"])}d', *item["embedding"])),
            })

        table.put_item(Item={
            "SessionId": cache_key,
            "items": serializable_items,
            "cached_at": datetime.now(timezone.utc).isoformat(),
            "expireAt": int(time.time()) + (7 * 24 * 60 * 60),
        })
        logger.info(f"✅ Cached {len(cached_dtps)} instructor DTP embeddings for group={simulation_group_id}, persona={persona_id}")
    except Exception as e:
        logger.error(f"Failed to cache instructor DTP embeddings in DynamoDB: {e}")

    return cached_dtps


def cache_instructor_rec_embeddings(
    simulation_group_id: str,
    persona_id: str,
    embeddings_model,
    table_name: str,
) -> list[dict]:
    """
    Fetch instructor recommendations from PostgreSQL, batch-embed all
    recommendation_text values (one Cohere v4 call), and store in DynamoDB.
    Returns the list of recommendations with embeddings.
    """
    from datetime import datetime, timezone
    from decimal import Decimal

    recs = fetch_instructor_recommendations(simulation_group_id, persona_id)

    cache_key = f"RECCACHE_ORG2#{simulation_group_id}#{persona_id}"

    if not recs:
        logger.info(f"No instructor recommendations for group={simulation_group_id}, persona={persona_id}. Caching empty list.")
        try:
            dynamodb = boto3.resource("dynamodb")
            table = dynamodb.Table(table_name)
            table.put_item(Item={
                "SessionId": cache_key,
                "items": [],
                "cached_at": datetime.now(timezone.utc).isoformat(),
                "expireAt": int(time.time()) + (7 * 24 * 60 * 60),
            })
        except Exception as e:
            logger.error(f"Failed to cache empty recommendation list in DynamoDB: {e}")
        return []

    # Batch-embed all recommendation texts in one API call
    rec_texts = [r["recommendation_text"] for r in recs]
    try:
        embeddings = embeddings_model.embed_documents(rec_texts)
    except Exception as e:
        logger.error(f"Failed to batch-embed instructor recommendations: {e}")
        return []

    cached_recs = []
    for rec, embedding in zip(recs, embeddings):
        cached_recs.append({
            "recommendation_id": rec["recommendation_id"],
            "recommendation_text": rec["recommendation_text"],
            "rationale": rec["rationale"],
            "evaluation_criteria": rec["evaluation_criteria"],
            "embedding": embedding,
        })

    # Store in DynamoDB
    try:
        dynamodb = boto3.resource("dynamodb")
        table = dynamodb.Table(table_name)

        serializable_items = []
        for item in cached_recs:
            serializable_items.append({
                "recommendation_id": item["recommendation_id"],
                "recommendation_text": item["recommendation_text"],
                "rationale": item["rationale"],
                "evaluation_criteria": item["evaluation_criteria"],
                "embedding": Binary(struct.pack(f'{len(item["embedding"])}d', *item["embedding"])),
            })

        table.put_item(Item={
            "SessionId": cache_key,
            "items": serializable_items,
            "cached_at": datetime.now(timezone.utc).isoformat(),
            "expireAt": int(time.time()) + (7 * 24 * 60 * 60),
        })
        logger.info(f"✅ Cached {len(cached_recs)} instructor recommendation embeddings for group={simulation_group_id}, persona={persona_id}")
    except Exception as e:
        logger.error(f"Failed to cache instructor recommendation embeddings in DynamoDB: {e}")

    return cached_recs


def get_cached_instructor_dtps(
    simulation_group_id: str,
    persona_id: str,
    table_name: str,
) -> list[dict] | None:
    """
    Read cached instructor DTP embeddings from DynamoDB.
    Returns the list of DTP dicts with embeddings, or None on cache miss/failure.
    """
    cache_key = f"DTPCACHE_ORG2#{simulation_group_id}#{persona_id}"

    try:
        dynamodb = boto3.resource("dynamodb")
        table = dynamodb.Table(table_name)
        response = table.get_item(Key={"SessionId": cache_key})

        item = response.get("Item")
        if item is None:
            logger.info(f"DTP cache miss for group={simulation_group_id}, persona={persona_id}")
            return None

        items = item.get("items", [])

        result = []
        for d in items:
            result.append({
                "dtp_id": d["dtp_id"],
                "expected_dtp_text": d["expected_dtp_text"],
                "evaluation_criteria": d.get("evaluation_criteria"),
                "embedding": list(struct.unpack(f'{len(bytes(d["embedding"])) // 8}d', bytes(d["embedding"]))) if d.get("embedding") else [],
            })

        logger.info(f"✅ Retrieved {len(result)} cached instructor DTPs for group={simulation_group_id}, persona={persona_id}")
        return result

    except Exception as e:
        logger.warning(f"Failed to read cached instructor DTPs from DynamoDB: {e}")
        return None


def get_cached_instructor_recs(
    simulation_group_id: str,
    persona_id: str,
    table_name: str,
) -> list[dict] | None:
    """
    Read cached instructor recommendation embeddings from DynamoDB.
    Returns the list of recommendation dicts with embeddings, or None on cache miss/failure.
    """
    cache_key = f"RECCACHE_ORG2#{simulation_group_id}#{persona_id}"

    try:
        dynamodb = boto3.resource("dynamodb")
        table = dynamodb.Table(table_name)
        response = table.get_item(Key={"SessionId": cache_key})

        item = response.get("Item")
        if item is None:
            logger.info(f"Recommendation cache miss for group={simulation_group_id}, persona={persona_id}")
            return None

        items = item.get("items", [])

        result = []
        for r in items:
            result.append({
                "recommendation_id": r["recommendation_id"],
                "recommendation_text": r["recommendation_text"],
                "rationale": r.get("rationale"),
                "evaluation_criteria": r.get("evaluation_criteria"),
                "embedding": list(struct.unpack(f'{len(bytes(r["embedding"])) // 8}d', bytes(r["embedding"]))) if r.get("embedding") else [],
            })

        logger.info(f"✅ Retrieved {len(result)} cached instructor recommendations for group={simulation_group_id}, persona={persona_id}")
        return result

    except Exception as e:
        logger.warning(f"Failed to read cached instructor recommendations from DynamoDB: {e}")
        return None


def compute_cosine_similarity(vec_a: list[float], vec_b: list[float]) -> float:
    """Compute cosine similarity between two embedding vectors.

    Returns a float in [-1.0, 1.0]. Returns 0.0 if either vector is a
    zero-vector (all elements are 0) to avoid division by zero.
    """
    dot = sum(a * b for a, b in zip(vec_a, vec_b))
    norm_a = math.sqrt(sum(a * a for a in vec_a))
    norm_b = math.sqrt(sum(b * b for b in vec_b))
    if norm_a == 0.0 or norm_b == 0.0:
        return 0.0
    return dot / (norm_a * norm_b)


def decompose_message_intents(message_content: str, matching_llm) -> list[str]:
    """Use the matching model to decompose a student
    message into individual clinical intents/questions.

    If the message is short or contains a single intent, returns it as-is
    in a single-element list. This avoids unnecessary LLM calls for simple
    messages while properly handling multi-part messages.

    Returns a list of intent strings. On failure, returns the original
    message as a single-element list (graceful degradation).
    """
    # Skip decomposition for very short messages — single intent is almost certain
    if len(message_content.split()) <= 12:
        return [message_content]

    try:
        from langchain_core.messages import HumanMessage

        prompt = f"""Analyze this student message from a clinical simulation and decompose it into separate clinical intents or questions. Each intent should be a self-contained statement or question that addresses a single clinical topic.

Rules:
- If the message contains only ONE intent, return it as-is in the array.
- Strip filler words and conversational padding — keep only the clinical substance.
- Each intent should be a concise, complete statement (not a fragment).
- Maximum 5 intents per message.
- Return ONLY a JSON array of strings, no other text.

Student message: "{message_content}"

JSON array:"""

        resp = matching_llm.invoke([HumanMessage(content=prompt)])
        text = resp.content if hasattr(resp, 'content') else str(resp)
        text = text.strip()

        # Parse the JSON array from the response
        # Handle cases where model wraps in markdown code block
        if text.startswith("```"):
            text = text.split("```")[1]
            if text.startswith("json"):
                text = text[4:]
            text = text.strip()

        intents = json.loads(text)

        if not isinstance(intents, list) or len(intents) == 0:
            logger.warning(f"Intent decomposition returned invalid format, using original message")
            return [message_content]

        # Ensure we have strings and cap at 5
        intents = [str(i).strip() for i in intents[:5] if str(i).strip()]

        if not intents:
            return [message_content]

        logger.info("🧩 Decomposed message into %d intents", len(intents))
        return intents

    except Exception as e:
        logger.warning("Intent decomposition failed, using original message (%s)", type(e).__name__)
        return [message_content]


def match_message_to_questions(
    message_content: str,
    session_id: str,
    message_id: str,
    embeddings_model,
    table_name: str,
    matching_llm,
    key_question_threshold: float = DEFAULT_MATCH_THRESHOLD,
    simulation_group_id: str | None = None,
    persona_id: str | None = None,
) -> list[dict]:
    """
    Decompose a student message into individual intents, embed each intent,
    compare against cached question embeddings, and persist matches.

    Uses heuristic sentence splitting so that multi-part messages (e.g.
    "What medications are you on and do you have any allergies?") correctly
    match against multiple key questions.

    Classification tiers are derived from the configurable key_question_threshold:
        >= key_question_threshold          → "high"
        >= key_question_threshold - 0.10   → "moderate"
        >= key_question_threshold - 0.25   → "low" (logged but NOT counted as "addressed" in debrief)
        < key_question_threshold - 0.25    → discarded

    Writes the matched_question_ids JSONB to the messages table for the given
    message_id and returns the list of match dicts.
    """
    matches: list[dict] = []

    # 1. Retrieve cached questions first — bail early if none exist.
    #    Returns None if cache is missing or stale (v1 embedding space).
    #    In chat mode, the cache is populated on first message. If it's
    #    stale here, matching will skip — acceptable since old sessions
    #    already have partially incorrect scores from the old embedding space.
    cached_questions = get_cached_key_questions(session_id, table_name)
    if cached_questions is None and simulation_group_id and persona_id:
        # A chat that never had the text greeting (voice-first) or whose cache expired: prime it the
        # same way the greeting path does, then match once.
        cached_questions = cache_key_questions(
            session_id=session_id,
            simulation_group_id=simulation_group_id,
            persona_id=persona_id,
            embeddings_model=embeddings_model,
            table_name=table_name,
        )
    if cached_questions is None or len(cached_questions) == 0:
        logger.info(f"No cached questions for session={session_id}, skipping matching")
        return matches

    # 2. Decompose message into individual intents
    intents = decompose_message_intents(message_content, matching_llm)
    logger.info(f"🧩 Matching {len(intents)} intent(s) against {len(cached_questions)} cached questions")

    # 3. Embed all intents in a single batch call for efficiency
    try:
        if hasattr(embeddings_model, "embed_symmetric"):
            intent_embeddings = embeddings_model.embed_symmetric(intents)
        else:
            # Fallback for non-Cohere models (e.g. Titan) — use embed_query per intent
            intent_embeddings = [embeddings_model.embed_query(i) for i in intents]
    except Exception as e:
        logger.error("Failed to embed intents for matching (%s)", type(e).__name__)
        return matches

    # 4. For each intent, compute similarity against all questions.
    #    Track best score per question (a question can only be matched once).
    best_matches: dict[str, dict] = {}  # question_id -> best match info

    # Derive tier boundaries from the configurable threshold
    moderate_threshold = key_question_threshold - _MODERATE_TIER_OFFSET
    low_threshold = key_question_threshold - _LOW_TIER_OFFSET

    for intent_idx, (intent_text, intent_emb) in enumerate(zip(intents, intent_embeddings)):
        for q in cached_questions:
            embedding = q.get("embedding", [])
            if not embedding:
                continue
            score = compute_cosine_similarity(intent_emb, embedding)
            logger.info(
                "🔍 Similarity: intent[%d] vs question=%s → score=%.4f", intent_idx, q.get("question_id"), score
            )

            if score < low_threshold:
                continue

            qid = q["question_id"]
            # Keep the highest score for each question across all intents
            if qid not in best_matches or score > best_matches[qid]["similarity_score"]:
                if score >= key_question_threshold:
                    confidence = "high"
                elif score >= moderate_threshold:
                    confidence = "moderate"
                else:
                    confidence = "low"
                best_matches[qid] = {
                    "question_id": qid,
                    "similarity_score": round(score, 4),
                    "confidence": confidence,
                    "matched_intent": intent_text,
                }

    matches = list(best_matches.values())

    # 5. Write matched_question_ids to the messages table
    if matches:
        try:
            # Strip matched_intent before persisting (internal detail, not needed in DB)
            db_matches = [{k: v for k, v in m.items() if k != "matched_intent"} for m in matches]
            conn = _get_db_connection()
            cursor = conn.cursor()
            cursor.execute(
                'UPDATE "messages" SET matched_question_ids = %s WHERE message_id = %s',
                (json.dumps(db_matches), message_id),
            )
            conn.commit()
            cursor.close()
            conn.close()
            logger.info(
                f"✅ Wrote {len(matches)} matches for message_id={message_id}"
            )
        except Exception as e:
            logger.error("Failed to write matched_question_ids for message_id=%s (%s)", message_id, type(e).__name__)

    return matches


def run_matching_async(
    message_content: str,
    session_id: str,
    message_id: str,
    embeddings_model,
    table_name: str,
    matching_llm,
    key_question_threshold: float = DEFAULT_MATCH_THRESHOLD,
    simulation_group_id: str | None = None,
    persona_id: str | None = None,
) -> None:
    """Run match_message_to_questions in a background daemon thread.

    All exceptions are caught and logged so that matching failures never
    propagate to or delay the LLM response.  Threads are tracked per
    session so that ``flush_matching_threads`` can join them before
    debrief generation.
    """

    def _target():
        try:
            match_message_to_questions(
                message_content=message_content,
                session_id=session_id,
                message_id=message_id,
                embeddings_model=embeddings_model,
                table_name=table_name,
                matching_llm=matching_llm,
                key_question_threshold=key_question_threshold,
                simulation_group_id=simulation_group_id,
                persona_id=persona_id,
            )
        except Exception as e:
            logger.error("Background matching failed for message_id=%s (%s)", message_id, type(e).__name__)

    thread = threading.Thread(target=_target, daemon=True)

    with _matching_threads_lock:
        _matching_threads.setdefault(session_id, []).append(thread)

    thread.start()
    logger.info(
        f"🔄 Started background matching thread for message_id={message_id}"
    )


def flush_matching_threads(session_id: str, timeout: float = 30.0, tracker: DegradedTracker = None) -> None:
    """Wait for all outstanding matching threads for a session to finish.

    Called at the start of debrief generation so that every student
    message has its ``matched_question_ids`` written before we query
    for tagged messages.

    Args:
        session_id: The chat/session id whose threads should be joined.
        timeout: Maximum seconds to wait *per thread*.  Threads that
                 exceed this are logged and abandoned.
        tracker: Optional degradation tracker to record thread timeouts.
    """
    with _matching_threads_lock:
        threads = _matching_threads.pop(session_id, [])

    if not threads:
        logger.info(f"flush_matching_threads: no pending threads for session={session_id}")
        return

    logger.info(f"flush_matching_threads: joining {len(threads)} thread(s) for session={session_id}")
    timed_out_count = 0
    for t in threads:
        t.join(timeout=timeout)
        if t.is_alive():
            timed_out_count += 1
            logger.warning(
                f"flush_matching_threads: thread {t.name} did not finish within {timeout}s"
            )

    if timed_out_count > 0 and tracker:
        tracker.record(
            "flush_matching_threads",
            f"{timed_out_count}_of_{len(threads)}_threads_timed_out",
            "score_may_be_affected",
        )


def fetch_tagged_messages(session_id: str, tracker: DegradedTracker = None) -> list[dict]:
    """
    Fetch student messages with non-NULL matched_question_ids for a session.
    Returns list of {message_id, message_content, sender_type, sent_at, matched_question_ids}.

    Only student messages are included — AI/system messages should never
    appear in debrief question matching or suggested rewrites.
    """
    try:
        conn = _get_db_connection()
        cursor = conn.cursor()
        cursor.execute(
            'SELECT message_id, message_content, sender_type, sent_at, matched_question_ids '
            'FROM "messages" '
            'WHERE chat_id = %s AND matched_question_ids IS NOT NULL AND sender_type = %s '
            'ORDER BY sent_at ASC',
            (session_id, 'student')
        )
        rows = cursor.fetchall()
        cursor.close()
        conn.close()
        return [
            {
                "message_id": str(r[0]),
                "message_content": r[1],
                "sender_type": r[2],
                "sent_at": str(r[3]),
                "matched_question_ids": r[4],
            }
            for r in rows
        ]
    except Exception as e:
        logger.error(f"Error fetching tagged messages for session={session_id}: {e}")
        if tracker:
            tracker.record("fetch_tagged_messages", f"db_error: {type(e).__name__}", "score_may_be_affected")
        return []
