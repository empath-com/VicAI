import os
import json
import boto3
import logging
import psycopg2
from psycopg2 import extensions
from botocore.config import Config
from langchain_aws import BedrockEmbeddings

from helpers.vectorstore import get_vectorstore_retriever
from helpers.chat import get_bedrock_llm, get_initial_student_query, get_student_query, create_dynamodb_history_table, get_response, update_session_name, handle_empathy_evaluation
from helpers.conversation_analytics import evaluate_completed_conversation

# Set up basic logging
logging.basicConfig(level=logging.INFO)
logger = logging.getLogger()
logger.setLevel(logging.INFO)

# Environment variables
DB_SECRET_NAME = os.environ["SM_DB_CREDENTIALS"]
REGION = os.environ["REGION"]
RDS_PROXY_ENDPOINT = os.environ["RDS_PROXY_ENDPOINT"]
BEDROCK_LLM_PARAM = os.environ["BEDROCK_LLM_PARAM"]
EMPATHY_MODEL_PARAM = os.environ["EMPATHY_MODEL_PARAM"]
EMPATHY_SAMPLE_MODEL_PARAM = os.environ["EMPATHY_SAMPLE_MODEL_PARAM"]
EMBEDDING_MODEL_PARAM = os.environ["EMBEDDING_MODEL_PARAM"]
TABLE_NAME_PARAM = os.environ["TABLE_NAME_PARAM"]
APPSYNC_GRAPHQL_URL = os.environ.get("APPSYNC_GRAPHQL_URL", "")
CONVERSATION_ANALYTICS_MODEL_ID = os.environ.get(
    "CONVERSATION_ANALYTICS_MODEL_ID",
    "ca.amazon.nova-lite-v1:0",
)

# AWS Clients
secrets_manager_client = boto3.client("secretsmanager")
ssm_client = boto3.client("ssm", region_name=REGION)
bedrock_runtime = boto3.client("bedrock-runtime", region_name=REGION)
lambda_client = boto3.client(
    "lambda",
    region_name=REGION,
    config=Config(connect_timeout=5, read_timeout=10, retries={"max_attempts": 1}),
)

# Cached resources
connection = None
db_secret = None
db_secret_version = None # tracking secret version for rotation detection
BEDROCK_LLM_ID = None
EMPATHY_MODEL_ID = None
EMPATHY_SAMPLE_MODEL_ID = None
EMBEDDING_MODEL_ID = None
TABLE_NAME = None

# Cached embeddings instance
embeddings = None

def get_secret(secret_name, expect_json=True, force_refresh = False):
    global db_secret, db_secret_version
    if db_secret is None or force_refresh:
        try:
            response = secrets_manager_client.get_secret_value(SecretId=secret_name)
            new_version = response.get("VersionId")

            # rotation detection
            if db_secret_version and new_version != db_secret_version:
                logger.info(f"🔄 Secret rotation detected: {db_secret_version} -> {new_version}")
                global connection
                if connection:
                    try:
                        connection.close()
                    except:
                        pass
                    connection = None

            db_secret_version = new_version
            db_secret = json.loads(response["SecretString"]) if expect_json else response["SecretString"]
            logger.info(f"Secret loaded - version: {db_secret_version}")
        
        except json.JSONDecodeError as e:
            raise ValueError(f"Secret {secret_name} is not properly formatted as JSON.")
        except Exception as e:
            raise
    return db_secret


def get_parameter(param_name, cached_var):
    """
    Fetch a parameter value from Systems Manager Parameter Store.
    """
    if cached_var is None:
        try:
            response = ssm_client.get_parameter(Name=param_name, WithDecryption=True)
            cached_var = response["Parameter"]["Value"]
        except Exception as e:
            logger.error(f"Error fetching parameter {param_name}: {e}")
            raise
    return cached_var

