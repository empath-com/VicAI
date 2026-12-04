const { allows, forbidden } = require("./accessChecks");

const QUESTION = ["simulation_group_questions", "group_question_id", "question_bank", "question_id"];
const DTP = ["simulation_group_dtps", "group_dtp_id", "dtp_bank", "dtp_id"];
const RECOMMENDATION = ["simulation_group_recommendations", "group_recommendation_id", "recommendations_bank", "recommendation_id"];
const UUID_OID = 2950;

function scopeAccess(ctx, groupId, personaId) {
  return personaId
    ? ctx.checkInstructorPersonaAccess(personaId, groupId)
    : ctx.checkInstructorGroupAccess(groupId);
}

async function bankItemsBelongToGroup(sql, [, , bankTable, bankId], ids, groupId) {
  if (ids.some((id) => !id)) return false;
  const rows = await sql`
    SELECT count(DISTINCT bank.${sql(bankId)})::int AS found
    FROM ${sql(bankTable)} bank
    JOIN "simulation_groups" sg ON sg.organization_id = bank.organization_id
    WHERE sg.simulation_group_id = ${groupId} AND bank.${sql(bankId)} = ANY(${sql.array(ids, UUID_OID)}::uuid[]);
  `;
  return rows[0]?.found === new Set(ids.map((id) => String(id).toLowerCase())).size;
}

async function assignmentScope(sql, [table, assignmentId, bankTable, bankId], ids, groupId = null, personaId = null, itemId = null) {
  if (ids.some((id) => !id)) return [];
  return sql`
    SELECT a.${sql(assignmentId)} AS assignment_id, a.simulation_group_id
    FROM ${sql(table)} a
    JOIN "simulation_groups" sg ON sg.simulation_group_id = a.simulation_group_id
    JOIN ${sql(bankTable)} bank ON bank.${sql(bankId)} = a.${sql(bankId)} AND bank.organization_id = sg.organization_id
    LEFT JOIN "personas" p ON p.persona_id = a.persona_id AND p.simulation_group_id = a.simulation_group_id
    WHERE a.${sql(assignmentId)} = ANY(${sql.array(ids, UUID_OID)}::uuid[])
      AND (a.persona_id IS NULL OR p.persona_id IS NOT NULL)
      AND (${groupId}::uuid IS NULL OR a.simulation_group_id = ${groupId})
      AND (${personaId}::uuid IS NULL OR a.persona_id = ${personaId})
      AND (${itemId}::uuid IS NULL OR a.${sql(bankId)} = ${itemId});
  `;
}

