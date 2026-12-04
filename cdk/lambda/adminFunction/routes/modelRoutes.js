const { listForRole } = require("../../lib/shared/modelCatalogue");
const { updateGroupSelection } = require("../../lib/shared/modelFields");
const { requireGroup } = require("./organizationScope");

module.exports = {
  async "GET /admin/model_catalogue"({ response }) {
    response.statusCode = 200;
    response.body = JSON.stringify(listForRole("admin"));
  },

  async "PUT /admin/group_model_settings"(ctx) {
    const { event, sqlConnection, response, logger } = ctx;
    const simulationGroupId = event.queryStringParameters?.simulation_group_id;
    if (!simulationGroupId) {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "simulation_group_id is required" });
      return;
    }
    try {
      if (!await requireGroup(ctx, simulationGroupId)) return;
      await updateGroupSelection(sqlConnection, response, simulationGroupId, event.body);
    } catch (err) {
      logger.error("Operation failed", { error: err.message, stack: err.stack });
      response.statusCode = 500;
      response.body = JSON.stringify({ error: "Internal server error" });
    }
  },
};
