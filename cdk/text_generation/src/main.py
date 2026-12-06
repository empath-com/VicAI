# Force CodePipeline rebuild - cohere embed v4 region fix
import os
import json
import boto3
import logging
import psycopg
from functools import lru_cache
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError
from langchain_aws import BedrockEmbeddings
from helpers.cohere_embeddings import CohereBedrockEmbeddings

from helpers.streaming import (
    format_streaming_response, get_cognito_token, publish_to_appsync, set_stream_callback_url, set_stream_request_id,
)
from helpers.authz import authorize_generation, message_belongs_to_chat
from helpers.voice_context import (
    VoiceContextError, build_voice_context, caller_is_trusted, stream_callback_token,
)
from helpers.conversation import get_default_system_prompt, get_initial_student_query, get_student_query
from helpers.seed_prompt import seed_prompt
from shared.models import ModelSelectionError, get_text_model, require
from shared.models.catalogue import default_key
from shared.models.resolver import chat_configuration, deployment, resolve_selection

# Set up basic logging
logging.basicConfig(level=logging.INFO)
logger = logging.getLogger()
logger.setLevel(logging.INFO)

# Environment variables
DB_SECRET_NAME = os.environ["SM_DB_CREDENTIALS"]
REGION = os.environ["REGION"]

# CORS: Use ALLOWED_ORIGINS env var (comma-separated) instead of wildcard
_ALLOWED_ORIGINS = [o.strip() for o in os.environ.get("ALLOWED_ORIGINS", "*").split(",") if o.strip()]

def _get_cors_origin(event):
    """Return the Access-Control-Allow-Origin value based on the request origin."""
    if "*" in _ALLOWED_ORIGINS:
        return "*"
    origin = (event.get("headers") or {}).get("origin") or (event.get("headers") or {}).get("Origin") or ""
    if origin in _ALLOWED_ORIGINS:
        return origin
    # Fallback: return first allowed origin (won't match but is safe)
    return _ALLOWED_ORIGINS[0] if _ALLOWED_ORIGINS else ""
RDS_PROXY_ENDPOINT = os.environ["RDS_PROXY_ENDPOINT"]
EMBEDDING_MODEL_PARAM = os.environ["EMBEDDING_MODEL_PARAM"]
TABLE_NAME_PARAM = os.environ["TABLE_NAME_PARAM"]
APPSYNC_GRAPHQL_URL = os.environ.get("APPSYNC_GRAPHQL_URL", "")

# AWS Clients
secrets_manager_client = boto3.client("secretsmanager")
ssm_client = boto3.client("ssm", region_name=REGION)
bedrock_runtime = boto3.client("bedrock-runtime", region_name=REGION)
# Cohere Embed v4 cross-region inference (us.*) requires a US source region.
# When deployed outside the US (e.g. ca-central-1), route embedding calls to us-east-1.
BEDROCK_EMBEDDING_REGION = os.environ.get("BEDROCK_EMBEDDING_REGION", "us-east-1")
bedrock_embedding_client = boto3.client(
    "bedrock-runtime",
    region_name=BEDROCK_EMBEDDING_REGION,
    config=Config(
        retries={"max_attempts": 8, "mode": "adaptive"},
        read_timeout=120,
    ),
)

# Cached resources
connection = None
db_secret = None
TABLE_NAME = None
_socket_callback_url = None

# Cached embeddings instance
embeddings = None

# Default prompts used when DB values are null/empty
DEFAULT_SYSTEM_PROMPT = get_default_system_prompt("{patient_name}")

DEFAULT_PERSONA_PROMPT = """You are a patient visiting a pharmacy. Use ONLY the information provided in your uploaded case documents to describe your symptoms, medical history, and concerns. Do not invent or fabricate any symptoms, medications, diagnoses, or history beyond what is in the documents. If asked about something not covered in the documents, respond as a patient who genuinely does not know or has not experienced that issue."""

def get_secret(secret_name, expect_json=True):
    global db_secret
    if db_secret is None:
        try:
            response = secrets_manager_client.get_secret_value(SecretId=secret_name)["SecretString"]
            db_secret = json.loads(response) if expect_json else response
        except json.JSONDecodeError as e:
            logger.error(f"Failed to decode JSON for secret {secret_name}: {e}")
            raise ValueError(f"Secret {secret_name} is not properly formatted as JSON.")
        except Exception as e:
            logger.error(f"Error fetching secret {secret_name}: {e}")
            raise
    return db_secret


@lru_cache(maxsize=None)
def get_parameter(param_name):
    return ssm_client.get_parameter(Name=param_name, WithDecryption=True)["Parameter"]["Value"]

