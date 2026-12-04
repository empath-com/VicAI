const { createDomainRoutes } = require("../../lib/shared/requestPipeline");
const { resolveAdminScope, forbidden } = require("./organizationScope");

const superAdminRoutes = new Set([
  "POST /admin/create_organization",
  "PUT /admin/update_organization",
  "DELETE /admin/delete_organization",
  "PUT /admin/user_organization",
  "GET /admin/system_prompts",
  "POST /admin/update_system_prompt",
  "POST /admin/restore_system_prompt",
  "POST /admin/update_all_token_limits",
]);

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
  domain, routes: createDomainRoutes(domain, Object.fromEntries(
    Object.entries(handlers).map(([route, handler]) => [route, async (ctx) => {
      if (superAdminRoutes.has(route) && !ctx.isSuperAdmin) {
        forbidden(ctx.response, "super admin required");
        return;
      }
      const scope = await resolveAdminScope(ctx);
      if (scope) return handler({ ...ctx, scope });
    }])
  )),
}));
module.exports = { routeDomains };
