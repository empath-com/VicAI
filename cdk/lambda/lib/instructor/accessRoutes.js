const { generateAccessCode } = require("../shared/utils");

module.exports = {
  "PUT /instructor/generate_access_code": async ({
    event, sqlConnection, response, userEmailAttribute, userRoles, logger,
    verifyGroupOwnership, verifyGroupInCallerOrganization,
  }) => {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.simulation_group_id
    ) {
      const simulationGroupId =
        event.queryStringParameters.simulation_group_id;

      try {
        // Authorization: the caller must own the group; admins must share its organization.
        // GENRx2 wired this path to the admin Lambda, so the check was never reachable before.
        const verifyAccess = userRoles.includes("admin") ? verifyGroupInCallerOrganization : verifyGroupOwnership;
        if (!(await verifyAccess(sqlConnection, simulationGroupId, userEmailAttribute)).authorized) {
          logger.warn("Forbidden: caller cannot manage group", { simulationGroupId, userEmailAttribute });
          response.statusCode = 403;
          response.body = JSON.stringify({ error: "Forbidden: you do not own this resource" });
          return;
        }

        const newAccessCode = generateAccessCode();

        // Update the access code in the simulation_groups table
        await sqlConnection`
              UPDATE "simulation_groups"
              SET group_access_code = ${newAccessCode}
              WHERE simulation_group_id = ${simulationGroupId}
              RETURNING *;
            `;

        response.statusCode = 200;
        response.body = JSON.stringify({
          message: "Access code generated successfully",
          access_code: newAccessCode,
        });
      } catch (err) {
        response.statusCode = 500;
        logger.error("Operation failed", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({
        error: "simulation_group_id is required",
      });
    }
  },

  "GET /instructor/get_access_code": async ({ event, sqlConnection, response, userEmailAttribute, userRoles, logger, verifyGroupOwnership }) => {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.simulation_group_id
    ) {
      const simulationGroupId =
        event.queryStringParameters.simulation_group_id;

      try {
        // Authorization: verify group ownership (admin bypasses)
        if (!userRoles.includes("admin")) {
          const groupAuthz = await verifyGroupOwnership(sqlConnection, simulationGroupId, userEmailAttribute);
          if (!groupAuthz.authorized) {
            logger.warn("Forbidden: instructor does not own group", { simulationGroupId, userEmailAttribute });
            response.statusCode = 403;
            response.body = JSON.stringify({ error: "Forbidden: you do not own this resource" });
            return;
          }
        }

        // Query to get the access code
        const accessCode = await sqlConnection`
              SELECT group_access_code
              FROM "simulation_groups"
              WHERE simulation_group_id = ${simulationGroupId};
            `;

        response.statusCode = 200;
        response.body = JSON.stringify(accessCode[0]);
      } catch (err) {
        response.statusCode = 500;
        logger.error("Operation failed", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({
        error: "simulation_group_id is required",
      });
    }
  },
};