def initialize_constants():
    global BEDROCK_LLM_ID, EMPATHY_MODEL_ID, EMPATHY_SAMPLE_MODEL_ID, EMBEDDING_MODEL_ID, TABLE_NAME, embeddings
    BEDROCK_LLM_ID = get_parameter(BEDROCK_LLM_PARAM, BEDROCK_LLM_ID)
    EMPATHY_MODEL_ID = get_parameter(EMPATHY_MODEL_PARAM, EMPATHY_MODEL_ID)
    EMPATHY_SAMPLE_MODEL_ID = get_parameter(EMPATHY_SAMPLE_MODEL_PARAM, EMPATHY_SAMPLE_MODEL_ID)
    EMBEDDING_MODEL_ID = get_parameter(EMBEDDING_MODEL_PARAM, EMBEDDING_MODEL_ID)
    TABLE_NAME = get_parameter(TABLE_NAME_PARAM, TABLE_NAME)

    if embeddings is None:
        embeddings = BedrockEmbeddings(
            model_id=EMBEDDING_MODEL_ID,
            client=bedrock_runtime,
            region_name=REGION,
        )
    
    create_dynamodb_history_table(TABLE_NAME)

def is_connection_alive(conn):
    # To test if the connection is actually usable
    if conn is None:
        return False
    try:
        if conn.closed:
            logger.info("Connection marked as closed")
            return False

        # checking transaction status - if in failed transaction, connection is bad
        if conn.status != extensions.STATUS_READY:
            logger.warning(f"Connection in bad state: {conn.status}")
            return False
        
        # Testing a simple query
        cur = conn.cursor()
        cur.execute("SELECT 1")
        cur.close()
        return True

    except (psycopg2.OperationalError, psycopg2.InterfaceError) as e:
        logger.warning(f"⚠️ Connection health check failed (network issue): {e}")
        return False
    except Exception as e:
        logger.warning(f"⚠️ Connection health check failed (unexpected): {e}")
        return False

def get_db_connection():
    # Get or create a database connection through RDS Proxy with health check
    global connection

    # checking if the existing connection is alive
    if connection and is_connection_alive(connection):
        logger.info("Reusing existing connection")
        return connection
    
    # Close the dead connection if it exists
    if connection:
        try:
            logger.warning("Closing dead connection...")
            connection.close()
        except:
            pass

        connection = None
    
    # Try to create new connection with fresh credentials
    max_retries = 2
    for attempt in range(max_retries):
        try:
            # Force refresh secret on retry (in case of rotation)
            force_refresh = (attempt > 0)
            secret = get_secret(DB_SECRET_NAME, force_refresh=force_refresh)
            
            logger.info(f"🔌 Creating new connection to RDS Proxy (attempt {attempt + 1}/{max_retries})")
            connection = psycopg2.connect(
                dbname=secret["dbname"],
                user=secret["username"],
                password=secret["password"],
                host=RDS_PROXY_ENDPOINT,
                port=secret["port"],
                connect_timeout=5
            )
            
            # ✅ CRITICAL: Enable autocommit to prevent transaction issues
            connection.autocommit = True
            
            logger.info("✅ Connected to database via RDS Proxy with autocommit enabled")
            return connection
            
        except psycopg2.OperationalError as e:
            error_msg = str(e).lower()
            
            # Check if it's an authentication error (possible rotation)
            if 'password' in error_msg or 'authentication' in error_msg:
                logger.warning(f"⚠️ Auth error on attempt {attempt + 1}, may be rotation: {e}")
                if attempt < max_retries - 1:
                    continue  # Retry with fresh credentials
            
            logger.error(f"❌ Failed to connect to database (attempt {attempt + 1}): {e}")
            connection = None
            
            if attempt == max_retries - 1:
                raise
                
        except Exception as e:
            logger.error(f"❌ Unexpected error connecting to database: {e}")
            connection = None
            raise
    
    raise Exception("Failed to establish database connection after all retries")


def get_group_prompt(simulation_group_id):
    # Fetch group prompt using shared connection
    cur = None

    try:
        conn = get_db_connection()
        cur = conn.cursor()
        
        cur.execute("""
            SELECT system_prompt
            FROM "simulation_groups"
            WHERE simulation_group_id = %s;
        """, (simulation_group_id,))

        result = cur.fetchone()
        logger.info(f"Query result: {result}")
        system_prompt = result[0] if result else None

        if system_prompt:
            logger.info(f"System prompt for simulation_group_id {simulation_group_id} found: {system_prompt}")
        else:
            logger.warning(f"No system prompt found for simulation_group_id {simulation_group_id}")

        return system_prompt

    except Exception as e:
        logger.error(f"Error fetching system prompt: {e}")
        # marking connection as bad so that it gets recreated
        global connection
        connection = None
        return None
    
    finally:
        if cur:
            try:
                cur.close()
            except:
                pass


