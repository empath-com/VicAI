const toNumber = (value) => Number(value || 0);

function normalizeRows(rows, numericFields = []) {
  return rows.map((row) => {
    const normalized = { ...row };
    numericFields.forEach((field) => {
      normalized[field] = toNumber(row[field]);
    });
    return normalized;
  });
}

// Groups the caller may read: same organization as the caller, and administrator,
// creator, group instructor or instructor enrollment.
function ownedGroupIds(sql, email, isAdmin, isSuperAdmin) {
  if (isSuperAdmin) return sql`(SELECT simulation_group_id FROM "simulation_groups")`;
  if (isAdmin) {
    return sql`(
      SELECT og.simulation_group_id
      FROM "simulation_groups" og
      JOIN "users" cu ON cu.organization_id = og.organization_id
      WHERE cu.user_email = ${email}
    )`;
  }
  return sql`(
    SELECT og.simulation_group_id
    FROM "simulation_groups" og
    JOIN "users" cu ON cu.user_email = ${email}
    WHERE cu.organization_id IS NOT DISTINCT FROM og.organization_id
      AND (
        og.created_by = cu.user_id
        OR EXISTS (SELECT 1 FROM "group_instructors" gi WHERE gi.simulation_group_id = og.simulation_group_id AND gi.user_id = cu.user_id)
        OR EXISTS (
          SELECT 1 FROM "enrollments" ie
          WHERE ie.simulation_group_id = og.simulation_group_id AND ie.user_id = cu.user_id AND ie.enrollment_type = 'instructor'
        )
      )
  )`;
}

