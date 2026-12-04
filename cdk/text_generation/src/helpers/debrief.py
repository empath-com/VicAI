"""Generate, score, validate, and persist debriefs."""

import json
import os
import re
from concurrent.futures import ThreadPoolExecutor

import boto3
import psycopg
from langchain_aws import ChatBedrock

from helpers.clients import _get_db_connection, logger
from helpers.conversation import fetch_chat_transcript
from helpers.degraded import DegradedTracker, safe_result
from helpers.matching import (
    cache_instructor_dtp_embeddings,
    cache_instructor_rec_embeddings,
    fetch_key_questions,
    fetch_org_thresholds,
    fetch_tagged_messages,
    flush_matching_threads,
    get_cached_instructor_dtps,
    get_cached_instructor_recs,
    get_cached_key_questions,
)
from helpers.streaming import publish_to_appsync
from helpers.submissions import evaluate_rationales_parallel, fetch_student_submissions, match_submissions


# =============================================================================
# DEBRIEF GENERATION
# =============================================================================


def fetch_recommendation(session_id: str, tracker: DegradedTracker = None) -> str:
    """Fetch the student's recommendation from the chats table."""
    try:
        conn = _get_db_connection()
        cursor = conn.cursor()
        cursor.execute(
            'SELECT recommendation FROM "chats" WHERE chat_id = %s',
            (session_id,)
        )
        result = cursor.fetchone()
        cursor.close()
        conn.close()
        return result[0] if result and result[0] else ""
    except Exception as e:
        logger.error(f"Error fetching recommendation: {e}")
        if tracker:
            tracker.record("fetch_recommendation", f"db_error: {type(e).__name__}", "data_incomplete")
        return ""


# =============================================================================
# GUIDANCE QUESTION GENERATION
# =============================================================================


def generate_guidance_questions(
    category: str,
    missed_items: list[dict],
    patient_context: str,
    llm: ChatBedrock,
    tracker: DegradedTracker = None,
) -> str:
    """
    Generate reflective guidance questions for a category of missed items.

    The output hints at clinical gaps WITHOUT revealing the exact missed item text.

    Args:
        category: Which section the missed items belong to
            ("key_questions" | "dtps" | "recommendations").
        missed_items: List of instructor-defined items the student missed.
            For key_questions: each has "question_text"
            For dtps: each has "expected_dtp_text" or "text"
            For recommendations: each has "recommendation_text" or "text"
        patient_context: Brief patient scenario context for grounding.
        llm: ChatBedrock instance.

    Returns:
        Markdown-formatted string of 2-4 reflective questions.
        On failure: generic fallback message.
    """
    from langchain_core.messages import HumanMessage

    # Category display names and fallback messages
    CATEGORY_CONFIG = {
        "key_questions": {
            "display_name": "Key Questions",
            "fallback": "Consider what additional clinical areas you might explore in future interviews with this patient.",
            "text_key": "question_text",
        },
        "dtps": {
            "display_name": "Drug Therapy Problems",
            "fallback": "Reflect on whether there are additional drug therapy considerations you may have overlooked for this patient.",
            "text_key": "expected_dtp_text",
        },
        "recommendations": {
            "display_name": "Recommendations",
            "fallback": "Think about whether there are additional clinical actions that could benefit this patient's care plan.",
            "text_key": "recommendation_text",
        },
    }

    config = CATEGORY_CONFIG.get(category)
    if not config:
        logger.warning(f"Unknown guidance category: {category}")
        return ""

    # Handle empty missed_items gracefully
    if not missed_items:
        return ""

    # Extract text from missed items based on category
    missed_texts = []
    for item in missed_items:
        text = item.get(config["text_key"], "") or item.get("instructor_text", "") or item.get("text", "")
        if text:
            missed_texts.append(text)

    if not missed_texts:
        return ""

    # Build bulleted list of missed item texts (for LLM reference only)
    bulleted_items = "\n".join(f"- {text}" for text in missed_texts)

    prompt_text = f"""## Patient Context
{patient_context}

## Category: {config["display_name"]}
The student missed {len(missed_items)} item(s) in this category.

## Missed Item Topics (for your reference only — DO NOT reveal these to the student):
{bulleted_items}

## Your Task
Generate 1 reflective questions for each item that guide the student toward understanding
what they missed. The questions should:
- Reference the patient's clinical scenario
- Hint at the TOPIC AREA without revealing the specific expected answer
- Encourage self-reflection and clinical reasoning
- Be phrased as open-ended questions

CRITICAL: Do NOT include the exact text of any missed item in your response.
The student should discover the answer through reflection, not be given it directly.

Return a JSON object:
{{
  "guidance_questions": [
    "Question 1...",
    "Question 2...",
    ...
  ]
}}"""

    try:
        messages = [HumanMessage(content=prompt_text)]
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

        questions = parsed.get("guidance_questions", [])
        if not questions or not isinstance(questions, list):
            logger.warning("LLM returned empty or invalid guidance_questions list")
            return config["fallback"]

        # Format as markdown bulleted list
        markdown_lines = []
        for q in questions:
            if isinstance(q, str) and q.strip():
                markdown_lines.append(f"- {q.strip()}")

        if not markdown_lines:
            return config["fallback"]

        return "\n".join(markdown_lines)

    except Exception as e:
        logger.error(f"Guidance question generation failed for category={category}: {e}")
        if tracker:
            tracker.record("generate_guidance_questions", f"llm_error: {type(e).__name__}", "data_incomplete")
        return config["fallback"]


# =============================================================================
# SECTION SCORE COMPUTATION
# =============================================================================


def compute_section_scores(
    key_questions: list[dict],
    addressed_question_ids: set[str],
    dtp_comparison: dict | None,
    rec_comparison: dict | None,
    patient_mode: str,
) -> dict:
    """
    Compute per-section scores for the debrief.

    Returns:
        {
            "key_questions": {"matched": int, "total": int, "percentage": float} | None,
            "dtps": {"matched": int, "total": int, "percentage": float} | None,
            "recommendations": {"matched": int, "total": int, "percentage": float} | None,
        }

    Rules:
        - Key Questions: uses existing weighted formula (compute_overall_score)
        - DTPs: matched / (matched + missed), additional excluded
        - Recommendations: matched / (matched + missed), additional excluded
        - interview_practice mode: only key_questions score, others None
        - 0/0 case: section score is None (omitted)
    """
    result = {
        "key_questions": None,
        "dtps": None,
        "recommendations": None,
    }

    # --- Key Questions score ---
    if key_questions:
        matched_count = len(addressed_question_ids)
        total_count = len(key_questions)
        if total_count > 0:
            percentage = compute_overall_score(key_questions, addressed_question_ids)
            result["key_questions"] = {
                "matched": matched_count,
                "total": total_count,
                "percentage": round(percentage),
            }

    # In interview_practice mode, only return key_questions score
    if patient_mode == "interview_practice":
        return result

    # --- DTPs score ---
    if dtp_comparison is not None:
        dtp_matched = len(dtp_comparison.get("matched", []))
        dtp_missed = len(dtp_comparison.get("missed", []))
        dtp_total = dtp_matched + dtp_missed
        if dtp_total > 0:
            percentage = (dtp_matched / dtp_total) * 100.0
            result["dtps"] = {
                "matched": dtp_matched,
                "total": dtp_total,
                "percentage": round(percentage),
            }

    # --- Recommendations score ---
    if rec_comparison is not None:
        rec_matched = len(rec_comparison.get("matched", []))
        rec_missed = len(rec_comparison.get("missed", []))
        rec_total = rec_matched + rec_missed
        if rec_total > 0:
            percentage = (rec_matched / rec_total) * 100.0
            result["recommendations"] = {
                "matched": rec_matched,
                "total": rec_total,
                "percentage": round(percentage),
            }

    return result


def generate_batch_rewrites(
    rewrite_candidates: list[dict],
    llm: ChatBedrock,
    tracker: DegradedTracker = None,
) -> list[dict]:
    """
    Generate all suggested rewrites in a single LLM call (batched).

    Args:
        rewrite_candidates: List of dicts with keys:
            - message_content: str (student's original message)
            - question_id: str
            - question_text: str
            - evaluation_criteria: str
            - similarity_score: float

    Returns:
        List of dicts with keys:
            - original_message: str
            - matched_question_id: str
            - similarity_score: float
            - suggested_rewrite: str
    """
    from langchain_core.messages import HumanMessage

    if not rewrite_candidates:
        return []

    # Build the batched prompt
    messages_section = ""
    for i, candidate in enumerate(rewrite_candidates):
        messages_section += f"""
### Message {i + 1}
- Original: "{candidate['message_content']}"
- Target Question: "{candidate['question_text']}"
- Criteria: "{candidate['evaluation_criteria']}"
"""

    prompt_text = f"""## Your Task
For each student message below, suggest a gentle alternative phrasing that more
directly addresses the matched clinical question. Preserve the student's
conversational style.

## Messages to Rewrite
{messages_section}
Return a JSON object:
{{
  "rewrites": [
    {{"index": 0, "suggested_rewrite": "..."}},
    {{"index": 1, "suggested_rewrite": "..."}},
    ...
  ]
}}"""

    try:
        messages = [HumanMessage(content=prompt_text)]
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
        rewrites_list = parsed.get("rewrites", [])

        # Build result list aligned with original candidates
        results = []
        for item in rewrites_list:
            idx = item.get("index")
            suggested = item.get("suggested_rewrite", "")
            if idx is None or not isinstance(idx, int) or idx < 0 or idx >= len(rewrite_candidates):
                continue
            if not suggested or not isinstance(suggested, str):
                continue
            candidate = rewrite_candidates[idx]
            results.append({
                "original_message": candidate["message_content"],
                "matched_question_id": candidate["question_id"],
                "similarity_score": candidate["similarity_score"],
                "suggested_rewrite": suggested,
            })

        return results

    except Exception as e:
        logger.error(f"Batch rewrite generation failed: {e}")
        if tracker:
            tracker.record("generate_batch_rewrites", f"llm_error: {type(e).__name__}", "data_incomplete")
        return []


def build_questions_from_matched_data(
    tagged_messages: list[dict],
    key_questions: list[dict],
) -> tuple[list[dict], list[dict]]:
    """
    Build questions_addressed and questions_missed deterministically from
    pre-matched embedding data — no LLM involved.

    Only "high" and "moderate" confidence matches count as addressed.
    "low" confidence matches are logged but do NOT count toward the score.

    Returns (questions_addressed, questions_missed) where each entry matches
    the Enhanced Debrief JSON schema.
    """
    # Lookup key questions by question_id
    question_map: dict[str, dict] = {
        q["question_id"]: q for q in key_questions
    }

    # Group tagged messages by matched question_id
    # Only include moderate and high confidence matches as "addressed"
    addressed: dict[str, list[dict]] = {}  # question_id -> list of match info

    for msg in tagged_messages:
        matches = msg.get("matched_question_ids", [])
        # matched_question_ids may be a JSON string (from psycopg) or already a list
        if isinstance(matches, str):
            try:
                matches = json.loads(matches)
            except (json.JSONDecodeError, TypeError):
                matches = []
        for match in matches:
            qid = match.get("question_id", "")
            if not qid:
                continue
            score = match.get("similarity_score", 0.0)
            confidence = match.get("confidence", "low")
            # Only count moderate and high confidence as truly addressed
            if confidence == "low":
                continue
            if qid not in addressed:
                addressed[qid] = []
            addressed[qid].append({
                "message_content": msg.get("message_content", ""),
                "similarity_score": score,
                "confidence_tier": confidence,
            })

    # Build questions_addressed list
    questions_addressed: list[dict] = []
    for qid, matched_messages in addressed.items():
        q = question_map.get(qid, {})
        questions_addressed.append({
            "question_id": qid,
            "question_text": q.get("question_text", qid),
            "matched_messages": matched_messages,
            "quality_assessment": "Matched via automated embedding analysis.",
        })

    # Build questions_missed list
    addressed_ids = set(addressed.keys())
    questions_missed: list[dict] = [
        {
            "question_id": q["question_id"],
            "question_text": q.get("question_text", ""),
            "is_mandatory": q.get("is_mandatory", False),
            "weight": q.get("weight", 1.0),
        }
        for q in key_questions
        if q["question_id"] not in addressed_ids
    ]

    return questions_addressed, questions_missed


