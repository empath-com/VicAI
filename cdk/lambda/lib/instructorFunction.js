const { createRoleRequestHandler } = require("./shared/requestPipeline");
const instructorRole = require("./instructor/router");

exports.handler = createRoleRequestHandler(instructorRole);
