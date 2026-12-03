const { validateTagsField, normalizeCreateFields } = require("../shared/questionBankFields");
const {
  BANK_DESCRIPTORS,
  validateRequiredTextFields,
  normalizeBankCreateFields,
} = require("../shared/bankItemFields");

module.exports = {
  "GET /instructor/question_bank": async ({ event, sqlConnection, response, userEmailAttribute }) => {
    try {
      const organizationId = event.queryStringParameters?.organization_id;
      if (!organizationId) {
        response.statusCode = 400;
        response.body = JSON.stringify({ error: "organization_id is required" });
        return;
      }

      const membership = await sqlConnection`
            SELECT 1
            FROM "users" u
            JOIN "enrollments" e ON e.user_id = u.user_id
            JOIN "simulation_groups" g ON g.simulation_group_id = e.simulation_group_id
            WHERE u.user_email = ${userEmailAttribute}
              AND e.enrollment_type = 'instructor'
              AND g.organization_id = ${organizationId}
            LIMIT 1;
          `;
      if (membership.length === 0) {
        response.statusCode = 403;
        response.body = JSON.stringify({ error: "Forbidden: organization access required" });
        return;
      }

      const data = await sqlConnection`
            SELECT * FROM "question_bank"
            WHERE organization_id = ${organizationId}
            ORDER BY created_at DESC;
          `;
      response.statusCode = 200;
      response.body = JSON.stringify(data);
    } catch (err) {
      response.statusCode = 500;
      console.error(err);
      response.body = JSON.stringify({ error: "Internal server error" });
    }
  },

  "POST /instructor/question_bank": async ({ event, sqlConnection, response, logger }) => {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.organization_id &&
      event.body
    ) {
      try {
        const authEmail = event.requestContext?.authorizer?.email;
        if (!authEmail) {
          response.statusCode = 401;
          response.body = JSON.stringify({ error: "Unable to determine user identity" });
          return;
        }
        const userLookup = await sqlConnection`
              SELECT user_id FROM "users" WHERE user_email = ${authEmail} LIMIT 1;
            `;
        if (userLookup.length === 0) {
          response.statusCode = 400;
          response.body = JSON.stringify({ error: "Authenticated user not found in users table" });
          return;
        }
        const created_by = userLookup[0].user_id;
        const { organization_id } = event.queryStringParameters;
        const body = JSON.parse(event.body);
        const { title, question_text, evaluation_criteria, clinical_intent, category, difficulty_level, is_mandatory, weight, max_score, tags } = body;

        if (!title || !question_text || !evaluation_criteria) {
          response.statusCode = 400;
          response.body = JSON.stringify({ error: "title, question_text, and evaluation_criteria are required" });
          return;
        }

        // clinical_intent defaults to '' (not NULL) so a later GET returns the
        // same empty value the client renders; tags defaults to [].
        const { clinicalIntent: safeClinicalIntent } = normalizeCreateFields(body);
        const safeTags = Array.isArray(tags) ? tags : [];

        const newQuestion = await sqlConnection`
              INSERT INTO "question_bank" (
                organization_id, created_by, title, question_text, evaluation_criteria,
                clinical_intent, category, difficulty_level, is_mandatory, weight, max_score, tags
              )
              VALUES (
                ${organization_id}, ${created_by}, ${title}, ${question_text}, ${evaluation_criteria},
                ${safeClinicalIntent},
                ${category || null}, ${difficulty_level || null},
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

  "PUT /instructor/question_bank": async ({ event, sqlConnection, response, logger }) => {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.question_id &&
      event.body
    ) {
      try {
        const { question_id } = event.queryStringParameters;
        const { title, question_text, evaluation_criteria, clinical_intent, is_mandatory, tags } = JSON.parse(event.body);

        // Reject a non-array tags value before touching the database.
        const tagsCheck = validateTagsField(tags);
        if (!tagsCheck.ok) {
          response.statusCode = 400;
          response.body = JSON.stringify({ error: tagsCheck.error });
          return;
        }

        const updated = await sqlConnection`
              UPDATE "question_bank"
              SET
                title = COALESCE(${title || null}, title),
                question_text = COALESCE(${question_text || null}, question_text),
                evaluation_criteria = COALESCE(${evaluation_criteria || null}, evaluation_criteria),
                clinical_intent = COALESCE(${clinical_intent !== undefined ? clinical_intent : null}, clinical_intent),
                is_mandatory = COALESCE(${is_mandatory !== undefined ? is_mandatory : null}, is_mandatory),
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

  "DELETE /instructor/question_bank": async ({ event, sqlConnection, response, userEmailAttribute, logger }) => {
      if (
        event.queryStringParameters != null &&
        event.queryStringParameters.question_id
      ) {
        try {
          const { question_id } = event.queryStringParameters;

          const deleted = await sqlConnection`
                DELETE FROM "question_bank"
                WHERE question_id = ${question_id}
                  AND created_by = (
                    SELECT user_id
                    FROM "users"
                    WHERE user_email = ${userEmailAttribute}
                  )
                RETURNING question_id;
              `;

          if (deleted.length === 0) {
            response.statusCode = 404;
            response.body = JSON.stringify({ error: "Question not found or you do not have permission to delete it" });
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

  "GET /instructor/dtp_bank": async ({ event, sqlConnection, response, userEmailAttribute }) => {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.organization_id
    ) {
      try {
        const { organization_id } = event.queryStringParameters;
        const membership = await sqlConnection`
              SELECT 1
              FROM "users" u
              JOIN "enrollments" e ON e.user_id = u.user_id
              JOIN "simulation_groups" g ON g.simulation_group_id = e.simulation_group_id
              WHERE u.user_email = ${userEmailAttribute}
                AND e.enrollment_type = 'instructor'
                AND g.organization_id = ${organization_id}
              LIMIT 1;
            `;
        if (membership.length === 0) {
          response.statusCode = 403;
          response.body = JSON.stringify({ error: "Forbidden: organization access required" });
          return;
        }
        const data = await sqlConnection`
              SELECT * FROM "dtp_bank"
              WHERE organization_id = ${organization_id}
                AND is_active = true
              ORDER BY created_at DESC;
            `;
        response.statusCode = 200;
        response.body = JSON.stringify(data);
      } catch (err) {
        response.statusCode = 500;
        console.error(err);
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "organization_id is required" });
    }
  },

  "POST /instructor/dtp_bank": async ({ event, sqlConnection, response, logger }) => {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.organization_id &&
      event.body
    ) {
      try {
        const authEmail = event.requestContext?.authorizer?.email;
        if (!authEmail) {
          response.statusCode = 401;
          response.body = JSON.stringify({ error: "Unable to determine user identity" });
          return;
        }
        const userLookup = await sqlConnection`
              SELECT user_id FROM "users" WHERE user_email = ${authEmail} LIMIT 1;
            `;
        if (userLookup.length === 0) {
          response.statusCode = 400;
          response.body = JSON.stringify({ error: "Authenticated user not found in users table" });
          return;
        }
        const created_by = userLookup[0].user_id;
        const { organization_id } = event.queryStringParameters;
        const body = JSON.parse(event.body);
        const descriptor = BANK_DESCRIPTORS.dtp;

        // Trim before validating: a whitespace-only title passes a falsy
        // check but trips chk_dtp_title_not_empty, which would surface as a
        // 500 instead of a 400 naming the blank field.
        const requiredCheck = validateRequiredTextFields(body, descriptor.requiredTextKeys);
        if (!requiredCheck.ok) {
          response.statusCode = 400;
          response.body = JSON.stringify({ error: requiredCheck.error });
          return;
        }

        // Reject a present non-array tags value before touching the database.
        const tagsCheck = validateTagsField(body.tags);
        if (!tagsCheck.ok) {
          response.statusCode = 400;
          response.body = JSON.stringify({ error: tagsCheck.error });
          return;
        }

        const { text, tags: safeTags, booleans } = normalizeBankCreateFields(body, descriptor);

        const newDtp = await sqlConnection`
              INSERT INTO "dtp_bank" (
                organization_id, created_by, title, expected_dtp_text,
                clinical_intent, evaluation_criteria, tags, is_required
              )
              VALUES (
                ${organization_id}, ${created_by}, ${text.title}, ${text.expected_dtp_text},
                ${text.clinical_intent}, ${text.evaluation_criteria},
                ${safeTags}, ${booleans.is_required}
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

  "PUT /instructor/dtp_bank": async ({ event, sqlConnection, response, logger }) => {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.dtp_id &&
      event.body
    ) {
      try {
        const { dtp_id } = event.queryStringParameters;
        // is_active is deliberately not accepted here: instructor reads
        // filter on is_active = true, so honouring it would let a PUT hide
        // an item permanently — a delete under another name.
        const { title, expected_dtp_text, clinical_intent, evaluation_criteria, tags, is_required } =
          JSON.parse(event.body);

        // Reject a non-array tags value before touching the database, so no
        // column changes when tags are malformed.
        const tagsCheck = validateTagsField(tags);
        if (!tagsCheck.ok) {
          response.statusCode = 400;
          response.body = JSON.stringify({ error: tagsCheck.error });
          return;
        }

        const updated = await sqlConnection`
              UPDATE "dtp_bank"
              SET
                title = COALESCE(${title || null}, title),
                expected_dtp_text = COALESCE(${expected_dtp_text || null}, expected_dtp_text),
                clinical_intent = COALESCE(${clinical_intent !== undefined ? clinical_intent : null}, clinical_intent),
                evaluation_criteria = COALESCE(${evaluation_criteria !== undefined ? evaluation_criteria : null}, evaluation_criteria),
                tags = COALESCE(${tags !== undefined ? tags : null}, tags),
                is_required = COALESCE(${is_required !== undefined ? is_required : null}, is_required)
              WHERE dtp_id = ${dtp_id}
              RETURNING *;
            `;

        if (updated.length === 0) {
          response.statusCode = 404;
          response.body = JSON.stringify({ error: "DTP item not found" });
        } else {
          response.statusCode = 200;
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

  "DELETE /instructor/dtp_bank": async ({ event, sqlConnection, response, userEmailAttribute, logger }) => {
      if (
        event.queryStringParameters != null &&
        event.queryStringParameters.dtp_id
      ) {
        try {
          const { dtp_id } = event.queryStringParameters;

          const deleted = await sqlConnection`
                DELETE FROM "dtp_bank"
                WHERE dtp_id = ${dtp_id}
                  AND created_by = (
                    SELECT user_id
                    FROM "users"
                    WHERE user_email = ${userEmailAttribute}
                  )
                RETURNING dtp_id;
              `;

          if (deleted.length === 0) {
            response.statusCode = 404;
            response.body = JSON.stringify({ error: "DTP item not found or you do not have permission to delete it." });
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

  "GET /instructor/recommendations_bank": async ({ event, sqlConnection, response, userEmailAttribute }) => {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.organization_id
    ) {
      try {
        const { organization_id } = event.queryStringParameters;
        const membership = await sqlConnection`
              SELECT 1
              FROM "users" u
              JOIN "enrollments" e ON e.user_id = u.user_id
              JOIN "simulation_groups" g ON g.simulation_group_id = e.simulation_group_id
              WHERE u.user_email = ${userEmailAttribute}
                AND e.enrollment_type = 'instructor'
                AND g.organization_id = ${organization_id}
              LIMIT 1;
            `;
        if (membership.length === 0) {
          response.statusCode = 403;
          response.body = JSON.stringify({ error: "Forbidden: organization access required" });
          return;
        }
        const data = await sqlConnection`
              SELECT * FROM "recommendations_bank"
              WHERE organization_id = ${organization_id}
                AND is_active = true
              ORDER BY created_at DESC;
            `;
        response.statusCode = 200;
        response.body = JSON.stringify(data);
      } catch (err) {
        response.statusCode = 500;
        console.error(err);
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "organization_id is required" });
    }
  },

  "POST /instructor/recommendations_bank": async ({ event, sqlConnection, response, logger }) => {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.organization_id &&
      event.body
    ) {
      try {
        const authEmail = event.requestContext?.authorizer?.email;
        if (!authEmail) {
          response.statusCode = 401;
          response.body = JSON.stringify({ error: "Unable to determine user identity" });
          return;
        }
        const userLookup = await sqlConnection`
              SELECT user_id FROM "users" WHERE user_email = ${authEmail} LIMIT 1;
            `;
        if (userLookup.length === 0) {
          response.statusCode = 400;
          response.body = JSON.stringify({ error: "Authenticated user not found in users table" });
          return;
        }
        const created_by = userLookup[0].user_id;
        const { organization_id } = event.queryStringParameters;
        const body = JSON.parse(event.body);
        const descriptor = BANK_DESCRIPTORS.recommendation;

        // Trim before validating: a whitespace-only title passes a falsy
        // check but trips chk_rec_title_not_empty, which would surface as a
        // 500 instead of a 400 naming the blank field.
        const requiredCheck = validateRequiredTextFields(body, descriptor.requiredTextKeys);
        if (!requiredCheck.ok) {
          response.statusCode = 400;
          response.body = JSON.stringify({ error: requiredCheck.error });
          return;
        }

        // Reject a present non-array tags value before touching the database.
        const tagsCheck = validateTagsField(body.tags);
        if (!tagsCheck.ok) {
          response.statusCode = 400;
          response.body = JSON.stringify({ error: tagsCheck.error });
          return;
        }

        const { text, tags: safeTags } = normalizeBankCreateFields(body, descriptor);

        const newRec = await sqlConnection`
              INSERT INTO "recommendations_bank" (
                organization_id, created_by, title, recommendation_text,
                evaluation_criteria, rationale, tags
              )
              VALUES (
                ${organization_id}, ${created_by}, ${text.title}, ${text.recommendation_text},
                ${text.evaluation_criteria}, ${text.rationale}, ${safeTags}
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

  "PUT /instructor/recommendations_bank": async ({ event, sqlConnection, response, logger }) => {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.recommendation_id &&
      event.body
    ) {
      try {
        const { recommendation_id } = event.queryStringParameters;
        // is_active is deliberately not accepted here: instructor reads
        // filter on is_active = true, so honouring it would let a PUT hide
        // an item permanently — a delete under another name.
        const { title, recommendation_text, evaluation_criteria, rationale, tags } =
          JSON.parse(event.body);

        // Reject a non-array tags value before touching the database, so no
        // column changes when tags are malformed.
        const tagsCheck = validateTagsField(tags);
        if (!tagsCheck.ok) {
          response.statusCode = 400;
          response.body = JSON.stringify({ error: tagsCheck.error });
          return;
        }

        const updated = await sqlConnection`
              UPDATE "recommendations_bank"
              SET
                title = COALESCE(${title || null}, title),
                recommendation_text = COALESCE(${recommendation_text || null}, recommendation_text),
                evaluation_criteria = COALESCE(${evaluation_criteria !== undefined ? evaluation_criteria : null}, evaluation_criteria),
                rationale = COALESCE(${rationale !== undefined ? rationale : null}, rationale),
                tags = COALESCE(${tags !== undefined ? tags : null}, tags)
              WHERE recommendation_id = ${recommendation_id}
              RETURNING *;
            `;

        if (updated.length === 0) {
          response.statusCode = 404;
          response.body = JSON.stringify({ error: "Recommendation item not found" });
        } else {
          response.statusCode = 200;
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

  "DELETE /instructor/recommendations_bank": async ({ event, sqlConnection, response, userEmailAttribute, logger }) => {
          if (
            event.queryStringParameters != null &&
            event.queryStringParameters.recommendation_id
          ) {
            try {
              const { recommendation_id } = event.queryStringParameters;

              const deleted = await sqlConnection`
                  DELETE FROM "recommendations_bank"
                  WHERE recommendation_id = ${recommendation_id}
                    AND created_by = (
                      SELECT user_id
                      FROM "users"
                      WHERE user_email = ${userEmailAttribute}
                    )
                  RETURNING recommendation_id;
                `;

              if (deleted.length === 0) {
                response.statusCode = 404;
                response.body = JSON.stringify({ error: "Recommendation item not found or you do not have permission to delete it." });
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
