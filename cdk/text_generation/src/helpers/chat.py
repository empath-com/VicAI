"""Compatibility exports for the former monolithic chat module.

New code should import from the owning helper module.
"""

import boto3, re, json, logging, math, threading, struct, time
from boto3.dynamodb.types import Binary
from concurrent.futures import Future, ThreadPoolExecutor
import psycopg
import os
from langchain_aws import ChatBedrock
from langchain_core.prompts import ChatPromptTemplate, MessagesPlaceholder
from langchain_classic.chains.combine_documents import create_stuff_documents_chain
from langchain_classic.chains import create_retrieval_chain
from langchain_core.runnables.history import RunnableWithMessageHistory
from langchain_community.chat_message_histories import DynamoDBChatMessageHistory
from pydantic import BaseModel, Field

from helpers.streaming import set_stream_callback_url, get_cognito_token, publish_to_appsync
from helpers.clients import logger, get_bedrock_llm
from helpers.guardrails import apply_text_guardrail
from helpers.degraded import DegradedTracker, safe_result
from helpers.matching import (
    DEFAULT_MATCH_THRESHOLD,
    fetch_org_thresholds,
    fetch_key_questions,
    cache_key_questions,
    get_cached_key_questions,
    fetch_instructor_dtps,
    fetch_instructor_recommendations,
    cache_instructor_dtp_embeddings,
    cache_instructor_rec_embeddings,
    get_cached_instructor_dtps,
    get_cached_instructor_recs,
    compute_cosine_similarity,
    decompose_message_intents,
    match_message_to_questions,
    run_matching_async,
    flush_matching_threads,
    fetch_tagged_messages,
)
from helpers.submissions import (
    fetch_student_submissions,
    SUBMISSION_MATCH_THRESHOLD,
    are_clinically_contradictory,
    batch_embed_texts,
    greedy_match_assignment,
    match_submissions,
    evaluate_rationale,
    evaluate_rationales_parallel,
)
from helpers.conversation import (
    LLM_evaluation,
    get_student_query,
    get_initial_student_query,
    get_default_system_prompt,
    get_response,
    generate_response,
    generate_streaming_response,
    save_message_to_db,
    get_llm_output,
    split_into_sentences,
    fetch_chat_transcript,
)
from helpers.debrief import (
    fetch_recommendation,
    generate_guidance_questions,
    compute_section_scores,
    generate_batch_rewrites,
    build_questions_from_matched_data,
    compute_overall_score,
    build_summary_feedback_prompt,
    build_rewrite_prompt,
    build_answer_key_prompt,
    build_enhanced_debrief_prompt,
    validate_debrief_output,
    fetch_student_id_for_chat,
    save_debrief_to_db,
    save_question_interactions,
    extract_text_from_file,
    SUPPORTED_ANSWER_KEY_EXTENSIONS,
    retrieve_answer_key_text,
    fetch_debrief_prompt,
    generate_debrief,
    generate_test_debrief,
)
