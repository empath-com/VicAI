const send = jest.fn();
const adminSend = jest.fn();
const stsSend = jest.fn();

jest.mock("@aws-sdk/client-cognito-identity-provider", () => ({
  CognitoIdentityProviderClient: jest.fn((config: any) =>
    config?.credentials ? { send: adminSend, config } : { send, config }
  ),
  InitiateAuthCommand: jest.fn((input) => ({ kind: "InitiateAuth", input })),
  AdminGetUserCommand: jest.fn((input) => ({ kind: "AdminGetUser", input })),
}), { virtual: true });

jest.mock("@aws-sdk/client-sts", () => ({
  STSClient: jest.fn(() => ({ send: stsSend })),
  AssumeRoleCommand: jest.fn((input) => ({ kind: "AssumeRole", input })),
}), { virtual: true });

/* eslint-disable @typescript-eslint/no-var-requires */
const { handler } = require("../lambda/userMigration/index.js");

const event = (triggerSource: string, userName: string, password?: string) => ({
  triggerSource,
  userName,
  request: { password },
  response: {} as Record<string, unknown>,
});

const notFound = () => Object.assign(new Error("x"), { name: "UserNotFoundException" });
const notAuthorized = () => Object.assign(new Error("x"), { name: "NotAuthorizedException" });

