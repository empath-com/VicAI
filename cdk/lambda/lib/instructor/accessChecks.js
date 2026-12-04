function forbidden(response, error = "Forbidden") {
  response.statusCode = 403;
  response.body = JSON.stringify({ error });
}

async function allows(response, access) {
  if ((await access).authorized) return true;
  forbidden(response);
  return false;
}

// Resolve a student only within the authorized group; if both identifiers are
// present they must identify the same enrollment.
async function enrolledStudentId(sql, groupId, studentId, studentEmail) {
  const [student] = await sql`
    SELECT e.user_id
    FROM "enrollments" e
    JOIN "users" u ON u.user_id = e.user_id
    WHERE e.simulation_group_id = ${groupId}
      AND e.enrollment_type = 'student'
      AND (${studentId || null}::uuid IS NULL OR e.user_id = ${studentId || null})
      AND (${studentEmail || null}::text IS NULL OR u.user_email = ${studentEmail || null})
    LIMIT 1;
  `;
  return student?.user_id;
}

module.exports = { allows, forbidden, enrolledStudentId };
