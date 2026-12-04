const { createDomainRoutes } = require("../../lib/shared/requestPipeline");

const domains = {
  organization: require("./organizationRoutes"),
  group: require("./groupRoutes"),
  user: require("./userRoutes"),
  prompt: require("./promptRoutes"),
  stats: require("./statsRoutes"),
  analytics: require("./aiAnalyticsRoutes"),
  bank: require("./bankRoutes"),
  threshold: require("./thresholdRoutes"),
  issue: require("./issueRoutes"),
  model: require("./modelRoutes"),
};

const routeDomains = Object.entries(domains).map(([domain, handlers]) => ({
  domain, routes: createDomainRoutes(domain, handlers),
}));
module.exports = { routeDomains };
