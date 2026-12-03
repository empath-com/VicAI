const { createDomainRoutes } = require("../../lib/shared/requestPipeline");

const domains = {
  organization: require("./organizationRoutes"),
  group: require("./groupRoutes"),
  user: require("./userRoutes"),
  prompt: require("./promptRoutes"),
  bank: require("./bankRoutes"),
  threshold: require("./thresholdRoutes"),
  issue: require("./issueRoutes"),
};

const routeDomains = Object.entries(domains).map(([domain, handlers]) => ({
  domain, routes: createDomainRoutes(domain, handlers),
}));
module.exports = { routeDomains };
