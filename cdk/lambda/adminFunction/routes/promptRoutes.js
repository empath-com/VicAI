const { requireTargetOrganization, forbidden } = require("./organizationScope");

function requestedOrganization(ctx, body) {
  return body && Object.hasOwn(body, "organization_id")
    ? body.organization_id : ctx.event.queryStringParameters?.organization_id;
}

function empathyOrganization(ctx, body) {
  const requested = requestedOrganization(ctx, body);
  if (requested !== undefined && !requireTargetOrganization(ctx, requested)) return undefined;
  return ctx.scope.superAdmin ? requested ?? null : ctx.scope.organizationId;
}
const empathySchemaVersion = require("./empathySchemaVersion.json");
const empathyPlaceholders = ["{patient_context}", "{user_text}"];

function validateEmpathyPrompt(response, content) {
  if (typeof content !== "string" || !content.trim()) {
    response.statusCode = 400;
    response.body = "prompt_content is required";
    return false;
  }
  if (!empathyPlaceholders.every((placeholder) => content.includes(placeholder))) {
    response.statusCode = 400;
    response.body = JSON.stringify({ error: "prompt_content must contain {patient_context} and {user_text}" });
    return false;
  }
  return true;
}

const empathySchemas = new Map([
  ["CARE", ["submit_empathy_evaluation", "strict"]],
  ["CARE_RELAXED", ["submit_empathy_evaluation_relaxed", "relaxed"]],
  ["PRISM", ["submit_prism_evaluation", "strict"]],
  ["PRISM_RELAXED", ["submit_prism_evaluation_relaxed", "relaxed"]],
  ["NURSE", ["submit_nurse_evaluation", "strict"]],
  ["NURSE_RELAXED", ["submit_nurse_evaluation_relaxed", "relaxed"]],
]);

async function insertEmpathyPrompt(sql, organizationId, content, requestedTool) {
  const tool = empathySchemas.has(requestedTool) ? requestedTool : "CARE";
  const [identifier, variant] = empathySchemas.get(tool);
  await sql`
    INSERT INTO "empathy_prompt_history"
      (organization_id, prompt_content, empathy_tool, schema_identifier, schema_variant, schema_version)
    VALUES (${organizationId}, ${content}, ${tool}, ${identifier}, ${variant}, ${empathySchemaVersion});
  `;
}