def compute_overall_score(
    key_questions: list[dict],
    addressed_question_ids: set[str],
    mandatory_cap: float = 90.0,
) -> float:
    """
    Compute a deterministic overall debrief score from question weights and
    mandatory flags — no LLM involved.

    Score = (sum of weights for addressed questions / sum of all weights) × 100,
    capped at *mandatory_cap* (default 90) if any mandatory question was missed.

    Returns a float in [0.0, 100.0].
    """
    if not key_questions:
        return 0.0

    total_weight = sum(q.get("weight", 1.0) for q in key_questions)
    if total_weight == 0.0:
        return 0.0

    addressed_weight = sum(
        q.get("weight", 1.0)
        for q in key_questions
        if q["question_id"] in addressed_question_ids
    )

    score = (addressed_weight / total_weight) * 100.0

    # Apply mandatory penalty: cap score if any mandatory question is missed
    has_missed_mandatory = any(
        q.get("is_mandatory", False)
        for q in key_questions
        if q["question_id"] not in addressed_question_ids
    )
    if has_missed_mandatory:
        score = min(score, mandatory_cap)

    # Clamp to [0.0, 100.0] and round to whole number
    return round(max(0.0, min(score, 100.0)))


def build_summary_feedback_prompt(
    transcript: list[dict],
    questions_addressed: list[dict],
    questions_missed: list[dict],
    recommendation: str,
) -> str:
    """
    Build a focused prompt that asks the LLM to generate ONLY:
    ``summary``, ``recommendation_feedback``, and ``reasoning_gaps``.

    The transcript and pre-built question lists are included as read-only
    context.  The LLM is explicitly told NOT to re-evaluate question matching
    or compute a score — those are handled deterministically elsewhere.

    Target output: ~500-800 tokens (well within model limits).
    """

    # --- Format transcript ---
    if transcript:
        transcript_lines = [
            f"[{m.get('sender', 'UNKNOWN').upper()}]: {m.get('content', '')}"
            for m in transcript
        ]
        transcript_section = "\n".join(transcript_lines)
    else:
        transcript_section = "(No transcript available)"

    # --- Summarise addressed questions (read-only) ---
    if questions_addressed:
        addr_lines: list[str] = []
        for q in questions_addressed:
            qid = q.get("question_id", "")
            q_text = q.get("question_text", "")
            num_matches = len(q.get("matched_messages", []))
            addr_lines.append(f"- [{qid}] {q_text} ({num_matches} matched message(s))")
        addressed_section = "\n".join(addr_lines)
    else:
        addressed_section = "No questions were addressed."

    # --- Summarise missed questions (read-only) ---
    if questions_missed:
        missed_lines: list[str] = []
        for q in questions_missed:
            mandatory_label = "MANDATORY" if q.get("is_mandatory") else "optional"
            missed_lines.append(
                f"- [{q.get('question_id', '')}] ({mandatory_label}) {q.get('question_text', '')}"
            )
        missed_section = "\n".join(missed_lines)
    else:
        missed_section = "All key questions were addressed."

    # --- Recommendation ---
    recommendation_text = recommendation if recommendation else "(No recommendation submitted)"

    # --- Assemble prompt ---
    prompt = f"""## Chat Transcript (read-only context)
{transcript_section}

## Questions Addressed (pre-computed — do NOT modify)
{addressed_section}

## Questions Missed (pre-computed — do NOT modify)
{missed_section}

## Student's Recommendation
{recommendation_text}

## Your Task
Using the transcript and the pre-computed question lists above as context, produce a JSON object with EXACTLY these three keys:

{{
  "summary": "A concise 2-3 sentence assessment focused exclusively on the student's soft skills during the interview (communication style, pace, empathy, rapport-building). Do not summarize what was discussed or provide feedback on the recommendation submission.",
  "recommendation_feedback": {{
    "strengths": ["strength 1", "strength 2"],
    "areas_for_improvement": ["area 1", "area 2"]
  }},
  "reasoning_gaps": "A bullet-point list of open-ended reflective guiding questions (one per missed topic area) that nudge the student to consider what they could have explored further. Group related missed questions into broader themes where possible."
}}

IMPORTANT CONSTRAINTS:
- Do NOT re-evaluate which questions were addressed or missed — that has already been determined.
- Do NOT compute or include an overall score — that is calculated separately.
- Focus ONLY on generating the summary, recommendation feedback, and reasoning gaps.
- For reasoning_gaps, do NOT write authoritative or critical feedback. Instead, write a bullet-point list of open-ended reflective questions that guide the student to consider what additional clinical information they could have gathered. Frame each question using phrases like "How could...", "What aspects of...", "What broader questions could have...", or "Considering the patient's...". Group related missed questions into thematic guiding questions. The tone should be supportive and encouraging self-reflection, not punitive.
- For summary, write at most 3 sentences focused ONLY on the student's soft skills during the interview portion (e.g. communication style, pacing, empathy, rapport-building, active listening). Do NOT recap what topics were covered, do NOT mention the recommendation submission, and do NOT provide clinical content feedback. This is purely about how the student conducted the conversation, not what they asked.

CRITICAL JSON OUTPUT RULES:
- Your ENTIRE response must be a single valid JSON object. Nothing else.
- Do NOT wrap the JSON in markdown code fences (no ```json or ```).
- Do NOT include any text, explanation, or commentary before or after the JSON.
- The very first character of your response MUST be '{{' and the very last character MUST be '}}'.
- Ensure all strings are properly escaped (double quotes inside strings must be \\", newlines must be \\n).
- Ensure all arrays and objects are properly closed with matching brackets/braces.
- Do NOT use trailing commas in arrays or objects.
"""

    return prompt


def build_rewrite_prompt(
    original_message: str,
    question_text: str,
    evaluation_criteria: str,
) -> str:
    """
    Build a focused prompt that asks the LLM to suggest a gentler alternative
    phrasing for a student message that only partially addressed a question.

    Called only for low-confidence matches (similarity < REWRITE_THRESHOLD).
    The threshold enforcement is NOT in this function — it is applied in
    ``generate_debrief()`` when deciding whether to call this function.

    Target output: ~100-200 tokens (a single JSON object with one key).
    """

    prompt = f"""## Student's Original Message
"{original_message}"

## Matched Question
{question_text}

## Evaluation Criteria
{evaluation_criteria if evaluation_criteria else "(No specific evaluation criteria provided)"}

## Your Task
The student's message above was matched to the question shown, but with only LOW confidence — meaning the student touched on the topic tangentially but did not directly or clearly ask about it.

Suggest a gentle alternative phrasing that the student could have used to more naturally cover this topic in conversation. Preserve the student's conversational style and intent — this is a suggestion, not a correction. The goal is to show one way they might bring up the topic more directly next time.

Example:
- Original: "Have you had any troubles with it?"
- Question: "How often do you take gingko / do you take gingko regularly?"
- Suggestion: "How often do you usually take the gingko? Is it every day or more as-needed?"

Return a JSON object with EXACTLY one key:

{{
  "suggested_rewrite": "A gentle alternative phrasing the student could consider."
}}

RULES:
- The "suggested_rewrite" value MUST be a non-empty string containing the full suggested message.
- Do NOT return an empty string — always provide a concrete suggestion.
- Keep it conversational and natural — something a student would actually say to a patient.
- This is a helpful suggestion, not a strict correction. The student's original message was not wrong.
- If the student's message reasonably addresses the question in a conversational clinical context, the rewrite should only be a minor refinement, not a complete restructuring.

CRITICAL JSON OUTPUT RULES:
- Your ENTIRE response must be a single valid JSON object. Nothing else.
- Do NOT wrap the JSON in markdown code fences (no ```json or ```).
- The very first character of your response MUST be '{{' and the very last character MUST be '}}'.
- Ensure all strings are properly escaped (double quotes inside strings must be \\", newlines must be \\n).
"""

    return prompt


def build_answer_key_prompt(recommendation: str, answer_key_text: str) -> str:
    """
    Build a focused prompt asking the LLM to compare the student's
    recommendation against the provided answer key.

    Generates only the ``answer_key_comparison`` fields:
    ``answer_key_available``, ``correct_elements``, ``missing_elements``,
    ``incorrect_elements``, ``overall_alignment``.

    This function is only called when *answer_key_text* is non-empty.
    The emptiness check is enforced in ``generate_debrief()``, not here.

    Target output: ~200-400 tokens (a single JSON object).
    """

    prompt = f"""## Student's Recommendation
{recommendation}

## Answer Key
{answer_key_text}

## Your Task
Compare the student's recommendation above against the answer key.  Identify which elements the student got correct, which are missing, and which are incorrect.

Return a JSON object with EXACTLY these keys:

{{
  "answer_key_available": true,
  "correct_elements": ["element the student correctly identified or addressed"],
  "missing_elements": ["element from the answer key the student did not mention or address"],
  "incorrect_elements": ["element the student stated incorrectly compared to the answer key"],
  "overall_alignment": "A brief sentence describing how well the student's recommendation aligns with the answer key."
}}

Guidelines:
- "correct_elements": list every distinct point from the answer key that the student's recommendation correctly covers.
- "missing_elements": list every distinct point from the answer key that the student's recommendation does NOT address.
- "incorrect_elements": list every distinct point where the student's recommendation contradicts or misrepresents the answer key.
- "overall_alignment": provide a concise one-to-two sentence qualitative summary (e.g., "Strong alignment", "Partial alignment", "Weak alignment").
- Each list may be empty if there are no items for that category.

CRITICAL JSON OUTPUT RULES:
- Your ENTIRE response must be a single valid JSON object. Nothing else.
- Do NOT wrap the JSON in markdown code fences (no ```json or ```).
- Do NOT include any text, explanation, or commentary before or after the JSON.
- The very first character of your response MUST be '{{' and the very last character MUST be '}}'.
- Ensure all strings are properly escaped (double quotes inside strings must be \\", newlines must be \\n).
"""

    return prompt


