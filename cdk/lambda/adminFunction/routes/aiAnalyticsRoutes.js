const { handleAiAnalyticsQuery } = require("../analytics/aiAnalyticsHandler");
const { requireOrganization } = require("./organizationScope");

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
};
