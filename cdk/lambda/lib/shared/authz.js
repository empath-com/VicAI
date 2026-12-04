"use strict";

/**
 * Centralized Authorization Module
 *
 * Provides helper functions to verify resource ownership before allowing access.
 * All functions follow a fail-closed pattern: any database error returns { authorized: false }.
 */

/**
 * Verify that the authenticated user owns the given chat session.
 * Joins chats → student_interactions → enrollments → users to confirm ownership.
 *
 * @param {object} sqlConnection - postgres tagged template connection
 * @param {string} sessionId - The chat_id to verify ownership of
 * @param {string} userEmail - The authenticated user's email
 * @returns {Promise<{authorized: boolean, userId?: string}>}
 */
async function verifySessionOwnership(sqlConnection, sessionId, userEmail) {
  try {
    const result = await sqlConnection`
      SELECT u.user_id
      FROM chats c
      JOIN student_interactions si ON si.student_interaction_id = c.student_interaction_id
      JOIN enrollments e ON e.enrollment_id = si.enrollment_id
      JOIN personas p ON p.persona_id = si.persona_id AND p.simulation_group_id = e.simulation_group_id
      JOIN users u ON u.user_id = e.user_id
      WHERE c.chat_id = ${sessionId}
        AND u.user_email = ${userEmail};
    `;

    if (result.length > 0) {
      return { authorized: true, userId: result[0].user_id };
    }
    return { authorized: false };
  } catch (error) {
    return { authorized: false };
  }
}

/**
 * Verify that the authenticated instructor owns or is assigned to the given simulation group.
 * Checks if the user either created the group (simulation_groups.created_by)
 * or is assigned via the group_instructors table.
 *
 * @param {object} sqlConnection - postgres tagged template connection
 * @param {string} simulationGroupId - The simulation_group_id to verify ownership of
 * @param {string} userEmail - The authenticated user's email
 * @returns {Promise<{authorized: boolean}>}
 */
async function verifyGroupOwnership(sqlConnection, simulationGroupId, userEmail) {
  try {
    const result = await sqlConnection`
      SELECT 1
      FROM users u
      WHERE u.user_email = ${userEmail}
        AND (
          EXISTS (
            SELECT 1 FROM simulation_groups sg
            WHERE sg.simulation_group_id = ${simulationGroupId}
              AND sg.created_by = u.user_id
          )
          OR EXISTS (
            SELECT 1 FROM group_instructors gi
            WHERE gi.simulation_group_id = ${simulationGroupId}
              AND gi.user_id = u.user_id
          )
          OR EXISTS (
            SELECT 1 FROM enrollments e
            WHERE e.simulation_group_id = ${simulationGroupId}
              AND e.user_id = u.user_id
              AND e.enrollment_type = 'instructor'
          )
        );
    `;

    return { authorized: result.length > 0 };
  } catch (error) {
    return { authorized: false };
  }
}

/**
 * Verify that the authenticated user has an active enrollment in the given simulation group.
 *
 * @param {object} sqlConnection - postgres tagged template connection
 * @param {string} simulationGroupId - The simulation_group_id to check enrollment for
 * @param {string} userEmail - The authenticated user's email
 * @returns {Promise<{authorized: boolean, enrollmentId?: string}>}
 */
async function verifyEnrollment(sqlConnection, simulationGroupId, userEmail) {
  try {
    const result = await sqlConnection`
      SELECT e.enrollment_id
      FROM enrollments e
      JOIN users u ON u.user_id = e.user_id
      WHERE e.simulation_group_id = ${simulationGroupId}
        AND u.user_email = ${userEmail};
    `;

    if (result.length > 0) {
      return { authorized: true, enrollmentId: result[0].enrollment_id };
    }
    return { authorized: false };
  } catch (error) {
    return { authorized: false };
  }
}

/**
 * Verify that the authenticated instructor owns or is assigned to the group
 * that the given persona belongs to.
 * Joins personas → simulation_groups and checks created_by or group_instructors.
 *
 * @param {object} sqlConnection - postgres tagged template connection
 * @param {string} personaId - The persona_id to verify ownership of
 * @param {string} userEmail - The authenticated user's email
 * @returns {Promise<{authorized: boolean}>}
 */
async function verifyPersonaOwnership(sqlConnection, personaId, userEmail) {
  try {
    const result = await sqlConnection`
      SELECT 1
      FROM users u
      WHERE u.user_email = ${userEmail}
        AND (
          EXISTS (
            SELECT 1 FROM personas p
            JOIN simulation_groups sg ON sg.simulation_group_id = p.simulation_group_id
            WHERE p.persona_id = ${personaId}
              AND sg.created_by = u.user_id
          )
          OR EXISTS (
            SELECT 1 FROM personas p
            JOIN group_instructors gi ON gi.simulation_group_id = p.simulation_group_id
            WHERE p.persona_id = ${personaId}
              AND gi.user_id = u.user_id
          )
          OR EXISTS (
            SELECT 1 FROM personas p
            JOIN enrollments e ON e.simulation_group_id = p.simulation_group_id
            WHERE p.persona_id = ${personaId}
              AND e.user_id = u.user_id
              AND e.enrollment_type = 'instructor'
          )
        );
    `;

    return { authorized: result.length > 0 };
  } catch (error) {
    return { authorized: false };
  }
}