def build_enhanced_debrief_prompt(
    tagged_messages: list[dict],
    key_questions: list[dict],
    recommendation: str,
    answer_key_text: str = "",
    transcript: list[dict] | None = None,
) -> str:
    """
    .. deprecated::
        This function is no longer called in the enhanced debrief path
        (when tagged_messages exist).  The multi-prompt pipeline
        (``build_questions_from_matched_data``, ``compute_overall_score``,
        ``build_summary_feedback_prompt``, ``build_rewrite_prompt``,
        ``build_answer_key_prompt``) replaces it.  Kept for potential
        fallback use or future removal.

    Build the debrief LLM prompt using pre-tagged messages AND the full
    transcript.

    The prompt contains:
    - The full chat transcript so the LLM can verify matches and catch
      questions the embedding matcher may have missed
    - Tagged messages grouped by matched question (with similarity scores and
      confidence tiers)
    - A "missed questions" section for key questions with no matching messages
    - The student's recommendation text
    - Instructions for suggested rewrites on moderate-confidence matches only

    The output format guides the LLM to produce the Enhanced Debrief JSON
    schema defined in the design doc.
    """

    # Build a lookup of key questions by question_id
    question_map: dict[str, dict] = {
        q["question_id"]: q for q in key_questions
    }

    # Group tagged messages by matched question_id
    # A single message can match multiple questions, so it may appear in
    # multiple groups.
    addressed: dict[str, list[dict]] = {}  # question_id -> list of message info
    moderate_matches: list[dict] = []  # track low-confidence matches for rewrite instructions

    for msg in tagged_messages:
        matches = msg.get("matched_question_ids", [])
        # matched_question_ids may be a JSON string (from psycopg) or already a list
        if isinstance(matches, str):
            try:
                matches = json.loads(matches)
            except (json.JSONDecodeError, TypeError):
                matches = []
        for match in matches:
            qid = match.get("question_id", "")
            score = match.get("similarity_score", 0.0)
            confidence = match.get("confidence", "low")
            if qid not in addressed:
                addressed[qid] = []
            entry = {
                "message_content": msg.get("message_content", ""),
                "similarity_score": score,
                "confidence_tier": confidence,
            }
            addressed[qid].append(entry)
            if confidence == "low":
                moderate_matches.append({
                    "original_message": msg.get("message_content", ""),
                    "matched_question_id": qid,
                    "similarity_score": score,
                })

    # --- Addressed questions section ---
    addressed_lines: list[str] = []
    for qid, messages in addressed.items():
        q = question_map.get(qid, {})
        q_text = q.get("question_text", qid)
        criteria = q.get("evaluation_criteria", "")
        addressed_lines.append(f"### Question [{qid}]: {q_text}")
        if criteria:
            addressed_lines.append(f"   Evaluation criteria: {criteria}")
        for m in messages:
            tier_label = m["confidence_tier"].upper()
            addressed_lines.append(
                f"   - [{tier_label} match, score={m['similarity_score']:.2f}] "
                f"\"{m['message_content']}\""
            )
        addressed_lines.append("")

    addressed_section = "\n".join(addressed_lines) if addressed_lines else "No questions were addressed by the student."

    # --- Missed questions section ---
    addressed_ids = set(addressed.keys())
    missed_questions = [q for q in key_questions if q["question_id"] not in addressed_ids]

    missed_lines: list[str] = []
    for q in missed_questions:
        mandatory_label = "MANDATORY" if q.get("is_mandatory") else "optional"
        missed_lines.append(
            f"- [{q['question_id']}] ({mandatory_label}, weight={q.get('weight', 1.0)}): {q['question_text']}"
        )

    missed_section = "\n".join(missed_lines) if missed_lines else "All key questions were addressed."

    # --- Moderate matches for rewrite instructions ---
    rewrite_lines: list[str] = []
    for mm in moderate_matches:
        q = question_map.get(mm["matched_question_id"], {})
        rewrite_lines.append(
            f"- Original message: \"{mm['original_message']}\"\n"
            f"  Matched question [{mm['matched_question_id']}]: {q.get('question_text', '')}\n"
            f"  Similarity score: {mm['similarity_score']:.2f}"
        )

    rewrite_section = "\n".join(rewrite_lines) if rewrite_lines else "No low-confidence matches found — no rewrites needed."

    # --- Recommendation ---
    recommendation_text = recommendation if recommendation else "(No recommendation submitted)"

    # --- Full transcript section ---
    transcript_section = ""
    if transcript:
        transcript_lines = [
            f"[{m['sender'].upper()}]: {m['content']}" for m in transcript
        ]
        transcript_section = "\n".join(transcript_lines)

    # --- Assemble the full prompt ---
    prompt = f"""## Full Chat Transcript
Review the complete conversation below. The automated matching system may have missed some questions — use this transcript to verify and catch any key questions the student asked that were not detected by the matcher.
{transcript_section if transcript_section else "(No transcript available)"}

## Automated Matching Results — Questions Addressed by the Student
The following matches were detected automatically. Use these as a starting point, but cross-check against the full transcript above. If the student asked a question listed as "missed" below, move it to questions_addressed in your output.
{addressed_section}

## Potentially Missed Questions
The following key questions were NOT detected by the automated matcher. IMPORTANT: Review the full transcript above carefully — if the student DID ask about any of these topics (even with different wording), include them in questions_addressed instead of questions_missed.
{missed_section}

## Student's Recommendation
{recommendation_text}

## Low-Confidence Matches Requiring Suggested Rewrites
For ONLY the following low-confidence matches (score 0.45-0.59), generate a suggested rewrite that would better address the matched question. Do NOT generate rewrites for high-confidence or moderate-confidence matches.
{rewrite_section}

## Instructions
Evaluate the student's performance and produce a JSON response with these exact keys:

{{
  "summary": "A concise 2-3 sentence assessment focused exclusively on the student's soft skills during the interview (communication style, pace, empathy, rapport-building). Do not summarize what was discussed or provide feedback on the recommendation submission.",
  "questions_addressed": [
    {{
      "question_id": "uuid",
      "question_text": "The question text",
      "matched_messages": [
        {{
          "message_content": "The student's message",
          "similarity_score": 0.87,
          "confidence_tier": "high"
        }}
      ],
      "quality_assessment": "Assessment of how well the student addressed this question."
    }}
  ],
  "questions_missed": [
    {{
      "question_id": "uuid",
      "question_text": "The question text",
      "is_mandatory": true,
      "weight": 1.5
    }}
  ],
  "recommendation_feedback": {{
    "strengths": ["list of strengths"],
    "areas_for_improvement": ["list of areas for improvement"]
  }},
  "reasoning_gaps": "A bullet-point list of open-ended reflective guiding questions (one per missed topic area) that nudge the student to consider what they could have explored further. Group related missed questions into broader themes where possible.",
  "overall_score": 72.5,
  "suggested_rewrites": [
    {{
      "original_message": "The student's original message",
      "matched_question_id": "uuid",
      "similarity_score": 0.68,
      "suggested_rewrite": "An improved version of the student's message"
    }}
  ]
}}

CRITICAL JSON OUTPUT RULES:
- Your ENTIRE response must be a single valid JSON object. Nothing else.
- Do NOT wrap the JSON in markdown code fences (no ```json or ```).
- Do NOT include any text, explanation, or commentary before or after the JSON.
- The very first character of your response MUST be '{{' and the very last character MUST be '}}'.
- Ensure all strings are properly escaped (double quotes inside strings must be \\", newlines must be \\n).
- Ensure all arrays and objects are properly closed with matching brackets/braces.
- Do NOT use trailing commas in arrays or objects.
- Do NOT truncate the output. You MUST complete the entire JSON object with all closing braces and brackets.
- Double-check that every opened {{ has a matching }} and every opened [ has a matching ] before finishing.
- The overall_score MUST be a number (float), not a string.
- All list fields (questions_addressed, questions_missed, strengths, areas_for_improvement, suggested_rewrites) MUST be arrays, even if empty (use []).

EVALUATION RULES:
- Use the question_id values provided above.
- CROSS-CHECK the full transcript against the missed questions list. If the student asked about a topic in the transcript that matches a "missed" question (even with different phrasing), it MUST appear in questions_addressed, NOT questions_missed. The automated matcher can miss conversational phrasings.
- For questions_addressed, include both the automated matches AND any additional matches you find in the transcript.
- For questions_missed, only include questions that the student genuinely did NOT ask about anywhere in the transcript.
- Generate suggested_rewrites ONLY for low-confidence matches listed above. Do NOT generate rewrites for high-confidence or moderate-confidence matches.
- The overall_score should reflect question coverage weighted by importance, plus quality of the recommendation.
- For reasoning_gaps, do NOT write authoritative or critical feedback that tells the student what they did wrong. Instead, write a bullet-point list of open-ended reflective questions that guide the student to consider what additional clinical information they could have gathered. Frame each question using phrases like "How could...", "What aspects of...", "What broader questions could have...", "In the context of...", or "Considering the patient's...". Group related missed questions into thematic guiding questions rather than listing every single miss individually. The tone should be supportive and encouraging self-reflection, not punitive.
- For summary, write at most 3 sentences focused ONLY on the student's soft skills during the interview portion (e.g. communication style, pacing, empathy, rapport-building, active listening). Do NOT recap what topics were covered, do NOT mention the recommendation submission, and do NOT provide clinical content feedback. This is purely about how the student conducted the conversation, not what they asked.
"""

    # --- Answer Key section (only when answer key text is provided) ---
    if answer_key_text:
        prompt += f"""
## Answer Key

The following is the instructor's answer key for this simulation case. Compare the student's recommendation against this answer key and populate the answer_key_comparison field accordingly.

{answer_key_text}
"""

    return prompt