beforeEach(() => {
  send.mockReset();
  adminSend.mockReset();
  stsSend.mockReset();
  delete process.env.EC_MIGRATION_ROLE_ARN;
  process.env.EC_USER_POOL_ID = "ca-central-1_AbC123dEf";
  process.env.EC_USER_POOL_CLIENT_ID = "3n4b5urk1ft4fl3mg5e62d9ado";
  process.env.EC_USER_POOL_REGION = "ca-central-1";
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe("UserMigration_Authentication", () => {
  test("migrates a user whose EC credentials are valid, with a lower-cased email", async () => {
    send.mockResolvedValue({ AuthenticationResult: { AccessToken: "tok" } });
    const result = await handler(event("UserMigration_Authentication", "jane.doe@example.com", "Pw12345678"));
    expect(send.mock.calls[0][0]).toEqual({
      kind: "InitiateAuth",
      input: {
        AuthFlow: "USER_PASSWORD_AUTH",
        ClientId: "3n4b5urk1ft4fl3mg5e62d9ado",
        AuthParameters: { USERNAME: "jane.doe@example.com", PASSWORD: "Pw12345678" },
      },
    });
    expect(result.response).toEqual({
      userAttributes: { email: "jane.doe@example.com", email_verified: "true" },
      finalUserStatus: "CONFIRMED",
      messageAction: "SUPPRESS",
    });
  });

  test("passes a deadline signal to the SDK call", async () => {
    send.mockResolvedValue({ AuthenticationResult: { AccessToken: "tok" } });
    await handler(event("UserMigration_Authentication", "a@b.com", "pw"));
    expect(send.mock.calls[0][1].abortSignal).toBeInstanceOf(AbortSignal);
  });

  test("uses the mixed-case identifier exactly as typed, but canonicalises the VicAI email", async () => {
    send.mockResolvedValue({ AuthenticationResult: { AccessToken: "tok" } });
    const result = await handler(event("UserMigration_Authentication", "Jane.Doe@Example.COM", "Pw12345678"));
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].input.AuthParameters.USERNAME).toBe("Jane.Doe@Example.COM");
    expect(result.response.userAttributes).toEqual({ email: "jane.doe@example.com", email_verified: "true" });
  });

  test.each([["UserNotFoundException", notFound], ["NotAuthorizedException", notAuthorized]])(
    "retries once with the lower-cased form after %s",
    async (_name, makeError) => {
      send.mockRejectedValueOnce(makeError()).mockResolvedValueOnce({ AuthenticationResult: { AccessToken: "tok" } });
      const result = await handler(event("UserMigration_Authentication", "Jane.Doe@Example.COM", "pw"));
      expect(send.mock.calls.map((c) => c[0].input.AuthParameters.USERNAME)).toEqual([
        "Jane.Doe@Example.COM",
        "jane.doe@example.com",
      ]);
      expect(result.response.userAttributes).toEqual({ email: "jane.doe@example.com", email_verified: "true" });
    }
  );

  test("does not retry an already lower-case identifier or a non-user error", async () => {
    send.mockRejectedValue(notFound());
    await expect(handler(event("UserMigration_Authentication", "a@b.com", "pw"))).rejects.toThrow(/^Bad password$/);
    expect(send).toHaveBeenCalledTimes(1);

    send.mockReset();
    send.mockRejectedValue(Object.assign(new Error("x"), { name: "TooManyRequestsException" }));
    await expect(handler(event("UserMigration_Authentication", "A@b.com", "pw"))).rejects.toThrow(/^Bad password$/);
    expect(send).toHaveBeenCalledTimes(1);
  });

  test.each([
    ["wrong password", () => send.mockRejectedValue(notAuthorized())],
    ["unknown user", () => send.mockRejectedValue(notFound())],
    ["unfinished challenge", () => send.mockResolvedValue({ ChallengeName: "NEW_PASSWORD_REQUIRED" })],
    ["infrastructure error", () => send.mockRejectedValue(Object.assign(new Error("x"), { name: "AccessDeniedException" }))],
  ])("fails identically for %s", async (_name, arrange) => {
    arrange();
    await expect(handler(event("UserMigration_Authentication", "a@b.com", "pw"))).rejects.toThrow(/^Bad password$/);
  });

  test("logs infrastructure errors distinctly from user errors, without PII", async () => {
    send.mockRejectedValue(Object.assign(new Error("secret@example.com Pw12345678"), { name: "TimeoutError" }));
    await expect(handler(event("UserMigration_Authentication", "secret@example.com", "Pw12345678"))).rejects.toThrow();
    const errors = JSON.stringify((console.error as jest.Mock).mock.calls);
    expect(errors).toContain('\\"category\\":\\"infrastructure\\"');
    expect(errors).toContain("TimeoutError");
    expect(errors).not.toContain("secret@example.com");
    expect(errors).not.toContain("Pw12345678");

    send.mockRejectedValue(notAuthorized());
    (console.error as jest.Mock).mockClear();
    await expect(handler(event("UserMigration_Authentication", "a@b.com", "pw"))).rejects.toThrow();
    expect(console.error).not.toHaveBeenCalled();
    expect(JSON.stringify((console.warn as jest.Mock).mock.calls)).toContain('\\"category\\":\\"user\\"');
  });

  test("never logs the password or tokens", async () => {
    send.mockRejectedValue(new Error("boom Pw12345678"));
    await expect(handler(event("UserMigration_Authentication", "a@b.com", "Pw12345678"))).rejects.toThrow();
    expect(JSON.stringify((console.warn as jest.Mock).mock.calls)).not.toContain("Pw12345678");
    expect(JSON.stringify((console.error as jest.Mock).mock.calls)).not.toContain("Pw12345678");
  });

  test.each([["not-an-email", "pw"], ["a@b.com", ""], ["a@b.com", undefined]])(
    "rejects %s / %s without calling EC",
    async (user, password) => {
      await expect(handler(event("UserMigration_Authentication", user, password))).rejects.toThrow(/^Bad password$/);
      expect(send).not.toHaveBeenCalled();
    }
  );
});