/**
 * Check if the authenticated user has the 'admin' role.
 *
 * @param {object} sqlConnection - postgres tagged template connection
 * @param {string} userEmail - The authenticated user's email
 * @returns {Promise<boolean>}
 */
async function isAdmin(sqlConnection, userEmail) {
  try {
    const result = await sqlConnection`
      SELECT roles
      FROM users
      WHERE user_email = ${userEmail};
    `;

    if (result.length > 0 && Array.isArray(result[0].roles)) {
      return result[0].roles.includes("admin");
    }
    return false;
  } catch (error) {
    return false;
  }
}

// An equality join deliberately denies callers and groups without an organization.
async function verifyGroupInCallerOrganization(sql, groupId, callerEmail) {
  try {
    const rows = await sql`
      SELECT 1 FROM simulation_groups sg
      JOIN users u ON u.organization_id = sg.organization_id
      WHERE sg.simulation_group_id = ${groupId} AND u.user_email = ${callerEmail};
    `;
    return { authorized: rows.length > 0 };
  } catch {
    return { authorized: false };
  }
}

async function verifyPersonaInCallerOrganization(sql, personaId, callerEmail) {
  try {
    const rows = await sql`
      SELECT 1 FROM personas p
      JOIN simulation_groups sg ON sg.simulation_group_id = p.simulation_group_id
      JOIN users u ON u.organization_id = sg.organization_id
      WHERE p.persona_id = ${personaId} AND u.user_email = ${callerEmail};
    `;
    return { authorized: rows.length > 0 };
  } catch {
    return { authorized: false };
  }
}

async function verifyChatInCallerOrganization(sql, chatId, callerEmail) {
  try {
    const rows = await sql`
      SELECT 1 FROM chats c
      JOIN student_interactions si ON si.student_interaction_id = c.student_interaction_id
      JOIN enrollments e ON e.enrollment_id = si.enrollment_id
      JOIN personas p ON p.persona_id = si.persona_id AND p.simulation_group_id = e.simulation_group_id
      JOIN simulation_groups sg ON sg.simulation_group_id = e.simulation_group_id
      JOIN users u ON u.organization_id = sg.organization_id
      WHERE c.chat_id = ${chatId} AND u.user_email = ${callerEmail};
    `;
    return { authorized: rows.length > 0 };
  } catch {
    return { authorized: false };
  }
}

