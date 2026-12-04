const routes = {
  "POST /student/debrief_feedback": async ({ event, sqlConnection, response, userEmailAttribute, isSuperAdmin, logger, checkSessionContextAccess }) => {
    if (!event.body) {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "Request body is required" });
      return;
    }

    try {
      const feedbackBody = JSON.parse(event.body);
      const { simulation_group_id, persona_id, chat_id, is_helpful, comment } = feedbackBody;

      if (!simulation_group_id || !persona_id || !chat_id || is_helpful === undefined || is_helpful === null) {
        response.statusCode = 400;
        response.body = JSON.stringify({
          error: "simulation_group_id, persona_id, chat_id, and is_helpful are required",
        });
        return;
      }

      if (typeof is_helpful !== "boolean") {
        response.statusCode = 400;
        response.body = JSON.stringify({ error: "is_helpful must be a boolean" });
        return;
      }

      const access = await checkSessionContextAccess(chat_id, simulation_group_id, persona_id);
      if (!access.authorized) {
        response.statusCode = 403;
        response.body = JSON.stringify({ error: "Forbidden" });
        return;
      }

      // Look up user_id from authenticated email
      const feedbackUserResult = await sqlConnection`
        SELECT user_id FROM "users" WHERE user_email = ${userEmailAttribute};
      `;

      if (feedbackUserResult.length === 0 && !isSuperAdmin) {
        response.statusCode = 404;
        response.body = JSON.stringify({ error: "User not found" });
        return;
      }

      const feedbackUserId = feedbackUserResult[0]?.user_id ?? null;

      // Insert into debrief_feedback table
      const feedbackResult = await sqlConnection`
        INSERT INTO "debrief_feedback" (
          feedback_id, simulation_group_id, persona_id, chat_id, user_id, is_helpful, comment, submitted_at
        ) VALUES (
          uuid_generate_v4(),
          ${access.groupId},
          ${access.personaId},
          ${chat_id},
          ${feedbackUserId},
          ${is_helpful},
          ${comment || null},
          CURRENT_TIMESTAMP
        )
        RETURNING feedback_id;
      `;

      response.statusCode = 200;
      response.body = JSON.stringify({ feedback_id: feedbackResult[0].feedback_id });
    } catch (err) {
      response.statusCode = 500;
      logger.error("Operation failed", { error: err.message, stack: err.stack });
      response.body = JSON.stringify({ error: "Internal server error" });
    }
  },

  "POST /student/issue_report": async ({ event, sqlConnection, response, userEmailAttribute, isSuperAdmin, logger, checkSessionContextAccess }) => {
    if (!event.body) {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "Request body is required" });
      return;
    }

    try {
      const reportBody = JSON.parse(event.body);
      const { simulation_group_id, persona_id, chat_id, issue_categories, details } = reportBody;

      if (!simulation_group_id || !persona_id || !chat_id || !issue_categories) {
        response.statusCode = 400;
        response.body = JSON.stringify({
          error: "simulation_group_id, persona_id, chat_id, and issue_categories are required",
        });
        return;
      }

      if (!Array.isArray(issue_categories) || issue_categories.length === 0) {
        response.statusCode = 400;
        response.body = JSON.stringify({ error: "issue_categories must be a non-empty array" });
        return;
      }

      const access = await checkSessionContextAccess(chat_id, simulation_group_id, persona_id);
      if (!access.authorized) {
        response.statusCode = 403;
        response.body = JSON.stringify({ error: "Forbidden" });
        return;
      }

      // Look up user_id from authenticated email
      const reportUserResult = await sqlConnection`
        SELECT user_id FROM "users" WHERE user_email = ${userEmailAttribute};
      `;

      if (reportUserResult.length === 0 && !isSuperAdmin) {
        response.statusCode = 404;
        response.body = JSON.stringify({ error: "User not found" });
        return;
      }

      const reportUserId = reportUserResult[0]?.user_id ?? null;

      // Insert into issue_reports table
      const reportResult = await sqlConnection`
        INSERT INTO "issue_reports" (
          report_id, simulation_group_id, persona_id, chat_id, user_id, issue_categories, details, submitted_at
        ) VALUES (
          uuid_generate_v4(),
          ${access.groupId},
          ${access.personaId},
          ${chat_id},
          ${reportUserId},
          ${issue_categories},
          ${details || null},
          CURRENT_TIMESTAMP
        )
        RETURNING report_id;
      `;

      response.statusCode = 200;
      response.body = JSON.stringify({ report_id: reportResult[0].report_id });
    } catch (err) {
      response.statusCode = 500;
      logger.error("Operation failed", { error: err.message, stack: err.stack });
      response.body = JSON.stringify({ error: "Internal server error" });
    }
  },
};

module.exports = routes;
