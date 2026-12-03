"""Shared client factories and pipeline logging."""

import json
import logging
import os

import boto3
import psycopg
from langchain_aws import ChatBedrock


logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)
logger.setLevel(logging.INFO)


def get_bedrock_llm(
    bedrock_llm_id: str,
    temperature: float = 0,
    streaming: bool = False
) -> ChatBedrock:
    """
    Retrieve a Bedrock LLM instance.
    
    Guardrails are NOT applied at the LLM level to avoid blocking the
    trusted system prompt. Instead, use apply_text_guardrail() to screen
    student input before the LLM call and AI output after.
    """
    # Hardcoded to us-east-1 where Claude Sonnet 4.6 is available
    region = 'us-east-1'
    
    base_kwargs = {
        "model_id": bedrock_llm_id,
        "model_kwargs": dict(temperature=temperature),
        "streaming": streaming,
        "region_name": region
    }
    
    return ChatBedrock(**base_kwargs)


def _get_db_connection():
    """Create a fresh DB connection using environment credentials."""
    secrets_client = boto3.client('secretsmanager')
    db_secret_name = os.environ.get('SM_DB_CREDENTIALS')
    rds_endpoint = os.environ.get('RDS_PROXY_ENDPOINT')

    secret_response = secrets_client.get_secret_value(SecretId=db_secret_name)
    secret = json.loads(secret_response['SecretString'])

    return psycopg.connect(
        host=rds_endpoint,
        port=secret['port'],
        dbname=secret['dbname'],
        user=secret['username'],
        password=secret['password']
    )
