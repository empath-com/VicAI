const { listForRole } = require("../../lib/shared/modelCatalogue");
const { updateGroupSelection } = require("../../lib/shared/modelFields");
const { verifyGroupInCallerOrganization } = require("../../lib/shared/authz");

module.exports = {
  async "GET /admin/model_catalogue"({ response }) {
    response.statusCode = 200;
    response.body = JSON.stringify(listForRole("admin"));
  },

  async "PUT /admin/group_model_settings"({ event, sqlConnection, response, userEmailAttribute, logger }) {
    const simulationGroupId = event.queryStringParameters?.simulation_group_id;
    if (!simulationGroupId) {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "simulation_group_id is required" });
      return;
    }
    try {
      if (!(await verifyGroupInCallerOrganization(sqlConnection, simulationGroupId, userEmailAttribute)).authorized) {
        logger.warn("Forbidden: group is outside the caller's organization", { simulationGroupId, userEmailAttribute });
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