module.exports = {
  async "GET /admin/system_prompts"({ sqlConnection: sqlConnectionTableCreator, response, logger }) {
    try {
      // Get the latest system prompt from history table
      const latestPrompt = await sqlConnectionTableCreator`
            SELECT prompt_content, created_at
            FROM "system_prompt_history"
            ORDER BY created_at DESC
            LIMIT 1;
          `;

      // Get prompt history excluding the latest one
      const promptHistory = await sqlConnectionTableCreator`
            SELECT history_id, prompt_content, created_at
            FROM "system_prompt_history"
            ORDER BY created_at DESC
            OFFSET 1;
          `;

      response.body = JSON.stringify({
        current_prompt: latestPrompt[0]?.prompt_content || "",
        history: promptHistory,
      });
    } catch (err) {
      response.statusCode = 500;
      logger.error("Operation failed", { error: err.message, stack: err.stack });
      response.body = JSON.stringify({ error: "Internal server error" });
    }
  },

  async "POST /admin/update_system_prompt"({ event, sqlConnection: sqlConnectionTableCreator, response, logger }) {
    if (event.body) {
      try {
        const { prompt_content } = JSON.parse(event.body);
        if (!prompt_content || !prompt_content.trim()) {
          response.statusCode = 400;
          response.body = "prompt_content is required";
          return;
        }

        // Insert new prompt into history (created_by removed)
        await sqlConnectionTableCreator`
              INSERT INTO "system_prompt_history" (prompt_content)
              VALUES (${prompt_content});
            `;

        response.body = JSON.stringify({
          message: "System prompt updated successfully",
        });
      } catch (err) {
        response.statusCode = 500;
        logger.error("Operation failed", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = "prompt_content is required";
    }
  },

  async "POST /admin/restore_system_prompt"({ event, sqlConnection: sqlConnectionTableCreator, response, logger }) {
    try {
      // Prefer query param history_id; fallback to body with prompt_content for backward compatibility
      const historyId =
        event.queryStringParameters &&
        event.queryStringParameters.history_id
          ? event.queryStringParameters.history_id
          : null;

      if (historyId) {
        // Fetch the prompt_content for the given history_id and insert as new active prompt
        const rows = await sqlConnectionTableCreator`
              SELECT prompt_content
              FROM "system_prompt_history"
              WHERE history_id = ${historyId}
              LIMIT 1;
            `;

        const fromHistory = rows[0]?.prompt_content;
        if (!fromHistory) {
          response.statusCode = 404;
          response.body = JSON.stringify({
            error: "History entry not found",
          });
          return;
        }

        await sqlConnectionTableCreator`
              INSERT INTO "system_prompt_history" (prompt_content)
              VALUES (${fromHistory});
            `;

        response.body = JSON.stringify({
          message: "System prompt restored successfully",
        });
        return;
      }

      // Fallback: body-based restore (no created_by)
      if (event.body) {
        const { prompt_content } = JSON.parse(event.body);
        if (!prompt_content || !prompt_content.trim()) {
          response.statusCode = 400;
          response.body = "prompt_content is required";
          return;
        }

        await sqlConnectionTableCreator`
              INSERT INTO "system_prompt_history" (prompt_content)
              VALUES (${prompt_content});
            `;

        response.body = JSON.stringify({
          message: "System prompt restored successfully",
        });
      } else {
        response.statusCode = 400;
        response.body = "history_id or prompt_content is required";
      }
    } catch (err) {
      response.statusCode = 500;
      logger.error("Operation failed", { error: err.message, stack: err.stack });
      response.body = JSON.stringify({ error: "Internal server error" });
    }
  },

  async "GET /admin/empathy_prompts"(ctx) {
    const { sqlConnection: sql, response, logger } = ctx;
    try {
      const organizationId = empathyOrganization(ctx);
      if (organizationId === undefined) return;
      const [organizationPrompt, ...history] = await sql`
        SELECT history_id, prompt_content, empathy_tool, schema_identifier, schema_variant, schema_version, created_at
        FROM "empathy_prompt_history"
        WHERE ${organizationId === null ? sql`organization_id IS NULL` : sql`organization_id = ${organizationId}`}
        ORDER BY created_at DESC NULLS LAST, history_id DESC;
      `;
      let current = organizationPrompt;
      if (!current) {
        [current] = await sql`
          SELECT prompt_content, empathy_tool
          FROM "empathy_prompt_history"
          WHERE organization_id IS NULL
          ORDER BY created_at DESC NULLS LAST, history_id DESC
          LIMIT 1;
        `;
      }
      return {
        current_prompt: current?.prompt_content || "",
        current_empathy_tool: current?.empathy_tool || "CARE",
        history,
      };
    } catch (err) {
      response.statusCode = 500;
      logger.error("Operation failed", { error: err.message, stack: err.stack });
      response.body = JSON.stringify({ error: "Internal server error" });
    }
  },

  async "POST /admin/update_empathy_prompt"(ctx) {
    const { event, sqlConnection: sql, response, logger } = ctx;
    if (event.body) {
      try {
        const body = JSON.parse(event.body);
        const { prompt_content, empathy_tool } = body;
        if (!validateEmpathyPrompt(response, prompt_content)) return;

        const organizationId = empathyOrganization(ctx, body);
        if (organizationId === undefined) return;
        await insertEmpathyPrompt(sql, organizationId, prompt_content, empathy_tool);

        response.body = JSON.stringify({
          message: "Empathy prompt updated successfully",
        });
      } catch (err) {
        response.statusCode = 500;
        logger.error("Operation failed", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = "prompt_content is required";
    }
  },

  async "POST /admin/restore_empathy_prompt"(ctx) {
    const { event, sqlConnection: sql, response, logger } = ctx;
    try {
      const historyId =
        event.queryStringParameters &&
        event.queryStringParameters.history_id
          ? event.queryStringParameters.history_id
          : null;

      if (historyId) {
        const body = event.body ? JSON.parse(event.body) : null;
        const organizationId = empathyOrganization(ctx, body);
        if (organizationId === undefined) return;
        const useHistoryScope = ctx.scope.superAdmin && requestedOrganization(ctx, body) === undefined;
        const rows = await sql`
              SELECT prompt_content, empathy_tool${ctx.scope.superAdmin ? sql`, organization_id` : sql``}
              FROM "empathy_prompt_history"
              WHERE history_id = ${historyId}
                ${useHistoryScope ? sql`` : sql`AND (organization_id = ${organizationId} OR organization_id IS NULL)`}
              LIMIT 1;
            `;

        const fromHistory = rows[0]?.prompt_content;
        if (!fromHistory) {
          if (!ctx.scope.superAdmin) return void forbidden(response);
          response.statusCode = 404;
          response.body = JSON.stringify({
            error: "History entry not found",
          });
          return;
        }

        if (!validateEmpathyPrompt(response, fromHistory)) return;
        await insertEmpathyPrompt(sql, useHistoryScope ? rows[0].organization_id : organizationId, fromHistory, rows[0].empathy_tool);

        response.body = JSON.stringify({
          message: "Empathy prompt restored successfully",
        });
        return;
      }

      // Fallback: body-based restore
      if (event.body) {
        const body = JSON.parse(event.body);
        const { prompt_content, empathy_tool } = body;
        if (!validateEmpathyPrompt(response, prompt_content)) return;

        const organizationId = empathyOrganization(ctx, body);
        if (organizationId === undefined) return;
        await insertEmpathyPrompt(sql, organizationId, prompt_content, empathy_tool);

        response.body = JSON.stringify({
          message: "Empathy prompt restored successfully",
        });
      } else {
        response.statusCode = 400;
        response.body = "history_id or prompt_content is required";
      }
    } catch (err) {
      response.statusCode = 500;
      logger.error("Operation failed", { error: err.message, stack: err.stack });
      response.body = JSON.stringify({ error: "Internal server error" });
    }
  },
};
