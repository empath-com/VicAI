/**
 * Keeps cdk/OpenAPI_Swagger_Definition.yaml and the role Lambda routers in step.
 * API Gateway is built from the OpenAPI file, so a route missing there is
 * unreachable and an OpenAPI operation without a route returns 404 from the Lambda.
 *
 * The route maps are read from the real routers' route domains, with the Lambda
 * layer packages (postgres, AWS SDK clients) replaced by inert stubs.
 */
import * as fs from "fs";
import * as path from "path";
import * as YAML from "yaml";

type Role = "student" | "instructor" | "admin";

const cdkRoot = path.join(__dirname, "..");
const roles: Role[] = ["student", "instructor", "admin"];
const domainsModule: Record<Role, string> = {
  student: "lambda/lib/student/domains",
  instructor: "lambda/lib/instructor/domains",
  admin: "lambda/adminFunction/routes/domains",
};
const httpMethods = ["get", "post", "put", "delete", "patch"];

// Use virtual mocks only for layer packages not installed in cdk/.
const virtualLayerPackages = ["postgres", "@aws-sdk/client-secrets-manager", "@aws-sdk/client-s3"];
for (const name of [...virtualLayerPackages, "@aws-sdk/client-cognito-identity-provider"]) {
  jest.doMock(
    name,
    () => {
      const stub: any = new Proxy(function () {}, { get: () => stub, apply: () => stub, construct: () => stub });
      return stub;
    },
    { virtual: virtualLayerPackages.includes(name) },
  );
}

function loadRouteKeys(role: Role): string[] {
  const { routeDomains } = require(path.join(cdkRoot, domainsModule[role]));
  return routeDomains.flatMap((domain: any) => domain.routes.map((route: any) => route.key as string));
}

interface Operation {
  key: string;
  lambda: string;
  authorizer?: string;
}

// OpenAPI operations by integration target, e.g. "studentFunction", "GetFilesFunction".
function loadOperations(): Operation[] {
  const document = YAML.parse(fs.readFileSync(path.join(cdkRoot, "OpenAPI_Swagger_Definition.yaml"), "utf8"), {
    maxAliasCount: -1,
  });
  const operations: Operation[] = [];
  for (const [route, item] of Object.entries<any>(document.paths)) {
    for (const method of httpMethods.filter((name) => item[name])) {
      const operation = item[method];
      const uri = JSON.stringify(operation["x-amazon-apigateway-integration"]?.uri ?? "");
      const lambda = /\$\{(\w+)\.Arn\}/.exec(uri)?.[1] ?? "(not a Lambda ARN)";
      operations.push({
        key: `${method.toUpperCase()} ${route}`,
        lambda,
        authorizer: operation.security?.map((entry: object) => Object.keys(entry)[0])[0],
      });
    }
  }
  return operations;
}

// Existing drift between the OpenAPI file and the routers, recorded so the test stays
// green. Each list must match exactly: fixing an entry makes the test fail until it is
// removed here. None remain.
const knownDrift: Record<Role, { openApiWithoutRoute: string[]; routeWithoutOpenApi: string[] }> = {
  student: { openApiWithoutRoute: [], routeWithoutOpenApi: [] },
  instructor: { openApiWithoutRoute: [], routeWithoutOpenApi: [] },
  admin: { openApiWithoutRoute: [], routeWithoutOpenApi: [] },
};

// Present in the routers, deliberately not exposed in the GENRx2 baseline.
// Decide whether to expose them in a later phase.
const baselineUnexposed: Record<Role, string[]> = {
  student: ["GET /student/patient_context", "GET /session/messages"],
  instructor: ["POST /instructor/update_voice_settings"],
  admin: ["POST /admin/update_user_token_limit", "POST /admin/update_all_token_limits"],
};

const sorted = (values: Iterable<string>) => [...values].sort();
const operations = loadOperations();

