"""Match student submissions and evaluate their rationale."""

import json
import re
from concurrent.futures import ThreadPoolExecutor

from langchain_aws import ChatBedrock

from helpers.clients import _get_db_connection, logger
from helpers.degraded import DegradedTracker
from helpers.matching import compute_cosine_similarity


def fetch_student_submissions(session_id: str, tracker: DegradedTracker = None) -> dict:
    """
    Fetch DTP and recommendation submissions from the chats table.

    Returns:
        {
            'dtp_entries': list[str],
            'rec_entries': list[dict]  — each dict has 'recommendation' and 'rationale' keys
        }

    Returns empty lists if no submissions exist (e.g., interview_practice mode).
    """
    try:
        conn = _get_db_connection()
        cursor = conn.cursor()
        cursor.execute(
            'SELECT dtp_submission, recommendation_submission FROM "chats" WHERE chat_id = %s',
            (session_id,)
        )
        result = cursor.fetchone()
        cursor.close()
        conn.close()

        if not result:
            logger.warning(f"No chat found for session_id={session_id} when fetching submissions")
            return {"dtp_entries": [], "rec_entries": []}

        dtp_raw = result[0]
        rec_raw = result[1]

        # Parse JSONB — psycopg2 auto-deserializes jsonb to Python objects,
        # but handle string case defensively
        if isinstance(dtp_raw, str):
            dtp_entries = json.loads(dtp_raw)
        elif isinstance(dtp_raw, list):
            dtp_entries = dtp_raw
        else:
            dtp_entries = []

        if isinstance(rec_raw, str):
            rec_entries = json.loads(rec_raw)
        elif isinstance(rec_raw, list):
            rec_entries = rec_raw
        else:
            rec_entries = []

        logger.info(f"Fetched submissions for session={session_id}: {len(dtp_entries)} DTPs, {len(rec_entries)} recommendations")
        return {"dtp_entries": dtp_entries, "rec_entries": rec_entries}

    except Exception as e:
        logger.error(f"Error fetching student submissions for session={session_id}: {e}")
        if tracker:
            tracker.record("fetch_student_submissions", f"db_error: {type(e).__name__}", "score_may_be_affected")
        return {"dtp_entries": [], "rec_entries": []}


# =============================================================================
# DTP / RECOMMENDATION SUBMISSION MATCHING
# =============================================================================
# At conclude time, students submit DTPs and recommendations via the
# ConcludeModal. These are compared against instructor-defined expected items
# using embedding cosine similarity (no LLM needed for the match itself).
#
# Scoring philosophy:
#   - Recommendation text determines the match (embedding similarity)
#   - Rationale is NOT used for matching — a wrong recommendation with
#     correct rationale still gets no credit (Phase 2 adds LLM rationale eval
#     for matched pairs only)
#   - "Additional" items (student submissions with no instructor match) are
#     displayed neutrally — they don't affect the score
#   - Score = matched / (matched + missed); additional items excluded
#
# The greedy assignment algorithm ensures one-to-one matching: each student
# submission maps to at most one instructor item and vice versa.
# =============================================================================

# Similarity threshold for considering a student submission as matching an
# instructor-defined item. Cohere Embed v4 scores run lower than expected for
# semantically equivalent but differently-worded clinical text, so 0.55 is the
# sweet spot: same clinical concept with different phrasing reliably scores
# above this, while unrelated items fall below.
SUBMISSION_MATCH_THRESHOLD = 0.55