def get_empathy_settings(simulation_group_id: str) -> tuple:
    """Return effective (empathy_enabled, empathy_tool) for a group.
    Uses group override tool when set, otherwise falls back to latest global tool.
    """
    try:
        from helpers.db_connection_manager import get_db_cursor
        with get_db_cursor() as cursor:
            cursor.execute(
                '''
                SELECT empathy_enabled, empathy_tool_override
                FROM "simulation_groups"
                WHERE simulation_group_id = %s
                ''',
                (simulation_group_id,)
            )
            row = cursor.fetchone()
            empathy_enabled = bool(row[0]) if row else False
            group_tool_override = row[1] if row else None

            _valid_tools = frozenset({"CARE", "CARE_RELAXED", "PRISM", "PRISM_RELAXED", "NURSE", "NURSE_RELAXED"})
            if group_tool_override in _valid_tools:
                empathy_tool = group_tool_override
            else:
                cursor.execute(
                    'SELECT empathy_tool FROM "empathy_prompt_history" ORDER BY created_at DESC LIMIT 1'
                )
                tool_row = cursor.fetchone()
                raw_tool = (tool_row[0] or "CARE") if tool_row else "CARE"
                empathy_tool = raw_tool if raw_tool in _valid_tools else "CARE"

        return empathy_enabled, empathy_tool
    except Exception as e:
        logger.error(f"Error fetching empathy settings for {simulation_group_id}: {e}")
        return False, "CARE"


def get_patient_details(patient_id):
    # Fetching patient details using shared connection
    cur = None

    try:
        conn = get_db_connection()
        cur = conn.cursor()
        logger.info("Connected to RDS instance!")
        cur.execute("""
            SELECT patient_name, patient_age, patient_prompt, llm_completion
            FROM "patients"
            WHERE patient_id = %s;
        """, (patient_id,))

        result = cur.fetchone()
        logger.info(f"Query result: {result}")

        if result:
            patient_name, patient_age, patient_prompt, llm_completion = result
            logger.info(f"✅ Patient details found for patient_id {patient_id}")
            return patient_name, patient_age, patient_prompt, llm_completion
        else:
            logger.warning(f"⚠️ No patient found for patient_id {patient_id}")
            return None, None, None, None

    except Exception as e:
        logger.error(f"Error fetching patient details: {e}")
        # mark connection as bad so it gets recreated
        global connection
        connection = None
        return None, None, None
    
    finally:
        if cur:
            try:
                cur.close()
            except:
                pass




def handler(event, context):
    # Main Lambda handler with proper initialization and error handling
    # Version: 2026-02-18-self-invocation-pattern
    logger.info("🚀 STREAMING FUNCTION STARTED - Text Generation Lambda function is called!")
    logger.info("🔧 EMPATHY EVALUATION SYSTEM LOADED")
    logger.info(f"📝 Event headers: {event.get('headers', {})}")
    logger.info(f"🔍 FULL EVENT: {json.dumps(event, default=str)}")

    if event.get("conversationAnalytics"):
        return handler_conversation_analytics(event)

    initialize_constants()
    
    # Determine which endpoint is being called
    path = event.get("path") or event.get("rawPath", "")
    logger.info(f"🛣️ REQUEST PATH: {path}")
    
    # Check if this is the empathy evaluation endpoint
    if "/empathy_evaluation" in path:
        logger.info("📊 ROUTING TO EMPATHY EVALUATION ENDPOINT")
        return handler_empathy_evaluation(event, context)
    else:
        logger.info("💬 ROUTING TO TEXT GENERATION ENDPOINT")
        return handler_text_generation(event, context)


