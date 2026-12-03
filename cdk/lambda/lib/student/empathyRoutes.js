const { EMPTY_SUMMARY, summarizeEvaluation } = require("../shared/empathyCriteria");

module.exports = {
  "GET /student/empathy_summary": async ({
    event, sqlConnection, response, userEmailAttribute, logger, isAdmin, verifyEnrollment, verifySessionOwnership,
    verifyGroupInCallerOrganization, verifyChatInCallerOrganization,
  }) => {
    const { simulation_group_id: simulationGroupId, session_id: sessionId, patient_id: personaId } =
      event.queryStringParameters || {};
    if (!simulationGroupId) {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "simulation_group_id is required" });
      return;
    }

    try {
      // This route has no admin bypass for enrollment or chat ownership.
      if (await isAdmin(sqlConnection, userEmailAttribute)) {
        const group = await verifyGroupInCallerOrganization(sqlConnection, simulationGroupId, userEmailAttribute);
        const chatInScope = group.authorized && (!sessionId ||
          (await verifyChatInCallerOrganization(sqlConnection, sessionId, userEmailAttribute)).authorized);
        if (!chatInScope) {
          response.statusCode = 403;
          response.body = JSON.stringify({ error: "Forbidden" });
          return;
        }
      }
      const enrollment = await verifyEnrollment(sqlConnection, simulationGroupId, userEmailAttribute);
      if (!enrollment.authorized) {
        response.statusCode = 403;
        response.body = JSON.stringify({ error: "Forbidden" });
        return;
      }
      if (sessionId) {
        const ownership = await verifySessionOwnership(sqlConnection, sessionId, userEmailAttribute);
        if (!ownership.authorized) {
          response.statusCode = 403;
          response.body = JSON.stringify({ error: "Forbidden" });
          return;
        }
      }

      // A chat takes precedence over a persona filter; preview enrollments and
      // users outside the group's organization are never summarised.
      const personaFilter = sessionId ? null : personaId || null;
      const rows = await sqlConnection`
        SELECT m.empathy_evaluation
        FROM "messages" m
        JOIN "chats" c ON m.chat_id = c.chat_id
        JOIN "student_interactions" si ON c.student_interaction_id = si.student_interaction_id
        JOIN "enrollments" e ON si.enrollment_id = e.enrollment_id
        JOIN "users" u ON e.user_id = u.user_id
        JOIN "simulation_groups" sg ON e.simulation_group_id = sg.simulation_group_id
        WHERE e.enrollment_id = ${enrollment.enrollmentId}
          AND e.enrollment_type <> 'preview'
          AND u.organization_id = sg.organization_id
          AND (${sessionId || null}::uuid IS NULL OR c.chat_id = ${sessionId || null})
          AND (${personaFilter}::uuid IS NULL OR si.persona_id = ${personaFilter})
          AND m.sender_type = 'student'
          AND m.empathy_evaluation IS NOT NULL
          AND m.empathy_evaluation != '{}'::jsonb
        ORDER BY m.sent_at DESC
        LIMIT 1;
      `;

      const evaluation = rows[0]?.empathy_evaluation;
      response.statusCode = 200;
      if (!rows.length) {
        response.body = JSON.stringify({ summary: "No empathy evaluation data available yet." });
      } else if (!evaluation || typeof evaluation !== "object") {
        response.body = JSON.stringify({ summary: "No valid empathy evaluation data available yet." });
      } else {
        response.body = JSON.stringify(summarizeEvaluation(evaluation));
      }
    } catch (err) {
      response.statusCode = 500;
      logger.error("Operation failed", { error: err.message, stack: err.stack });
      response.body = JSON.stringify({ error: "Internal server error" });
    }
  },

  "GET /student/empathy_enabled": async ({
    event, sqlConnection, response, userEmailAttribute, logger, isAdmin, verifyEnrollment,
    verifyGroupInCallerOrganization,
  }) => {
    const simulationGroupId = event.queryStringParameters?.simulation_group_id;
    if (!simulationGroupId) {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "simulation_group_id is required" });
      return;
    }

    try {
      const verifyAccess = await isAdmin(sqlConnection, userEmailAttribute)
        ? verifyGroupInCallerOrganization : verifyEnrollment;
      if (!(await verifyAccess(sqlConnection, simulationGroupId, userEmailAttribute)).authorized) {
        response.statusCode = 403;
        response.body = JSON.stringify({ error: "Forbidden" });
        return;
      }

      const group = await sqlConnection`
        SELECT organization_id, empathy_enabled, empathy_tool_override, empathy_prompt_override
        FROM "simulation_groups"
        WHERE simulation_group_id = ${simulationGroupId};
      `;
      if (!group.length) {
        response.statusCode = 404;
        response.body = JSON.stringify({ error: "Simulation group not found" });
        return;
      }

      const { organization_id, empathy_enabled, empathy_tool_override, empathy_prompt_override } = group[0];
      let tool = empathy_tool_override;
      if (!tool) {
        // The organization's latest default wins over the global (NULL organization) default.
        const latest = await sqlConnection`
          SELECT empathy_tool FROM "empathy_prompt_history"
          WHERE organization_id = ${organization_id} OR organization_id IS NULL
          ORDER BY (organization_id IS NULL), created_at DESC
          LIMIT 1;
        `;
        tool = latest[0]?.empathy_tool || EMPTY_SUMMARY.empathy_tool;
      }

      response.statusCode = 200;
      response.body = JSON.stringify({
        empathy_enabled: empathy_enabled !== false,
        empathy_tool: tool,
        use_global_empathy_defaults: !(empathy_tool_override || empathy_prompt_override),
      });
    } catch (err) {
      response.statusCode = 500;
      logger.error("Operation failed", { error: err.message, stack: err.stack });
      response.body = JSON.stringify({ error: "Internal server error" });
    }
  },
};