# Antonym pairs where matching one word from each side means the two texts are
# clinically contradictory regardless of high embedding similarity. Pairs are
# lower-cased; both directions are checked (a→b and b→a).
_CLINICAL_ANTONYM_PAIRS: list[tuple[str, str]] = [
    # Start / stop actions
    ("continue", "discontinue"),
    ("start", "stop"),
    ("initiate", "discontinue"),
    ("initiate", "stop"),
    ("add", "remove"),
    ("add", "discontinue"),
    # Dose direction
    ("increase", "decrease"),
    ("reduce", "increase"),
    ("uptitrate", "downtitrate"),
    ("titrate", "reduce"),
    # Hold / resume
    ("hold", "resume"),
    ("withhold", "resume"),
    ("hold", "administer"),
    ("withhold", "administer"),
    # Adherence
    ("adherent", "non-adherent"),
    ("adherent", "nonadherent"),
    ("adherence", "non-adherence"),
    ("adherence", "nonadherence"),
    ("compliant", "non-compliant"),
    ("compliant", "noncompliant"),
    ("compliance", "non-compliance"),
    ("compliance", "noncompliance"),
    # Effective / ineffective
    ("effective", "ineffective"),
    ("therapeutic", "subtherapeutic"),
    ("therapeutic", "supratherapeutic"),
    # Appropriate / inappropriate
    ("appropriate", "inappropriate"),
    ("indicated", "contraindicated"),
    # Switch / keep
    ("switch", "continue"),
    ("change", "continue"),
    # Controlled / uncontrolled
    ("controlled", "uncontrolled"),
]


def are_clinically_contradictory(text_a: str, text_b: str) -> bool:
    """Return True if text_a and text_b contain opposing clinical actions.

    Checks whether one text contains a word from one side of a known antonym
    pair while the other text contains the paired antonym, indicating that the
    two submissions recommend opposite actions for the same drug/intervention.
    """
    words_a = set(re.findall(r"[a-z]+", text_a.lower()))
    words_b = set(re.findall(r"[a-z]+", text_b.lower()))
    for word1, word2 in _CLINICAL_ANTONYM_PAIRS:
        if (word1 in words_a and word2 in words_b) or (word2 in words_a and word1 in words_b):
            return True
    return False


def batch_embed_texts(texts: list[str], embeddings_model) -> list[list[float]]:
    """
    Batch-embed a list of texts in one Cohere Embed v4 API call.

    Uses embed_documents() (input_type="search_document") to stay in the same
    embedding space as the pre-cached instructor embeddings.

    Args:
        texts: List of strings to embed.
        embeddings_model: CohereBedrockEmbeddings instance.

    Returns:
        List of embedding vectors (one per input text).

    Raises:
        ValueError: If the embedding call returns no results.
    """
    if not texts:
        return []
    return embeddings_model.embed_documents(texts)


def greedy_match_assignment(
    similarity_pairs: list[tuple[int, int, float]],
    num_students: int,
    num_instructors: int,
    threshold: float = SUBMISSION_MATCH_THRESHOLD,
) -> tuple[list[tuple[int, int, float]], set[int], set[int]]:
    """
    Greedy one-to-one assignment based on similarity scores.

    Algorithm:
        1. Sort all (student_idx, instructor_idx, score) pairs descending by score
        2. For each pair, if score >= threshold and neither side is already assigned,
           mark as matched
        3. Return matched pairs, unassigned instructor indices (missed),
           and unassigned student indices (additional)

    Args:
        similarity_pairs: List of (student_idx, instructor_idx, score) tuples.
        num_students: Total number of student submissions.
        num_instructors: Total number of instructor items.
        threshold: Minimum similarity score to consider a match.

    Returns:
        Tuple of (matched_pairs, missed_instructor_indices, additional_student_indices)
    """
    # Sort by score descending — highest confidence matches first
    sorted_pairs = sorted(similarity_pairs, key=lambda x: x[2], reverse=True)

    assigned_students: set[int] = set()
    assigned_instructors: set[int] = set()
    matched_pairs: list[tuple[int, int, float]] = []

    for student_idx, instructor_idx, score in sorted_pairs:
        if score < threshold:
            break  # All remaining pairs are below threshold (sorted desc)
        if student_idx in assigned_students:
            continue
        if instructor_idx in assigned_instructors:
            continue
        matched_pairs.append((student_idx, instructor_idx, score))
        assigned_students.add(student_idx)
        assigned_instructors.add(instructor_idx)

    missed_instructors = set(range(num_instructors)) - assigned_instructors
    additional_students = set(range(num_students)) - assigned_students

    return matched_pairs, missed_instructors, additional_students