def handler_conversation_analytics(event):
    """Analyze one completed session and persist its aggregate-only analytics snapshot."""
    session_id = event.get("session_id")
    if not session_id:
        raise ValueError("conversation analytics event requires session_id")

    try:
        conn = get_db_connection()
        with conn.cursor() as cursor:
            cursor.execute(
                """
                UPDATE conversation_analytics_jobs
                SET status = 'processing', attempts = attempts + 1, updated_at = CURRENT_TIMESTAMP
                WHERE session_id = %s AND status = 'pending'
                RETURNING session_id
                """,
                (session_id,),
            )
            if not cursor.fetchone():
                logger.info("Analytics job is already complete or unavailable: %s", session_id)
                return {"statusCode": 200, "body": json.dumps({"session_id": session_id, "status": "skipped"})}

            cursor.execute(
                """
                SELECT
                    s.active_duration_seconds,
                    COUNT(m.message_id) FILTER (WHERE m.student_sent) AS dialogue_turn_count,
                    EXTRACT(EPOCH FROM (MAX(m.time_sent) - MIN(m.time_sent)))::integer AS message_span_seconds,
                    json_agg(json_build_object(
                        'student_sent', m.student_sent,
                        'message_content', m.message_content
                    ) ORDER BY m.time_sent ASC) AS messages
                FROM sessions s
                LEFT JOIN messages m ON m.session_id = s.session_id
                WHERE s.session_id = %s AND s.completion_status = 'completed'
                GROUP BY s.session_id, s.active_duration_seconds
                """,
                (session_id,),
            )
            session_data = cursor.fetchone()

        if not session_data or not session_data[3]:
            raise ValueError("Completed session has no persisted messages")

        active_duration_seconds, dialogue_turn_count, message_span_seconds, messages = session_data
        transcript = "\n".join(
            f"{'Practitioner' if message['student_sent'] else 'Patient'}: {message['message_content']}"
            for message in messages
            if message["message_content"]
        )
        evaluation = evaluate_completed_conversation(
            transcript,
            {"client": bedrock_runtime, "model_id": CONVERSATION_ANALYTICS_MODEL_ID},
        )

        with conn.cursor() as cursor:
            cursor.execute(
                """
                INSERT INTO conversation_analytics_snapshots (
                    session_id,
                    rubric_version,
                    dialogue_turn_count,
                    message_span_seconds,
                    active_duration_seconds,
                    communication_score,
                    objective_achieved,
                    analysis_payload
                ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s::jsonb)
                ON CONFLICT (session_id) DO UPDATE SET
                    rubric_version = EXCLUDED.rubric_version,
                    evaluated_at = CURRENT_TIMESTAMP,
                    dialogue_turn_count = EXCLUDED.dialogue_turn_count,
                    message_span_seconds = EXCLUDED.message_span_seconds,
                    active_duration_seconds = EXCLUDED.active_duration_seconds,
                    communication_score = EXCLUDED.communication_score,
                    objective_achieved = EXCLUDED.objective_achieved,
                    analysis_payload = EXCLUDED.analysis_payload
                """,
                (
                    session_id,
                    evaluation["rubric_version"],
                    dialogue_turn_count or 0,
                    message_span_seconds,
                    active_duration_seconds or 0,
                    evaluation["communication_score"],
                    evaluation["objective_achieved"],
                    json.dumps({"rubric_version": evaluation["rubric_version"]}),
                ),
            )
            for metric_key, metric_count in evaluation["metrics"].items():
                cursor.execute(
                    """
                    INSERT INTO conversation_metric_counts (session_id, metric_key, metric_count)
                    VALUES (%s, %s, %s)
                    ON CONFLICT (session_id, metric_key) DO UPDATE SET metric_count = EXCLUDED.metric_count
                    """,
                    (session_id, metric_key, metric_count),
                )
            cursor.execute("DELETE FROM conversation_recommendation_topics WHERE session_id = %s", (session_id,))
            for topic_key in evaluation["recommendation_topics"]:
                cursor.execute(
                    "INSERT INTO conversation_recommendation_topics (session_id, topic_key) VALUES (%s, %s)",
                    (session_id, topic_key),
                )
            cursor.execute(
                """
                UPDATE conversation_analytics_jobs
                SET status = 'completed', last_error = NULL, updated_at = CURRENT_TIMESTAMP
                WHERE session_id = %s
                """,
                (session_id,),
            )

        logger.info("Completed terminal conversation analytics for session %s", session_id)
        return {"statusCode": 200, "body": json.dumps({"session_id": session_id, "status": "completed"})}
    except Exception as error:
        logger.exception("Conversation analytics failed for session %s", session_id)
        try:
            conn = get_db_connection()
            with conn.cursor() as cursor:
                cursor.execute(
                    """
                    UPDATE conversation_analytics_jobs
                    SET status = CASE WHEN attempts >= 3 THEN 'failed' ELSE 'pending' END,
                        last_error = %s,
                        updated_at = CURRENT_TIMESTAMP
                    WHERE session_id = %s
                    """,
                    (str(error)[:2000], session_id),
                )
        except Exception:
            logger.exception("Could not restore analytics job to pending state for session %s", session_id)
        raise