def initialize_constants():
    global TABLE_NAME, embeddings
    TABLE_NAME = get_parameter(TABLE_NAME_PARAM)
    if embeddings is None:
        embedding_id = get_parameter(EMBEDDING_MODEL_PARAM)
        factory = CohereBedrockEmbeddings if embedding_id.startswith("cohere.embed") else BedrockEmbeddings
        embeddings = factory(
            model_id=embedding_id,
            client=bedrock_embedding_client,
            region_name=BEDROCK_EMBEDDING_REGION,
        )


def _trusted_socket_callback_url():
    global _socket_callback_url
    if _socket_callback_url is None:
        name = os.environ.get("SOCKET_CALLBACK_URL_PARAM")
        try:
            if name:
                value = ssm_client.get_parameter(Name=name)["Parameter"]["Value"].strip()
                if value:
                    _socket_callback_url = value
        except (BotoCoreError, ClientError):
            pass
        if _socket_callback_url is None:
            logger.warning("Trusted socket callback URL unavailable; using no-callback behavior")
    return _socket_callback_url


def _open_connection():
    """Open a fresh psycopg connection to the RDS proxy.

    autocommit=True is deliberate: chat reads need no open transaction, and
    empathy persistence uses explicit, short transaction blocks.
    With autocommit disabled, every SELECT implicitly opened a transaction
    that was never committed, leaving the session "idle in transaction".
    Because the connection is cached across warm Lambda invocations, the
    database (or RDS proxy) eventually terminated that idle-in-transaction
    session, and the next reuse failed with "the connection is lost".
    autocommit=True means no open transaction lingers between invocations.
    """
    secret = get_secret(DB_SECRET_NAME)
    conn = psycopg.connect(
        host=RDS_PROXY_ENDPOINT,
        port=secret["port"],
        dbname=secret["dbname"],
        user=secret["username"],
        password=secret["password"],
        autocommit=True,
        sslmode="require",
    )
    logger.info("Connected to the database!")
    return conn


def _connection_is_alive(conn):
    """Cheap liveness probe. `conn.closed` only reflects client-side state and
    won't detect a server-side termination (idle timeout, proxy reaping, etc.),
    so we actively ping with SELECT 1."""
    if conn is None or conn.closed:
        return False
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT 1")
            cur.fetchone()
        return True
    except Exception:
        return False


def connect_to_db():
    global connection
    # Reuse the cached connection only if it's actually alive. This guards
    # against stale connections that were terminated server-side between warm
    # Lambda invocations (the root cause of intermittent "connection is lost").
    if _connection_is_alive(connection):
        return connection

    # Cached connection is dead or missing — discard and reconnect.
    if connection is not None:
        try:
            connection.close()
        except Exception:
            pass
        connection = None

    try:
        connection = _open_connection()
    except Exception as e:
        logger.error(f"Failed to connect to database: {e}")
        if connection:
            try:
                connection.close()
            except Exception:
                pass
            connection = None
        raise
    return connection

def _safe_cleanup_after_error(cur):
    """Close the cursor and drop the cached connection if it has died.

    On a lost/terminated connection we must clear the module-level cache so the
    next connect_to_db() call opens a fresh one instead of reusing a dead socket.
    """
    global connection
    if cur is not None:
        try:
            cur.close()
        except Exception:
            pass
    if not _connection_is_alive(connection):
        if connection is not None:
            try:
                connection.close()
            except Exception:
                pass
        connection = None


def get_system_prompt(simulation_group_id):
    connection = connect_to_db()
    if connection is None:
        logger.error("No database connection available.")
        return {
            "statusCode": 500,
            "body": json.dumps("Database connection failed.")
        }
    
    try:
        cur = connection.cursor()
        
        cur.execute("""
            SELECT system_prompt
            FROM "simulation_groups"
            WHERE simulation_group_id = %s;
        """, (simulation_group_id,))

        result = cur.fetchone()
        system_prompt = result[0] if result else None

        cur.close()

        if system_prompt and system_prompt.strip():
            logger.info(f"System prompt for simulation_group_id {simulation_group_id} found ({len(system_prompt)} characters)")
            return system_prompt
        else:
            logger.warning(f"No system prompt configured for simulation_group_id={simulation_group_id}, using default")
            return DEFAULT_SYSTEM_PROMPT

    except Exception as e:
        logger.error(f"Error fetching system prompt: {e}")
        _safe_cleanup_after_error(locals().get("cur"))
        return None


