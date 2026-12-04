const { requireTargetOrganization, forbidden } = require("./organizationScope");

const routes = {
  // ── Question Bank CRUD ─────────────────────────────────────────────
  async "GET /admin/question_bank"({ event, sqlConnection: sqlConnectionTableCreator, response, logger }) {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.organization_id
    ) {
      try {
        const { organization_id } = event.queryStringParameters;
        const questions = await sqlConnectionTableCreator`
              SELECT * FROM "question_bank"
              WHERE organization_id = ${organization_id}
              ORDER BY created_at DESC;
            `;
        response.body = JSON.stringify(questions);
      } catch (err) {
        response.statusCode = 500;
        logger.error("Failed to fetch question bank", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "organization_id is required" });
    }
  },

  async "POST /admin/question_bank"({ event, sqlConnection: sqlConnectionTableCreator, response, logger }) {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.organization_id &&
      event.body
    ) {
      try {
        const { organization_id } = event.queryStringParameters;
        // Resolve created_by: look up user_id from users table using the authenticated email
        const authEmail = event.requestContext?.authorizer?.email;
        if (!authEmail) {
          response.statusCode = 401;
          response.body = JSON.stringify({ error: "Unable to determine user identity" });
          return;
        }
        const userLookup = await sqlConnectionTableCreator`
              SELECT user_id FROM "users" WHERE user_email = ${authEmail} LIMIT 1;
            `;
        if (userLookup.length === 0) {
          response.statusCode = 400;
          response.body = JSON.stringify({ error: "Authenticated user not found in users table" });
          return;
        }
        const created_by = userLookup[0].user_id;
        const { title, question_text, evaluation_criteria, clinical_intent, category, difficulty_level, is_mandatory, weight, max_score, tags } = JSON.parse(event.body);

        if (!title || !question_text || !evaluation_criteria) {
          response.statusCode = 400;
          response.body = JSON.stringify({ error: "title, question_text, and evaluation_criteria are required" });
          return;
        }

        const safeTags = Array.isArray(tags) ? tags : [];

        const newQuestion = await sqlConnectionTableCreator`
              INSERT INTO "question_bank" (
                organization_id, created_by, title, question_text, evaluation_criteria,
                clinical_intent, category, difficulty_level, is_mandatory, weight, max_score, tags
              )
              VALUES (
                ${organization_id}, ${created_by}, ${title}, ${question_text}, ${evaluation_criteria},
                ${clinical_intent || null}, ${category || null}, ${difficulty_level || null},
                ${is_mandatory !== undefined ? is_mandatory : false},
                ${weight !== undefined ? weight : 1.0},
                ${max_score !== undefined ? max_score : 100},
                ${safeTags}
              )
              RETURNING *;
            `;

        response.statusCode = 201;
        response.body = JSON.stringify(newQuestion[0]);
      } catch (err) {
        response.statusCode = 500;
        logger.error("Failed to create question", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "organization_id and request body are required" });
    }
  },

  async "PUT /admin/question_bank"({ event, sqlConnection: sqlConnectionTableCreator, response, logger }) {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.question_id &&
      event.body
    ) {
      try {
        const { question_id } = event.queryStringParameters;
        const { title, question_text, evaluation_criteria, clinical_intent, category, difficulty_level, is_mandatory, weight, max_score, tags } = JSON.parse(event.body);

        const updated = await sqlConnectionTableCreator`
              UPDATE "question_bank"
              SET
                title = COALESCE(${title || null}, title),
                question_text = COALESCE(${question_text || null}, question_text),
                evaluation_criteria = COALESCE(${evaluation_criteria || null}, evaluation_criteria),
                clinical_intent = COALESCE(${clinical_intent !== undefined ? clinical_intent : null}, clinical_intent),
                category = COALESCE(${category !== undefined ? category : null}, category),
                difficulty_level = COALESCE(${difficulty_level !== undefined ? difficulty_level : null}, difficulty_level),
                is_mandatory = COALESCE(${is_mandatory !== undefined ? is_mandatory : null}, is_mandatory),
                weight = COALESCE(${weight !== undefined ? weight : null}, weight),
                max_score = COALESCE(${max_score !== undefined ? max_score : null}, max_score),
                tags = COALESCE(${tags !== undefined ? tags : null}, tags)
              WHERE question_id = ${question_id}
              RETURNING *;
            `;

        if (updated.length === 0) {
          response.statusCode = 404;
          response.body = JSON.stringify({ error: "Question not found" });
        } else {
          response.body = JSON.stringify(updated[0]);
        }
      } catch (err) {
        response.statusCode = 500;
        logger.error("Failed to update question", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "question_id and request body are required" });
    }
  },

  async "DELETE /admin/question_bank"({ event, sqlConnection: sqlConnectionTableCreator, response, logger }) {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.question_id
    ) {
      try {
        const { question_id } = event.queryStringParameters;

        const updated = await sqlConnectionTableCreator`
              DELETE FROM "question_bank"
              WHERE question_id = ${question_id}
              RETURNING question_id;
            `;

        if (updated.length === 0) {
          response.statusCode = 404;
          response.body = JSON.stringify({ error: "Question not found" });
        } else {
          response.body = JSON.stringify({ message: "Question deleted successfully." });
        }
      } catch (err) {
        response.statusCode = 500;
        logger.error("Failed to delete question", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "question_id is required" });
    }
  },

  // ── DTP Bank CRUD ──────────────────────────────────────────────────
  async "GET /admin/dtp_bank"({ event, sqlConnection: sqlConnectionTableCreator, response, logger }) {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.organization_id
    ) {
      try {
        const { organization_id } = event.queryStringParameters;
        const dtpItems = await sqlConnectionTableCreator`
              SELECT * FROM "dtp_bank"
              WHERE organization_id = ${organization_id}
              ORDER BY created_at DESC;
            `;
        response.body = JSON.stringify(dtpItems);
      } catch (err) {
        response.statusCode = 500;
        logger.error("Failed to fetch DTP bank", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "organization_id is required" });
    }
  },

  async "POST /admin/dtp_bank"({ event, sqlConnection: sqlConnectionTableCreator, response, logger }) {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.organization_id &&
      event.body
    ) {
      try {
        const { organization_id } = event.queryStringParameters;
        // Resolve created_by from authenticated email
        const authEmail = event.requestContext?.authorizer?.email;
        if (!authEmail) {
          response.statusCode = 401;
          response.body = JSON.stringify({ error: "Unable to determine user identity" });
          return;
        }
        const userLookup = await sqlConnectionTableCreator`
              SELECT user_id FROM "users" WHERE user_email = ${authEmail} LIMIT 1;
            `;
        if (userLookup.length === 0) {
          response.statusCode = 400;
          response.body = JSON.stringify({ error: "Authenticated user not found in users table" });
          return;
        }
        const created_by = userLookup[0].user_id;
        const { title, expected_dtp_text, clinical_intent, evaluation_criteria, tags, is_required } = JSON.parse(event.body);

        if (!title || !expected_dtp_text) {
          response.statusCode = 400;
          response.body = JSON.stringify({ error: "title and expected_dtp_text are required" });
          return;
        }

        const safeTags = Array.isArray(tags) ? tags : [];

        const newDtp = await sqlConnectionTableCreator`
              INSERT INTO "dtp_bank" (
                organization_id, created_by, title, expected_dtp_text,
                clinical_intent, evaluation_criteria, tags, is_required
              )
              VALUES (
                ${organization_id}, ${created_by}, ${title}, ${expected_dtp_text},
                ${clinical_intent || null}, ${evaluation_criteria || null},
                ${safeTags}, ${is_required !== undefined ? is_required : false}
              )
              RETURNING *;
            `;

        response.statusCode = 201;
        response.body = JSON.stringify(newDtp[0]);
      } catch (err) {
        response.statusCode = 500;
        logger.error("Failed to create DTP item", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "organization_id and request body are required" });
    }
  },

  async "PUT /admin/dtp_bank"({ event, sqlConnection: sqlConnectionTableCreator, response, logger }) {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.dtp_id &&
      event.body
    ) {
      try {
        const { dtp_id } = event.queryStringParameters;
        const { title, expected_dtp_text, clinical_intent, evaluation_criteria, tags, is_required, is_active } = JSON.parse(event.body);

        const updated = await sqlConnectionTableCreator`
              UPDATE "dtp_bank"
              SET
                title = COALESCE(${title || null}, title),
                expected_dtp_text = COALESCE(${expected_dtp_text || null}, expected_dtp_text),
                clinical_intent = COALESCE(${clinical_intent !== undefined ? clinical_intent : null}, clinical_intent),
                evaluation_criteria = COALESCE(${evaluation_criteria !== undefined ? evaluation_criteria : null}, evaluation_criteria),
                tags = COALESCE(${tags !== undefined ? tags : null}, tags),
                is_required = COALESCE(${is_required !== undefined ? is_required : null}, is_required),
                is_active = COALESCE(${is_active !== undefined ? is_active : null}, is_active)
              WHERE dtp_id = ${dtp_id}
              RETURNING *;
            `;

        if (updated.length === 0) {
          response.statusCode = 404;
          response.body = JSON.stringify({ error: "DTP item not found" });
        } else {
          response.body = JSON.stringify(updated[0]);
        }
      } catch (err) {
        response.statusCode = 500;
        logger.error("Failed to update DTP item", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "dtp_id and request body are required" });
    }
  },

  async "DELETE /admin/dtp_bank"({ event, sqlConnection: sqlConnectionTableCreator, response, logger }) {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.dtp_id
    ) {
      try {
        const { dtp_id } = event.queryStringParameters;

        const deleted = await sqlConnectionTableCreator`
              DELETE FROM "dtp_bank"
              WHERE dtp_id = ${dtp_id}
              RETURNING dtp_id;
            `;

        if (deleted.length === 0) {
          response.statusCode = 404;
          response.body = JSON.stringify({ error: "DTP item not found" });
        } else {
          response.body = JSON.stringify({ message: "DTP item deleted successfully." });
        }
      } catch (err) {
        response.statusCode = 500;
        logger.error("Failed to delete DTP item", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "dtp_id is required" });
    }
  },

  // ── Recommendations Bank CRUD ─────────────────────────────────────────
  async "GET /admin/recommendations_bank"({ event, sqlConnection: sqlConnectionTableCreator, response, logger }) {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.organization_id
    ) {
      try {
        const { organization_id } = event.queryStringParameters;
        const recItems = await sqlConnectionTableCreator`
              SELECT * FROM "recommendations_bank"
              WHERE organization_id = ${organization_id}
              ORDER BY created_at DESC;
            `;
        response.body = JSON.stringify(recItems);
      } catch (err) {
        response.statusCode = 500;
        logger.error("Failed to fetch recommendations bank", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "organization_id is required" });
    }
  },

  async "POST /admin/recommendations_bank"({ event, sqlConnection: sqlConnectionTableCreator, response, logger }) {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.organization_id &&
      event.body
    ) {
      try {
        const { organization_id } = event.queryStringParameters;
        // Resolve created_by from authenticated email
        const authEmail = event.requestContext?.authorizer?.email;
        if (!authEmail) {
          response.statusCode = 401;
          response.body = JSON.stringify({ error: "Unable to determine user identity" });
          return;
        }
        const userLookup = await sqlConnectionTableCreator`
              SELECT user_id FROM "users" WHERE user_email = ${authEmail} LIMIT 1;
            `;
        if (userLookup.length === 0) {
          response.statusCode = 400;
          response.body = JSON.stringify({ error: "Authenticated user not found in users table" });
          return;
        }
        const created_by = userLookup[0].user_id;
        const { title, recommendation_text, evaluation_criteria, rationale } = JSON.parse(event.body);

        if (!title || !recommendation_text) {
          response.statusCode = 400;
          response.body = JSON.stringify({ error: "title and recommendation_text are required" });
          return;
        }

        const safeTags = Array.isArray(JSON.parse(event.body).tags) ? JSON.parse(event.body).tags : [];

        const newRec = await sqlConnectionTableCreator`
              INSERT INTO "recommendations_bank" (
                organization_id, created_by, title, recommendation_text,
                evaluation_criteria, rationale, tags
              )
              VALUES (
                ${organization_id}, ${created_by}, ${title}, ${recommendation_text},
                ${evaluation_criteria || null}, ${rationale || null}, ${safeTags}
              )
              RETURNING *;
            `;

        response.statusCode = 201;
        response.body = JSON.stringify(newRec[0]);
      } catch (err) {
        response.statusCode = 500;
        logger.error("Failed to create recommendation item", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "organization_id and request body are required" });
    }
  },

  async "PUT /admin/recommendations_bank"({ event, sqlConnection: sqlConnectionTableCreator, response, logger }) {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.recommendation_id &&
      event.body
    ) {
      try {
        const { recommendation_id } = event.queryStringParameters;
        const { title, recommendation_text, evaluation_criteria, rationale, tags, is_active } = JSON.parse(event.body);

        const updated = await sqlConnectionTableCreator`
              UPDATE "recommendations_bank"
              SET
                title = COALESCE(${title || null}, title),
                recommendation_text = COALESCE(${recommendation_text || null}, recommendation_text),
                evaluation_criteria = COALESCE(${evaluation_criteria !== undefined ? evaluation_criteria : null}, evaluation_criteria),
                rationale = COALESCE(${rationale !== undefined ? rationale : null}, rationale),
                tags = COALESCE(${tags !== undefined ? tags : null}, tags),
                is_active = COALESCE(${is_active !== undefined ? is_active : null}, is_active)
              WHERE recommendation_id = ${recommendation_id}
              RETURNING *;
            `;

        if (updated.length === 0) {
          response.statusCode = 404;
          response.body = JSON.stringify({ error: "Recommendation item not found" });
        } else {
          response.body = JSON.stringify(updated[0]);
        }
      } catch (err) {
        response.statusCode = 500;
        logger.error("Failed to update recommendation item", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "recommendation_id and request body are required" });
    }
  },

  async "DELETE /admin/recommendations_bank"({ event, sqlConnection: sqlConnectionTableCreator, response, logger }) {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.recommendation_id
    ) {
      try {
        const { recommendation_id } = event.queryStringParameters;

        const deleted = await sqlConnectionTableCreator`
              DELETE FROM "recommendations_bank"
              WHERE recommendation_id = ${recommendation_id}
              RETURNING recommendation_id;
            `;

        if (deleted.length === 0) {
          response.statusCode = 404;
          response.body = JSON.stringify({ error: "Recommendation item not found" });
        } else {
          response.body = JSON.stringify({ message: "Recommendation item deleted successfully." });
        }
      } catch (err) {
        response.statusCode = 500;
        logger.error("Failed to delete recommendation item", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "recommendation_id is required" });
    }
  },
};