def match_submissions(
    student_texts: list[str],
    instructor_items: list[dict],
    embeddings_model,
    threshold: float = SUBMISSION_MATCH_THRESHOLD,
    text_key: str = "expected_dtp_text",
    id_key: str = "dtp_id",
    tracker: DegradedTracker = None,
) -> dict:
    """
    Match student submissions against pre-cached instructor items using
    embedding cosine similarity with greedy one-to-one assignment.

    Flow:
        1. Batch-embed student texts (one Cohere v4 API call)
        2. Use pre-cached instructor embeddings (no API call)
        3. Compute NxM cosine similarity matrix (pure math)
        4. Greedy assignment with threshold
        5. Categorize results into matched/missed/additional

    Args:
        student_texts: List of student-submitted text strings.
        instructor_items: List of dicts, each with pre-cached 'embedding',
                          a text field (keyed by text_key), and an ID field (keyed by id_key).
        embeddings_model: CohereBedrockEmbeddings instance for batch embedding.
        threshold: Minimum cosine similarity to consider a match.
        text_key: Key in instructor_items for the expected text (e.g., 'expected_dtp_text'
                  or 'recommendation_text').
        id_key: Key in instructor_items for the unique ID (e.g., 'dtp_id'
                or 'recommendation_id').

    Returns:
        {
            "matched": [{ "student_text", "instructor_text", "instructor_id", "score" }],
            "missed": [{ "instructor_text", "instructor_id" }],
            "additional": [{ "student_text" }]
        }
    """
    # Handle edge cases
    if not student_texts and not instructor_items:
        return {"matched": [], "missed": [], "additional": []}
    if not student_texts:
        return {
            "matched": [],
            "missed": [{"instructor_text": item[text_key], "instructor_id": item[id_key]} for item in instructor_items],
            "additional": [],
        }
    if not instructor_items:
        return {
            "matched": [],
            "missed": [],
            "additional": [{"student_text": text} for text in student_texts],
        }

    # Step 1: Batch-embed student texts (one API call)
    try:
        student_embeddings = batch_embed_texts(student_texts, embeddings_model)
    except Exception as e:
        logger.error(f"Failed to batch-embed student submissions: {e}")
        if tracker:
            tracker.record("match_submissions", f"embedding_failed: {type(e).__name__}", "score_may_be_affected")
        # Fallback: can't match without embeddings — treat all as additional/missed
        return {
            "matched": [],
            "missed": [{"instructor_text": item[text_key], "instructor_id": item[id_key]} for item in instructor_items],
            "additional": [{"student_text": text} for text in student_texts],
        }

    # Step 2: Extract pre-cached instructor embeddings
    instructor_embeddings = [item["embedding"] for item in instructor_items]

    # Step 3: Compute NxM cosine similarity matrix, excluding pairs where the
    # student and instructor texts contain opposing clinical actions (e.g.
    # "continue naproxen" vs "discontinue naproxen"). Embeddings score these
    # pairs highly because the texts share almost every word, but the clinical
    # meaning is the opposite — so we drop them before assignment.
    similarity_pairs: list[tuple[int, int, float]] = []
    for s_idx, s_emb in enumerate(student_embeddings):
        for i_idx, i_emb in enumerate(instructor_embeddings):
            if are_clinically_contradictory(student_texts[s_idx], instructor_items[i_idx][text_key]):
                continue
            score = compute_cosine_similarity(s_emb, i_emb)
            similarity_pairs.append((s_idx, i_idx, score))

    # Step 4: Greedy assignment
    matched_pairs, missed_indices, additional_indices = greedy_match_assignment(
        similarity_pairs=similarity_pairs,
        num_students=len(student_texts),
        num_instructors=len(instructor_items),
        threshold=threshold,
    )

    # Step 5: Build result dicts
    matched = []
    for s_idx, i_idx, score in matched_pairs:
        matched.append({
            "student_text": student_texts[s_idx],
            "instructor_text": instructor_items[i_idx][text_key],
            "instructor_id": instructor_items[i_idx][id_key],
            "score": round(score, 4),
        })

    missed = []
    for i_idx in sorted(missed_indices):
        missed.append({
            "instructor_text": instructor_items[i_idx][text_key],
            "instructor_id": instructor_items[i_idx][id_key],
        })

    additional = []
    for s_idx in sorted(additional_indices):
        additional.append({
            "student_text": student_texts[s_idx],
        })

    logger.info(
        f"Submission matching complete: {len(matched)} matched, "
        f"{len(missed)} missed, {len(additional)} additional"
    )

    return {"matched": matched, "missed": missed, "additional": additional}


