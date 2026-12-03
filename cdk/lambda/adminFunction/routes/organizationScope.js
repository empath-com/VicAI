async function requireOrganization({ sqlConnection, userEmailAttribute, response }) {
  const [caller] = await sqlConnection`
    SELECT organization_id FROM "users" WHERE user_email = ${userEmailAttribute};
  `;
  if (caller?.organization_id) return caller.organization_id;
  response.statusCode = 403;
  response.body = JSON.stringify({ error: "Forbidden: organization membership required" });
  return null;
}

module.exports = { requireOrganization };
