const { requireOrganization } = require("./organizationScope");

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

function stats(completed, trend) {
  return async (ctx) => {
    const { event, sqlConnection: sql, response, logger } = ctx;
    try {
      const { days: rawDays, simulation_group_id: groupId } = event.queryStringParameters || {};
      const days = rawDays == null ? (trend ? 30 : null) : Number(rawDays);
      if ((rawDays != null && (!/^\d+$/.test(rawDays) || days < 1 || days > 2147483647)) ||
          (groupId != null && !uuid.test(groupId))) {
        response.statusCode = 400;
        return { error: "Invalid days or simulation_group_id" };
      }

      const organizationId = await requireOrganization(ctx);
      if (!organizationId) return;
      const date = completed ? sql`si.last_accessed` : sql`u.last_sign_in`;
      const rows = await sql`
        SELECT ${trend ? sql`${date}::date AS day,` : sql``}
               COUNT(DISTINCT u.user_id)::int AS count
        FROM "users" u
        JOIN "enrollments" e ON e.user_id = u.user_id
        JOIN "simulation_groups" sg ON sg.simulation_group_id = e.simulation_group_id
        ${completed ? sql`JOIN "student_interactions" si ON si.enrollment_id = e.enrollment_id` : sql``}
        WHERE u.organization_id = ${organizationId}
          AND sg.organization_id = ${organizationId}
          AND e.enrollment_type <> 'preview'
          ${completed ? sql`AND si.is_completed = TRUE` : sql`AND u.roles @> ARRAY['student']::varchar[]`}
          ${trend || days !== null || !completed ? sql`AND ${date} IS NOT NULL` : sql``}
          ${days !== null ? sql`AND ${date} >= CURRENT_DATE - (INTERVAL '1 day' * ${days - 1})` : sql``}
          ${groupId ? sql`AND e.simulation_group_id = ${groupId}` : sql``}
        ${trend ? sql`GROUP BY day ORDER BY day` : sql``};
      `;
      return trend ? rows : { [completed ? "completed_students" : "active_students"]: rows[0].count };
    } catch (error) {
      logger.error("Admin stats failed", { error: error.message });
      response.statusCode = 500;
      return { error: "Internal server error" };
    }
  };
}

module.exports = {
  "GET /admin/active_students_count": stats(false, false),
  "GET /admin/completed_exercises_count": stats(true, false),
  "GET /admin/active_students_trend": stats(false, true),
  "GET /admin/completed_exercises_trend": stats(true, true),
};