# =============================================================================
# RATIONALE EVALUATION
# =============================================================================


def evaluate_rationale(
    student_recommendation_text: str,
    student_rationale: str,
    instructor_recommendation_text: str,
    instructor_rationale: str,
    evaluation_criteria: str,
    llm: ChatBedrock,
    tracker: DegradedTracker = None,
) -> dict:
    """
    Evaluate a single matched recommendation's rationale quality via LLM.

    Uses the provided ChatBedrock instance to assess whether the student's
    rationale demonstrates correct clinical reasoning for a recommendation
    that has already been matched as correct.

    Args:
        student_recommendation_text: The student's recommendation text.
        student_rationale: The student's stated rationale for the recommendation.
        instructor_recommendation_text: The instructor's expected recommendation text.
        instructor_rationale: The instructor's expected rationale (gold standard).
        evaluation_criteria: Additional assessment context/criteria.
        llm: ChatBedrock instance for LLM invocation.

    Returns:
        {
            "rating": "full_credit" | "partial_credit" | "no_credit",
            "explanation": str  # 1-3 sentence justification
        }

    On any LLM failure or parse error, returns:
        {"rating": "partial_credit", "explanation": "Rationale evaluation was unavailable for this item."}
    """
    from langchain_core.messages import SystemMessage, HumanMessage

    FALLBACK = {"rating": "partial_credit", "explanation": "Rationale evaluation was unavailable for this item."}
    VALID_RATINGS = {"full_credit", "partial_credit", "no_credit"}

    prompt_text = f"""## Matched Recommendation Pair

### Student's Recommendation
"{student_recommendation_text}"

### Student's Rationale
"{student_rationale}"

### Instructor's Expected Recommendation
"{instructor_recommendation_text}"

### Instructor's Expected Rationale
"{instructor_rationale}"

### Evaluation Criteria
{evaluation_criteria}

## Your Task
Evaluate whether the student's rationale demonstrates correct clinical reasoning
for this recommendation. The recommendation itself has already been matched as
correct — you are ONLY evaluating the rationale.

Rating criteria:
- full_credit: The student's rationale correctly identifies the clinical reasoning
  and aligns with the instructor's expected rationale and evaluation criteria.
- partial_credit: The student's rationale is incomplete, vague, or partially
  incorrect but shows some understanding of the clinical reasoning.
- no_credit: The student's rationale is entirely wrong or missing, suggesting
  they arrived at the correct recommendation by chance.

Return a JSON object:
{{
  "rating": "full_credit" | "partial_credit" | "no_credit",
  "explanation": "1-3 sentence justification for the rating."
}}"""

    try:
        messages = [
            HumanMessage(content=prompt_text),
        ]
        resp = llm.invoke(messages)
        raw = resp.content if hasattr(resp, 'content') else str(resp)

        # Extract JSON from response (handle markdown fences, leading text, etc.)
        cleaned = raw.strip()
        cleaned = re.sub(r'^```(?:json)?\s*\n?', '', cleaned)
        cleaned = re.sub(r'\n?\s*```\s*$', '', cleaned)
        cleaned = cleaned.strip()
        if not cleaned.startswith('{'):
            first_brace = cleaned.find('{')
            if first_brace != -1:
                cleaned = cleaned[first_brace:]
        if not cleaned.endswith('}'):
            last_brace = cleaned.rfind('}')
            if last_brace != -1:
                cleaned = cleaned[:last_brace + 1]

        parsed = json.loads(cleaned)

        # Validate the parsed response
        rating = parsed.get("rating", "")
        explanation = parsed.get("explanation", "")

        if rating not in VALID_RATINGS:
            logger.warning(f"Invalid rationale rating '{rating}' from LLM, falling back to partial_credit")
            return FALLBACK

        if not explanation or not isinstance(explanation, str):
            logger.warning("Empty or invalid explanation from LLM, falling back to partial_credit")
            return FALLBACK

        return {"rating": rating, "explanation": explanation}

    except Exception as e:
        logger.error(f"Rationale evaluation failed: {e}")
        if tracker:
            tracker.record("evaluate_rationale", f"llm_error: {type(e).__name__}", "score_may_be_affected")
        return FALLBACK


