"""Text stream event delivery."""

import json
import os

import boto3

from helpers.clients import logger


# Stream callback URL — when set, publish_stream_event() POSTs chunks here
# instead of AppSync. Set by main.py from the trusted SSM parameter.
_stream_callback_url: str | None = None

def set_stream_callback_url(url: str | None):
    """Set the callback URL for streaming events. Called by main.py per request."""
    global _stream_callback_url
    _stream_callback_url = url

# Shared token for authenticating POSTs to /stream-callback. Loaded once at
# cold start so every invocation pays only a dict lookup, not a network call.
def _load_stream_callback_token() -> str | None:
    secret_name = os.environ.get("SM_STREAM_CALLBACK_SECRET")
    if not secret_name:
        return None
    try:
        sm = boto3.client("secretsmanager")
        return sm.get_secret_value(SecretId=secret_name)["SecretString"]
    except Exception as e:
        logger.error(f"Failed to load stream callback secret: {e}")
        return None

_stream_callback_token: str | None = _load_stream_callback_token()


def get_cognito_token():
    """Get the current user's Cognito JWT token from the Lambda event context."""
    token = getattr(get_cognito_token, 'current_token', None)
    if token:
        logger.info(f"✅ Found Cognito JWT token: {token[:20]}...")
        return token
    else:
        logger.error("❌ No Cognito token available in context")
        return None

def publish_to_appsync(session_id: str, data: dict):
    """Publish a streaming event to the frontend.

    When a stream callback URL is configured (ECS Socket.IO server), POST the
    event there — this is a fast, VPC-internal call with no auth overhead.
    Otherwise fall back to the legacy AppSync GraphQL mutation path.
    """
    import requests
    import json
    import os

    # ── Fast path: ECS callback ──────────────────────────────────────────
    if _stream_callback_url:
        try:
            headers = {"x-callback-token": _stream_callback_token} if _stream_callback_token else {}
            requests.post(
                f"{_stream_callback_url}/stream-callback",
                json={"session_id": session_id, "data": data},
                headers=headers,
                timeout=5,
                allow_redirects=False,
            )
        except Exception as e:
            logger.error(f"Failed to POST stream event to callback URL: {e}")
        return

    # ── Legacy path: AppSync ─────────────────────────────────────────────
    try:
        appsync_url = os.environ.get('APPSYNC_GRAPHQL_URL')
        if not appsync_url:
            logger.error("AppSync GraphQL URL not available in environment")
            return

        mutation = """
        mutation PublishTextStream($sessionId: String!, $data: AWSJSON!) {
            publishTextStream(sessionId: $sessionId, data: $data) {
                sessionId
                data
            }
        }
        """

        payload = {
            'query': mutation,
            'variables': {
                'sessionId': session_id,
                'data': json.dumps(data)
            }
        }

        token = get_cognito_token()
        if not token:
            logger.error("No Cognito token available for AppSync authentication")
            return

        headers = {
            'Content-Type': 'application/json',
            'Accept': 'application/json',
            'Authorization': token
        }

        response = requests.post(appsync_url, data=json.dumps(payload), headers=headers)

        if response.status_code != 200:
            logger.error(f"AppSync publish failed: {response.status_code}")

    except Exception as e:
        logger.error(f"Failed to publish to AppSync: {e}")
        logger.exception("Full AppSync error:")


def format_streaming_response(response, cors_origin):
    return {
        "statusCode": 200,
        "headers": {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "Access-Control-Allow-Headers": "*",
            "Access-Control-Allow-Origin": cors_origin,
            "Access-Control-Allow-Methods": "*",
        },
        "body": json.dumps(response),
        "isBase64Encoded": False
    }