module.exports = {
  "GET /instructor/conversation_analytics": async ({
    event, sqlConnection: sql, response, userEmailAttribute, userRoles, isSuperAdmin, logger,
  }) => {
    const query = event.queryStringParameters || {};
    const groupId = query.simulation_group_id || null;
    const personaId = query.persona_id || null;
    const studentId = query.student_user_id || null;

    try {
      const isAdmin = userRoles.includes("admin");
      if (isAdmin && !isSuperAdmin) {
        const [caller] = await sql`
          SELECT organization_id FROM "users" WHERE user_email = ${userEmailAttribute};
        `;
        if (!caller?.organization_id) {
          response.statusCode = 403;
          response.body = JSON.stringify({ error: "Forbidden: organization membership required" });
          return;
        }
      }

      const owned = ownedGroupIds(sql, userEmailAttribute, isAdmin, isSuperAdmin);
      const groups = await sql`
        SELECT sg.simulation_group_id, sg.group_name
        FROM "simulation_groups" sg
        WHERE sg.simulation_group_id IN ${owned}
        ORDER BY sg.group_name, sg.simulation_group_id;
      `;
      if (groupId && !groups.some((group) => group.simulation_group_id === groupId)) {
        logger.warn("Forbidden: simulation group is not in the caller's scope", { groupId, userEmailAttribute });
        response.statusCode = 403;
        response.body = JSON.stringify({ error: "Forbidden: you do not own this resource" });
        return;
      }

      const personas = await sql`
        SELECT p.persona_id, p.persona_name, p.simulation_group_id
        FROM "personas" p
        WHERE p.simulation_group_id IN ${owned}
          AND (${groupId}::uuid IS NULL OR p.simulation_group_id = ${groupId})
        ORDER BY p.persona_name, p.persona_id;
      `;
      const students = await sql`
        SELECT DISTINCT u.user_id AS student_user_id,
          COALESCE(NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), ''), u.user_email) AS student_name
        FROM "users" u
        JOIN "enrollments" e ON u.user_id = e.user_id
        WHERE e.enrollment_type = 'student'
          AND e.simulation_group_id IN ${owned}
          AND (${groupId}::uuid IS NULL OR e.simulation_group_id = ${groupId})
          AND (${personaId}::uuid IS NULL OR EXISTS (
            SELECT 1 FROM "student_interactions" si
            WHERE si.enrollment_id = e.enrollment_id AND si.persona_id = ${personaId}
          ))
        ORDER BY student_name, student_user_id;
      `;

      const coverageRows = await sql`
        WITH attempts AS (
          SELECT c.chat_id, c.status, g.analytics_enabled
          FROM "chats" c
          JOIN "student_interactions" si ON c.student_interaction_id = si.student_interaction_id
          JOIN "enrollments" e ON si.enrollment_id = e.enrollment_id
          JOIN "users" u ON e.user_id = u.user_id
          JOIN "simulation_groups" g ON g.simulation_group_id = e.simulation_group_id
          WHERE e.enrollment_type = 'student'
            AND e.simulation_group_id IN ${owned}
            AND (${groupId}::uuid IS NULL OR e.simulation_group_id = ${groupId})
            AND (${personaId}::uuid IS NULL OR si.persona_id = ${personaId})
            AND (${studentId}::uuid IS NULL OR u.user_id = ${studentId})
        )
        SELECT COUNT(*) AS total_attempts,
          COUNT(*) FILTER (WHERE a.status = 'concluded') AS completed_attempts,
          COUNT(*) FILTER (WHERE a.status = 'active') AS in_progress_attempts,
          COUNT(cas.chat_id) AS analyzed_attempts,
          COUNT(caj.chat_id) FILTER (WHERE a.status = 'concluded' AND a.analytics_enabled AND
            ((caj.status = 'pending' AND caj.attempts < 3) OR
             (caj.status = 'processing' AND (caj.attempts < 3 OR
              caj.updated_at >= clock_timestamp() - interval '6 minutes')))) AS pending_analytics
        FROM attempts a
        LEFT JOIN "conversation_analytics_snapshots" cas ON a.chat_id = cas.chat_id
        LEFT JOIN "conversation_analytics_jobs" caj ON a.chat_id = caj.chat_id;
      `;
      const recommendations = await sql`
        SELECT crt.topic_key, COUNT(*) AS count
        FROM "conversation_recommendation_topics" crt
        JOIN "chats" c ON crt.chat_id = c.chat_id
        JOIN "student_interactions" si ON c.student_interaction_id = si.student_interaction_id
        JOIN "enrollments" e ON si.enrollment_id = e.enrollment_id
        WHERE e.enrollment_type = 'student'
          AND e.simulation_group_id IN ${owned}
          AND (${groupId}::uuid IS NULL OR e.simulation_group_id = ${groupId})
          AND (${personaId}::uuid IS NULL OR si.persona_id = ${personaId})
          AND (${studentId}::uuid IS NULL OR e.user_id = ${studentId})
        GROUP BY crt.topic_key
        ORDER BY count DESC, crt.topic_key;
      `;
      const communicationMetrics = await sql`
        SELECT cmc.metric_key, SUM(cmc.metric_count) AS count
        FROM "conversation_metric_counts" cmc
        JOIN "chats" c ON cmc.chat_id = c.chat_id
        JOIN "student_interactions" si ON c.student_interaction_id = si.student_interaction_id
        JOIN "enrollments" e ON si.enrollment_id = e.enrollment_id
        WHERE e.enrollment_type = 'student'
          AND e.simulation_group_id IN ${owned}
          AND (${groupId}::uuid IS NULL OR e.simulation_group_id = ${groupId})
          AND (${personaId}::uuid IS NULL OR si.persona_id = ${personaId})
          AND (${studentId}::uuid IS NULL OR e.user_id = ${studentId})
        GROUP BY cmc.metric_key
        ORDER BY count DESC, cmc.metric_key;
      `;
      const engagementDistribution = await sql`
        SELECT c.chat_id,
          ROW_NUMBER() OVER (
            PARTITION BY si.student_interaction_id
            ORDER BY c.started_at ASC NULLS LAST, c.chat_id
          ) AS attempt_number,
          c.active_duration_seconds,
          COALESCE(cas.message_span_seconds, 0) AS message_span_seconds,
          COALESCE(cas.dialogue_turn_count, 0) AS dialogue_turn_count,
          cas.communication_score,
          cas.objective_achieved,
          CASE c.status WHEN 'concluded' THEN 'completed' WHEN 'active' THEN 'in_progress' ELSE c.status END AS completion_status
        FROM "chats" c
        JOIN "student_interactions" si ON c.student_interaction_id = si.student_interaction_id
        JOIN "enrollments" e ON si.enrollment_id = e.enrollment_id
        LEFT JOIN "conversation_analytics_snapshots" cas ON c.chat_id = cas.chat_id
        WHERE e.enrollment_type = 'student'
          AND e.simulation_group_id IN ${owned}
          AND (${groupId}::uuid IS NULL OR e.simulation_group_id = ${groupId})
          AND (${personaId}::uuid IS NULL OR si.persona_id = ${personaId})
          AND (${studentId}::uuid IS NULL OR e.user_id = ${studentId})
        ORDER BY c.started_at ASC NULLS LAST, c.chat_id;
      `;
      const completionByCase = await sql`
        SELECT p.persona_id, p.persona_name,
          COUNT(c.chat_id) AS total_attempts,
          COUNT(c.chat_id) FILTER (WHERE c.status = 'concluded') AS completed_attempts,
          ROUND(AVG(cas.communication_score), 1) AS average_communication_score,
          ROUND(100.0 * COUNT(c.chat_id) FILTER (WHERE c.status = 'concluded') / NULLIF(COUNT(c.chat_id), 0), 1) AS completion_rate,
          COUNT(cas.objective_achieved) AS objective_evaluated_attempts,
          ROUND(100.0 * AVG(cas.objective_achieved::integer), 1) AS objective_achievement_rate
        FROM "personas" p
        LEFT JOIN "student_interactions" si ON p.persona_id = si.persona_id
        LEFT JOIN "enrollments" e ON si.enrollment_id = e.enrollment_id AND e.enrollment_type = 'student'
        LEFT JOIN "chats" c ON c.student_interaction_id = si.student_interaction_id AND e.enrollment_id IS NOT NULL
        LEFT JOIN "conversation_analytics_snapshots" cas ON c.chat_id = cas.chat_id
        WHERE p.simulation_group_id IN ${owned}
          AND (${groupId}::uuid IS NULL OR p.simulation_group_id = ${groupId})
          AND (${personaId}::uuid IS NULL OR p.persona_id = ${personaId})
          AND (${studentId}::uuid IS NULL OR e.user_id = ${studentId})
        GROUP BY p.persona_id, p.persona_name
        ORDER BY p.persona_name, p.persona_id;
      `;
      const studentEngagement = await sql`
        SELECT u.user_id AS student_user_id,
          COALESCE(NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), ''), u.user_email) AS student_name,
          (
            SELECT COUNT(*) FROM "user_engagement_log" uel
            WHERE uel.user_id = u.user_id
              AND uel.engagement_type = 'login'
              AND uel.simulation_group_id IN ${owned}
              AND (${groupId}::uuid IS NULL OR uel.simulation_group_id = ${groupId})
          ) AS login_count,
          (
            SELECT COUNT(DISTINCT si.persona_id)
            FROM "student_interactions" si
            JOIN "chats" c ON c.student_interaction_id = si.student_interaction_id
            JOIN "enrollments" se ON si.enrollment_id = se.enrollment_id
            WHERE se.user_id = u.user_id
              AND se.enrollment_type = 'student'
              AND c.status = 'concluded'
              AND se.simulation_group_id IN ${owned}
              AND (${groupId}::uuid IS NULL OR se.simulation_group_id = ${groupId})
              AND (${personaId}::uuid IS NULL OR si.persona_id = ${personaId})
          ) AS cases_completed,
          (
            SELECT COALESCE(SUM(c.active_duration_seconds), 0)
            FROM "student_interactions" si
            JOIN "chats" c ON c.student_interaction_id = si.student_interaction_id
            JOIN "enrollments" se ON si.enrollment_id = se.enrollment_id
            WHERE se.user_id = u.user_id
              AND se.enrollment_type = 'student'
              AND se.simulation_group_id IN ${owned}
              AND (${groupId}::uuid IS NULL OR se.simulation_group_id = ${groupId})
              AND (${personaId}::uuid IS NULL OR si.persona_id = ${personaId})
          ) AS active_duration_seconds
        FROM "users" u
        WHERE (${studentId}::uuid IS NULL OR u.user_id = ${studentId})
          AND EXISTS (
            SELECT 1 FROM "enrollments" se
            WHERE se.user_id = u.user_id
              AND se.enrollment_type = 'student'
              AND se.simulation_group_id IN ${owned}
              AND (${groupId}::uuid IS NULL OR se.simulation_group_id = ${groupId})
              AND (${personaId}::uuid IS NULL OR EXISTS (
                SELECT 1 FROM "student_interactions" psi
                WHERE psi.enrollment_id = se.enrollment_id AND psi.persona_id = ${personaId}
              ))
          )
        ORDER BY student_name, student_user_id;
      `;
      const unfinishedAttempts = await sql`
        SELECT CASE
          WHEN message_count = 0 THEN 'No dialogue'
          WHEN message_count <= 2 THEN '1-2 turns'
          WHEN message_count <= 5 THEN '3-5 turns'
          ELSE '6+ turns'
        END AS stage,
        COUNT(*) AS count
        FROM (
          SELECT c.chat_id, COUNT(m.message_id) FILTER (WHERE m.sender_type = 'student') AS message_count
          FROM "chats" c
          JOIN "student_interactions" si ON c.student_interaction_id = si.student_interaction_id
          JOIN "enrollments" e ON si.enrollment_id = e.enrollment_id
          LEFT JOIN "messages" m ON c.chat_id = m.chat_id
          WHERE c.status = 'active'
            AND e.enrollment_type = 'student'
            AND e.simulation_group_id IN ${owned}
            AND (${groupId}::uuid IS NULL OR e.simulation_group_id = ${groupId})
            AND (${personaId}::uuid IS NULL OR si.persona_id = ${personaId})
            AND (${studentId}::uuid IS NULL OR e.user_id = ${studentId})
          GROUP BY c.chat_id
        ) unfinished
        GROUP BY stage
        ORDER BY stage;
      `;

      response.statusCode = 200;
      response.body = JSON.stringify({
        filters: { groups, personas, students },
        coverage: normalizeRows(coverageRows, [
          "total_attempts", "completed_attempts", "in_progress_attempts", "analyzed_attempts", "pending_analytics",
        ])[0] || {},
        recommendations: normalizeRows(recommendations, ["count"]),
        communication_metrics: normalizeRows(communicationMetrics, ["count"]),
        engagement_distribution: normalizeRows(engagementDistribution, [
          "attempt_number", "active_duration_seconds", "message_span_seconds", "dialogue_turn_count",
        ]).map((row) => ({
          ...row,
          communication_score: row.communication_score === null ? null : toNumber(row.communication_score),
        })),
        completion_by_case: normalizeRows(completionByCase, [
          "total_attempts", "completed_attempts", "average_communication_score",
          "completion_rate", "objective_achievement_rate", "objective_evaluated_attempts",
        ]),
        student_engagement: normalizeRows(studentEngagement, ["login_count", "cases_completed", "active_duration_seconds"]),
        unfinished_attempts: normalizeRows(unfinishedAttempts, ["count"]),
      });
    } catch (err) {
      response.statusCode = 500;
      logger.error("Operation failed", { error: err.message, stack: err.stack });
      response.body = JSON.stringify({ error: "Internal server error" });
    }
  },
};