describe("UserMigration_ForgotPassword", () => {
  test("returns attributes for an existing, enabled EC user and asks for email delivery", async () => {
    send.mockResolvedValue({
      Enabled: true,
      UserStatus: "CONFIRMED",
      UserAttributes: [{ Name: "email", Value: "Jane.Doe@Example.com" }],
    });
    const result = await handler(event("UserMigration_ForgotPassword", "jane.doe@example.com"));
    expect(send.mock.calls[0][0]).toEqual({
      kind: "AdminGetUser",
      input: { UserPoolId: "ca-central-1_AbC123dEf", Username: "jane.doe@example.com" },
    });
    expect(result.response).toEqual({
      userAttributes: { email: "jane.doe@example.com", email_verified: "true" },
      desiredDeliveryMediums: ["EMAIL"],
    });
  });

  test("looks up the mixed-case identifier as typed, then the lower-cased form", async () => {
    send.mockRejectedValueOnce(notFound()).mockResolvedValueOnce({
      Enabled: true,
      UserStatus: "CONFIRMED",
      UserAttributes: [{ Name: "email", Value: "Jane.Doe@Example.com" }],
    });
    const result = await handler(event("UserMigration_ForgotPassword", "Jane.Doe@Example.COM"));
    expect(send.mock.calls.map((c) => c[0].input.Username)).toEqual(["Jane.Doe@Example.COM", "jane.doe@example.com"]);
    expect(result.response.userAttributes).toEqual({ email: "jane.doe@example.com", email_verified: "true" });
  });

  test.each([
    ["unknown", () => send.mockRejectedValue(notFound())],
    ["disabled", () => send.mockResolvedValue({ Enabled: false, UserStatus: "CONFIRMED", UserAttributes: [] })],
    ["unconfirmed", () => send.mockResolvedValue({ Enabled: true, UserStatus: "UNCONFIRMED", UserAttributes: [] })],
    ["unreachable", () => send.mockRejectedValue(Object.assign(new Error("x"), { name: "AccessDeniedException" }))],
  ])("throws User does not exist for %s users", async (_name, arrange) => {
    arrange();
    await expect(handler(event("UserMigration_ForgotPassword", "a@b.com"))).rejects.toThrow(/^User does not exist$/);
  });
});

describe("cross-account EC pool (EC_MIGRATION_ROLE_ARN)", () => {
  const roleArn = "arn:aws:iam::222222222222:role/vicai-ec-migration-lookup";
  const credentials = (expiration: Date) => ({
    Credentials: { AccessKeyId: "AKIA", SecretAccessKey: "s", SessionToken: "t", Expiration: expiration },
  });
  const found = { Enabled: true, UserStatus: "CONFIRMED", UserAttributes: [{ Name: "email", Value: "a@b.com" }] };

  function load() {
    jest.resetModules();
    return require("../lambda/userMigration/index.js").handler;
  }

  beforeEach(() => {
    process.env.EC_MIGRATION_ROLE_ARN = roleArn;
  });

  test("signs AdminGetUser with assumed-role credentials and caches them until near expiry", async () => {
    const h = load();
    const now = Date.now();
    stsSend.mockResolvedValue(credentials(new Date(now + 900_000)));
    adminSend.mockResolvedValue(found);

    await h(event("UserMigration_ForgotPassword", "a@b.com"));
    await h(event("UserMigration_ForgotPassword", "a@b.com"));
    expect(stsSend).toHaveBeenCalledTimes(1);
    expect(stsSend.mock.calls[0][0].input).toMatchObject({ RoleArn: roleArn });
    expect(adminSend).toHaveBeenCalledTimes(2);
    expect(send).not.toHaveBeenCalled();

    jest.spyOn(Date, "now").mockReturnValue(now + 900_000 - 30_000);
    await h(event("UserMigration_ForgotPassword", "a@b.com"));
    expect(stsSend).toHaveBeenCalledTimes(2);
  });

  test("keeps InitiateAuth on the public client without assuming the role", async () => {
    const h = load();
    send.mockResolvedValue({ AuthenticationResult: { AccessToken: "tok" } });
    await h(event("UserMigration_Authentication", "a@b.com", "pw"));
    expect(send).toHaveBeenCalledTimes(1);
    expect(stsSend).not.toHaveBeenCalled();
    expect(adminSend).not.toHaveBeenCalled();
  });

  test("fails closed, logged as infrastructure, when AssumeRole is denied", async () => {
    const h = load();
    stsSend.mockRejectedValue(Object.assign(new Error("x"), { name: "AccessDenied" }));
    await expect(h(event("UserMigration_ForgotPassword", "a@b.com"))).rejects.toThrow(/^User does not exist$/);
    expect(JSON.stringify((console.error as jest.Mock).mock.calls)).toContain("AccessDenied");
  });
});