describe.each(roles)("OpenAPI and %s router parity", (role) => {
  const routeKeys = loadRouteKeys(role);
  // Operations integrated with other Lambdas (text generation, file and S3 helpers) are served elsewhere
  // by design and are excluded by their integration target rather than by name.
  const roleOperations = operations.filter((operation) => operation.lambda === `${role}Function`);
  const operationKeys = roleOperations.map((operation) => operation.key);

  it("has no duplicate routes", () => {
    expect(routeKeys.length).toBe(new Set(routeKeys).size);
  });

  it("accounts for every router route missing from OpenAPI on the role Lambda", () => {
    const missing = routeKeys.filter((key) => !operationKeys.includes(key));
    expect(sorted(missing)).toEqual(sorted([...knownDrift[role].routeWithoutOpenApi, ...baselineUnexposed[role]]));
  });

  it("does not expose deliberately unexposed baseline routes through any integration", () => {
    const exposed = operations.filter((operation) => baselineUnexposed[role].includes(operation.key));
    expect(exposed).toEqual([]);
  });

  it("has a router route for every OpenAPI operation on the role Lambda", () => {
    const orphaned = operationKeys.filter((key) => !routeKeys.includes(key));
    expect(sorted(orphaned)).toEqual(sorted(knownDrift[role].openApiWithoutRoute));
  });

  it("secures role Lambda operations with that role's authorizer", () => {
    // Operations already recorded as drift are checked above; they use other roles' authorizers.
    const wrong = roleOperations
      .filter((operation) => !knownDrift[role].openApiWithoutRoute.includes(operation.key))
      .filter((operation) => operation.authorizer !== `${role}Authorizer`)
      .map((operation) => `${operation.key} -> ${operation.authorizer}`);
    expect(wrong).toEqual([]);
  });
});

describe("output filter request fields", () => {
  const document = YAML.parse(fs.readFileSync(path.join(cdkRoot, "OpenAPI_Swagger_Definition.yaml"), "utf8"), {
    maxAliasCount: -1,
  });
  const bodyProperties = (route: string, method: string) =>
    document.paths[route][method].requestBody.content["application/json"].schema.properties;

  it.each([
    ["/instructor/create_simulation_group", "post", "output_guardrail"],
    ["/instructor/create_patient", "post", "output_guardrail"],
    ["/instructor/edit_patient", "put", "output_guardrail"],
    ["/instructor/group_model_settings", "put", "output_guardrail"],
    ["/admin/create_simulation_group", "post", "output_guardrail"],
    ["/admin/group_model_settings", "put", "output_guardrail"],
    ["/admin/create_organization", "post", "default_output_guardrail"],
    ["/admin/update_organization", "put", "default_output_guardrail"],
  ])("%s %s accepts a nullable boolean %s", (route, method, field) => {
    expect(bodyProperties(route, method)[field]).toEqual(
      expect.objectContaining({ type: "boolean", nullable: true, description: expect.any(String) }),
    );
  });

  it("describes unchanged versus cleared on the update routes", () => {
    expect(bodyProperties("/instructor/edit_patient", "put").output_guardrail.description).toMatch(
      /omit to leave unchanged, null to inherit/,
    );
    expect(bodyProperties("/admin/update_organization", "put").default_output_guardrail.description).toMatch(
      /omit to leave unchanged, null to clear/,
    );
  });

  it("describes base model inheritance as persona, organization, catalogue with no group model", () => {
    for (const [route, method] of [["/instructor/create_patient", "post"], ["/instructor/edit_patient", "put"]]) {
      const description = bodyProperties(route, method).base_model_key.description;
      expect(description).toMatch(/organization default, then the catalogue default/);
      expect(description).toMatch(/groups have no base model/);
    }
  });

  it("offers no base model field on the group routes", () => {
    for (const [route, method] of [
      ["/instructor/create_simulation_group", "post"],
      ["/instructor/group_model_settings", "put"],
      ["/admin/create_simulation_group", "post"],
      ["/admin/group_model_settings", "put"],
    ]) {
      expect(Object.keys(bodyProperties(route, method))).not.toContain("base_model_key");
    }
  });
});