def handler_empathy_evaluation(event, context):
    """Handler for the /student/empathy_evaluation endpoint"""
    logger.info("🧠 EMPATHY EVALUATION HANDLER STARTED")
    
    try:
        initialize_constants()
        get_db_connection()
        
        query_params = event.get("queryStringParameters", {}) or {}
        
        # Extract required parameters
        simulation_group_id = query_params.get("simulation_group_id", "")
        session_id = query_params.get("session_id", "")
        patient_id = query_params.get("patient_id", "")
        # Optional: when provided, the evaluation result is persisted to that message row
        message_id = query_params.get("message_id") or None

        if not all([simulation_group_id, session_id, patient_id]):
            return {
                'statusCode': 400,
                "headers": {
                    "Content-Type": "application/json",
                    "Access-Control-Allow-Headers": "*",
                    "Access-Control-Allow-Origin": "*",
                    "Access-Control-Allow-Methods": "*",
                },
                'body': json.dumps({"error": "Missing required parameters: simulation_group_id, session_id, patient_id"})
            }
        
        # Get optional message_content from request body
        message_content = ""
        if event.get("body"):
            try:
                body = json.loads(event.get("body"))
                message_content = body.get("message_content", "")
            except json.JSONDecodeError:
                logger.warning("Failed to parse request body")
        
        # Get patient details for context
        patient_name, patient_age, patient_prompt, llm_completion = get_patient_details(patient_id)
        if patient_name is None:
            return {
                'statusCode': 400,
                "headers": {
                    "Content-Type": "application/json",
                    "Access-Control-Allow-Headers": "*",
                    "Access-Control-Allow-Origin": "*",
                    "Access-Control-Allow-Methods": "*",
                },
                'body': json.dumps({"error": "Patient not found"})
            }

        _, empathy_tool = get_empathy_settings(simulation_group_id)

        # Get bedrock client
        bedrock_client = {
            "client": bedrock_runtime,
            "model_id": EMPATHY_MODEL_ID
        }
        sample_bedrock_client = {
            "client": bedrock_runtime,
            "model_id": EMPATHY_SAMPLE_MODEL_ID
        }

        # Call empathy evaluation handler
        result = handle_empathy_evaluation(
            session_id=session_id,
            patient_id=patient_id,
            message_content=message_content,
            bedrock_client=bedrock_client,
            sample_bedrock_client=sample_bedrock_client,
            patient_prompt=patient_prompt or "",
            message_id=message_id,
            empathy_tool=empathy_tool,
            simulation_group_id=simulation_group_id,
        )
        
        if result.get("statusCode") != 200:
            return {
                'statusCode': result.get("statusCode", 500),
                "headers": {
                    "Content-Type": "application/json",
                    "Access-Control-Allow-Headers": "*",
                    "Access-Control-Allow-Origin": "*",
                    "Access-Control-Allow-Methods": "*",
                },
                'body': result.get("body")
            }
        
        # Parse and return successful response
        body_data = json.loads(result.get("body", "{}"))
        return {
            'statusCode': 200,
            "headers": {
                "Content-Type": "application/json",
                "Access-Control-Allow-Headers": "*",
                "Access-Control-Allow-Origin": "*",
                "Access-Control-Allow-Methods": "*",
            },
            'body': json.dumps(body_data)
        }
    
    except Exception as e:
        logger.error(f"❌ Error in empathy evaluation handler: {e}")
        logger.exception("Full traceback:")
        return {
            "statusCode": 500,
            "headers": {
                "Content-Type": "application/json",
                "Access-Control-Allow-Headers": "*",
                "Access-Control-Allow-Origin": "*",
                "Access-Control-Allow-Methods": "*"
            },
            "body": json.dumps({"error": f"Internal Server Error: {str(e)}"})
        }

