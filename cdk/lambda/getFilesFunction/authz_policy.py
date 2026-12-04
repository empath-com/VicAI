"""Caller authorization shared by the standalone Python Lambdas.

Mirrors staffGroupPredicate and the student access rules in
cdk/lambda/lib/shared/authz.js. Every Lambda is packaged from its own asset
directory, so each ships an identical copy of this file;
tests/test_lambda_authz_policy.py asserts the copies stay byte-identical.
Every check fails closed: malformed IDs and database errors deny access.
"""

import json
import logging
from collections import namedtuple
from uuid import UUID

logger = logging.getLogger(__name__)

Caller = namedtuple("Caller", "email super_admin area")

# Staff: assigned/creator instructors (organization-less groups keep legacy access),
# same-organization admins and super admins. Stale access after an organization
# move is denied for groups that belong to an organization.
_STAFF_PREDICATE = """(
    %(super_admin)s OR (
        ('instructor' = ANY(u.roles) OR 'admin' = ANY(u.roles))
        AND (sg.organization_id IS NULL OR sg.organization_id = u.organization_id)
        AND (
            (sg.organization_id IS NOT NULL AND 'admin' = ANY(u.roles))
            OR sg.created_by = u.user_id
            OR EXISTS (
                SELECT 1 FROM group_instructors gi
                WHERE gi.simulation_group_id = sg.simulation_group_id AND gi.user_id = u.user_id
            )
            OR EXISTS (
                SELECT 1 FROM enrollments e
                WHERE e.simulation_group_id = sg.simulation_group_id AND e.user_id = u.user_id
                  AND e.enrollment_type = 'instructor'
            )
        )
    )
)"""

# Students: enrollment first, then a same-organization admin or a super admin.
_STUDENT_PREDICATE = """(
    %(super_admin)s
    OR EXISTS (
        SELECT 1 FROM enrollments e
        WHERE e.simulation_group_id = sg.simulation_group_id AND e.user_id = u.user_id
    )
    OR (sg.organization_id IS NOT NULL AND sg.organization_id = u.organization_id
        AND 'admin' = ANY(u.roles))
)"""

_PERSONA_BINDING = """
      AND EXISTS (
          SELECT 1 FROM personas p
          WHERE p.persona_id = %(persona_id)s AND p.simulation_group_id = sg.simulation_group_id
      )"""

_GROUP_QUERY = """
    SELECT sg.simulation_group_id
    FROM simulation_groups sg
    LEFT JOIN users u ON u.user_email = %(email)s
    WHERE sg.simulation_group_id = %(group_id)s
      AND {predicate}{binding}
"""

_SESSION_QUERY = """
    SELECT c.chat_id
    FROM chats c
    JOIN student_interactions si ON si.student_interaction_id = c.student_interaction_id
    JOIN enrollments e ON e.enrollment_id = si.enrollment_id
    JOIN personas p ON p.persona_id = si.persona_id AND p.simulation_group_id = e.simulation_group_id
    JOIN simulation_groups sg ON sg.simulation_group_id = e.simulation_group_id
    LEFT JOIN users u ON u.user_email = %(email)s
    WHERE c.chat_id = %(session_id)s
      AND (
          %(super_admin)s
          OR e.user_id = u.user_id
          OR (sg.organization_id IS NOT NULL AND sg.organization_id = u.organization_id
              AND 'admin' = ANY(u.roles))
      )
"""


def route_area(event):
    """Return 'instructor' or 'student' from the API route, else None."""
    for value in (event.get("resource"), event.get("path")):
        for segment in (value or "").split("/"):
            if segment in ("instructor", "student"):
                return segment
    return None


def caller_from_event(event):
    authorizer = (event.get("requestContext") or {}).get("authorizer") or {}
    groups = authorizer.get("cognitoGroups") or []
    if isinstance(groups, str):
        try:
            groups = json.loads(groups)
        except ValueError:
            groups = []
    return Caller(
        email=authorizer.get("email") or "",
        super_admin=isinstance(groups, list) and "superadmin" in groups,
        area=route_area(event),
    )


def _row(conn, sql, params):
    try:
        cur = conn.cursor()
        try:
            cur.execute(sql, params)
            return cur.fetchone()
        finally:
            cur.close()
    except Exception as error:
        logger.warning("Authorization lookup failed: %s", type(error).__name__)
        try:
            conn.rollback()
        except Exception:
            pass
        return None


def _normalize(*ids):
    try:
        return [str(UUID(str(value))) for value in ids]
    except ValueError:
        return None


def _authorize_group(conn, caller, predicate, group_id, persona_id):
    if not caller.email:
        return False
    ids = _normalize(group_id) if persona_id is None else _normalize(group_id, persona_id)
    if ids is None:
        return False
    params = {"email": caller.email, "super_admin": caller.super_admin, "group_id": ids[0]}
    binding = ""
    if persona_id is not None:
        params["persona_id"] = ids[1]
        binding = _PERSONA_BINDING
    sql = _GROUP_QUERY.format(predicate=predicate, binding=binding)
    return _row(conn, sql, params) is not None


def authorize_staff(conn, caller, group_id, persona_id=None):
    """Instructor-route access to a group, optionally bound to a persona in it."""
    return _authorize_group(conn, caller, _STAFF_PREDICATE, group_id, persona_id)


def authorize_student(conn, caller, group_id, persona_id=None):
    """Student-route access to a group, optionally bound to a persona in it."""
    return _authorize_group(conn, caller, _STUDENT_PREDICATE, group_id, persona_id)


def authorize_for_route(conn, caller, group_id, persona_id=None):
    """Dispatch on the API route; an unknown route is denied."""
    if caller.area == "instructor":
        return authorize_staff(conn, caller, group_id, persona_id)
    if caller.area == "student":
        return authorize_student(conn, caller, group_id, persona_id)
    return False


def authorize_session_owner_or_admin(conn, caller, session_id):
    """Session owner, same-organization admin of its group, or super admin."""
    if not caller.email:
        return False
    ids = _normalize(session_id)
    if ids is None:
        return False
    params = {"email": caller.email, "super_admin": caller.super_admin, "session_id": ids[0]}
    return _row(conn, _SESSION_QUERY, params) is not None
