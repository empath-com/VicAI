"""Authorize API text generation before accessing conversation data."""

import hashlib
import logging
import re
from uuid import UUID

from botocore.exceptions import BotoCoreError, ClientError
import psycopg

logger = logging.getLogger(__name__)

_PLAYGROUND_SESSION = re.compile(r"test-[0-9]+-[a-z0-9]{0,8}")


def authorize_generation(connect, email, mode, session_id, group_id, persona_id, is_super_admin=False):
    """Return (HTTP error status or None, effective session ID or None)."""
    if not email:
        return 403, None
    try:
        group_id = UUID(group_id)
        persona_id = UUID(persona_id)
    except ValueError:
        return 403, None
    if mode == "test_system_prompt":
        if not _PLAYGROUND_SESSION.fullmatch(session_id):
            return 403, None
    else:
        try:
            chat_id = UUID(session_id)
        except ValueError:
            return 404, None

    staff_mode = mode in ("test_debrief", "test_system_prompt")
    try:
        with connect().cursor() as cur:
            if staff_mode:
                # Mirror staffGroupPredicate in cdk/lambda/lib/shared/authz.js: creators and
                # assignees keep organization-less groups, organization groups require the
                # caller's organization (denying stale access after a move), same-organization
                # admins and super admins (Cognito group) are allowed.
                cur.execute(
                    """
                    SELECT u.user_id
                    FROM simulation_groups sg
                    JOIN personas p ON p.simulation_group_id = sg.simulation_group_id AND p.persona_id = %s
                    LEFT JOIN users u ON u.user_email = %s
                    WHERE sg.simulation_group_id = %s
                      AND (%s OR (
                          ('instructor' = ANY(u.roles) OR 'admin' = ANY(u.roles))
                          AND (sg.organization_id IS NULL OR sg.organization_id = u.organization_id)
                          AND (
                              (sg.organization_id IS NOT NULL AND 'admin' = ANY(u.roles))
                              OR sg.created_by = u.user_id
                              OR EXISTS (
                                  SELECT 1 FROM group_instructors gi
                                  WHERE gi.simulation_group_id = sg.simulation_group_id
                                    AND gi.user_id = u.user_id
                              )
                              OR EXISTS (
                                  SELECT 1 FROM enrollments e
                                  WHERE e.simulation_group_id = sg.simulation_group_id
                                    AND e.user_id = u.user_id AND e.enrollment_type = 'instructor'
                              )
                          )
                      ))
                    """,
                    (persona_id, email, group_id, bool(is_super_admin)),
                )
                caller = cur.fetchone()
                if caller is None:
                    return 403, None
                if mode == "test_system_prompt":
                    # The UI's synthetic ID addresses DynamoDB history, not a
                    # chat row. Scope it so it can't address anyone else's history.
                    # Claim-only super admins have no users row, so fall back to the email.
                    scope = f"{caller[0] or email}:{group_id}:{persona_id}:{session_id}"
                    return None, "playground-" + hashlib.sha256(scope.encode()).hexdigest()

            cur.execute(
                """
                SELECT u.user_email, e.simulation_group_id, si.persona_id
                FROM chats c
                LEFT JOIN student_interactions si ON si.student_interaction_id = c.student_interaction_id
                LEFT JOIN enrollments e ON e.enrollment_id = si.enrollment_id
                LEFT JOIN users u ON u.user_id = e.user_id
                WHERE c.chat_id = %s
                """,
                (chat_id,),
            )
            chat = cur.fetchone()
    except (psycopg.Error, BotoCoreError, ClientError):
        logger.warning("Could not verify text generation authorization")
        return 403, None

    if chat is None:
        return 404, None
    if chat[1:] != (group_id, persona_id) or (not staff_mode and chat[0] != email):
        return 403, None
    return None, session_id


def message_belongs_to_chat(connect, message_id, session_id):
    """Bind the matching write target to the chat already authorized."""
    try:
        with connect().cursor() as cur:
            cur.execute(
                "SELECT 1 FROM messages WHERE message_id = %s AND chat_id = %s",
                (UUID(message_id), UUID(session_id)),
            )
            return cur.fetchone() is not None
    except ValueError:
        return False
    except (psycopg.Error, BotoCoreError, ClientError):
        logger.warning("Could not verify message authorization for text generation")
        return False