def validate_debrief_output(data: dict, answer_key_provided: bool = False) -> dict:
    """Validate and repair an Enhanced Debrief dict from the LLM.

    Checks for all required top-level keys and validates nested structures.
    Missing or malformed fields are filled with sensible defaults and a
    warning is logged for each repair.

    Args:
        data: The parsed LLM JSON output (may be incomplete).
        answer_key_provided: Whether an answer key was included in the prompt.

    Returns:
        A validated/repaired dict guaranteed to contain every required key
        with the correct nested structure.
    """
    repaired = False

    # --- Top-level defaults ---
    top_level_defaults = {
        "summary": "",
        "questions_addressed": [],
        "questions_missed": [],
        "recommendation_feedback": {"strengths": [], "areas_for_improvement": []},
        "reasoning_gaps": "",
        "overall_score": 0.0,
        "suggested_rewrites": [],
    }

    for key, default in top_level_defaults.items():
        if key not in data:
            logger.warning(f"Debrief validation: missing top-level key '{key}', filling with default")
            data[key] = default
            repaired = True

    # --- Validate overall_score type ---
    if not isinstance(data["overall_score"], (int, float)):
        logger.warning(f"Debrief validation: 'overall_score' is not numeric, resetting to 0.0")
        data["overall_score"] = 0.0
        repaired = True
    else:
        # Round to whole number to avoid hyper-detailed scores like 28.15764232
        data["overall_score"] = round(data["overall_score"])

    # --- Validate recommendation_feedback structure ---
    rec = data["recommendation_feedback"]
    if not isinstance(rec, dict):
        logger.warning("Debrief validation: 'recommendation_feedback' is not a dict, resetting")
        data["recommendation_feedback"] = {"strengths": [], "areas_for_improvement": []}
        repaired = True
    else:
        if "strengths" not in rec or not isinstance(rec.get("strengths"), list):
            logger.warning("Debrief validation: 'recommendation_feedback.strengths' missing or invalid")
            rec["strengths"] = rec.get("strengths", []) if isinstance(rec.get("strengths"), list) else []
            repaired = True
        if "areas_for_improvement" not in rec or not isinstance(rec.get("areas_for_improvement"), list):
            logger.warning("Debrief validation: 'recommendation_feedback.areas_for_improvement' missing or invalid")
            rec["areas_for_improvement"] = rec.get("areas_for_improvement", []) if isinstance(rec.get("areas_for_improvement"), list) else []
            repaired = True

    # --- Validate questions_addressed entries ---
    qa_required_keys = {"question_id": "", "question_text": "", "matched_messages": [], "quality_assessment": ""}
    if not isinstance(data["questions_addressed"], list):
        logger.warning("Debrief validation: 'questions_addressed' is not a list, resetting")
        data["questions_addressed"] = []
        repaired = True
    else:
        for i, entry in enumerate(data["questions_addressed"]):
            if not isinstance(entry, dict):
                logger.warning(f"Debrief validation: questions_addressed[{i}] is not a dict, replacing with defaults")
                data["questions_addressed"][i] = dict(qa_required_keys)
                repaired = True
                continue
            for k, default in qa_required_keys.items():
                if k not in entry:
                    logger.warning(f"Debrief validation: questions_addressed[{i}] missing '{k}'")
                    entry[k] = default
                    repaired = True

    # --- Validate questions_missed entries ---
    qm_required_keys = {"question_id": "", "question_text": "", "is_mandatory": False, "weight": 1.0}
    if not isinstance(data["questions_missed"], list):
        logger.warning("Debrief validation: 'questions_missed' is not a list, resetting")
        data["questions_missed"] = []
        repaired = True
    else:
        for i, entry in enumerate(data["questions_missed"]):
            if not isinstance(entry, dict):
                logger.warning(f"Debrief validation: questions_missed[{i}] is not a dict, replacing with defaults")
                data["questions_missed"][i] = dict(qm_required_keys)
                repaired = True
                continue
            for k, default in qm_required_keys.items():
                if k not in entry:
                    logger.warning(f"Debrief validation: questions_missed[{i}] missing '{k}'")
                    entry[k] = default
                    repaired = True

    # --- Validate suggested_rewrites entries ---
    sr_required_keys = {"original_message": "", "matched_question_id": "", "similarity_score": 0.0, "suggested_rewrite": ""}
    if not isinstance(data["suggested_rewrites"], list):
        logger.warning("Debrief validation: 'suggested_rewrites' is not a list, resetting")
        data["suggested_rewrites"] = []
        repaired = True
    else:
        for i, entry in enumerate(data["suggested_rewrites"]):
            if not isinstance(entry, dict):
                logger.warning(f"Debrief validation: suggested_rewrites[{i}] is not a dict, replacing with defaults")
                data["suggested_rewrites"][i] = dict(sr_required_keys)
                repaired = True
                continue
            for k, default in sr_required_keys.items():
                if k not in entry:
                    logger.warning(f"Debrief validation: suggested_rewrites[{i}] missing '{k}'")
                    entry[k] = default
                    repaired = True

    # --- Validate answer_key_comparison ---
    if answer_key_provided:
        akc = data.get("answer_key_comparison")
        if not isinstance(akc, dict):
            logger.warning("Debrief validation: 'answer_key_comparison' missing or not a dict, filling with default")
            akc = {
                "answer_key_available": True,
                "correct_elements": [],
                "missing_elements": [],
                "incorrect_elements": [],
                "overall_alignment": "",
            }
            data["answer_key_comparison"] = akc
            repaired = True
        else:
            if not isinstance(akc.get("answer_key_available"), bool):
                logger.warning("Debrief validation: 'answer_key_comparison.answer_key_available' invalid, setting to True")
                akc["answer_key_available"] = True
                repaired = True
            if not isinstance(akc.get("correct_elements"), list):
                logger.warning("Debrief validation: 'answer_key_comparison.correct_elements' invalid, resetting to []")
                akc["correct_elements"] = []
                repaired = True
            if not isinstance(akc.get("missing_elements"), list):
                logger.warning("Debrief validation: 'answer_key_comparison.missing_elements' invalid, resetting to []")
                akc["missing_elements"] = []
                repaired = True
            if not isinstance(akc.get("incorrect_elements"), list):
                logger.warning("Debrief validation: 'answer_key_comparison.incorrect_elements' invalid, resetting to []")
                akc["incorrect_elements"] = []
                repaired = True
            if not isinstance(akc.get("overall_alignment"), str):
                logger.warning("Debrief validation: 'answer_key_comparison.overall_alignment' invalid, resetting to ''")
                akc["overall_alignment"] = ""
                repaired = True
    else:
        data["answer_key_comparison"] = {"answer_key_available": False}

    if repaired:
        logger.warning("Debrief output was repaired — some fields were missing or malformed")

    return data


def fetch_student_id_for_chat(session_id: str) -> str:
    """Resolve the student's user_id from a chat_id via chats → student_interactions → enrollments."""
    try:
        conn = _get_db_connection()
        cursor = conn.cursor()
        cursor.execute("""
            SELECT e.user_id
            FROM "chats" c
            JOIN "student_interactions" si ON c.student_interaction_id = si.student_interaction_id
            JOIN "enrollments" e ON si.enrollment_id = e.enrollment_id
            WHERE c.chat_id = %s
        """, (session_id,))
        result = cursor.fetchone()
        cursor.close()
        conn.close()
        return str(result[0]) if result else ""
    except Exception as e:
        logger.error(f"Error fetching student_id for chat: {e}")
        return ""


def save_debrief_to_db(
    session_id: str,
    student_id: str,
    persona_id: str,
    simulation_group_id: str,
    generated_text: str,
    missing_key_questions: list,
    reasoning_gaps: str,
    rubric_scores: dict,
    total_questions_assigned: int,
    total_questions_asked: int,
    total_questions_missed: int,
    overall_score: float,
    tracker: DegradedTracker = None,
) -> str:
    """Insert a row into the debriefs table and return the debrief_id."""
    try:
        conn = _get_db_connection()
        cursor = conn.cursor()
        cursor.execute("""
            INSERT INTO "debriefs" (
                chat_id, student_id, persona_id, simulation_group_id,
                generated_text, missing_key_questions, reasoning_gaps, rubric_scores,
                total_questions_assigned, total_questions_asked, total_questions_missed,
                overall_score, created_at
            ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, NOW())
            RETURNING debrief_id
        """, (
            session_id,
            student_id if student_id else None,
            persona_id if persona_id else None,
            simulation_group_id if simulation_group_id else None,
            generated_text,
            json.dumps(missing_key_questions),
            reasoning_gaps,
            json.dumps(rubric_scores),
            total_questions_assigned,
            total_questions_asked,
            total_questions_missed,
            overall_score,
        ))
        debrief_id = cursor.fetchone()[0]
        conn.commit()
        cursor.close()
        conn.close()
        logger.info(f"💾 Debrief saved: debrief_id={debrief_id}")
        return str(debrief_id)
    except Exception as e:
        logger.error(f"Error saving debrief: {e}")
        if tracker:
            tracker.record("save_debrief_to_db", f"db_error: {type(e).__name__}", "persistence_failed")
        return ""


def save_question_interactions(
    debrief_id: str,
    session_id: str,
    student_id: str,
    persona_id: str,
    simulation_group_id: str,
    questions_addressed: list[str],
    questions_missed: list[str],
    all_questions: list[dict],
):
    """Write per-question rows to question_interactions for analytics."""
    try:
        conn = _get_db_connection()
        cursor = conn.cursor()
        addressed_set = set(questions_addressed)

        for q in all_questions:
            qid = q["question_id"]
            was_asked = qid in addressed_set
            cursor.execute("""
                INSERT INTO "question_interactions" (
                    chat_id, question_id, student_id, persona_id,
                    simulation_group_id, was_asked, is_correct, created_at
                ) VALUES (%s, %s, %s, %s, %s, %s, %s, NOW())
            """, (
                session_id,
                qid,
                student_id if student_id else None,
                persona_id if persona_id else None,
                simulation_group_id if simulation_group_id else None,
                was_asked,
                was_asked,  # simplified: asked = correct for now
            ))

        conn.commit()
        cursor.close()
        conn.close()
        logger.info(f"💾 Saved {len(all_questions)} question_interactions")
    except Exception as e:
        logger.error(f"Error saving question_interactions: {e}")


def extract_text_from_file(file_bytes: bytes, file_extension: str) -> str:
    """
    Extract text from file bytes using PyMuPDF.
    Returns extracted text or empty string on failure.
    """
    import tempfile
    import pymupdf

    ext = file_extension.lower().lstrip(".")
    try:
        with tempfile.NamedTemporaryFile(suffix=f".{ext}", delete=False) as tmp:
            tmp.write(file_bytes)
            tmp_path = tmp.name

        try:
            doc = pymupdf.open(tmp_path, filetype=ext)
            text_parts = []
            for page in doc:
                text_parts.append(page.get_text())
            doc.close()
            return "".join(text_parts)
        finally:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass  # Temp file may already be removed
    except Exception as e:
        logger.error(f"Failed to extract text from file (ext={ext}): {e}")
        return ""


SUPPORTED_ANSWER_KEY_EXTENSIONS = {"pdf", "docx", "pptx", "txt", "xlsx", "xps", "mobi", "cbz"}


def retrieve_answer_key_text(simulation_group_id: str, persona_id: str) -> str:
    """
    Retrieve and extract text from all answer key files in S3.
    Returns concatenated text or empty string if none found / on error.
    """
    bucket_name = os.environ.get("EMBEDDING_STORAGE_BUCKET")
    if not bucket_name:
        logger.warning("EMBEDDING_STORAGE_BUCKET environment variable is not set; skipping answer key retrieval")
        return ""

    prefix = f"{simulation_group_id}/{persona_id}/answer_key/"

    try:
        s3_client = boto3.client("s3")
        response = s3_client.list_objects_v2(Bucket=bucket_name, Prefix=prefix)
    except Exception as e:
        logger.error(f"Error listing answer key objects at s3://{bucket_name}/{prefix}: {e}")
        return ""

    contents = response.get("Contents", [])
    if not contents:
        logger.info(f"No answer key files found at s3://{bucket_name}/{prefix}")
        return ""

    all_text = []
    for obj in contents:
        key = obj.get("Key", "")
        # Extract extension from the object key
        ext = key.rsplit(".", 1)[-1].lower() if "." in key else ""
        if ext not in SUPPORTED_ANSWER_KEY_EXTENSIONS:
            logger.warning(f"Skipping answer key file with unsupported extension: s3://{bucket_name}/{key} (ext={ext})")
            continue

        try:
            file_response = s3_client.get_object(Bucket=bucket_name, Key=key)
            file_bytes = file_response["Body"].read()
            text = extract_text_from_file(file_bytes, ext)
            if text:
                all_text.append(text)
            else:
                logger.warning(f"Answer key file returned empty text after extraction: s3://{bucket_name}/{key} (ext={ext}, size={len(file_bytes)} bytes)")
        except Exception as e:
            logger.error(f"Error processing answer key file s3://{bucket_name}/{key}: {e}")
            continue

    return "".join(all_text)


