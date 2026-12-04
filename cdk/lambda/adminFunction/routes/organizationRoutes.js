const { organizationColumns, pickProvided, rejectInvalidSelection, assignments } = require("../../lib/shared/modelFields");
const { requireTargetOrganization } = require("./organizationScope");

module.exports = {
  // ── Organization CRUD ──────────────────────────────────────────────
  async "GET /admin/organizations"({ sqlConnection: sqlConnectionTableCreator, response, logger, scope }) {
    try {
      const orgs = await sqlConnectionTableCreator`
            SELECT * FROM "organizations"
            ${scope.superAdmin ? sqlConnectionTableCreator`` : sqlConnectionTableCreator`WHERE organization_id = ${scope.organizationId}`}
            ORDER BY created_at DESC;
          `;
      response.body = JSON.stringify(orgs);
    } catch (err) {
      response.statusCode = 500;
      logger.error("Operation failed", { error: err.message, stack: err.stack });
      response.body = JSON.stringify({ error: "Internal server error" });
    }
  },

  async "GET /admin/organization"(ctx) {
    const { event, sqlConnection: sqlConnectionTableCreator, response, logger } = ctx;
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.organization_id
    ) {
      try {
        const { organization_id } = event.queryStringParameters;
        if (!requireTargetOrganization(ctx, organization_id)) return;
        const org = await sqlConnectionTableCreator`
              SELECT * FROM "organizations"
              WHERE organization_id = ${organization_id};
            `;
        if (org.length === 0) {
          response.statusCode = 404;
          response.body = JSON.stringify({ error: "Organization not found" });
        } else {
          response.body = JSON.stringify(org[0]);
        }
      } catch (err) {
        response.statusCode = 500;
        logger.error("Operation failed", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "organization_id is required" });
    }
  },

  async "POST /admin/create_organization"({ event, sqlConnection: sqlConnectionTableCreator, response, logger }) {
    if (event.body) {
      try {
        const body = JSON.parse(event.body);
        const { name, description, type, ai_persona, user_role, icon_color, system_prompt } = body;
        const defaults = pickProvided(body, organizationColumns);
        if (!name || !name.trim()) {
          response.statusCode = 400;
          response.body = JSON.stringify({ error: "name is required" });
          return;
        }
        if (rejectInvalidSelection(response, defaults)) return;
        const newOrg = await sqlConnectionTableCreator`
              INSERT INTO "organizations" (
                name, description, type, ai_persona, user_role, icon_color, system_prompt,
                default_base_model_key, default_empathy_model_key, default_empathy_sample_model_key, default_debrief_model_key
              )
              VALUES (
                ${name},
                ${description || null},
                ${type || null},
                ${ai_persona || 'Patient'},
                ${user_role || 'Student'},
                ${icon_color || '#03045E'},
                ${system_prompt || null},
                ${defaults.default_base_model_key ?? null},
                ${defaults.default_empathy_model_key ?? null},
                ${defaults.default_empathy_sample_model_key ?? null},
                ${defaults.default_debrief_model_key ?? null}
              )
              RETURNING *;
            `;
        response.statusCode = 201;
        response.body = JSON.stringify(newOrg[0]);
      } catch (err) {
        response.statusCode = 500;
        logger.error("Operation failed", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "Request body is required" });
    }
  },

  async "PUT /admin/update_organization"({ event, sqlConnection: sqlConnectionTableCreator, response, logger }) {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.organization_id &&
      event.body
    ) {
      try {
        const { organization_id } = event.queryStringParameters;
        const body = JSON.parse(event.body);
        const { name, description, type, ai_persona, user_role, icon_color, system_prompt } = body;
        // Omitted defaults stay unchanged; an explicit null clears the default.
        const defaults = pickProvided(body, organizationColumns);
        if (rejectInvalidSelection(response, defaults)) return;
        if ("default_empathy_model_key" in defaults || "default_empathy_sample_model_key" in defaults) {
          const [stored] = await sqlConnectionTableCreator`
                SELECT default_empathy_model_key, default_empathy_sample_model_key FROM "organizations"
                WHERE organization_id = ${organization_id};
              `;
          if (!stored) {
            response.statusCode = 404;
            response.body = JSON.stringify({ error: "Organization not found" });
            return;
          }
          // The judge and sample defaults must differ after merging with the stored values.
          if (rejectInvalidSelection(response, { ...stored, ...defaults })) return;
        }

        const updated = await sqlConnectionTableCreator`
              UPDATE "organizations"
              SET
                name = COALESCE(${name || null}, name),
                description = COALESCE(${description || null}, description),
                type = COALESCE(${type || null}, type),
                ai_persona = COALESCE(${ai_persona || null}, ai_persona),
                user_role = COALESCE(${user_role || null}, user_role),
                icon_color = COALESCE(${icon_color || null}, icon_color),
                system_prompt = COALESCE(${system_prompt || null}, system_prompt)${assignments(sqlConnectionTableCreator, defaults)}
              WHERE organization_id = ${organization_id}
              RETURNING *;
            `;

        if (updated.length === 0) {
          response.statusCode = 404;
          response.body = JSON.stringify({ error: "Organization not found" });
        } else {
          response.body = JSON.stringify(updated[0]);
        }
      } catch (err) {
        response.statusCode = 500;
        logger.error("Operation failed", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "organization_id and request body are required" });
    }
  },

  async "DELETE /admin/delete_organization"({ event, sqlConnection: sqlConnectionTableCreator, response, logger }) {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.organization_id
    ) {
      try {
        const { organization_id } = event.queryStringParameters;
        await sqlConnectionTableCreator`
              DELETE FROM "organizations"
              WHERE organization_id = ${organization_id};
            `;
        response.body = JSON.stringify({ message: "Organization deleted successfully." });
      } catch (err) {
        response.statusCode = 500;
        logger.error("Operation failed", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "organization_id is required" });
    }
  },
};