def handler_text_generation(event, context):
    """Handler for the /student/text_generation endpoint"""
    logger.info("💬 TEXT GENERATION HANDLER STARTED")

    # Check if this is an async self-invocation
    is_async_invocation = event.get("asyncInvocation", False)
    logger.info(f"🔍 Is async invocation: {is_async_invocation}")

    try:
        # Extract the user's Cognito token from the API Gateway event or async payload
        auth_token = None

        # For async invocations, token is passed in the payload
        if is_async_invocation and 'cognitoToken' in event:
            auth_token = event['cognitoToken']
            logger.info(f"🎫 Retrieved Cognito token from async payload: {auth_token[:30]}...")
        elif 'headers' in event:
            headers = event['headers']
            auth_token = headers.get('Authorization') or headers.get('authorization')
            logger.info(f"🔍 Found headers: {list(headers.keys())}")

        # Extract parameters from async payload or query string
        if is_async_invocation:
            simulation_group_id = event.get("simulation_group_id", "")
            session_id = event.get("session_id", "")
            patient_id = event.get("patient_id", "")
            session_name = event.get("session_name", "New Chat")
            message_id = event.get("message_id") or None
        else:
            query_params = event.get("queryStringParameters", {}) or {}
            simulation_group_id = query_params.get("simulation_group_id", "")
            session_id = query_params.get("session_id", "")
            patient_id = query_params.get("patient_id", "")
            session_name = query_params.get("session_name", "New Chat")
            message_id = query_params.get("message_id") or None

        if not simulation_group_id or not session_id or not patient_id:
            return {
                'statusCode': 400,
                "headers": {
                    "Content-Type": "application/json",
                    "Access-Control-Allow-Headers": "*",
                    "Access-Control-Allow-Origin": "*",
                    "Access-Control-Allow-Methods": "*",
                },
                'body': json.dumps("Missing required parameters: simulation_group_id, session_id, or patient_id")
            }

        # Parse body/question before deciding whether to short-circuit for streaming
        body = {}
        if is_async_invocation:
            body = {"message_content": event.get("message_content", "")}
        elif event.get("body") is not None:
            body = json.loads(event.get("body"))
        question = body.get("message_content", "")

        # Check if streaming is requested
        if is_async_invocation:
            stream = event.get("stream", False)
        else:
            stream = (event.get("queryStringParameters", {}) or {}).get("stream", "false").lower() == "true"

        # If streaming is requested and this is the initial call (not async invocation),
        # invoke ourselves asynchronously and return 200 immediately — before any DB work.
        # The async invocation will redo all initialization and DB queries on its own container.
        if stream and not is_async_invocation:
            logger.info("📤 SELF-INVOCATION: Invoking Lambda asynchronously for streaming")

            async_payload = {
                "asyncInvocation": True,
                "cognitoToken": auth_token,
                "simulation_group_id": simulation_group_id,
                "session_id": session_id,
                "patient_id": patient_id,
                "session_name": session_name,
                "message_content": question,
                "message_id": message_id,
                "stream": True
            }

            try:
                invoke_response = lambda_client.invoke(
                    FunctionName=context.function_name,
                    InvocationType='Event',  # Async invocation
                    Payload=json.dumps(async_payload)
                )
                invoke_status = invoke_response.get("StatusCode")
                logger.info(f"✅ SELF-INVOCATION: Invoked {context.function_name} asynchronously — StatusCode={invoke_status}")
                if invoke_status == 429:
                    logger.error("❌ SELF-INVOCATION THROTTLED: async Lambda was not started (concurrency limit reached)")

                return {
                    "statusCode": 200,
                    "headers": {
                        "Content-Type": "application/json",
                        "Access-Control-Allow-Headers": "*",
                        "Access-Control-Allow-Origin": "*",
                        "Access-Control-Allow-Methods": "*",
                    },
                    "body": json.dumps({
                        "message": "Streaming started",
                        "session_id": session_id
                    })
                }
            except Exception as e:
                logger.error(f"❌ SELF-INVOCATION ERROR: Failed to invoke Lambda asynchronously: {e}")
                return {
                    'statusCode': 500,
                    "headers": {
                        "Content-Type": "application/json",
                        "Access-Control-Allow-Headers": "*",
                        "Access-Control-Allow-Origin": "*",
                        "Access-Control-Allow-Methods": "*",
                    },
                    'body': json.dumps(f'Error starting streaming: {str(e)}')
                }

        # Non-streaming path or async invocation: initialize cached resources and DB connection
        initialize_constants()
        get_db_connection()

        if auth_token:
            logger.info(f"🎫 Raw auth token: {auth_token[:30]}...")
            jwt_token = auth_token[7:] if auth_token.startswith('Bearer ') else auth_token
            import helpers.chat
            helpers.chat.get_cognito_token.current_token = f"Bearer {jwt_token}"
            logger.info(f"✅ Cognito JWT token extracted and stored: Bearer {jwt_token[:20]}...")
        else:
            logger.warning(f"❌ No Authorization header found. Available headers: {list(event.get('headers', {}).keys()) if 'headers' in event else 'No headers'}")

        group_prompt = get_group_prompt(simulation_group_id)
        if group_prompt is None:
            logger.error(f"Error fetching group prompt for simulation_group_id: {simulation_group_id}")
            return {
                'statusCode': 400,
                "headers": {
                    "Content-Type": "application/json",
                    "Access-Control-Allow-Headers": "*",
                    "Access-Control-Allow-Origin": "*",
                    "Access-Control-Allow-Methods": "*",
                },
                'body': json.dumps('Error fetching group prompt')
            }

        patient_name, patient_age, patient_prompt, llm_completion = get_patient_details(patient_id)
        if patient_name is None or patient_age is None or patient_prompt is None or llm_completion is None:
            return {
                'statusCode': 400,
                "headers": {
                    "Content-Type": "application/json",
                    "Access-Control-Allow-Headers": "*",
                    "Access-Control-Allow-Origin": "*",
                    "Access-Control-Allow-Methods": "*",
                },
                'body': json.dumps('Error fetching patient details')
            }

        logger.info(f"🔍 RAW BODY: {event.get('body')}")
        logger.info(f"🔍 PARSED BODY: {body}")
        logger.info(f"🔍 QUESTION: '{question}'")

        if not question:
            logger.info(f"Start of conversation. Creating conversation history table in DynamoDB.")
            student_query = get_initial_student_query(patient_name)
        else:
            logger.info(f"Processing student question: {question}")
            student_query = get_student_query(question)

        logger.info(f"🔍 FINAL STUDENT QUERY: '{student_query}'")

        # Continue with normal processing (async invocation handling streaming)
        logger.info(f"🔄 CONTINUING NORMAL PROCESSING: stream={stream}, is_async={is_async_invocation}")
        
        try:
            logger.info("Creating Bedrock LLM instance.")
            llm = get_bedrock_llm(bedrock_llm_id=BEDROCK_LLM_ID, streaming=stream)
        except Exception as e:
            logger.error(f"Error getting LLM from Bedrock: {e}")
            return {
                'statusCode': 500,
                "headers": {
                    "Content-Type": "application/json",
                    "Access-Control-Allow-Headers": "*",
                    "Access-Control-Allow-Origin": "*",
                    "Access-Control-Allow-Methods": "*",
                },
                'body': json.dumps('Error getting LLM from Bedrock')
            }

        try:
            logger.info("Retrieving vectorstore config.")
            db_secret = get_secret(DB_SECRET_NAME)
            vectorstore_config_dict = {
                'collection_name': patient_id,
                'dbname': db_secret["dbname"],
                'user': db_secret["username"],
                'password': db_secret["password"],
                'host': RDS_PROXY_ENDPOINT,
                'port': db_secret["port"]
            }
        except Exception as e:
            logger.error(f"Error retrieving vectorstore config: {e}")
            return {
                'statusCode': 500,
                "headers": {
                    "Content-Type": "application/json",
                    "Access-Control-Allow-Headers": "*",
                    "Access-Control-Allow-Origin": "*",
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
            logger.error(f"Error creating history-aware retriever: {e}")
            return {
                'statusCode': 500,
                "headers": {
                    "Content-Type": "application/json",
                    "Access-Control-Allow-Headers": "*",
                    "Access-Control-Allow-Origin": "*",
                    "Access-Control-Allow-Methods": "*",
                },
                'body': json.dumps('Error creating history-aware retriever')
            }

        try:
            logger.info("Generating response from the LLM.")
            
            logger.info(f"🚀 CALLING get_response with query: '{student_query}'")
            bedrock_client = {"client": bedrock_runtime, "model_id": EMPATHY_MODEL_ID}
            sample_bedrock_client = {"client": bedrock_runtime, "model_id": EMPATHY_SAMPLE_MODEL_ID}
            empathy_enabled, empathy_tool = get_empathy_settings(simulation_group_id)
            response = get_response(
                query=student_query,
                simulation_group_id=simulation_group_id,
                patient_name=patient_name,
                llm=llm,
                history_aware_retriever=history_aware_retriever,
                table_name=TABLE_NAME,
                session_id=session_id,
                group_prompt=group_prompt,
                patient_age=patient_age,
                patient_prompt=patient_prompt,
                llm_completion=llm_completion,
                stream=stream,
                bedrock_client=bedrock_client,
                sample_bedrock_client=sample_bedrock_client,
                empathy_enabled=empathy_enabled,
                empathy_tool=empathy_tool,
                current_session_name=session_name,
                message_id=message_id,
            )
        except Exception as e:
            logger.error(f"Error getting response: {e}")
            logger.exception("Full error details:")
            return {
                'statusCode': 500,
                "headers": {
                    "Content-Type": "application/json",
                    "Access-Control-Allow-Headers": "*",
                    "Access-Control-Allow-Origin": "*",
                    "Access-Control-Allow-Methods": "*",
                },
                'body': json.dumps(f'Error getting response: {str(e)}')
            }

        try:
            logger.info("Updating session name if this is the first exchange between the LLM and student")
            potential_session_name = update_session_name(
                TABLE_NAME, session_id, BEDROCK_LLM_ID, patient_name, session_name)
            if potential_session_name:
                logger.info("This is the first exchange between the LLM and student. Updating session name.")
                session_name = potential_session_name
            else:
                logger.info("Not the first exchange between the LLM and student. Session name remains the same.")
        except Exception as e:
            logger.error(f"Error updating session name: {e}")
            session_name = "New Chat"
        


        if stream:
            logger.info("✅ Streaming response completed via AppSync.")
            # For async invocations handling streaming, we don't return to API Gateway
            # The response was already streamed to AppSync
            return {
                "statusCode": 200,
                "headers": {
                    "Content-Type": "application/json",
                },
                "body": json.dumps({
                    "message": "Streaming completed",
                    "session_id": session_id,
                    "session_name": response.get("session_name", session_name)
                })
            }
        else:
            logger.info("Returning the generated response.")
            empathy_eval = response.get('empathy_evaluation', None)
            logger.info(f"LLM RESPONSE: {empathy_eval}")
            return {
                "statusCode": 200,
                "headers": {
                    "Content-Type": "application/json",
                    "Access-Control-Allow-Headers": "*",
                    "Access-Control-Allow-Origin": "*",
                    "Access-Control-Allow-Methods": "*",
                },
                "body": json.dumps({
                    "session_name": response.get("session_name", session_name),
                    "llm_output": response.get("llm_output", "LLM failed to create response"),
                    "llm_verdict": response.get("llm_verdict", "LLM failed to create verdict"),
                    "empathy_evaluation": response.get("empathy_evaluation", None)
                })
            }
    
    except Exception as e:
        logger.error(f"Unhandled error in text generation handler: {e}")
        logger.exception("Full traceback: ")
        return {
            "statusCode": 500,
            "headers": {
                "Content-Type": "application/json",
                "Access-Control-Allow-Headers": "*",
                "Access-Control-Allow-Origin": "*",
                "Access-Control-Allow-Methods": "*"
            },
            "body": json.dumps(
                f'Internal Server Error: {str(e)}'
            )  
        }