def fetch_debrief_prompt(simulation_group_id: str) -> str:
    """Fetch the debrief prompt for a simulation group from the DB.

    Raises ValueError if no prompt is configured (NULL or empty).
    Raises RuntimeError on DB connection failure.
    No fallback to DEBRIEF_SYSTEM_PROMPT — the system is fully DB-driven.
    """
    # TODO(refactor): Extract DB connection logic into a call to _get_db_connection() to eliminate duplication
    try:
        secrets_client = boto3.client('secretsmanager')
        db_secret_name = os.environ.get('SM_DB_CREDENTIALS')
        rds_endpoint = os.environ.get('RDS_PROXY_ENDPOINT')

        if not db_secret_name or not rds_endpoint:
            raise RuntimeError(
                f"Database credentials not available for fetching debrief prompt "
                f"(SM_DB_CREDENTIALS={db_secret_name}, RDS_PROXY_ENDPOINT={rds_endpoint})"
            )

        secret_response = secrets_client.get_secret_value(SecretId=db_secret_name)
        secret = json.loads(secret_response['SecretString'])

        conn = psycopg.connect(
            host=rds_endpoint,
            port=secret['port'],
            dbname=secret['dbname'],
            user=secret['username'],
            password=secret['password']
        )
        cursor = conn.cursor()
        cursor.execute(
            'SELECT debrief_prompt FROM simulation_groups WHERE simulation_group_id = %s',
            (simulation_group_id,)
        )
        result = cursor.fetchone()
        cursor.close()
        conn.close()

        if result and result[0] and result[0].strip():
            return result[0]

        raise ValueError(
            f"No debrief prompt configured for simulation group {simulation_group_id}. "
            "The debrief_prompt column is NULL or empty."
        )
    except (ValueError, RuntimeError):
        raise
    except Exception as e:
        logger.error(f"Error fetching debrief prompt: {e}")
        raise RuntimeError(
            f"Failed to fetch debrief prompt for group {simulation_group_id}: {e}"
        )


