const { handleAiAnalyticsQuery } = require("../analytics/aiAnalyticsHandler");
const { requireOrganization } = require("./organizationScope");

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const backfillLimit = 25;
const batchSize = 10;
const MAX_ATTEMPTS = 3;

module.exports = {
  async "POST /admin/ai_analytics_query"(ctx) {
    const { event, response, sqlConnection, logger } = ctx;
    let question;
    try {
      const body = JSON.parse(event.body || "null");
      question = typeof body?.question === "string" ? body.question.trim() : "";
    } catch (error) {
      response.statusCode = 400;
      return { error: "Invalid JSON request body" };
    }
    if (!question || question.length > 2000) {
      response.statusCode = 400;
      return { error: !question ? "question is required" : "question must be at most 2000 characters" };
    }

    try {
      const organizationId = await requireOrganization(ctx);
      if (!organizationId) return;
      return { question, ...await handleAiAnalyticsQuery(sqlConnection, organizationId, question) };
    } catch (error) {
      // Do not log model SQL, raw analytics rows, or database error messages that quote them.
      logger.error("Admin analytics query failed", { code: error.code ?? error.name });
      response.statusCode = 500;
      return { error: "Failed to process analytics question" };
    }
  },

  async "POST /admin/backfill_conversation_analytics"(ctx) {
    const { event, response, sqlConnection, logger } = ctx;
    let groupId;
    try {
      const body = JSON.parse(event.body || "{}");
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
      groupId = body.simulation_group_id;
      if (groupId !== undefined && (typeof groupId !== "string" || !uuid.test(groupId))) {
        response.statusCode = 400;
        return { error: "simulation_group_id must be a UUID" };
      }
    } catch {
      response.statusCode = 400;
      return { error: "Expected a JSON request object" };
    }

    try {
      const organizationId = await requireOrganization(ctx);
      if (!organizationId) return;
      if (groupId) {
        const [group] = await sqlConnection`
          SELECT simulation_group_id FROM simulation_groups
          WHERE simulation_group_id = ${groupId} AND organization_id = ${organizationId};
        `;
        if (!group) {
          response.statusCode = 403;
          return { error: "Forbidden: simulation group is outside your organization or does not exist" };
        }
      }
      const functionName = process.env.TEXT_GEN_FUNCTION_NAME;
      if (!functionName) {
        response.statusCode = 500;
        return { error: "Conversation analytics worker is not configured" };
      }

      const jobs = await sqlConnection`
        INSERT INTO conversation_analytics_jobs (chat_id, status)
        SELECT c.chat_id, 'pending'
        FROM chats c
        JOIN student_interactions si ON si.student_interaction_id = c.student_interaction_id
        JOIN enrollments e ON e.enrollment_id = si.enrollment_id
        JOIN simulation_groups g ON g.simulation_group_id = e.simulation_group_id
        LEFT JOIN conversation_analytics_jobs j ON j.chat_id = c.chat_id
        WHERE g.organization_id = ${organizationId}
          AND (${groupId ?? null}::uuid IS NULL OR g.simulation_group_id = ${groupId ?? null}::uuid)
          AND g.analytics_enabled AND e.enrollment_type = 'student' AND c.status = 'concluded'
          AND (j.chat_id IS NULL OR (j.attempts < ${MAX_ATTEMPTS} AND
               ((j.status = 'failed' AND COALESCE(j.last_error, '') NOT LIKE 'Permanent: %') OR
                (j.status IN ('pending', 'processing') AND j.updated_at < clock_timestamp() - interval '6 minutes'))))
        ORDER BY (j.chat_id IS NOT NULL), COALESCE(j.updated_at, c.ended_at), c.chat_id
        LIMIT ${backfillLimit}
        ON CONFLICT (chat_id) DO UPDATE SET
          status = 'pending', last_error = NULL, updated_at = clock_timestamp()
        WHERE conversation_analytics_jobs.attempts < ${MAX_ATTEMPTS} AND
              ((conversation_analytics_jobs.status = 'failed' AND
                COALESCE(conversation_analytics_jobs.last_error, '') NOT LIKE 'Permanent: %') OR
               (conversation_analytics_jobs.status IN ('pending', 'processing') AND
                conversation_analytics_jobs.updated_at < clock_timestamp() - interval '6 minutes'))
        RETURNING chat_id;
      `;
      const { LambdaClient, InvokeCommand } = require("@aws-sdk/client-lambda");
      const client = new LambdaClient();
      let dispatched = 0;
      for (let i = 0; i < jobs.length; i += batchSize) {
        const batch = jobs.slice(i, i + batchSize);
        const results = await Promise.allSettled(batch.map(async ({ chat_id }) => {
          await client.send(new InvokeCommand({
            FunctionName: functionName,
            InvocationType: "Event",
            Payload: JSON.stringify({ conversationAnalytics: true, chat_id }),
          }));
        }));
        results.forEach((result, index) => {
          if (result.status === "fulfilled") dispatched++;
          else logger.error("Could not dispatch conversation analytics", { chatId: batch[index].chat_id, code: result.reason?.name });
        });
      }
      response.statusCode = 202;
      return { queued: jobs.length, dispatched, message: "Conversation analytics backfill has been queued." };
    } catch (error) {
      logger.error("Conversation analytics backfill failed", { code: error.code ?? error.name });
      response.statusCode = 500;
      return { error: "Failed to queue conversation analytics backfill" };
    }
  },

  async "GET /admin/conversation_analytics_backfill_status"(ctx) {
    const { response, sqlConnection, logger } = ctx;
    try {
      const organizationId = await requireOrganization(ctx);
      if (!organizationId) return;
      const scope = sqlConnection`
        FROM chats c
        JOIN student_interactions si ON si.student_interaction_id = c.student_interaction_id
        JOIN enrollments e ON e.enrollment_id = si.enrollment_id
        JOIN simulation_groups g ON g.simulation_group_id = e.simulation_group_id
        LEFT JOIN conversation_analytics_jobs j ON j.chat_id = c.chat_id
        WHERE g.organization_id = ${organizationId} AND e.enrollment_type = 'student'
          AND g.analytics_enabled AND c.status = 'concluded'
      `;
      const [counts, failures] = await Promise.all([
        sqlConnection`SELECT COALESCE(j.status, 'not_queued') AS status, COUNT(*) AS count ${scope} GROUP BY j.status`,
        sqlConnection`
          SELECT j.chat_id, j.attempts, j.updated_at ${scope}
          AND j.status = 'failed' ORDER BY j.updated_at DESC, j.chat_id LIMIT 5
        `,
      ]);
      return { counts: Object.fromEntries(counts.map(({ status, count }) => [status, Number(count)])), failures };
    } catch (error) {
      logger.error("Conversation analytics backfill status failed", { code: error.code ?? error.name });
      response.statusCode = 500;
      return { error: "Failed to retrieve conversation analytics status" };
    }
  },
};
