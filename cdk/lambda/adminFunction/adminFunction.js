const { createRoleRequestHandler } = require("../lib/shared/requestPipeline");
const { adminConfig } = require("./routes/router");

exports.handler = createRoleRequestHandler(adminConfig);
