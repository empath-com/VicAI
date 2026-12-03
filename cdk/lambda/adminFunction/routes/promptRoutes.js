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

  async "GET /admin/empathy_prompts"({ sqlConnection: sqlConnectionTableCreator, response, logger }) {
    try {
      // Get the latest empathy prompt from history table
      const latestPrompt = await sqlConnectionTableCreator`
            SELECT prompt_content, created_at
            FROM "empathy_prompt_history"
            ORDER BY created_at DESC
            LIMIT 1;
          `;

      // Get prompt history excluding the latest one
      const promptHistory = await sqlConnectionTableCreator`
            SELECT history_id, prompt_content, created_at
            FROM "empathy_prompt_history"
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

  async "POST /admin/update_empathy_prompt"({ event, sqlConnection: sqlConnectionTableCreator, response, logger }) {
    if (event.body) {
      try {
        const { prompt_content } = JSON.parse(event.body);
        if (!prompt_content || !prompt_content.trim()) {
          response.statusCode = 400;
          response.body = "prompt_content is required";
          return;
        }

        // Insert new prompt into history
        await sqlConnectionTableCreator`
              INSERT INTO "empathy_prompt_history" (prompt_content)
              VALUES (${prompt_content});
            `;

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

  async "POST /admin/restore_empathy_prompt"({ event, sqlConnection: sqlConnectionTableCreator, response, logger }) {
    try {
      const historyId =
        event.queryStringParameters &&
        event.queryStringParameters.history_id
          ? event.queryStringParameters.history_id
          : null;

      if (historyId) {
        // Fetch the prompt_content for the given history_id and insert as new active prompt
        const rows = await sqlConnectionTableCreator`
              SELECT prompt_content
              FROM "empathy_prompt_history"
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
              INSERT INTO "empathy_prompt_history" (prompt_content)
              VALUES (${fromHistory});
            `;

        response.body = JSON.stringify({
          message: "Empathy prompt restored successfully",
        });
        return;
      }

      // Fallback: body-based restore
      if (event.body) {
        const { prompt_content } = JSON.parse(event.body);
        if (!prompt_content || !prompt_content.trim()) {
          response.statusCode = 400;
          response.body = "prompt_content is required";
          return;
        }

        await sqlConnectionTableCreator`
              INSERT INTO "empathy_prompt_history" (prompt_content)
              VALUES (${prompt_content});
            `;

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