const bankIds = {
  question_bank: "question_id",
  dtp_bank: "dtp_id",
  recommendations_bank: "recommendation_id",
};
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

module.exports = Object.fromEntries(Object.entries(routes).map(([route, handler]) => [route, async (ctx) => {
  const { event, scope, sqlConnection: sql, response } = ctx;
  const query = event.queryStringParameters;
  const [method, path] = route.split(" ");
  const table = path.slice("/admin/".length);
  const id = bankIds[table];
  try {
    for (const key of ["organization_id", id]) {
      if (query?.[key] != null && !uuid.test(query[key])) {
        response.statusCode = 400;
        return { error: `${key} must be a UUID` };
      }
    }
    if (query?.organization_id && !requireTargetOrganization(ctx, query.organization_id)) return;
    if (!scope.superAdmin && (method === "PUT" || method === "DELETE") && query?.[id]) {
      const rows = await sql`
        SELECT 1 FROM ${sql(table)} WHERE ${sql(id)} = ${query[id]} AND organization_id = ${scope.organizationId}
      `;
      if (!rows.length) return void forbidden(response);
    }
    return await handler(ctx);
  } catch (err) {
    ctx.logger.error("Bank operation failed", { error: err.message, stack: err.stack });
    response.statusCode = 500;
    return { error: "Internal server error" };
  }
}]));