def generate_debrief(
    session_id: str,
    simulation_group_id: str,
    persona_id: str,
    llm: ChatBedrock,
    debrief_prompt: str,
    matching_llm: ChatBedrock | None = None,
    embeddings_model=None,
    ddb_table_name: str = None,
    patient_mode: str = "interview_practice",
    tracker: DegradedTracker | None = None,
) -> dict:
    """
    Orchestrates the full debrief generation flow:
    1. Fetch transcript, recommendation, key questions, student_id
    2. Check for tagged messages — if present, use enhanced prompt; otherwise fall back to full transcript
    3. Build prompt and call LLM
    4. Parse structured JSON response
    5. Match DTP/Rec submissions against instructor items (full_assessment only)
    6. Write to debriefs + question_interactions tables
    7. Optionally publish result via AppSync
    Returns the parsed debrief dict.

    patient_mode controls the debrief scope:
      - "interview_practice": Key question evaluation only (no DTP/Rec matching).
        Used for personas with no DTP/Rec assignments — students just chat and
        receive feedback on their interview technique.
      - "full_assessment": Full evaluation including DTP/Rec embedding-based
        matching. Students submitted structured DTPs + recommendations at
        conclude time, which are compared against instructor-defined expected
        items. The debrief includes matched/missed/additional categorization.
    """
    logger.info(f"📋 DEBRIEF GENERATION STARTED for session={session_id}")

    if patient_mode == "full_assessment" and embeddings_model and ddb_table_name and matching_llm is None:
        raise ValueError("matching_llm is required for full_assessment rationale evaluation")

    # Initialize degradation tracker — accumulates any errors that may affect score accuracy
    tracker = tracker if tracker is not None else DegradedTracker()

    # TODO(refactor): Extract context gathering (transcript, recommendation, key questions, student_id) into a helper function
    # TODO(refactor): Extract _extract_json and _invoke_llm_json into module-level helper functions (duplicated in generate_test_debrief)
    # TODO(refactor): Extract the multi-step debrief pipeline (steps a-f) into a shared helper function (duplicated in generate_test_debrief)

    # Fetch org-level thresholds once for the entire debrief generation.
    # These are used for DTP and recommendation matching below.
    org_thresholds = fetch_org_thresholds(simulation_group_id, tracker=tracker)

    # Wait for any in-flight matching threads so that all
    # matched_question_ids are persisted before we query for them.
    flush_matching_threads(session_id, tracker=tracker)

    # 1. Gather all context
    transcript = fetch_chat_transcript(session_id, tracker=tracker)
    recommendation = fetch_recommendation(session_id, tracker=tracker)
    key_questions = fetch_key_questions(simulation_group_id, persona_id, tracker=tracker)
    student_id = fetch_student_id_for_chat(session_id)

    if not transcript:
        logger.error("No transcript found — cannot generate debrief")
        return {"error": "No chat transcript found"}

    # Retrieve answer key text from S3 (empty string if none found)
    answer_key_text = retrieve_answer_key_text(simulation_group_id, persona_id)

    # 2. Check for tagged messages and decide which prompt path to use
    tagged_messages = fetch_tagged_messages(session_id, tracker=tracker)

    # --- Shared helpers for LLM JSON parsing ---
    from langchain_core.messages import SystemMessage, HumanMessage

    def _extract_json(raw: str) -> dict:
        """Strip markdown fences and extract the JSON object from raw LLM output."""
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
        return json.loads(cleaned)

    def _invoke_llm_json(prompt_text: str, max_retries: int = 2) -> dict:
        """Invoke LLM with a prompt and parse JSON response with retries."""
        last_error = None
        for attempt in range(1, max_retries + 2):
            try:
                messages = [
                    SystemMessage(content=debrief_prompt),
                    HumanMessage(content=prompt_text if attempt == 1 else prompt_text + f"\n\nRETRY: Previous response was not valid JSON. Error: {last_error}. Return ONLY valid JSON."),
                ]
                resp = llm.bind(max_tokens=8192).invoke(messages)
                raw = resp.content if hasattr(resp, 'content') else str(resp)
                return _extract_json(raw)
            except json.JSONDecodeError as e:
                last_error = str(e)
            except Exception as e:
                logger.error(f"LLM call failed: {e}")
                break
        tracker.record("generate_debrief_llm", "structured_output_unavailable")
        return {}

    if tagged_messages:
        logger.info(f"📋 Found {len(tagged_messages)} tagged messages — using multi-step debrief pipeline")

        # Get key questions from DynamoDB cache first, fall back to PostgreSQL
        cached_questions = None
        if ddb_table_name:
            cached_questions = get_cached_key_questions(session_id, ddb_table_name)
        if cached_questions is None:
            logger.info("Cache miss or unavailable — using key questions from PostgreSQL")
            cached_questions = key_questions

        # =====================================================================
        # PHASE 1 (Chunk1) — Immediate, no LLM needed
        # =====================================================================

        # Step a: Build questions deterministically from pre-matched data
        questions_addressed, questions_missed = build_questions_from_matched_data(tagged_messages, cached_questions)

        # Step b: Compute KQ score deterministically
        addressed_ids_set = {q["question_id"] for q in questions_addressed}
        overall_score = compute_overall_score(cached_questions, addressed_ids_set)

        # Compute section scores for chunk1 (KQ only at this point)
        kq_section_score = compute_section_scores(
            key_questions=cached_questions,
            addressed_question_ids=addressed_ids_set,
            dtp_comparison=None,
            rec_comparison=None,
            patient_mode=patient_mode,
        )

        # Publish chunk1 immediately — frontend can render KQ data right away
        chunk1_content = {
            "questions_addressed": questions_addressed,
            "questions_missed_count": len(questions_missed),
            "key_questions_score": kq_section_score.get("key_questions"),
        }
        try:
            publish_to_appsync(session_id, {
                "type": "debrief_chunk1",
                "content": json.dumps(chunk1_content),
            })
            logger.info(f"📋 Published chunk1 for session={session_id}")
        except Exception as e:
            logger.error(f"Failed to publish chunk1 to AppSync: {e}")

        # =====================================================================
        # SHORT-CIRCUIT: Skip Phase 2 when 0 key questions were addressed.
        # No meaningful feedback (rewrites, guidance) can be generated, and
        # the LLM calls would waste time. Save a minimal debrief and return.
        # =====================================================================
        if len(questions_addressed) == 0:
            logger.info(f"📋 0 key questions addressed — skipping Phase 2 for session={session_id}")

            debrief_data = {
                "summary": "The student did not address any key questions during this interaction.",
                "questions_addressed": [],
                "questions_missed": questions_missed,
                "recommendation_feedback": {"strengths": [], "areas_for_improvement": []},
                "reasoning_gaps": "",
                "overall_score": 0.0,
                "suggested_rewrites": [],
                "answer_key_comparison": {"answer_key_available": False},
                "recommendation": recommendation,
                "section_scores": kq_section_score,
                "guidance": {"key_questions": None, "dtps": None, "recommendations": None},
            }

            # Publish empty chunk2 so frontend stops waiting
            chunk2_content = {
                "summary": debrief_data["summary"],
                "suggested_rewrites": [],
                "section_scores": kq_section_score,
                "guidance": debrief_data["guidance"],
                "answer_key_comparison": {"answer_key_available": False},
            }
            try:
                publish_to_appsync(session_id, {
                    "type": "debrief_chunk2",
                    "content": json.dumps(chunk2_content),
                })
                logger.info(f"📋 Published empty chunk2 (0 addressed) for session={session_id}")
            except Exception as e:
                logger.error(f"Failed to publish chunk2 to AppSync: {e}")

            # Persist minimal debrief to DB so get_debrief polling resolves
            total_assigned = len(cached_questions)
            total_asked = 0
            total_missed = len(questions_missed)
            save_debrief_to_db(
                session_id=session_id,
                student_id=student_id,
                persona_id=persona_id,
                simulation_group_id=simulation_group_id,
                generated_text=json.dumps(debrief_data),
                missing_key_questions=questions_missed,
                reasoning_gaps="",
                rubric_scores={},
                total_questions_assigned=total_assigned,
                total_questions_asked=total_asked,
                total_questions_missed=total_missed,
                overall_score=0.0,
                tracker=tracker,
            )

            debrief_data["evaluation_integrity"] = tracker.to_dict()
            logger.info(f"✅ DEBRIEF GENERATION COMPLETE (short-circuit, 0 addressed) for session={session_id}")
            return debrief_data

        # =====================================================================
        # PHASE 2 (Chunk2) — Parallel LLM + matching via ThreadPoolExecutor
        # =====================================================================

        # Prepare rewrite candidates (same logic as before, just collected for batch call)
        REWRITE_UPPER_BOUND = 0.55
        REWRITE_LOWER_BOUND = 0.45
        question_map = {q["question_id"]: q for q in cached_questions}

        rewrite_candidates: list[dict] = []
        for msg in tagged_messages:
            matches_raw = msg.get("matched_question_ids", [])
            if isinstance(matches_raw, str):
                try:
                    matches_raw = json.loads(matches_raw)
                except (json.JSONDecodeError, TypeError):
                    matches_raw = []
            for match in matches_raw:
                confidence = match.get("confidence", "")
                similarity_score = match.get("similarity_score", 0.0)
                if confidence == "moderate" and REWRITE_LOWER_BOUND <= similarity_score < REWRITE_UPPER_BOUND:
                    rewrite_candidates.append({
                        "message_content": msg.get("message_content", ""),
                        "question_id": match.get("question_id", ""),
                        "similarity_score": similarity_score,
                    })

        # Deduplicate: one rewrite per unique student message (highest-scoring match)
        seen_messages: dict[str, dict] = {}
        for candidate in rewrite_candidates:
            msg = candidate["message_content"]
            if msg not in seen_messages or candidate["similarity_score"] > seen_messages[msg]["similarity_score"]:
                seen_messages[msg] = candidate
        rewrite_candidates = list(seen_messages.values())

        # Enrich rewrite candidates with question_text and evaluation_criteria for batch call
        rewrite_candidates_with_question_info = []
        for candidate in rewrite_candidates:
            q = question_map.get(candidate["question_id"], {})
            rewrite_candidates_with_question_info.append({
                "message_content": candidate["message_content"],
                "question_id": candidate["question_id"],
                "similarity_score": candidate["similarity_score"],
                "question_text": q.get("question_text", ""),
                "evaluation_criteria": q.get("evaluation_criteria", ""),
            })

        # Prepare prompts before entering the executor
        summary_prompt = build_summary_feedback_prompt(transcript, questions_addressed, questions_missed, recommendation)
        ak_prompt = build_answer_key_prompt(recommendation, answer_key_text) if answer_key_text else None

        # Fetch submissions before the executor (needed for DTP/Rec matching setup)
        submissions = None
        cached_dtps = None
        cached_recs = None
        if patient_mode == "full_assessment" and embeddings_model and ddb_table_name:
            try:
                submissions = fetch_student_submissions(session_id, tracker=tracker)
                if submissions["dtp_entries"] or submissions["rec_entries"]:
                    cached_dtps = get_cached_instructor_dtps(simulation_group_id, persona_id, ddb_table_name)
                    if cached_dtps is None:
                        cached_dtps = cache_instructor_dtp_embeddings(
                            simulation_group_id, persona_id, embeddings_model, ddb_table_name
                        )
                    # Detect silent DTP embed failure: student submitted DTPs but no instructor items available
                    if submissions["dtp_entries"] and not cached_dtps:
                        tracker.record(
                            "cache_instructor_dtp_embeddings",
                            "returned_empty_despite_student_submissions",
                            "score_may_be_affected",
                        )
                    cached_recs = get_cached_instructor_recs(simulation_group_id, persona_id, ddb_table_name)
                    if cached_recs is None:
                        cached_recs = cache_instructor_rec_embeddings(
                            simulation_group_id, persona_id, embeddings_model, ddb_table_name
                        )
                    # Detect silent Rec embed failure: student submitted recs but no instructor items available
                    if submissions["rec_entries"] and not cached_recs:
                        tracker.record(
                            "cache_instructor_rec_embeddings",
                            "returned_empty_despite_student_submissions",
                            "score_may_be_affected",
                        )
            except Exception as e:
                logger.error(f"Failed to fetch submissions/cached items: {e}")
                tracker.record("fetch_submissions_setup", f"error: {type(e).__name__}", "score_may_be_affected")
                submissions = None

        # --- Parallel execution ---
        with ThreadPoolExecutor(max_workers=8) as executor:
            # Independent tasks — all start immediately
            summary_future = executor.submit(_invoke_llm_json, summary_prompt)
            rewrites_future = executor.submit(generate_batch_rewrites, rewrite_candidates_with_question_info, llm, tracker=tracker)

            # DTP/Rec matching (only for full_assessment with valid submissions)
            dtp_future = None
            rec_future = None
            if submissions and (submissions["dtp_entries"] or submissions["rec_entries"]):
                if submissions["dtp_entries"] and cached_dtps:
                    dtp_future = executor.submit(
                        match_submissions,
                        student_texts=submissions["dtp_entries"],
                        instructor_items=cached_dtps,
                        embeddings_model=embeddings_model,
                        threshold=org_thresholds["dtp_threshold"],
                        text_key="expected_dtp_text",
                        id_key="dtp_id",
                        tracker=tracker,
                    )
                if submissions["rec_entries"] and cached_recs:
                    student_rec_texts = [
                        e["recommendation"] for e in submissions["rec_entries"]
                        if isinstance(e, dict) and e.get("recommendation")
                    ]
                    if student_rec_texts:
                        rec_future = executor.submit(
                            match_submissions,
                            student_texts=student_rec_texts,
                            instructor_items=cached_recs,
                            embeddings_model=embeddings_model,
                            threshold=org_thresholds["recommendation_threshold"],
                            text_key="recommendation_text",
                            id_key="recommendation_id",
                            tracker=tracker,
                        )

            # Answer key comparison
            ak_future = None
            if ak_prompt:
                ak_future = executor.submit(_invoke_llm_json, ak_prompt)

            # Collect independent results
            summary_data = safe_result(summary_future, default={}, task_name="summary", tracker=tracker)
            rewrites_data = safe_result(rewrites_future, default=[], task_name="batch_rewrites", tracker=tracker)
            dtp_comparison = safe_result(dtp_future, default=None, task_name="dtp_matching", tracker=tracker) if dtp_future else None
            rec_comparison = safe_result(rec_future, default=None, task_name="rec_matching", tracker=tracker) if rec_future else None
            answer_key_comparison = safe_result(ak_future, default={"answer_key_available": False}, task_name="answer_key", tracker=tracker) if ak_future else {"answer_key_available": False}

            # Ensure answer_key_available is set when we got a result
            if ak_future and answer_key_comparison and "answer_key_available" not in answer_key_comparison:
                answer_key_comparison["answer_key_available"] = True

            if dtp_comparison:
                logger.info(f"📋 DTP matching: {len(dtp_comparison.get('matched', []))} matched, "
                            f"{len(dtp_comparison.get('missed', []))} missed, {len(dtp_comparison.get('additional', []))} additional")
            if rec_comparison:
                logger.info(f"📋 Recommendation matching: {len(rec_comparison.get('matched', []))} matched, "
                            f"{len(rec_comparison.get('missed', []))} missed, {len(rec_comparison.get('additional', []))} additional")

            # Dependent tasks (need matching results)
            rationale_future = None
            guidance_kq_future = None
            guidance_dtp_future = None
            guidance_rec_future = None

            if rec_comparison and rec_comparison.get("matched") and submissions and cached_recs:
                rationale_future = executor.submit(
                    evaluate_rationales_parallel,
                    rec_comparison["matched"],
                    submissions["rec_entries"],
                    cached_recs,
                    matching_llm,
                    tracker=tracker,
                )

            # Guidance for missed items
            patient_context = f"{transcript[0]['content'][:200] if transcript else ''}"
            if questions_missed:
                guidance_kq_future = executor.submit(
                    generate_guidance_questions, "key_questions", questions_missed, patient_context, llm, tracker=tracker
                )
            if dtp_comparison and dtp_comparison.get("missed"):
                guidance_dtp_future = executor.submit(
                    generate_guidance_questions, "dtps", dtp_comparison["missed"], patient_context, llm, tracker=tracker
                )
            if rec_comparison and rec_comparison.get("missed"):
                guidance_rec_future = executor.submit(
                    generate_guidance_questions, "recommendations", rec_comparison["missed"], patient_context, llm, tracker=tracker
                )

            # Collect dependent results
            rationale_results = safe_result(rationale_future, default=None, task_name="rationale_eval", tracker=tracker) if rationale_future else None
            guidance_kq = safe_result(guidance_kq_future, default=None, task_name="guidance_kq", tracker=tracker) if guidance_kq_future else None
            guidance_dtp = safe_result(guidance_dtp_future, default=None, task_name="guidance_dtp", tracker=tracker) if guidance_dtp_future else None
            guidance_rec = safe_result(guidance_rec_future, default=None, task_name="guidance_rec", tracker=tracker) if guidance_rec_future else None

        # --- Post-executor: assemble results ---
        logger.info(f"📋 Summary/feedback LLM call returned keys: {list(summary_data.keys())}")
        logger.info(f"📋 Generated {len(rewrites_data)} suggested rewrites from {len(rewrite_candidates)} candidates (batch)")

        # If rationale results came back, update rec_comparison matched entries
        if rationale_results and rec_comparison and rec_comparison.get("matched"):
            rec_comparison["matched"] = rationale_results

        # Compute final section scores with DTP/Rec data
        section_scores = compute_section_scores(
            key_questions=cached_questions,
            addressed_question_ids=addressed_ids_set,
            dtp_comparison=dtp_comparison,
            rec_comparison=rec_comparison,
            patient_mode=patient_mode,
        )

        # Assemble full debrief dict
        debrief_data = {
            "summary": summary_data.get("summary", ""),
            "questions_addressed": questions_addressed,
            "questions_missed": questions_missed,
            "recommendation_feedback": summary_data.get("recommendation_feedback", {"strengths": [], "areas_for_improvement": []}),
            "reasoning_gaps": summary_data.get("reasoning_gaps", ""),
            "overall_score": overall_score,
            "suggested_rewrites": rewrites_data,
            "answer_key_comparison": answer_key_comparison,
            "recommendation": recommendation,
            "section_scores": section_scores,
            "guidance": {
                "key_questions": guidance_kq,
                "dtps": guidance_dtp,
                "recommendations": guidance_rec,
            },
        }

        # Add DTP/Rec comparison data if available
        if dtp_comparison:
            debrief_data["dtp_comparison"] = dtp_comparison
        if rec_comparison:
            debrief_data["recommendations_comparison"] = rec_comparison

        # Publish chunk2 via AppSync
        chunk2_content = {
            "summary": debrief_data["summary"],
            "suggested_rewrites": rewrites_data,
            "section_scores": section_scores,
            "guidance": debrief_data["guidance"],
            "answer_key_comparison": answer_key_comparison,
        }
        if dtp_comparison:
            chunk2_content["dtp_comparison"] = {
                "matched": dtp_comparison.get("matched", []),
                "missed_count": len(dtp_comparison.get("missed", [])),
                "additional": dtp_comparison.get("additional", []),
                "score": section_scores.get("dtps"),
                "guidance": guidance_dtp,
            }
        if rec_comparison:
            chunk2_content["recommendations_comparison"] = {
                "matched": rec_comparison.get("matched", []),
                "missed_count": len(rec_comparison.get("missed", [])),
                "additional": rec_comparison.get("additional", []),
                "score": section_scores.get("recommendations"),
                "guidance": guidance_rec,
            }
        if guidance_kq:
            chunk2_content["guidance_key_questions"] = guidance_kq

        try:
            publish_to_appsync(session_id, {
                "type": "debrief_chunk2",
                "content": json.dumps(chunk2_content),
            })
            logger.info(f"📋 Published chunk2 for session={session_id}")
        except Exception as e:
            logger.error(f"Failed to publish chunk2 to AppSync: {e}")

    else:
        logger.info("📋 No tagged messages found — falling back to full-transcript debrief")

        # Full-transcript fallback (original behavior)
        transcript_text = "\n".join(
            [f"[{m['sender'].upper()}]: {m['content']}" for m in transcript]
        )

        key_questions_text = "\n".join(
            [f"- [{q['question_id']}] (mandatory={q['is_mandatory']}, weight={q['weight']}): {q['question_text']}"
             for q in key_questions]
        ) if key_questions else "No key questions were assigned for this patient."

        user_prompt = f"""
## Chat Transcript
{transcript_text}

## Student's Recommendation
{recommendation if recommendation else "(No recommendation submitted)"}

## Key Questions
{key_questions_text}

Please evaluate the student's performance and produce the JSON debrief.
"""

        # --- Answer Key section for fallback path (only when answer key text is available) ---
        if answer_key_text:
            user_prompt += f"""
## Answer Key

The following is the instructor's answer key for this simulation case. Compare the student's recommendation against this answer key and populate the answer_key_comparison field accordingly.

{answer_key_text}
"""

        # Call the LLM with retry on invalid JSON (fallback path only)
        def _attempt_llm_call(extra_instruction: str = "") -> str:
            """Invoke the LLM and return raw string output."""
            prompt_content = user_prompt
            if extra_instruction:
                prompt_content = user_prompt + f"\n\n{extra_instruction}"
            messages = [
                SystemMessage(content=debrief_prompt),
                HumanMessage(content=prompt_content),
            ]
            resp = llm.invoke(messages)
            return resp.content if hasattr(resp, 'content') else str(resp)

        MAX_DEBRIEF_RETRIES = 2
        raw_output = ""
        debrief_data = None
        last_parse_error = None

        for attempt in range(1, MAX_DEBRIEF_RETRIES + 2):  # attempts: 1, 2, 3
            try:
                if attempt == 1:
                    raw_output = _attempt_llm_call()
                else:
                    retry_msg = (
                        f"RETRY ATTEMPT {attempt}: Your previous response was not valid JSON. "
                        f"Error: {last_parse_error}. "
                        "You MUST respond with ONLY a valid JSON object. "
                        "The first character must be '{' and the last must be '}'. "
                        "No markdown, no explanation, no preamble. Complete all arrays and objects."
                    )
                    logger.warning(f"📋 Retrying debrief LLM call (attempt {attempt}) due to JSON parse error")
                    raw_output = _attempt_llm_call(extra_instruction=retry_msg)

                logger.info(f"📋 Raw debrief LLM output (attempt {attempt}): {raw_output[:500]}...")
                debrief_data = _extract_json(raw_output)
                logger.info(f"📋 Successfully parsed debrief JSON on attempt {attempt}")
                break
            except json.JSONDecodeError as e:
                last_parse_error = str(e)
                logger.error(f"Failed to parse debrief JSON (attempt {attempt}): {e}\nRaw: {raw_output[:500]}")
            except Exception as e:
                logger.error(f"Debrief LLM call failed (attempt {attempt}): {e}")
                return {"error": "Debrief model call failed"}

        if debrief_data is None:
            logger.error("All debrief LLM attempts failed to produce valid JSON — using fallback")
            tracker.record("generate_debrief_llm", "all_json_parse_retries_exhausted", "score_may_be_affected")
            debrief_data = {
                "summary": raw_output,
                "questions_addressed": [],
                "questions_missed": [],
                "recommendation_feedback": {"strengths": [], "areas_for_improvement": []},
                "reasoning_gaps": "",
                "overall_score": 0.0,
                "suggested_rewrites": [],
            }

    # 4b. Validate and repair the debrief output schema
    debrief_data = validate_debrief_output(debrief_data, answer_key_provided=bool(answer_key_text))

    # Include the student's recommendation in the debrief so the frontend
    # can display it alongside the answer key comparison.
    if "recommendation" not in debrief_data:
        debrief_data["recommendation"] = recommendation

    questions_addressed = debrief_data.get("questions_addressed", [])
    questions_missed = debrief_data.get("questions_missed", [])
    total_assigned = len(key_questions)
    total_asked = len(questions_addressed)
    total_missed = len(questions_missed)

    # Recompute score deterministically when key_questions are available,
    # regardless of which path produced the debrief.  This prevents the LLM
    # from returning 0% when questions were clearly addressed, and ensures
    # the score is always consistent with the question lists.
    if key_questions and questions_addressed:
        # Normalize question IDs for score computation
        _addr_ids_for_score: set[str] = set()
        for item in questions_addressed:
            if isinstance(item, dict):
                qid = item.get("question_id", "")
                if qid:
                    _addr_ids_for_score.add(qid)
        if _addr_ids_for_score:
            overall_score = compute_overall_score(key_questions, _addr_ids_for_score)
            debrief_data["overall_score"] = overall_score
        else:
            overall_score = debrief_data.get("overall_score", 0.0)
    else:
        overall_score = debrief_data.get("overall_score", 0.0)

    # Normalize question IDs for analytics — the enhanced prompt returns
    # dicts with question_id keys while the fallback may return bare strings.
    def _extract_ids(items: list) -> list[str]:
        ids = []
        for item in items:
            if isinstance(item, dict):
                ids.append(item.get("question_id", ""))
            else:
                ids.append(str(item))
        return [i for i in ids if i]

    addressed_ids = _extract_ids(questions_addressed)
    missed_ids = _extract_ids(questions_missed)

    # 4c. DTP & Recommendation matching (full_assessment patients only)
    # For the tagged_messages path, DTP/Rec matching is already done in the
    # parallel executor above. This block only runs for the fallback path.
    # Interview-practice patients skip this entirely — they have no DTP/Rec
    # assignments and don't go through the submission modal. Full-assessment
    # patients submitted structured DTPs + recommendations at conclude time,
    # which are now compared against the instructor's expected items.
    # This block is non-fatal: if matching fails, the debrief still saves
    # without comparison data and the frontend gracefully shows chunk2 as null.
    if not tagged_messages and patient_mode == "full_assessment" and embeddings_model and ddb_table_name:
        try:
            # Fetch student submissions from the chats table
            submissions = fetch_student_submissions(session_id, tracker=tracker)

            if submissions["dtp_entries"] or submissions["rec_entries"]:
                # Get pre-cached instructor DTP embeddings (lazy-cache on first use)
                cached_dtps = get_cached_instructor_dtps(simulation_group_id, persona_id, ddb_table_name)
                if cached_dtps is None:
                    cached_dtps = cache_instructor_dtp_embeddings(
                        simulation_group_id, persona_id, embeddings_model, ddb_table_name
                    )

                # Detect silent DTP embed failure: student submitted DTPs but no instructor items available
                if submissions["dtp_entries"] and not cached_dtps:
                    tracker.record(
                        "cache_instructor_dtp_embeddings",
                        "returned_empty_despite_student_submissions",
                        "score_may_be_affected",
                    )

                # Get pre-cached instructor Recommendation embeddings (lazy-cache on first use)
                cached_recs = get_cached_instructor_recs(simulation_group_id, persona_id, ddb_table_name)
                if cached_recs is None:
                    cached_recs = cache_instructor_rec_embeddings(
                        simulation_group_id, persona_id, embeddings_model, ddb_table_name
                    )

                # Detect silent Rec embed failure: student submitted recs but no instructor items available
                if submissions["rec_entries"] and not cached_recs:
                    tracker.record(
                        "cache_instructor_rec_embeddings",
                        "returned_empty_despite_student_submissions",
                        "score_may_be_affected",
                    )

                # Match DTPs
                if submissions["dtp_entries"] and cached_dtps:
                    dtp_comparison = match_submissions(
                        student_texts=submissions["dtp_entries"],
                        instructor_items=cached_dtps,
                        embeddings_model=embeddings_model,
                        threshold=org_thresholds["dtp_threshold"],
                        text_key="expected_dtp_text",
                        id_key="dtp_id",
                        tracker=tracker,
                    )
                    debrief_data["dtp_comparison"] = dtp_comparison
                    logger.info(f"📋 DTP matching: {len(dtp_comparison['matched'])} matched, "
                                f"{len(dtp_comparison['missed'])} missed, {len(dtp_comparison['additional'])} additional")

                # Match Recommendations (on recommendation text only, rationale ignored for matching)
                if submissions["rec_entries"] and cached_recs:
                    student_rec_texts = [
                        e["recommendation"] for e in submissions["rec_entries"]
                        if isinstance(e, dict) and e.get("recommendation")
                    ]
                    if student_rec_texts:
                        rec_comparison = match_submissions(
                            student_texts=student_rec_texts,
                            instructor_items=cached_recs,
                            embeddings_model=embeddings_model,
                            threshold=org_thresholds["recommendation_threshold"],
                            text_key="recommendation_text",
                            id_key="recommendation_id",
                            tracker=tracker,
                        )
                        debrief_data["recommendations_comparison"] = rec_comparison
                        logger.info(f"📋 Recommendation matching: {len(rec_comparison['matched'])} matched, "
                                    f"{len(rec_comparison['missed'])} missed, {len(rec_comparison['additional'])} additional")
            else:
                logger.info(f"📋 No DTP/Rec submissions found for session={session_id}, skipping matching")
        except Exception as e:
            logger.error(f"DTP/Rec matching failed for session={session_id}: {e}")
            tracker.record("dtp_rec_matching_fallback", f"error: {type(e).__name__}", "score_may_be_affected")

    # 5. Write to debriefs table
    # TODO(refactor): Extract debrief persistence (save_debrief_to_db + save_question_interactions) into a helper function
    debrief_id = save_debrief_to_db(
        session_id=session_id,
        student_id=student_id,
        persona_id=persona_id,
        simulation_group_id=simulation_group_id,
        generated_text=json.dumps(debrief_data),
        missing_key_questions=questions_missed,
        reasoning_gaps=debrief_data.get("reasoning_gaps", ""),
        rubric_scores=debrief_data.get("recommendation_feedback", {}),
        total_questions_assigned=total_assigned,
        total_questions_asked=total_asked,
        total_questions_missed=total_missed,
        overall_score=overall_score,
        tracker=tracker,
    )

    # 6. Write per-question analytics
    if key_questions and student_id:
        save_question_interactions(
            debrief_id=debrief_id,
            session_id=session_id,
            student_id=student_id,
            persona_id=persona_id,
            simulation_group_id=simulation_group_id,
            questions_addressed=addressed_ids,
            questions_missed=missed_ids,
            all_questions=key_questions,
        )

    # 7. Publish debrief via AppSync so frontend can receive it
    # TODO(refactor): Extract debrief AppSync publishing into a helper function
    try:
        publish_to_appsync(session_id, {
            "type": "debrief",
            "content": json.dumps(debrief_data),
        })
    except Exception as e:
        logger.error(f"Failed to publish debrief to AppSync: {e}")

    # 8. Attach evaluation integrity metadata to the response
    debrief_data["evaluation_integrity"] = tracker.to_dict()

    logger.info(f"✅ DEBRIEF GENERATION COMPLETE for session={session_id}, score={overall_score}, degraded={tracker.is_degraded}")
    return debrief_data


