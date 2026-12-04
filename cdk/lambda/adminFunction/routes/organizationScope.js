async function requireOrganization({ sqlConnection, userEmailAttribute, response }) {
  const [caller] = await sqlConnection`
    SELECT organization_id FROM "users" WHERE user_email = ${userEmailAttribute};
  `;
  if (caller?.organization_id) return caller.organization_id;
  response.statusCode = 403;
  response.body = JSON.stringify({ error: "Forbidden: organization membership required" });
  return null;
}

function forbidden(response, reason = "resource is outside your organization") {
  response.statusCode = 403;
  response.body = JSON.stringify({ error: `Forbidden: ${reason}` });
  return false;
}

async function resolveAdminScope(ctx) {
  if (ctx.isSuperAdmin) return { superAdmin: true, organizationId: null };
  const organizationId = await requireOrganization(ctx);
  return organizationId ? { superAdmin: false, organizationId } : null;
}

function requireTargetOrganization({ scope, response }, organizationId) {
  return scope.superAdmin || String(organizationId).toLowerCase() === scope.organizationId ||
    forbidden(response);
}

async function requireGroup({ scope, response, sqlConnection: sql }, groupId) {
  if (scope.superAdmin) return true;
  const rows = await sql`
    SELECT 1 FROM simulation_groups
    WHERE simulation_group_id = ${groupId} AND organization_id = ${scope.organizationId}
  `;
  return rows.length > 0 || forbidden(response);
}

module.exports = { requireOrganization, resolveAdminScope, forbidden, requireTargetOrganization, requireGroup };