def get_persona_details(persona_id):
    connection = connect_to_db()
    if connection is None:
        logger.error("No database connection available.")
        return {
            "statusCode": 500,
            "body": json.dumps("Database connection failed.")
        }
    
    try:
        cur = connection.cursor()
        logger.info("Connected to RDS instance!")
        cur.execute("""
            SELECT persona_name, persona_age, persona_prompt
            FROM "personas"
            WHERE persona_id = %s;
        """, (persona_id,))

        result = cur.fetchone()

        cur.close()

        if result:
            persona_name, persona_age, persona_prompt = result
            persona_prompt = seed_prompt(persona_prompt, DEFAULT_PERSONA_PROMPT)
            llm_completion = True
            logger.info(f"persona details found for persona_id {persona_id} (prompt {len(persona_prompt or '')} characters)")
            return persona_name, persona_age, persona_prompt, llm_completion
        else:
            logger.warning(f"No details found for persona_id {persona_id}")
            return None, None, None, None

    except Exception as e:
        logger.error(f"Error fetching persona details: {e}")
        _safe_cleanup_after_error(locals().get("cur"))
        return None, None, None, None




def _bedrock_client_for_region(region):
    return bedrock_runtime if region == REGION else boto3.client("bedrock-runtime", region_name=region)


def _selected_config(session_id, *, playground_context=None):
    with connect_to_db().cursor() as cur:
        if playground_context is not None:
            persona_id, group_id = playground_context
            return resolve_selection(cur, persona_id=persona_id, group_id=group_id)
        return chat_configuration(cur, session_id)


def _selected_key(purpose, session_id, *, playground_context=None):
    return _selected_config(session_id, playground_context=playground_context)["models"][purpose]


def _text_deployment(key):
    return deployment(key, get_parameter, REGION)


def _matching_model():
    return get_text_model(_text_deployment(default_key("matching"))).chat_model(streaming=False)


_LOGGED_MODES = frozenset(
    {"chat", "voice_context", "debrief", "match", "test_debrief", "test_system_prompt"}
)


def _request_log_fields(event):
    """Allowlisted request metadata; never headers, bodies, tokens or parameter values."""
    request_context = event.get("requestContext") or {}
    query = event.get("queryStringParameters") or {}
    mode = query.get("mode", "chat") if isinstance(query, dict) else "chat"
    return {
        "resource": event.get("resource"),
        "path": event.get("path"),
        "httpMethod": event.get("httpMethod"),
        "query_parameter_names": sorted(query) if isinstance(query, dict) else [],
        "mode": mode if isinstance(mode, str) and mode in _LOGGED_MODES else "other",
        "request_id": request_context.get("requestId"),
    }


