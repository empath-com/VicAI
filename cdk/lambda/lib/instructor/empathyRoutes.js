const { EMPTY_SUMMARY, baseTool, buildAggregateSummary } = require("../shared/empathyCriteria");

module.exports = {
  "GET /instructor/empathy_summary": async ({
    event, sqlConnection, response, userEmailAttribute, userRoles, logger, verifyGroupOwnership,
    verifyGroupInCallerOrganization,
  }) => {
    const { student_email: studentEmail, simulation_group_id: simulationGroupId, persona_id: personaId } =
      event.queryStringParameters || {};
    if (!studentEmail || !simulationGroupId) {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "student_email and simulation_group_id are required" });
      return;
    }

    try {
      const verifyAccess = userRoles.includes("admin") ? verifyGroupInCallerOrganization : verifyGroupOwnership;
      if (!(await verifyAccess(sqlConnection, simulationGroupId, userEmailAttribute)).authorized) {
        logger.warn("Forbidden: instructor cannot access group", { simulationGroupId, userEmailAttribute });
        response.statusCode = 403;
        response.body = JSON.stringify({ error: "Forbidden: you do not own this resource" });
        return;
      }

      // Preview enrollments and users outside the group's organization are never summarised.
      const students = await sqlConnection`
        SELECT e.enrollment_id, sg.organization_id, sg.empathy_tool_override
        FROM "users" u
        JOIN "enrollments" e ON e.user_id = u.user_id
        JOIN "simulation_groups" sg ON sg.simulation_group_id = e.simulation_group_id
        WHERE u.user_email = ${studentEmail}
          AND e.simulation_group_id = ${simulationGroupId}
          AND e.enrollment_type = 'student'
          AND u.organization_id = sg.organization_id
        LIMIT 1;
      `;
      if (!students.length) {
        response.statusCode = 404;
        response.body = JSON.stringify({ error: "Student not found" });
        return;
      }
      const { enrollment_id, organization_id, empathy_tool_override } = students[0];

      let rawTool = empathy_tool_override;
      if (!rawTool) {
        const latest = await sqlConnection`
          SELECT empathy_tool FROM "empathy_prompt_history"
          WHERE organization_id = ${organization_id} OR organization_id IS NULL
          ORDER BY (organization_id IS NULL), created_at DESC
          LIMIT 1;
        `;
        rawTool = latest[0]?.empathy_tool;
      }
      const empathyTool = baseTool(rawTool);

      const rows = await sqlConnection`
        SELECT m.empathy_evaluation
        FROM "messages" m
        JOIN "chats" c ON m.chat_id = c.chat_id
        JOIN "student_interactions" si ON c.student_interaction_id = si.student_interaction_id
        WHERE si.enrollment_id = ${enrollment_id}
          AND (${personaId || null}::uuid IS NULL OR si.persona_id = ${personaId || null})
          AND m.sender_type = 'student'
          AND m.empathy_evaluation IS NOT NULL
          AND m.empathy_evaluation != '{}'::jsonb
          AND m.empathy_evaluation::text != 'null';
      `;

      response.statusCode = 200;
      if (!rows.length) {
        response.body = JSON.stringify({
          ...EMPTY_SUMMARY,
          empathy_tool: empathyTool,
          summary: "No empathy evaluation data available for this student.",
        });
        return;
      }

      let personaName = null;
      if (personaId) {
        const personas = await sqlConnection`
          SELECT persona_name FROM "personas"
          WHERE persona_id = ${personaId} AND simulation_group_id = ${simulationGroupId};
        `;
        personaName = personas[0]?.persona_name ?? null;
      }

      response.body = JSON.stringify({
        ...buildAggregateSummary(rows, empathyTool),
        total_interactions: rows.length,
        persona_name: personaName,
      });
    } catch (err) {
      response.statusCode = 500;
      logger.error("Operation failed", { error: err.message, stack: err.stack });
      response.body = JSON.stringify({ error: "Internal server error" });
    }
  },
};
