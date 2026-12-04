const { listForRole } = require("../shared/modelCatalogue");
const { updateGroupSelection } = require("../shared/modelFields");

module.exports = {
  "GET /instructor/model_catalogue": async ({ response }) => {
    response.statusCode = 200;
    response.body = JSON.stringify(listForRole("instructor"));
  },

  "PUT /instructor/group_model_settings": async ({
    event, sqlConnection, response, userEmailAttribute, userRoles, logger, verifyGroupOwnership,
    verifyGroupInCallerOrganization,
  }) => {
    const simulationGroupId = event.queryStringParameters?.simulation_group_id;
    if (!simulationGroupId) {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "simulation_group_id is required" });
      return;
    }
    try {
      // Instructors must own the group; admins must share its organization.
      const verifyAccess = userRoles.includes("admin") ? verifyGroupInCallerOrganization : verifyGroupOwnership;
      if (!(await verifyAccess(sqlConnection, simulationGroupId, userEmailAttribute)).authorized) {
        logger.warn("Forbidden: caller cannot manage group", { simulationGroupId, userEmailAttribute });
        response.statusCode = 403;
        response.body = JSON.stringify({ error: "Forbidden: you do not own this resource" });
        return;
      }
      await updateGroupSelection(sqlConnection, response, simulationGroupId, event.body);
    } catch (err) {
      logger.error("Operation failed", { error: err.message, stack: err.stack });
      response.statusCode = 500;
      response.body = JSON.stringify({ error: "Internal server error" });
    }
  },
};
