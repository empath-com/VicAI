"""Authorize API text generation before accessing conversation data."""

import hashlib
import logging
import re
from uuid import UUID

from botocore.exceptions import BotoCoreError, ClientError
import psycopg

logger = logging.getLogger(__name__)

_PLAYGROUND_SESSION = re.compile(r"test-[0-9]+-[a-z0-9]{0,8}")


def authorize_generation(connect, email, mode, session_id, group_id, persona_id):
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
                # Match the instructor API: admins are organization-scoped;
                # instructors can be creators, assignees or instructor enrollees.
                cur.execute(
                    """
                    SELECT u.user_id
                    FROM users u
                    JOIN personas p ON p.persona_id = %s
                    JOIN simulation_groups sg ON sg.simulation_group_id = p.simulation_group_id
                    WHERE sg.simulation_group_id = %s AND u.user_email = %s
                      AND CASE WHEN 'admin' = ANY(u.roles)
                          THEN u.organization_id = sg.organization_id
                          ELSE 'instructor' = ANY(u.roles) AND (
                              sg.created_by = u.user_id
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
                      END
                    """,
                    (persona_id, group_id, email),
                )
                caller = cur.fetchone()
                if caller is None:
                    return 403, None
                if mode == "test_system_prompt":
                    # The UI's synthetic ID addresses DynamoDB history, not a
                    # chat row. Scope it so it can't address anyone else's history.
                    scope = f"{caller[0]}:{group_id}:{persona_id}:{session_id}"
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