// Bind checks to the authenticated caller, never to an email supplied by the route.
function resourceAccess(ctx) {
  const { sqlConnection: sql, userEmailAttribute: email, userRoles, isSuperAdmin } = ctx;
  let studentAdmin;
  const isCallerAdmin = () => userRoles ? userRoles.includes("admin")
    : (studentAdmin ??= ctx.isAdmin(sql, email));
  const check = (ownership, organization, exists) => async (id) => {
    const owned = await ownership(sql, id, email);
    if (owned.authorized) return owned;
    if (isSuperAdmin) return exists(id);
    return await isCallerAdmin() ? organization(sql, id, email) : owned;
  };
  const firstAuthorizedRow = async (query) => {
    try {
      const [row] = await query;
      return row ? { ...row, authorized: true } : { authorized: false };
    } catch (error) {
      ctx.logger?.warn("Resource authorization lookup failed", { code: error.code ?? error.name });
      return { authorized: false };
    }
  };
  // Scope staff ownership to the current organization, without dropping legacy
  // ownership of organization-less groups when the caller also has the admin role.
  const staffGroupPredicate = () => sql`
    (${!!isSuperAdmin} OR (
      (sg.organization_id IS NULL OR sg.organization_id = u.organization_id)
      AND (
        (sg.organization_id IS NOT NULL AND ${!!userRoles?.includes("admin")})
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
    ))
  `;
  const findSession = (chatId, groupId = null, personaId = null) => firstAuthorizedRow(sql`
    SELECT e.simulation_group_id AS "groupId", si.persona_id AS "personaId",
           si.student_interaction_id AS "interactionId", e.enrollment_id AS "enrollmentId",
           e.user_id AS "userId"
    FROM chats c
    JOIN student_interactions si ON si.student_interaction_id = c.student_interaction_id
    JOIN enrollments e ON e.enrollment_id = si.enrollment_id
    JOIN personas p ON p.persona_id = si.persona_id AND p.simulation_group_id = e.simulation_group_id
    WHERE c.chat_id = ${chatId}
      AND (${groupId}::uuid IS NULL OR e.simulation_group_id = ${groupId})
      AND (${personaId}::uuid IS NULL OR si.persona_id = ${personaId})
  `);
  const findOwnedSession = (chatId, groupId = null, personaId = null) => firstAuthorizedRow(sql`
    SELECT e.simulation_group_id AS "groupId", si.persona_id AS "personaId",
           si.student_interaction_id AS "interactionId", e.enrollment_id AS "enrollmentId",
           e.user_id AS "userId"
    FROM chats c
    JOIN student_interactions si ON si.student_interaction_id = c.student_interaction_id
    JOIN enrollments e ON e.enrollment_id = si.enrollment_id
    JOIN personas p ON p.persona_id = si.persona_id AND p.simulation_group_id = e.simulation_group_id
    JOIN users u ON u.user_id = e.user_id
    WHERE c.chat_id = ${chatId} AND u.user_email = ${email}
      AND (${groupId}::uuid IS NULL OR e.simulation_group_id = ${groupId})
      AND (${personaId}::uuid IS NULL OR si.persona_id = ${personaId})
  `);
  const checkSessionAccess = check(ctx.verifySessionOwnership, ctx.verifyChatInCallerOrganization, findSession);
  const checkEnrollmentAccess = check(ctx.verifyEnrollment, ctx.verifyGroupInCallerOrganization,
    (groupId) => firstAuthorizedRow(sql`SELECT 1 FROM simulation_groups WHERE simulation_group_id = ${groupId}`));
  return {
    checkSessionAccess,
    async checkSessionContextAccess(chatId, groupId = null, personaId = null) {
      const access = await checkSessionAccess(chatId);
      if (!access.authorized) return access;
      return findSession(chatId, groupId, personaId);
    },
    checkEnrollmentAccess,
    // Owner only, no admin or super admin bypass, bound to the group and persona.
    checkSessionOwnerContextAccess(chatId, groupId = null, personaId = null) {
      return findOwnedSession(chatId, groupId, personaId);
    },
    instructorGroupIds() {
      return sql`(
        SELECT sg.simulation_group_id
        FROM simulation_groups sg
        LEFT JOIN users u ON u.user_email = ${email}
        WHERE ${staffGroupPredicate()}
      )`;
    },
    async canReadInstructorBank(orgId) {
      if (isSuperAdmin) return true;
      // Same rule as bank writes: membership in the organization; the pipeline already
      // limits instructor routes to instructors and admins.
      const access = await firstAuthorizedRow(sql`
        SELECT 1
        FROM users u
        WHERE u.user_email = ${email} AND u.organization_id = ${orgId}
      `);
      return access.authorized;
    },
    instructorBankWriteScope(creatorOnly = false) {
      return sql`(${!!isSuperAdmin} OR EXISTS (
        SELECT 1 FROM users u
        WHERE u.user_email = ${email}
          AND u.organization_id = bank.organization_id
          AND (${!creatorOnly} OR u.user_id = bank.created_by)
      ))`;
    },
    canCreateInstructorBankItem(orgId, callerOrganizationId) {
      return !!isSuperAdmin || (!!callerOrganizationId && orgId === callerOrganizationId);
    },
    async checkStudentPersonaAccess(personaId, groupId = null) {
      const persona = await firstAuthorizedRow(sql`
        SELECT p.simulation_group_id AS "groupId"
        FROM personas p
        WHERE p.persona_id = ${personaId}
          AND (${groupId}::uuid IS NULL OR p.simulation_group_id = ${groupId})
      `);
      if (!persona.authorized) return persona;
      const access = await checkEnrollmentAccess(persona.groupId);
      return access.authorized ? { ...access, groupId: persona.groupId } : access;
    },
    checkInstructorGroupAccess(groupId) {
      return firstAuthorizedRow(sql`
        SELECT sg.simulation_group_id AS "groupId", sg.organization_id AS "organizationId"
        FROM simulation_groups sg
        LEFT JOIN users u ON u.user_email = ${email}
        WHERE sg.simulation_group_id = ${groupId} AND ${staffGroupPredicate()}
      `);
    },
    checkInstructorPersonaAccess(personaId, groupId = null) {
      return firstAuthorizedRow(sql`
        SELECT sg.simulation_group_id AS "groupId", sg.organization_id AS "organizationId"
        FROM personas p
        JOIN simulation_groups sg ON sg.simulation_group_id = p.simulation_group_id
        LEFT JOIN users u ON u.user_email = ${email}
        WHERE p.persona_id = ${personaId}
          AND (${groupId}::uuid IS NULL OR sg.simulation_group_id = ${groupId})
          AND ${staffGroupPredicate()}
      `);
    },
  };
}

module.exports = {
  resourceAccess,
  verifySessionOwnership,
  verifyGroupOwnership,
  verifyEnrollment,
  verifyPersonaOwnership,
  verifyGroupInCallerOrganization,
  verifyPersonaInCallerOrganization,
  verifyChatInCallerOrganization,
  isAdmin,
};