def handler(event, context):
    set_stream_callback_url(None)
    set_stream_request_id(None)
    api_request = "requestContext" in event
    if not api_request and event.get("conversationAnalytics") is True:
        from helpers.conversation_analytics import handle
        return handle(
            event, connect=connect_to_db, get_parameter=get_parameter,
            client_for_region=_bedrock_client_for_region, region=REGION,
        )
    if any((event.get(key) or "").endswith("/student/empathy_evaluation") for key in ("resource", "path")):
        from helpers.empathy_endpoint import handle
        return handle(
            event, connect=connect_to_db, get_parameter=get_parameter,
            client_for_region=_bedrock_client_for_region,
            region=REGION, origin=_get_cors_origin(event),
        )
    # Version: 2024-01-15-empathy-fix-v2 - Force new deployment
    logger.info("🚀 STREAMING FUNCTION STARTED - Text Generation Lambda function is called!")
    logger.info("Request: %s", json.dumps(_request_log_fields(event), default=str))

    # TODO(refactor): Extract auth token extraction and JWT parsing into a helper function
    # Extract the user's Cognito token from the API Gateway event
    auth_token = None
    if event.get('headers'):
        headers = event['headers']
        auth_token = headers.get('Authorization') or headers.get('authorization')

    if auth_token:
        # Extract JWT token from Bearer format if present
        if auth_token.startswith('Bearer '):
            jwt_token = auth_token[7:]  # Remove 'Bearer ' prefix
        else:
            jwt_token = auth_token
        
        # Store the JWT token for AppSync authentication
        get_cognito_token.current_token = f"Bearer {jwt_token}"
        logger.info("Cognito token stored for AppSync authentication")
    else:
        logger.warning("No Authorization header found")

    # TODO(refactor): Extract parameter extraction and validation into a helper function
    query_params = event.get("queryStringParameters") or {}
    simulation_group_id = query_params.get("simulation_group_id", "")
    session_id = query_params.get("session_id", "")
    persona_id = query_params.get("patient_id", "")
    authorizer = ((event.get("requestContext") or {}).get("authorizer") or {})
    student_user_id = authorizer.get("userId", "")
    cognito_groups = authorizer.get("cognitoGroups") or []
    if isinstance(cognito_groups, str):
        try:
            cognito_groups = json.loads(cognito_groups)
        except ValueError:
            cognito_groups = []
    is_super_admin = isinstance(cognito_groups, list) and "superadmin" in cognito_groups
    if not simulation_group_id or not session_id or not persona_id:
        return {
            'statusCode': 400,
            "headers": {
                "Content-Type": "application/json",
                "Access-Control-Allow-Headers": "*",
                "Access-Control-Allow-Origin": _get_cors_origin(event),
                "Access-Control-Allow-Methods": "*",
            },
            'body': json.dumps("Missing required parameters: simulation_group_id, session_id, or persona_id")
        }

    # =========================================================================
    # MODE BRANCHING: "debrief" vs default "chat"
    # =========================================================================
    # TODO(refactor): Extract mode branching into a helper function that dispatches to mode-specific handlers
    mode = query_params.get("mode", "chat")

    def authorization_error(status):
        return {
            "statusCode": status,
            "headers": {
                "Content-Type": "application/json",
                "Access-Control-Allow-Headers": "*",
                "Access-Control-Allow-Origin": _get_cors_origin(event),
                "Access-Control-Allow-Methods": "*",
            },
            "body": json.dumps({"error": "Chat not found" if status == 404 else "Forbidden"}),
        }

    # Server-only context: the socket server proves itself with the shared callback secret.
    if mode == "voice_context" and not (
        api_request and caller_is_trusted(event.get("headers"), stream_callback_token())
    ):
        return authorization_error(403)

    if api_request:
        status, session_id = authorize_generation(
            connect_to_db, authorizer.get("email"), mode, session_id, simulation_group_id, persona_id,
            is_super_admin,
        )
        if status is not None:
            return authorization_error(status)

    stream = mode not in ("debrief", "match", "test_debrief", "test_system_prompt", "voice_context") and (
        query_params.get("stream", "false").lower() == "true"
    )

    def generation_error(status, message):
        if stream:
            publish_to_appsync(session_id, {"type": "error", "content": message})
        return {
            "statusCode": status,
            "headers": {
                "Content-Type": "application/json",
                "Access-Control-Allow-Headers": "*",
                "Access-Control-Allow-Origin": _get_cors_origin(event),
                "Access-Control-Allow-Methods": "*",
            },
            "body": json.dumps({"error": message}),
        }

    if mode == "voice_context":
        try:
            with connect_to_db().cursor() as cur:
                context = build_voice_context(
                    cur, session_id=session_id, group_id=simulation_group_id, persona_id=persona_id,
                    get_parameter=get_parameter, region=REGION,
                    voice_region=query_params.get("voice_region"),
                )
        except VoiceContextError as exc:
            return generation_error(exc.status, str(exc))
        except Exception as exc:
            logger.error("Could not resolve voice context (%s)", type(exc).__name__)
            return generation_error(500, "Internal server error")
        return {
            "statusCode": 200,
            "headers": {
                "Content-Type": "application/json",
                "Access-Control-Allow-Headers": "*",
                "Access-Control-Allow-Origin": _get_cors_origin(event),
                "Access-Control-Allow-Methods": "*",
            },
            "body": json.dumps(context),
        }

    preview_key = None
    if mode in ("test_system_prompt", "test_debrief"):
        purpose = "base" if mode == "test_system_prompt" else "debrief"
        try:
            body = json.loads(event.get("body") or "{}")
            if not isinstance(body, dict):
                raise ValueError()
        except ValueError:
            return generation_error(400, "Request body must be a JSON object.")
        field = f"{purpose}_model_key"
        if field in body:
            preview_key = body[field]
            try:
                require(preview_key, purpose)
            except ModelSelectionError as exc:
                return generation_error(400, str(exc))

    # The socket request's callback field opts in; only SSM sets the destination.
    if "stream_callback_url" in query_params:
        set_stream_callback_url(_trusted_socket_callback_url())
        set_stream_request_id(query_params.get("request_id"), voice_turn=query_params.get("voice_turn") == "true")

    try:
        initialize_constants()
    except Exception as exc:
        logger.error("Could not initialize text generation (%s)", type(exc).__name__)
        return generation_error(500, "Internal server error")

    # TODO(refactor): Extract CORS header construction into a helper function to eliminate repetition
    if mode == "debrief":
        # TODO(refactor): Extract debrief mode handling into a helper function
        logger.info(f"📋 DEBRIEF MODE — generating debrief for session={session_id}")
        from helpers.debrief import fetch_debrief_prompt, generate_debrief
        from helpers.debrief_runs import record_debrief_run
        patient_mode = query_params.get("patient_mode", "interview_practice")
        try:
            model = _text_deployment(_selected_key("debrief", session_id))
            matching_llm = _matching_model() if patient_mode == "full_assessment" else None
            prompt = fetch_debrief_prompt(simulation_group_id)
            with record_debrief_run(connect_to_db, session_id, model, prompt) as (tracker, finish):
                debrief_result = generate_debrief(
                    session_id=session_id,
                    simulation_group_id=simulation_group_id,
                    persona_id=persona_id,
                    llm=get_text_model(model).chat_model(streaming=False),
                    debrief_prompt=prompt,
                    matching_llm=matching_llm,
                    embeddings_model=embeddings,
                    ddb_table_name=TABLE_NAME,
                    patient_mode=patient_mode,
                    tracker=tracker,
                )
                finish(debrief_result)
            return {
                "statusCode": 200,
                "headers": {
                    "Content-Type": "application/json",
                    "Access-Control-Allow-Headers": "*",
                    "Access-Control-Allow-Origin": _get_cors_origin(event),
                    "Access-Control-Allow-Methods": "*",
                },
                "body": json.dumps(debrief_result, default=str),
            }
        except ModelSelectionError as exc:
            return generation_error(422, str(exc))
        except Exception as e:
            logger.error(f"Debrief generation failed: {e}")
            logger.exception("Full debrief error:")
            return {
                "statusCode": 500,
                "headers": {
                    "Content-Type": "application/json",
                    "Access-Control-Allow-Headers": "*",
                    "Access-Control-Allow-Origin": _get_cors_origin(event),
                    "Access-Control-Allow-Methods": "*",
                },
                "body": json.dumps({"error": "Internal server error"}),
            }

    if mode == "match":
        # TODO(refactor): Extract match mode handling into a helper function
        logger.info(f"🔄 MATCH MODE — running semantic matching for session={session_id}")
        try:
            body = {} if event.get("body") is None else json.loads(event.get("body"))
            message_id = body.get("message_id", "")
            message_content = body.get("message_content", "")

            if not message_id or not message_content:
                return {
                    "statusCode": 400,
                    "headers": {
                        "Content-Type": "application/json",
                        "Access-Control-Allow-Headers": "*",
                        "Access-Control-Allow-Origin": _get_cors_origin(event),
                        "Access-Control-Allow-Methods": "*",
                    },
                    "body": json.dumps("Missing required fields: message_id, message_content"),
                }

            if api_request and not message_belongs_to_chat(connect_to_db, message_id, session_id):
                return authorization_error(403)

            from helpers.matching import match_message_to_questions, get_cached_key_questions, cache_key_questions, fetch_org_thresholds
            matching_llm = _matching_model()
            
            # Fetch org-level thresholds once per request
            org_thresholds = fetch_org_thresholds(simulation_group_id)

            # Check cache first to save time and Bedrock API costs.
            # Use explicit None check — an empty list [] means the cache was
            # populated but there are no key questions for this patient, which
            # is a valid state and should not trigger a re-cache.
            try:
                cached = get_cached_key_questions(session_id, TABLE_NAME)
                if cached is None:
                    cache_key_questions(
                        session_id=session_id,
                        simulation_group_id=simulation_group_id,
                        persona_id=persona_id,
                        embeddings_model=embeddings,
                        table_name=TABLE_NAME,
                    )
            except Exception as e:
                logger.warning(f"Failed to handle key questions cache: {e}")

            # Run SYNCHRONOUSLY so Lambda actually writes to the DB before freezing
            match_message_to_questions(
                message_content=message_content,
                session_id=session_id,
                message_id=message_id,
                embeddings_model=embeddings,
                table_name=TABLE_NAME,
                matching_llm=matching_llm,
                key_question_threshold=org_thresholds["key_question_threshold"],
            )

            return {
                "statusCode": 200,
                "headers": {
                    "Content-Type": "application/json",
                    "Access-Control-Allow-Headers": "*",
                    "Access-Control-Allow-Origin": _get_cors_origin(event),
                    "Access-Control-Allow-Methods": "*",
                },
                "body": json.dumps({"status": "matching_started"}),
            }
        except ModelSelectionError as exc:
            return generation_error(422, str(exc))
        except Exception as e:
            logger.error(f"Match mode failed: {e}")
            return {
                "statusCode": 500,
                "headers": {
                    "Content-Type": "application/json",
                    "Access-Control-Allow-Headers": "*",
                    "Access-Control-Allow-Origin": _get_cors_origin(event),
                    "Access-Control-Allow-Methods": "*",
                },
                "body": json.dumps({"error": "Internal server error"}),
            }

    if mode == "test_debrief":
        # TODO(refactor): Extract test_debrief mode handling into a helper function
        logger.info(f"🧪 TEST DEBRIEF MODE — generating test debrief for session={session_id}")
        from helpers.debrief import generate_test_debrief
        from helpers.debrief_runs import record_debrief_run
        try:
            debrief_prompt = body.get("debrief_prompt", "").strip()
            if not debrief_prompt:
                return {
                    "statusCode": 400,
                    "headers": {
                        "Content-Type": "application/json",
                        "Access-Control-Allow-Headers": "*",
                        "Access-Control-Allow-Origin": _get_cors_origin(event),
                        "Access-Control-Allow-Methods": "*",
                    },
                    "body": json.dumps({"error": "debrief_prompt is required"}),
                }

            model = _text_deployment(preview_key or _selected_key("debrief", session_id))
            with record_debrief_run(connect_to_db, session_id, model, debrief_prompt) as (tracker, finish):
                result = generate_test_debrief(
                    session_id=session_id,
                    simulation_group_id=simulation_group_id,
                    persona_id=persona_id,
                    llm=get_text_model(model).chat_model(streaming=False),
                    debrief_prompt=debrief_prompt,
                    embeddings_model=embeddings,
                    ddb_table_name=TABLE_NAME,
                    tracker=tracker,
                )
                finish(result)
            return {
                "statusCode": 200,
                "headers": {
                    "Content-Type": "application/json",
                    "Access-Control-Allow-Headers": "*",
                    "Access-Control-Allow-Origin": _get_cors_origin(event),
                    "Access-Control-Allow-Methods": "*",
                },
                "body": json.dumps(result, default=str),
            }
        except ModelSelectionError as exc:
            return generation_error(422, str(exc))
        except Exception as e:
            logger.error(f"Test debrief generation failed: {e}")
            logger.exception("Full test debrief error:")
            return {
                "statusCode": 500,
                "headers": {
                    "Content-Type": "application/json",
                    "Access-Control-Allow-Headers": "*",
                    "Access-Control-Allow-Origin": _get_cors_origin(event),
                    "Access-Control-Allow-Methods": "*",
                },
                "body": json.dumps({"error": "Internal server error"}),
            }

    if mode == "test_system_prompt":
        logger.info(f"🧪 TEST SYSTEM PROMPT MODE — chat with custom system prompt for persona={persona_id}")
        from helpers.vectorstore import get_vectorstore_retriever
        from helpers.conversation import get_response
        try:
            custom_system_prompt = body.get("system_prompt", "").strip()
            message_content = body.get("message_content", "").strip()

            if not custom_system_prompt:
                custom_system_prompt = DEFAULT_SYSTEM_PROMPT

            patient_name, patient_age, patient_prompt, llm_completion = get_persona_details(persona_id)
            if patient_name is None:
                return {
                    "statusCode": 400,
                    "headers": {
                        "Content-Type": "application/json",
                        "Access-Control-Allow-Headers": "*",
                        "Access-Control-Allow-Origin": _get_cors_origin(event),
                        "Access-Control-Allow-Methods": "*",
                    },
                    "body": json.dumps({"error": "Persona not found"}),
                }

            # Allow overriding the patient prompt from the request body
            custom_patient_prompt = body.get("patient_prompt", "").strip()
            if custom_patient_prompt:
                patient_prompt = custom_patient_prompt

            if not message_content:
                student_query = get_initial_student_query(patient_name)
                is_playground_initial = True
            else:
                student_query = get_student_query(message_content)
                is_playground_initial = False

            playground_config = _selected_config(session_id, playground_context=(persona_id, simulation_group_id))
            key = preview_key or playground_config["models"]["base"]
            llm = get_text_model(_text_deployment(key)).chat_model(streaming=False)

            db_secret = get_secret(DB_SECRET_NAME)
            vectorstore_config_dict = {
                'collection_name': persona_id,
                'dbname': db_secret["dbname"],
                'user': db_secret["username"],
                'password': db_secret["password"],
                'host': RDS_PROXY_ENDPOINT,
                'port': db_secret["port"]
            }

            history_aware_retriever = get_vectorstore_retriever(
                llm=llm,
                vectorstore_config_dict=vectorstore_config_dict,
                embeddings=embeddings
            )

            response = get_response(
                query=student_query,
                patient_name=patient_name,
                llm=llm,
                history_aware_retriever=history_aware_retriever,
                table_name=TABLE_NAME,
                session_id=session_id,
                system_prompt=custom_system_prompt,
                patient_age=patient_age,
                patient_prompt=patient_prompt,
                llm_completion=llm_completion,
                stream=False,
                student_user_id=student_user_id,
                persona_id=persona_id,
                embeddings_model=embeddings,
                ddb_table_name=TABLE_NAME,
                raw_prompt_mode=True,
                is_initial_prompt=is_playground_initial,
                output_guardrail=playground_config["output_guardrail"],
            )

            return {
                "statusCode": 200,
                "headers": {
                    "Content-Type": "application/json",
                    "Access-Control-Allow-Headers": "*",
                    "Access-Control-Allow-Origin": _get_cors_origin(event),
                    "Access-Control-Allow-Methods": "*",
                },
                "body": json.dumps({
                    "llm_output": response.get("llm_output", "LLM failed to create response"),
                }),
            }
        except ModelSelectionError as exc:
            return generation_error(422, str(exc))
        except Exception as e:
            logger.error(f"Test system prompt chat failed: {e}")
            logger.exception("Full test system prompt error:")
            return {
                "statusCode": 500,
                "headers": {
                    "Content-Type": "application/json",
                    "Access-Control-Allow-Headers": "*",
                    "Access-Control-Allow-Origin": _get_cors_origin(event),
                    "Access-Control-Allow-Methods": "*",
                },
                "body": json.dumps({"error": "Internal server error"}),
            }

    # =========================================================================
    # DEFAULT CHAT MODE — existing flow below
    # =========================================================================

    # Lazy imports for chat mode
    from helpers.vectorstore import get_vectorstore_retriever
    from helpers.conversation import get_response
    from helpers.matching import cache_key_questions, fetch_org_thresholds, has_key_questions

    # Fetch org-level thresholds once per request for key question matching
    org_thresholds = fetch_org_thresholds(simulation_group_id)

    # TODO(refactor): Extract system prompt and persona detail fetching into a helper function
    system_prompt = get_system_prompt(simulation_group_id)
    if system_prompt is None:
        logger.error(f"Error fetching system prompt for simulation_group_id: {simulation_group_id}")
        return {
            'statusCode': 400,
            "headers": {
                "Content-Type": "application/json",
                "Access-Control-Allow-Headers": "*",
                "Access-Control-Allow-Origin": _get_cors_origin(event),
                "Access-Control-Allow-Methods": "*",
            },
            'body': json.dumps('Error fetching system prompt')
        }

    patient_name, patient_age, patient_prompt, llm_completion = get_persona_details(persona_id)
    if patient_name is None or patient_age is None or patient_prompt is None or llm_completion is None:
        logger.error(f"Error fetching persona details for persona_id: {persona_id}")
        return {
            'statusCode': 400,
            "headers": {
                "Content-Type": "application/json",
                "Access-Control-Allow-Headers": "*",
                "Access-Control-Allow-Origin": _get_cors_origin(event),
                "Access-Control-Allow-Methods": "*",
            },
            'body': json.dumps('Error fetching persona details')
        }

    body = {} if event.get("body") is None else json.loads(event.get("body"))
    question = body.get("message_content", "")
    
    logger.info("Request body: %d bytes, question length %d", len(event.get("body") or ""), len(question or ""))

    if not question:
        logger.info(f"Start of conversation. Creating conversation history table in DynamoDB.")
        student_query = get_initial_student_query(patient_name)
        is_initial_prompt = True
        # Cache key questions on first message for real-time matching
        try:
            cache_key_questions(
                session_id=session_id,
                simulation_group_id=simulation_group_id,
                persona_id=persona_id,
                embeddings_model=embeddings,
                table_name=TABLE_NAME,
            )
        except Exception as e:
            logger.error("Failed to cache key questions (%s)", type(e).__name__)
    else:
        logger.info("Processing student question (%d characters)", len(question))
        student_query = get_student_query(question)
        is_initial_prompt = False

    # ── Message Limit Check ──────────────────────────────────────────────
    # The same warm connection also answers whether matching has any key questions to work with.
    key_questions_assigned = True
    if not is_initial_prompt:
        try:
            conn = connect_to_db()
            cur = conn.cursor()
            cur.execute("""
                SELECT max_messages_per_chat FROM "simulation_groups"
                WHERE simulation_group_id = %s
            """, (simulation_group_id,))
            group_result = cur.fetchone()
            max_messages = group_result[0] if group_result else None

            if max_messages is not None:
                cur.execute("""
                    SELECT COUNT(*)::int AS count FROM "messages"
                    WHERE chat_id = %s AND sender_type = 'student'
                """, (session_id,))
                count_result = cur.fetchone()
                message_count = count_result[0] if count_result else 0

                if message_count >= max_messages:
                    logger.info(f"Message limit reached: {message_count}/{max_messages} for session {session_id}")
                    cur.close()
                    return {
                        'statusCode': 403,
                        "headers": {
                            "Content-Type": "application/json",
                            "Access-Control-Allow-Headers": "*",
                            "Access-Control-Allow-Origin": _get_cors_origin(event),
                            "Access-Control-Allow-Methods": "*",
                        },
                        'body': json.dumps({
                            "error": "Message limit reached",
                            "message": f"You have reached the maximum of {max_messages} messages for this conversation.",
                            "max_messages": max_messages,
                        })
                    }
            key_questions_assigned = has_key_questions(simulation_group_id, persona_id, cur)
            cur.close()
        except Exception as e:
            logger.warning("Error checking message limit (failing open) (%s)", type(e).__name__)
            # Fail open — allow the message through if limit check fails

    try:
        chat_config = _selected_config(session_id)
        key = chat_config["models"]["base"]
        output_guardrail = chat_config["output_guardrail"]
        llm = get_text_model(_text_deployment(key)).chat_model(streaming=stream)
        # Matching only has work to do when key questions are assigned; otherwise neither the matching model
        # nor the background job is configured, for typed and voice turns alike.
        match_turn = not is_initial_prompt and key_questions_assigned
        matching_llm = _matching_model() if match_turn else None
    except ModelSelectionError as exc:
        return generation_error(422, str(exc))
    except Exception as e:
        logger.error("Could not configure chat models (%s)", type(e).__name__)
        return generation_error(500, "Could not configure the conversation model.")

    # TODO(refactor): Extract vectorstore config assembly into a helper function
    try:
        logger.info("Retrieving vectorstore config.")
        db_secret = get_secret(DB_SECRET_NAME)
        vectorstore_config_dict = {
            'collection_name': persona_id,
            'dbname': db_secret["dbname"],
            'user': db_secret["username"],
            'password': db_secret["password"],
            'host': RDS_PROXY_ENDPOINT,
            'port': db_secret["port"]
        }
    except Exception as e:
        logger.error("Error retrieving vectorstore config (%s)", type(e).__name__)
        return {
            'statusCode': 500,
            "headers": {
                "Content-Type": "application/json",
                "Access-Control-Allow-Headers": "*",
                "Access-Control-Allow-Origin": _get_cors_origin(event),
                "Access-Control-Allow-Methods": "*",
            },
            'body': json.dumps('Error retrieving vectorstore config')
        }

    try:
        logger.info("Creating history-aware retriever.")

        history_aware_retriever = get_vectorstore_retriever(
            llm=llm,
            vectorstore_config_dict=vectorstore_config_dict,
            embeddings=embeddings
        )
    except Exception as e:
        logger.error("Error creating history-aware retriever (%s)", type(e).__name__)
        return {
            'statusCode': 500,
            "headers": {
                "Content-Type": "application/json",
                "Access-Control-Allow-Headers": "*",
                "Access-Control-Allow-Origin": _get_cors_origin(event),
                "Access-Control-Allow-Methods": "*",
            },
            'body': json.dumps('Error creating history-aware retriever')
        }

    try:
        logger.info("Generating response from the LLM.")
        
        logger.info("Calling get_response (query length %d)", len(student_query))
        response = get_response(
            query=student_query,
            patient_name=patient_name,
            llm=llm,
            history_aware_retriever=history_aware_retriever,
            table_name=TABLE_NAME,
            session_id=session_id,
            system_prompt=system_prompt,
            patient_age=patient_age,
            patient_prompt=patient_prompt,
            llm_completion=llm_completion,
            stream=stream,
            student_user_id=student_user_id,
            persona_id=persona_id,
            embeddings_model=embeddings if (match_turn or is_initial_prompt) else None,
            ddb_table_name=TABLE_NAME,
            is_initial_prompt=is_initial_prompt,
            key_question_threshold=org_thresholds["key_question_threshold"],
            matching_llm=matching_llm,
            simulation_group_id=simulation_group_id,
            output_guardrail=output_guardrail,
        )
    except Exception as e:
        logger.error("Error getting response (%s)", type(e).__name__)
        return {
            'statusCode': 500,
            "headers": {
                "Content-Type": "application/json",
                "Access-Control-Allow-Headers": "*",
                "Access-Control-Allow-Origin": _get_cors_origin(event),
                "Access-Control-Allow-Methods": "*",
            },
            'body': json.dumps("Internal server error")
        }



    if stream:
        logger.info("Returning streaming response.")
        return format_streaming_response(response, _get_cors_origin(event))
    else:
        # TODO(refactor): Extract response formatting into a helper function
        logger.info("Returning the generated response.")
        return {
            "statusCode": 200,
            "headers": {
                "Content-Type": "application/json",
                "Access-Control-Allow-Headers": "*",
                "Access-Control-Allow-Origin": _get_cors_origin(event),
                "Access-Control-Allow-Methods": "*",
            },
            "body": json.dumps({
                "llm_output": response.get("llm_output", "LLM failed to create response"),
                "llm_verdict": response.get("llm_verdict", "LLM failed to create verdict"),
            })
        }