def generate_test_debrief(
    session_id: str,
    simulation_group_id: str,
    persona_id: str,
    llm: ChatBedrock,
    debrief_prompt: str,
    embeddings_model=None,
    ddb_table_name: str = None,
    tracker: DegradedTracker | None = None,
) -> dict:
    """
    Generates a debrief with the supplied prompt without saving results or publishing.

    This is used by the Prompt Playground so admins can test prompt variations
    against real session data without persisting results.
    """
    logger.info(f"📋 TEST DEBRIEF GENERATION STARTED for session={session_id}")
    tracker = tracker if tracker is not None else DegradedTracker()

    # TODO(refactor): Extract context gathering (transcript, recommendation, key questions) into a shared helper function with generate_debrief()
    # TODO(refactor): Extract _extract_json and _invoke_llm_json into module-level helper functions (duplicated from generate_debrief)
    # TODO(refactor): Extract the multi-step debrief pipeline (steps a-f) into a shared helper function with generate_debrief()

    # Wait for any in-flight matching threads so that all
    # matched_question_ids are persisted before we query for them.
    flush_matching_threads(session_id, tracker=tracker)

    # 1. Gather all context (same as generate_debrief)
    transcript = fetch_chat_transcript(session_id, tracker=tracker)
    recommendation = fetch_recommendation(session_id, tracker=tracker)
    key_questions = fetch_key_questions(simulation_group_id, persona_id, tracker=tracker)

    if not transcript:
        logger.error("No transcript found — cannot generate test debrief")
        return {"error": "No chat transcript found"}

    # Retrieve answer key text from S3 (empty string if none found)
    answer_key_text = retrieve_answer_key_text(simulation_group_id, persona_id)

    # NOTE: debrief_prompt is passed as a parameter — not fetched from DB

    # 2. Check for tagged messages and decide which prompt path to use
    tagged_messages = fetch_tagged_messages(session_id, tracker=tracker)

    # --- Shared helpers for LLM JSON parsing ---
    from langchain_core.messages import SystemMessage, HumanMessage

    def _extract_json(raw: str) -> dict:
        """Strip markdown fences and extract the JSON object from raw LLM output."""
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
        return json.loads(cleaned)

    def _invoke_llm_json(prompt_text: str, max_retries: int = 2) -> dict:
        """Invoke LLM with a prompt and parse JSON response with retries."""
        last_error = None
        for attempt in range(1, max_retries + 2):
            try:
                messages = [
                    SystemMessage(content=debrief_prompt),
                    HumanMessage(content=prompt_text if attempt == 1 else prompt_text + f"\n\nRETRY: Previous response was not valid JSON. Error: {last_error}. Return ONLY valid JSON."),
                ]
                resp = llm.bind(max_tokens=8192).invoke(messages)
                raw = resp.content if hasattr(resp, 'content') else str(resp)
                return _extract_json(raw)
            except json.JSONDecodeError as e:
                last_error = str(e)
            except Exception as e:
                logger.error(f"LLM call failed: {e}")
                break
        tracker.record("generate_debrief_llm", "structured_output_unavailable")
        return {}

    if tagged_messages:
        logger.info(f"📋 Found {len(tagged_messages)} tagged messages — using multi-step debrief pipeline")

        # Get key questions from DynamoDB cache first, fall back to PostgreSQL
        cached_questions = None
        if ddb_table_name:
            cached_questions = get_cached_key_questions(session_id, ddb_table_name)
        if cached_questions is None:
            logger.info("Cache miss or unavailable — using key questions from PostgreSQL")
            cached_questions = key_questions

        # Step a: Build questions deterministically from pre-matched data
        questions_addressed, questions_missed = build_questions_from_matched_data(tagged_messages, cached_questions)

        # Step b: Compute overall score deterministically
        addressed_ids_set = {q["question_id"] for q in questions_addressed}
        overall_score = compute_overall_score(cached_questions, addressed_ids_set)

        # Step c: Call summary/feedback prompt via LLM
        summary_prompt = build_summary_feedback_prompt(transcript, questions_addressed, questions_missed, recommendation)
        summary_data = _invoke_llm_json(summary_prompt)
        logger.info(f"📋 Summary/feedback LLM call returned keys: {list(summary_data.keys())}")

        # Step d: Generate rewrites for borderline-addressed questions
        # Only suggest rewrites for MODERATE confidence matches (0.60–0.74) that
        # fall below the rewrite threshold. These are questions the student DID
        # address but phrased indirectly enough that a more targeted phrasing
        # would strengthen their interview.
        REWRITE_UPPER_BOUND = 0.55  # Above this, the student's phrasing is strong enough — no rewrite needed
        REWRITE_LOWER_BOUND = 0.45  # Below this, the match is too weak to be a meaningful rewrite candidate
        suggested_rewrites = []
        question_map = {q["question_id"]: q for q in cached_questions}

        rewrite_candidates: list[dict] = []
        for msg in tagged_messages:
            matches_raw = msg.get("matched_question_ids", [])
            if isinstance(matches_raw, str):
                try:
                    matches_raw = json.loads(matches_raw)
                except (json.JSONDecodeError, TypeError):
                    matches_raw = []
            for match in matches_raw:
                confidence = match.get("confidence", "")
                similarity_score = match.get("similarity_score", 0.0)
                if confidence == "moderate" and REWRITE_LOWER_BOUND <= similarity_score < REWRITE_UPPER_BOUND:
                    rewrite_candidates.append({
                        "message_content": msg.get("message_content", ""),
                        "question_id": match.get("question_id", ""),
                        "similarity_score": similarity_score,
                    })

        # Deduplicate: only generate one rewrite per unique student message.
        seen_messages: dict[str, dict] = {}
        for candidate in rewrite_candidates:
            msg = candidate["message_content"]
            if msg not in seen_messages or candidate["similarity_score"] > seen_messages[msg]["similarity_score"]:
                seen_messages[msg] = candidate
        rewrite_candidates = list(seen_messages.values())

        for candidate in rewrite_candidates:
            q = question_map.get(candidate["question_id"], {})
            rewrite_prompt = build_rewrite_prompt(
                candidate["message_content"],
                q.get("question_text", ""),
                q.get("evaluation_criteria", ""),
            )
            rewrite_data = _invoke_llm_json(rewrite_prompt)
            rewrite_text = rewrite_data.get("suggested_rewrite", "").strip()
            if rewrite_text:
                suggested_rewrites.append({
                    "original_message": candidate["message_content"],
                    "matched_question_id": candidate["question_id"],
                    "similarity_score": candidate["similarity_score"],
                    "suggested_rewrite": rewrite_text,
                })
        logger.info(f"📋 Generated {len(suggested_rewrites)} suggested rewrites from {len(rewrite_candidates)} candidates")

        # Step e: Answer key comparison
        if answer_key_text:
            ak_prompt = build_answer_key_prompt(recommendation, answer_key_text)
            answer_key_comparison = _invoke_llm_json(ak_prompt)
            if "answer_key_available" not in answer_key_comparison:
                answer_key_comparison["answer_key_available"] = True
            logger.info(f"📋 Answer key comparison LLM call returned keys: {list(answer_key_comparison.keys())}")
        else:
            answer_key_comparison = {"answer_key_available": False}

        # Step f: Assemble final debrief dict
        debrief_data = {
            "summary": summary_data.get("summary", ""),
            "questions_addressed": questions_addressed,
            "questions_missed": questions_missed,
            "recommendation_feedback": summary_data.get("recommendation_feedback", {"strengths": [], "areas_for_improvement": []}),
            "reasoning_gaps": summary_data.get("reasoning_gaps", ""),
            "overall_score": overall_score,
            "suggested_rewrites": suggested_rewrites,
            "answer_key_comparison": answer_key_comparison,
            "recommendation": recommendation,
        }

    else:
        logger.info("📋 No tagged messages found — falling back to full-transcript debrief")

        # Full-transcript fallback (original behavior)
        transcript_text = "\n".join(
            [f"[{m['sender'].upper()}]: {m['content']}" for m in transcript]
        )

        key_questions_text = "\n".join(
            [f"- [{q['question_id']}] (mandatory={q['is_mandatory']}, weight={q['weight']}): {q['question_text']}"
             for q in key_questions]
        ) if key_questions else "No key questions were assigned for this patient."

        user_prompt = f"""
## Chat Transcript
{transcript_text}

## Student's Recommendation
{recommendation if recommendation else "(No recommendation submitted)"}

## Key Questions
{key_questions_text}

Please evaluate the student's performance and produce the JSON debrief.
"""

        # --- Answer Key section for fallback path ---
        if answer_key_text:
            user_prompt += f"""
## Answer Key

The following is the instructor's answer key for this simulation case. Compare the student's recommendation against this answer key and populate the answer_key_comparison field accordingly.

{answer_key_text}
"""

        # Call the LLM with retry on invalid JSON (fallback path only)
        def _attempt_llm_call(extra_instruction: str = "") -> str:
            """Invoke the LLM and return raw string output."""
            prompt_content = user_prompt
            if extra_instruction:
                prompt_content = user_prompt + f"\n\n{extra_instruction}"
            messages = [
                SystemMessage(content=debrief_prompt),
                HumanMessage(content=prompt_content),
            ]
            resp = llm.invoke(messages)
            return resp.content if hasattr(resp, 'content') else str(resp)

        MAX_DEBRIEF_RETRIES = 2
        raw_output = ""
        debrief_data = None
        last_parse_error = None

        for attempt in range(1, MAX_DEBRIEF_RETRIES + 2):
            try:
                if attempt == 1:
                    raw_output = _attempt_llm_call()
                else:
                    retry_msg = (
                        f"RETRY ATTEMPT {attempt}: Your previous response was not valid JSON. "
                        f"Error: {last_parse_error}. "
                        "You MUST respond with ONLY a valid JSON object. "
                        "The first character must be '{' and the last must be '}'. "
                        "No markdown, no explanation, no preamble. Complete all arrays and objects."
                    )
                    logger.warning(f"📋 Retrying debrief LLM call (attempt {attempt}) due to JSON parse error")
                    raw_output = _attempt_llm_call(extra_instruction=retry_msg)

                logger.info(f"📋 Raw debrief LLM output (attempt {attempt}): {raw_output[:500]}...")
                debrief_data = _extract_json(raw_output)
                logger.info(f"📋 Successfully parsed debrief JSON on attempt {attempt}")
                break
            except json.JSONDecodeError as e:
                last_parse_error = str(e)
                logger.error(f"Failed to parse debrief JSON (attempt {attempt}): {e}\nRaw: {raw_output[:500]}")
            except Exception as e:
                logger.error(f"Debrief LLM call failed (attempt {attempt}): {e}")
                return {"error": "Debrief model call failed"}

        if debrief_data is None:
            logger.error("All debrief LLM attempts failed to produce valid JSON — using fallback")
            tracker.record("generate_debrief_llm", "all_json_parse_retries_exhausted")
            debrief_data = {
                "summary": raw_output,
                "questions_addressed": [],
                "questions_missed": [],
                "recommendation_feedback": {"strengths": [], "areas_for_improvement": []},
                "reasoning_gaps": "",
                "overall_score": 0.0,
                "suggested_rewrites": [],
            }

    # Validate and repair the debrief output schema
    debrief_data = validate_debrief_output(debrief_data, answer_key_provided=bool(answer_key_text))

    # Include the student's recommendation in the debrief
    if "recommendation" not in debrief_data:
        debrief_data["recommendation"] = recommendation

    questions_addressed = debrief_data.get("questions_addressed", [])
    questions_missed = debrief_data.get("questions_missed", [])

    # Recompute score deterministically when key_questions are available
    if key_questions and questions_addressed:
        _addr_ids_for_score: set[str] = set()
        for item in questions_addressed:
            if isinstance(item, dict):
                qid = item.get("question_id", "")
                if qid:
                    _addr_ids_for_score.add(qid)
        if _addr_ids_for_score:
            overall_score = compute_overall_score(key_questions, _addr_ids_for_score)
            debrief_data["overall_score"] = overall_score

    # NOTE: Skipping save_debrief_to_db(), save_question_interactions(), and publish_to_appsync()

    logger.info(f"✅ TEST DEBRIEF GENERATION COMPLETE for session={session_id}, score={debrief_data.get('overall_score', 0.0)}")
    return debrief_data
