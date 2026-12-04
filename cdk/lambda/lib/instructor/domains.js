const { createDomainRoutes } = require("../shared/requestPipeline");

const routesByDomain = {
  group: require("./groupRoutes"),
  patient: require("./patientRoutes"),
  student: require("./studentRoutes"),
  prompt: require("./promptRoutes"),
  access: require("./accessRoutes"),
  completion: require("./completionRoutes"),
  voice: require("./voiceRoutes"),
  bank: require("./bankRoutes"),
  assignment: require("./assignmentRoutes"),
  analytics: require("./analyticsRoutes"),
  debrief: require("./debriefRoutes"),
  media: require("./mediaRoutes"),
  personaTools: require("./personaRoutes"),
  empathy: require("./empathyRoutes"),
  conversationAnalytics: require("./conversationAnalyticsRoutes"),
  model: require("./modelRoutes"),
};

const routeDomains = Object.entries(routesByDomain).map(([domain, routes]) => ({
  domain,
  routes: createDomainRoutes(domain, routes),
}));

module.exports = { routeDomains };
