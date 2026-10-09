const mockParameterSend = jest.fn();

jest.mock("../lambda/lib/lib.js", () => ({ initializeConnection: jest.fn() }));
jest.mock(
  "@aws-sdk/client-cognito-identity-provider",
  () => ({
    AdminGetUserCommand: class {
      constructor(public input: unknown) {}
    },
    CognitoIdentityProviderClient: class {},
  }),
  { virtual: true }
);
jest.mock(
  "@aws-sdk/client-ssm",
  () => ({
    SSMClient: class {
      send = mockParameterSend;
      destroy = jest.fn();
    },
    GetParameterCommand: class {
      constructor(public input: unknown) {}
    },
  }),
  { virtual: true }
);

const { createRoleRequestHandler, createDomainRoutes } = require("../lambda/lib/shared/requestPipeline");
const preSignup = require("../lambda/lib/preSignup");

describe("email identity", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.ALLOWED_EMAIL_DOMAINS = "/VCI/AllowedEmailDomains";
    mockParameterSend.mockResolvedValue({ Parameter: { Value: "example.com" } });
  });

  it("accepts casing differences for the authenticated email but rejects another address", async () => {
    const route = jest.fn();
    const cognitoClient = {
      send: jest.fn().mockResolvedValue({ UserAttributes: [{ Name: "email", Value: "Student@Example.com" }] }),
    };
    const handler = createRoleRequestHandler({
      getDbConnection: async () => ({}),
      routeDomains: [{ routes: createDomainRoutes("students", { "GET /student/test": route }) }],
      auth: { enabled: true, userPoolId: "pool", cognitoClient, ownedQueryParams: ["email"] },
    });
    const event = {
      httpMethod: "GET",
      resource: "/student/test",
      requestContext: { authorizer: { userId: "cognito-sub" } },
      queryStringParameters: { email: "student@example.com" },
    };

    expect((await handler(event)).statusCode).toBe(200);
    expect(route).toHaveBeenCalledTimes(1);
    expect((await handler({ ...event, queryStringParameters: { email: "other@example.com" } })).statusCode).toBe(401);
    expect(route).toHaveBeenCalledTimes(1);
  });

  it("rejects mixed-case direct Cognito signups", async () => {
    const event = {
      userName: "Student@Example.com",
      request: { userAttributes: { email: "Student@Example.com" } },
    };

    await expect(preSignup.handler(event)).rejects.toThrow("Email must be lowercase");
    expect(mockParameterSend).not.toHaveBeenCalled();
  });

  it("allows canonical lowercase signup through the domain gate", async () => {
    const event = {
      userName: "student@example.com",
      request: { userAttributes: { email: "student@example.com" } },
    };

    await expect(preSignup.handler(event)).resolves.toBe(event);
  });
});