test("rejects other trigger sources and missing configuration", async () => {
  await expect(handler(event("PostConfirmation_ConfirmSignUp", "a@b.com"))).rejects.toThrow();
  delete process.env.EC_USER_POOL_ID;
  await expect(handler(event("UserMigration_Authentication", "a@b.com", "pw"))).rejects.toThrow(/^Bad password$/);
  expect(send).not.toHaveBeenCalled();
});

describe("postAuthBackfill", () => {
  const sql = jest.fn(async (..._args: unknown[]) => []);
  const postgresFactory = jest.fn(() => sql);

  function load() {
    jest.resetModules();
    postgresFactory.mockClear();
    jest.doMock("postgres", () => postgresFactory, { virtual: true });
    jest.doMock("@aws-sdk/client-secrets-manager", () => ({
      SecretsManagerClient: jest.fn(() => ({ send: jest.fn(async () => ({ SecretString: "{}" })) })),
      GetSecretValueCommand: jest.fn(),
    }), { virtual: true });
    return require("../lambda/postAuthBackfill/index.js").handler;
  }
  afterEach(() => {
    sql.mockReset();
    jest.useRealTimers();
  });

  const login = (email: string, sub = "sub-123") => ({
    triggerSource: "PostAuthentication_Authentication",
    request: { userAttributes: { email, sub } },
  });

  test("only fills a NULL cognito_sub, matched by lower-cased email, and never inserts", async () => {
    const e = login("Jane.Doe@Example.com");
    await expect(load()(e)).resolves.toBe(e);
    const [strings, ...values] = sql.mock.calls[0] as unknown as [string[], ...string[]];
    const text = strings.join("?");
    expect(text).toContain("UPDATE");
    expect(text).toContain("cognito_sub IS NULL");
    expect(text).not.toContain("INSERT");
    expect(values).toEqual(["sub-123", "jane.doe@example.com"]);
  });

  test("connects with bounded timeouts", async () => {
    await load()(login("a@b.com"));
    expect(postgresFactory.mock.calls[0]).toEqual([
      expect.objectContaining({ max: 1, connect_timeout: 3, connection: { statement_timeout: 3000 } }),
    ]);
  });

  test("skips the database for a sub already backfilled in this container", async () => {
    const h = load();
    await h(login("a@b.com"));
    await h(login("a@b.com"));
    expect(sql).toHaveBeenCalledTimes(1);
  });

  test("does not fail the login when the update errors, and logs only a hash of the email", async () => {
    sql.mockRejectedValueOnce(new Error("db down for jane@example.com"));
    const error = jest.spyOn(console, "error").mockImplementation(() => undefined);
    const e = login("jane@example.com");
    await expect(load()(e)).resolves.toBe(e);
    const logged = JSON.stringify(error.mock.calls);
    expect(logged).toContain("emailHash");
    expect(logged).not.toContain("jane@example.com");
  });

  test("returns the event within the deadline when the database hangs", async () => {
    jest.useFakeTimers();
    sql.mockImplementation(() => new Promise(() => undefined));
    const error = jest.spyOn(console, "error").mockImplementation(() => undefined);
    const e = login("a@b.com");
    const pending = load()(e);
    await jest.advanceTimersByTimeAsync(4000);
    await expect(pending).resolves.toBe(e);
    expect(JSON.stringify(error.mock.calls)).toContain("DeadlineExceeded");
  });

  test("does nothing without an email or sub", async () => {
    const e = login("", "");
    await expect(load()(e)).resolves.toBe(e);
    expect(sql).not.toHaveBeenCalled();
  });
});
