"""Shared client factories and pipeline logging."""

import json
import logging
import os

import boto3
import psycopg


logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)
logger.setLevel(logging.INFO)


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