def evaluate_rationales_parallel(
    matched_recommendations: list[dict],
    student_rec_entries: list[dict],
    instructor_recs: list[dict],
    llm: ChatBedrock,
    max_workers: int = 5,
    tracker: DegradedTracker = None,
) -> list[dict]:
    """
    Evaluate all matched recommendation rationales in parallel.

    Args:
        matched_recommendations: Output from match_submissions()["matched"],
            each with student_text, instructor_text, instructor_id, score.
        student_rec_entries: Original student submission entries with rationale.
            Each entry is: {"recommendation": str, "rationale": str}
        instructor_recs: Cached instructor recs with rationale + evaluation_criteria.
            Each entry has: recommendation_text, rationale, evaluation_criteria, recommendation_id
        llm: ChatBedrock instance.
        max_workers: ThreadPoolExecutor concurrency limit.

    Returns:
        List of matched recommendation dicts augmented with:
            "rationale_rating": "full_credit" | "partial_credit" | "no_credit"
            "rationale_explanation": str
    """
    if not matched_recommendations:
        return []

    def _evaluate_single(rec: dict) -> dict:
        """Evaluate a single matched recommendation and return augmented dict."""
        student_text = rec.get("student_text", "")
        instructor_id = rec.get("instructor_id", "")

        # Look up student rationale by matching recommendation text
        student_rationale = ""
        for entry in student_rec_entries:
            if entry.get("recommendation", "") == student_text:
                student_rationale = entry.get("rationale", "")
                break

        # Look up instructor rationale and evaluation_criteria by recommendation_id
        instructor_rationale = ""
        evaluation_criteria = ""
        instructor_recommendation_text = rec.get("instructor_text", "")
        for inst_rec in instructor_recs:
            if inst_rec.get("recommendation_id", "") == instructor_id:
                instructor_rationale = inst_rec.get("rationale", "")
                evaluation_criteria = inst_rec.get("evaluation_criteria", "")
                break

        # Call evaluate_rationale for this pair
        result = evaluate_rationale(
            student_recommendation_text=student_text,
            student_rationale=student_rationale,
            instructor_recommendation_text=instructor_recommendation_text,
            instructor_rationale=instructor_rationale,
            evaluation_criteria=evaluation_criteria,
            llm=llm,
            tracker=tracker,
        )

        # Augment the matched recommendation dict with evaluation results
        augmented = dict(rec)
        augmented["rationale_rating"] = result["rating"]
        augmented["rationale_explanation"] = result["explanation"]
        return augmented

    # Evaluate all matched recommendations in parallel
    with ThreadPoolExecutor(max_workers=max_workers) as executor:
        results = list(executor.map(_evaluate_single, matched_recommendations))

    return results