module.exports = {
  "GET /instructor/simulation_group_questions": async (ctx) => {
    const { event, sqlConnection, response } = ctx;
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.simulation_group_id
    ) {
      const { simulation_group_id } = event.queryStringParameters;
      const persona_id = event.queryStringParameters.persona_id || null;

      try {
        if (!(await allows(response, scopeAccess(ctx, simulation_group_id, persona_id)))) return;
        let data;
        if (persona_id) {
          data = await sqlConnection`
                SELECT sgq.*, qb.title, qb.question_text, qb.evaluation_criteria, qb.clinical_intent, qb.category, qb.is_mandatory
                FROM "simulation_group_questions" sgq
                JOIN "question_bank" qb ON sgq.question_id = qb.question_id
                JOIN "simulation_groups" sg ON sg.simulation_group_id = sgq.simulation_group_id
                WHERE sgq.simulation_group_id = ${simulation_group_id}
                  AND sgq.persona_id = ${persona_id}
                  AND qb.organization_id = sg.organization_id
                ORDER BY sgq."order" ASC;
              `;
        } else {
          data = await sqlConnection`
                SELECT sgq.*, qb.title, qb.question_text, qb.evaluation_criteria, qb.clinical_intent, qb.category, qb.is_mandatory
                FROM "simulation_group_questions" sgq
                JOIN "question_bank" qb ON sgq.question_id = qb.question_id
                JOIN "simulation_groups" sg ON sg.simulation_group_id = sgq.simulation_group_id
                WHERE sgq.simulation_group_id = ${simulation_group_id}
                  AND qb.organization_id = sg.organization_id
                ORDER BY sgq."order" ASC;
              `;
        }
        response.statusCode = 200;
        response.body = JSON.stringify(data);
      } catch (err) {
        response.statusCode = 500;
        console.error(err);
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({
        error: "simulation_group_id is required",
      });
    }
  },

  "POST /instructor/simulation_group_questions": async (ctx) => {
    const { event, sqlConnection, response, userEmailAttribute } = ctx;
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.simulation_group_id &&
      event.body
    ) {
      const { simulation_group_id } = event.queryStringParameters;
      const body = JSON.parse(event.body);

      // Support both: question_id as a single string OR as an array of strings
      const rawId = body.question_id;
      const questionIds = Array.isArray(rawId) ? rawId : (rawId ? [rawId] : []);
      const persona_id = body.persona_id || null;

      if (questionIds.length === 0) {
        response.statusCode = 400;
        response.body = JSON.stringify({ error: "question_id or question_ids is required in request body" });
        return;
      }

      try {
        if (!(await allows(response, scopeAccess(ctx, simulation_group_id, persona_id)))) return;
        if (!(await bankItemsBelongToGroup(sqlConnection, QUESTION, questionIds, simulation_group_id))) return forbidden(response);
        // Resolve the instructor's user_id for added_by
        const userResult = await sqlConnection`
              SELECT user_id FROM "users" WHERE user_email = ${userEmailAttribute} LIMIT 1;
            `;
        const addedBy = userResult.length > 0 ? userResult[0].user_id : null;

        const results = [];
        for (const qId of questionIds) {
          const data = await sqlConnection`
                INSERT INTO "simulation_group_questions" (
                  group_question_id,
                  simulation_group_id,
                  question_id,
                  persona_id,
                  weight_override,
                  max_score_override,
                  "order",
                  added_by,
                  added_at
                )
                VALUES (
                  uuid_generate_v4(),
                  ${simulation_group_id},
                  ${qId},
                  ${persona_id},
                  ${body.weight_override ?? null},
                  ${body.max_score_override ?? null},
                  ${body.order ?? 0},
                  ${addedBy},
                  CURRENT_TIMESTAMP
                )
                RETURNING *;
              `;
          results.push(data[0]);
        }

        response.statusCode = 201;
        // Return single object for single insert, array for batch
        response.body = JSON.stringify(results.length === 1 ? results[0] : results);
      } catch (err) {
        response.statusCode = 500;
        console.error(err);
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({
        error:
          "simulation_group_id query parameter and request body with question_id(s) are required",
      });
    }
  },

  "DELETE /instructor/simulation_group_questions": async (ctx) => {
    const { event, sqlConnection, response } = ctx;
    if (event.queryStringParameters != null) {
      const {
        group_question_id,
        simulation_group_id,
        persona_id,
        question_id,
      } = event.queryStringParameters;
      const hasPatientAssignment = simulation_group_id && persona_id && question_id;
      if (!group_question_id && !hasPatientAssignment) {
        response.statusCode = 400;
        response.body = JSON.stringify({ error: "group_question_id or simulation_group_id, persona_id, and question_id are required" });
        return;
      }
      try {
        let authorizedGroupId = simulation_group_id;
        if (group_question_id) {
          const [scope] = await assignmentScope(sqlConnection, QUESTION, [group_question_id],
            simulation_group_id || null, persona_id || null, question_id || null);
          if (!scope) return forbidden(response);
          if (!(await allows(response, ctx.checkInstructorGroupAccess(scope.simulation_group_id)))) return;
          authorizedGroupId = scope.simulation_group_id;
        } else {
          if (!(await allows(response, scopeAccess(ctx, simulation_group_id, persona_id)))) return;
          if (!(await bankItemsBelongToGroup(sqlConnection, QUESTION, [question_id], simulation_group_id))) return forbidden(response);
        }
        const deleted = hasPatientAssignment
          ? await sqlConnection`
                  DELETE FROM "simulation_group_questions"
                  WHERE simulation_group_id = ${simulation_group_id}
                    AND persona_id = ${persona_id}
                    AND question_id = ${question_id}
                    AND (${group_question_id || null}::uuid IS NULL OR group_question_id = ${group_question_id || null})
                  RETURNING group_question_id;
                `
          : await sqlConnection`
                  DELETE FROM "simulation_group_questions"
                  WHERE group_question_id = ${group_question_id}
                    AND simulation_group_id = ${authorizedGroupId}
                  RETURNING group_question_id;
                `;

        if (deleted.length === 0) {
          response.statusCode = 404;
          response.body = JSON.stringify({ error: "Assignment not found" });
          return;
        }

        response.statusCode = 200;
        response.body = JSON.stringify({
          message: "Question unassigned successfully",
          group_question_ids: deleted.map((row) => row.group_question_id),
        });
      } catch (err) {
        response.statusCode = 500;
        console.error(err);
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "Question assignment identifiers are required" });
    }
  },

  "PUT /instructor/simulation_group_questions": async ({ event, sqlConnection, response, checkInstructorGroupAccess }) => {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.group_question_id
    ) {
      const { group_question_id } =
        event.queryStringParameters;
      const body = event.body ? JSON.parse(event.body) : {};

      try {
        const [scope] = await assignmentScope(sqlConnection, QUESTION, [group_question_id]);
        if (!scope) return forbidden(response);
        if (!(await allows(response, checkInstructorGroupAccess(scope.simulation_group_id)))) return;

        const data = await sqlConnection`
              UPDATE "simulation_group_questions"
              SET
                weight_override = COALESCE(${body.weight_override ?? null}, weight_override),
                max_score_override = COALESCE(${body.max_score_override ?? null}, max_score_override),
                "order" = COALESCE(${body.order ?? null}, "order")
              WHERE group_question_id = ${group_question_id}
                AND simulation_group_id = ${scope.simulation_group_id}
              RETURNING *;
            `;

        response.statusCode = 200;
        response.body = JSON.stringify(data[0]);
      } catch (err) {
        response.statusCode = 500;
        console.error(err);
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({
        error: "group_question_id is required",
      });
    }
  },

  "GET /instructor/simulation_group_dtps": async (ctx) => {
    const { event, sqlConnection, response } = ctx;
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.simulation_group_id
    ) {
      const { simulation_group_id } = event.queryStringParameters;
      const persona_id = event.queryStringParameters.persona_id || null;

      try {
        if (!(await allows(response, scopeAccess(ctx, simulation_group_id, persona_id)))) return;
        let data;
        if (persona_id) {
          data = await sqlConnection`
                SELECT sgd.*, db.title, db.expected_dtp_text, db.clinical_intent,
                       db.evaluation_criteria, db.tags, db.is_required, db.is_active
                FROM "simulation_group_dtps" sgd
                JOIN "dtp_bank" db ON sgd.dtp_id = db.dtp_id
                JOIN "simulation_groups" sg ON sg.simulation_group_id = sgd.simulation_group_id
                WHERE sgd.simulation_group_id = ${simulation_group_id}
                  AND sgd.persona_id = ${persona_id}
                  AND db.organization_id = sg.organization_id
                ORDER BY sgd.sort_order ASC, sgd.added_at ASC;
              `;
        } else {
          data = await sqlConnection`
                SELECT sgd.*, db.title, db.expected_dtp_text, db.clinical_intent,
                       db.evaluation_criteria, db.tags, db.is_required, db.is_active
                FROM "simulation_group_dtps" sgd
                JOIN "dtp_bank" db ON sgd.dtp_id = db.dtp_id
                JOIN "simulation_groups" sg ON sg.simulation_group_id = sgd.simulation_group_id
                WHERE sgd.simulation_group_id = ${simulation_group_id}
                  AND db.organization_id = sg.organization_id
                ORDER BY sgd.sort_order ASC, sgd.added_at ASC;
              `;
        }
        response.statusCode = 200;
        response.body = JSON.stringify(data);
      } catch (err) {
        response.statusCode = 500;
        console.error(err);
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({
        error: "simulation_group_id is required",
      });
    }
  },

  "POST /instructor/simulation_group_dtps": async (ctx) => {
    const { event, sqlConnection, response, userEmailAttribute } = ctx;
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.simulation_group_id &&
      event.body
    ) {
      const { simulation_group_id } = event.queryStringParameters;
      const body = JSON.parse(event.body);

      // Support both: dtp_id as a single string OR as an array of strings
      const rawId = body.dtp_id;
      const dtpIds = Array.isArray(rawId) ? rawId : (rawId ? [rawId] : []);
      const persona_id = body.persona_id || null;

      if (dtpIds.length === 0) {
        response.statusCode = 400;
        response.body = JSON.stringify({ error: "dtp_id is required in request body" });
        return;
      }

      try {
        if (!(await allows(response, scopeAccess(ctx, simulation_group_id, persona_id)))) return;
        if (!(await bankItemsBelongToGroup(sqlConnection, DTP, dtpIds, simulation_group_id))) return forbidden(response);
        // Resolve the instructor's user_id for added_by
        const userResult = await sqlConnection`
              SELECT user_id FROM "users" WHERE user_email = ${userEmailAttribute} LIMIT 1;
            `;
        const addedBy = userResult.length > 0 ? userResult[0].user_id : null;

        // Get current max sort_order for this group/persona
        const maxOrderResult = await sqlConnection`
              SELECT COALESCE(MAX(sort_order), -1) AS max_order
              FROM "simulation_group_dtps"
              WHERE simulation_group_id = ${simulation_group_id}
                AND ${persona_id ? sqlConnection`persona_id = ${persona_id}` : sqlConnection`persona_id IS NULL`};
            `;
        let nextOrder = (maxOrderResult[0]?.max_order ?? -1) + 1;

        const results = [];
        for (const dId of dtpIds) {
          const data = await sqlConnection`
                INSERT INTO "simulation_group_dtps" (
                  group_dtp_id,
                  simulation_group_id,
                  dtp_id,
                  persona_id,
                  sort_order,
                  added_by,
                  added_at
                )
                VALUES (
                  uuid_generate_v4(),
                  ${simulation_group_id},
                  ${dId},
                  ${persona_id},
                  ${nextOrder},
                  ${addedBy},
                  CURRENT_TIMESTAMP
                )
                RETURNING *;
              `;
          results.push(data[0]);
          nextOrder++;
        }

        response.statusCode = 201;
        response.body = JSON.stringify(results.length === 1 ? results[0] : results);
      } catch (err) {
        response.statusCode = 500;
        console.error(err);
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({
        error: "simulation_group_id query parameter and request body with dtp_id are required",
      });
    }
  },

  "PUT /instructor/simulation_group_dtps": async ({ event, sqlConnection, response, checkInstructorGroupAccess }) => {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.simulation_group_id &&
      event.body
    ) {
      const { simulation_group_id } = event.queryStringParameters;
      const body = JSON.parse(event.body);
      const orderArray = body.order;

      if (!Array.isArray(orderArray) || orderArray.length === 0) {
        response.statusCode = 400;
        response.body = JSON.stringify({ error: "order array is required in request body" });
        return;
      }

      try {
        if (!(await allows(response, checkInstructorGroupAccess(simulation_group_id)))) return;
        const ids = orderArray.map((item) => item?.group_dtp_id);
        const assignments = await assignmentScope(sqlConnection, DTP, ids, simulation_group_id);
        if (assignments.length !== new Set(ids.map((id) => String(id).toLowerCase())).size) return forbidden(response);
        const results = [];
        for (const item of orderArray) {
          const data = await sqlConnection`
                UPDATE "simulation_group_dtps"
                SET sort_order = ${item.sort_order}
                WHERE group_dtp_id = ${item.group_dtp_id}
                  AND simulation_group_id = ${simulation_group_id}
                RETURNING *;
              `;
          if (data.length > 0) results.push(data[0]);
        }

        response.statusCode = 200;
        response.body = JSON.stringify(results);
      } catch (err) {
        response.statusCode = 500;
        console.error(err);
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({
        error: "simulation_group_id and order array are required",
      });
    }
  },

  "DELETE /instructor/simulation_group_dtps": async ({ event, sqlConnection, response, checkInstructorGroupAccess }) => {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.group_dtp_id
    ) {
      const { group_dtp_id } = event.queryStringParameters;

      try {
        const [scope] = await assignmentScope(sqlConnection, DTP, [group_dtp_id]);
        if (!scope) return forbidden(response);
        if (!(await allows(response, checkInstructorGroupAccess(scope.simulation_group_id)))) return;

        await sqlConnection`
              DELETE FROM "simulation_group_dtps"
              WHERE group_dtp_id = ${group_dtp_id} AND simulation_group_id = ${scope.simulation_group_id};
            `;

        response.statusCode = 200;
        response.body = JSON.stringify({
          message: "DTP unassigned successfully",
        });
      } catch (err) {
        response.statusCode = 500;
        console.error(err);
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({
        error: "group_dtp_id is required",
      });
    }
  },
  // ── Recommendation Assignments ────────────────────────────────────────

  "GET /instructor/simulation_group_recommendations": async (ctx) => {
    const { event, sqlConnection, response } = ctx;
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.simulation_group_id
    ) {
      const { simulation_group_id } = event.queryStringParameters;
      const persona_id = event.queryStringParameters.persona_id || null;

      try {
        if (!(await allows(response, scopeAccess(ctx, simulation_group_id, persona_id)))) return;
        let data;
        if (persona_id) {
          data = await sqlConnection`
                SELECT sgr.*, rb.title, rb.recommendation_text,
                       rb.evaluation_criteria, rb.rationale, rb.is_active
                FROM "simulation_group_recommendations" sgr
                JOIN "recommendations_bank" rb ON sgr.recommendation_id = rb.recommendation_id
                JOIN "simulation_groups" sg ON sg.simulation_group_id = sgr.simulation_group_id
                WHERE sgr.simulation_group_id = ${simulation_group_id}
                  AND sgr.persona_id = ${persona_id}
                  AND rb.organization_id = sg.organization_id
                ORDER BY sgr.sort_order ASC, sgr.added_at ASC;
              `;
        } else {
          data = await sqlConnection`
                SELECT sgr.*, rb.title, rb.recommendation_text,
                       rb.evaluation_criteria, rb.rationale, rb.is_active
                FROM "simulation_group_recommendations" sgr
                JOIN "recommendations_bank" rb ON sgr.recommendation_id = rb.recommendation_id
                JOIN "simulation_groups" sg ON sg.simulation_group_id = sgr.simulation_group_id
                WHERE sgr.simulation_group_id = ${simulation_group_id}
                  AND rb.organization_id = sg.organization_id
                ORDER BY sgr.sort_order ASC, sgr.added_at ASC;
              `;
        }
        response.statusCode = 200;
        response.body = JSON.stringify(data);
      } catch (err) {
        response.statusCode = 500;
        console.error(err);
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({
        error: "simulation_group_id is required",
      });
    }
  },

  "POST /instructor/simulation_group_recommendations": async (ctx) => {
    const { event, sqlConnection, response, userEmailAttribute } = ctx;
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.simulation_group_id &&
      event.body
    ) {
      const { simulation_group_id } = event.queryStringParameters;
      const body = JSON.parse(event.body);

      // Support both: recommendation_id as a single string OR as an array of strings
      const rawId = body.recommendation_id;
      const recIds = Array.isArray(rawId) ? rawId : (rawId ? [rawId] : []);
      const persona_id = body.persona_id || null;

      if (recIds.length === 0) {
        response.statusCode = 400;
        response.body = JSON.stringify({ error: "recommendation_id is required in request body" });
        return;
      }

      try {
        if (!(await allows(response, scopeAccess(ctx, simulation_group_id, persona_id)))) return;
        if (!(await bankItemsBelongToGroup(sqlConnection, RECOMMENDATION, recIds, simulation_group_id))) return forbidden(response);
        // Resolve the instructor's user_id for added_by
        const userResult = await sqlConnection`
              SELECT user_id FROM "users" WHERE user_email = ${userEmailAttribute} LIMIT 1;
            `;
        const addedBy = userResult.length > 0 ? userResult[0].user_id : null;

        // Get current max sort_order for this group/persona
        const maxOrderResult = await sqlConnection`
              SELECT COALESCE(MAX(sort_order), -1) AS max_order
              FROM "simulation_group_recommendations"
              WHERE simulation_group_id = ${simulation_group_id}
                AND ${persona_id ? sqlConnection`persona_id = ${persona_id}` : sqlConnection`persona_id IS NULL`};
            `;
        let nextOrder = (maxOrderResult[0]?.max_order ?? -1) + 1;

        const results = [];
        for (const rId of recIds) {
          const data = await sqlConnection`
                INSERT INTO "simulation_group_recommendations" (
                  group_recommendation_id,
                  simulation_group_id,
                  recommendation_id,
                  persona_id,
                  sort_order,
                  added_by,
                  added_at
                )
                VALUES (
                  uuid_generate_v4(),
                  ${simulation_group_id},
                  ${rId},
                  ${persona_id},
                  ${nextOrder},
                  ${addedBy},
                  CURRENT_TIMESTAMP
                )
                RETURNING *;
              `;
          results.push(data[0]);
          nextOrder++;
        }

        response.statusCode = 201;
        response.body = JSON.stringify(results.length === 1 ? results[0] : results);
      } catch (err) {
        response.statusCode = 500;
        console.error(err);
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({
        error: "simulation_group_id query parameter and request body with recommendation_id are required",
      });
    }
  },

  "PUT /instructor/simulation_group_recommendations": async ({ event, sqlConnection, response, checkInstructorGroupAccess }) => {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.simulation_group_id &&
      event.body
    ) {
      const { simulation_group_id } = event.queryStringParameters;
      const body = JSON.parse(event.body);
      const orderArray = body.order;

      if (!Array.isArray(orderArray) || orderArray.length === 0) {
        response.statusCode = 400;
        response.body = JSON.stringify({ error: "order array is required in request body" });
        return;
      }

      try {
        if (!(await allows(response, checkInstructorGroupAccess(simulation_group_id)))) return;
        const ids = orderArray.map((item) => item?.group_recommendation_id);
        const assignments = await assignmentScope(sqlConnection, RECOMMENDATION, ids, simulation_group_id);
        if (assignments.length !== new Set(ids.map((id) => String(id).toLowerCase())).size) return forbidden(response);
        const results = [];
        for (const item of orderArray) {
          const data = await sqlConnection`
                UPDATE "simulation_group_recommendations"
                SET sort_order = ${item.sort_order}
                WHERE group_recommendation_id = ${item.group_recommendation_id}
                  AND simulation_group_id = ${simulation_group_id}
                RETURNING *;
              `;
          if (data.length > 0) results.push(data[0]);
        }

        response.statusCode = 200;
        response.body = JSON.stringify(results);
      } catch (err) {
        response.statusCode = 500;
        console.error(err);
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({
        error: "simulation_group_id and order array are required",
      });
    }
  },

  "DELETE /instructor/simulation_group_recommendations": async ({ event, sqlConnection, response, checkInstructorGroupAccess }) => {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.group_recommendation_id
    ) {
      const { group_recommendation_id } = event.queryStringParameters;

      try {
        const [scope] = await assignmentScope(sqlConnection, RECOMMENDATION, [group_recommendation_id]);
        if (!scope) return forbidden(response);
        if (!(await allows(response, checkInstructorGroupAccess(scope.simulation_group_id)))) return;

        await sqlConnection`
              DELETE FROM "simulation_group_recommendations"
              WHERE group_recommendation_id = ${group_recommendation_id} AND simulation_group_id = ${scope.simulation_group_id};
            `;

        response.statusCode = 200;
        response.body = JSON.stringify({
          message: "Recommendation unassigned successfully",
        });
      } catch (err) {
        response.statusCode = 500;
        console.error(err);
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({
        error: "group_recommendation_id is required",
      });
    }
  },
};
