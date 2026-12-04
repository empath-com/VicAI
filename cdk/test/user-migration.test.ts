import { App, Fn, Stack } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { Repository } from "aws-cdk-lib/aws-ecr";

// Local tsc builds leave sibling .js files that Jest would otherwise prefer.
const { ApiServiceStack } = jest.requireActual<typeof import("../lib/api-service-stack")>("../lib/api-service-stack.ts");
const { DatabaseStack } = jest.requireActual<typeof import("../lib/database-stack")>("../lib/database-stack.ts");
const { VpcStack } = jest.requireActual<typeof import("../lib/vpc-stack")>("../lib/vpc-stack.ts");

const ec = {
  ecUserPoolId: "ca-central-1_AbC123dEf",
  ecUserPoolClientId: "3n4b5urk1ft4fl3mg5e62d9ado",
  ecUserPoolRegion: "ca-central-1",
};

function apiTemplate(extra: Record<string, string> = {}) {
  const env = { account: "111111111111", region: "ca-central-1" };
  const app = new App({
    context: {
      existingVpcId: Fn.importValue("ExistingVpc"),
      existingVpcCidr: "10.98.0.0/16",
      subnetPrefix: "test-vicai",
      socketUrl: "wss://socket.example.com",
      skipVpcEndpoints: true,
      enableBastion: false,
      ...extra,
    },
  });
  const vpc = new VpcStack(app, "Network", { env });
  const db = new DatabaseStack(app, "Database", vpc, { env });
  const dependencies = new Stack(app, "Dependencies", { env });
  const repo = (name: string) => Repository.fromRepositoryName(dependencies, name, name);
  const api = new ApiServiceStack(
    app, "Api", db, vpc, null, repo("text-gen"), repo("data-ingest"),
    undefined, undefined, undefined, undefined, { env },
  );
  return Template.fromStack(api);
}

test("creates separate admin and superadmin groups in the same user pool", () => {
  const resources = apiTemplate().findResources("AWS::Cognito::UserPoolGroup");
  expect(resources.ApiAdminGroup.Properties.GroupName).toBe("admin");
  expect(resources.ApiSuperAdminGroup.Properties).toMatchObject({
    GroupName: "superadmin",
    UserPoolId: resources.ApiAdminGroup.Properties.UserPoolId,
  });
});

describe("EC user migration trigger", () => {
  test("is absent unless the EC context is set", () => {
    const template = apiTemplate();
    template.hasResourceProperties("AWS::Cognito::UserPool", {
      LambdaConfig: Match.not(Match.objectLike({ UserMigration: Match.anyValue() })),
    });
    template.hasResourceProperties("AWS::Cognito::UserPool", {
      LambdaConfig: Match.not(Match.objectLike({ PostAuthentication: Match.anyValue() })),
    });
    expect(JSON.stringify(template.toJSON())).not.toContain("userMigration");
  });

  test("wires UserMigration and PostAuthentication and scopes IAM to the EC pool", () => {
    const template = apiTemplate(ec);
    template.hasResourceProperties("AWS::Cognito::UserPool", {
      LambdaConfig: Match.objectLike({
        UserMigration: Match.anyValue(),
        PostAuthentication: Match.anyValue(),
        PostConfirmation: Match.anyValue(),
        PreSignUp: Match.anyValue(),
      }),
    });
    template.hasResourceProperties("AWS::Lambda::Function", {
      Handler: "index.handler",
      Runtime: "nodejs22.x",
      Environment: {
        Variables: {
          EC_USER_POOL_ID: ec.ecUserPoolId,
          EC_USER_POOL_CLIENT_ID: ec.ecUserPoolClientId,
          EC_USER_POOL_REGION: ec.ecUserPoolRegion,
        },
      },
    });
    const statements = Object.values(template.findResources("AWS::IAM::Policy"))
      .flatMap((p: any) => p.Properties.PolicyDocument.Statement)
      .filter((s: any) => JSON.stringify(s.Action).includes("cognito-idp") && JSON.stringify(s.Resource).includes(":userpool/"));
    expect(statements).toHaveLength(1);
    expect(statements[0].Action).toBe("cognito-idp:AdminGetUser");
    expect(JSON.stringify(statements[0].Resource)).toContain(`:111111111111:userpool/${ec.ecUserPoolId}`);
    expect(JSON.stringify(statements[0].Resource)).not.toContain("*");
    template.hasResourceProperties("AWS::Cognito::UserPoolClient", {
      ExplicitAuthFlows: Match.arrayWith(["ALLOW_USER_PASSWORD_AUTH", "ALLOW_USER_SRP_AUTH"]),
    });
  });

  test("keeps both Lambdas inside Cognito's 5 second trigger budget", () => {
    const template = apiTemplate(ec);
    for (const name of ["userMigration", "postAuthBackfill"]) {
      template.hasResourceProperties("AWS::Lambda::Function", {
        FunctionName: Match.stringLikeRegexp(`${name}$`),
        Timeout: 5,
      });
    }
  });

  test("gives each Lambda its own role; the backfill role reads only the application DB secret", () => {
    const template = apiTemplate(ec);
    const functions = template.findResources("AWS::Lambda::Function");
    const roleFor = (name: string) => {
      const fn: any = Object.values(functions).find((f: any) => String(f.Properties.FunctionName).endsWith(name));
      return fn.Properties.Role["Fn::GetAtt"][0] as string;
    };
    const migrationRole = roleFor("userMigration");
    const backfillRole = roleFor("postAuthBackfill");
    expect(migrationRole).not.toBe(backfillRole);
    const signupFn: any = Object.values(functions).find((f: any) => String(f.Properties.FunctionName).endsWith("addStudentOnSignUp"));
    const sharedRole = signupFn.Properties.Role["Fn::GetAtt"][0];
    expect([migrationRole, backfillRole]).not.toContain(sharedRole);

    const backfill: any = Object.values(functions).find((f: any) => String(f.Properties.FunctionName).endsWith("postAuthBackfill"));
    expect(JSON.stringify(backfill.Properties.Environment.Variables.SM_DB_CREDENTIALS)).toContain("DatabaseuserCredentialsrdsDbCredential");
    const policyStatements = (role: string) =>
      Object.values(template.findResources("AWS::IAM::Policy"))
        .filter((p: any) => JSON.stringify(p.Properties.Roles).includes(role))
        .flatMap((p: any) => p.Properties.PolicyDocument.Statement);
    const backfillStatements = policyStatements(backfillRole);
    expect(backfillStatements).toHaveLength(1);
    expect(backfillStatements[0].Action).toBe("secretsmanager:GetSecretValue");
    expect(JSON.stringify(backfillStatements[0].Resource)).not.toContain("*");
    template.hasResourceProperties("AWS::IAM::Role", {
      RoleName: Match.stringLikeRegexp("userMigrationRole"),
    });
    expect(Object.keys(template.findOutputs("*")).some((k) => k.includes("UserMigrationRoleArn"))).toBe(true);
  });

  describe("EC pool in another account (ecMigrationRoleArn)", () => {
    const role = "arn:aws:iam::222222222222:role/vicai-ec-migration-lookup";
    const allStatements = (template: Template) =>
      Object.values(template.findResources("AWS::IAM::Policy")).flatMap((p: any) => p.Properties.PolicyDocument.Statement);

    test("grants sts:AssumeRole on exactly that role and drops the direct AdminGetUser grant", () => {
      const template = apiTemplate({ ...ec, ecMigrationRoleArn: role });
      const assume = allStatements(template).filter((s) => JSON.stringify(s.Action).includes("sts:AssumeRole"));
      expect(assume).toHaveLength(1);
      expect(assume[0].Resource).toBe(role);
      expect(allStatements(template).some((s) => JSON.stringify(s.Resource).includes(ec.ecUserPoolId))).toBe(false);
      template.hasResourceProperties("AWS::Lambda::Function", {
        Environment: { Variables: Match.objectLike({ EC_MIGRATION_ROLE_ARN: role }) },
      });
    });

    test("keeps the direct grant, with the account in the pool ARN, when the role is in this account", () => {
      const sameAccountRole = "arn:aws:iam::111111111111:role/ec-lookup";
      const template = apiTemplate({ ...ec, ecMigrationRoleArn: sameAccountRole });
      const direct = allStatements(template).filter((s) => JSON.stringify(s.Resource).includes(ec.ecUserPoolId));
      expect(direct).toHaveLength(1);
      expect(JSON.stringify(direct[0].Resource)).toContain(`:111111111111:userpool/${ec.ecUserPoolId}`);
      expect(allStatements(template).filter((s) => JSON.stringify(s.Action).includes("sts:AssumeRole"))).toHaveLength(1);
    });

    test.each([["not-an-arn"], ["arn:aws:iam::123:role/x"], ["arn:aws:iam::222222222222:user/x"]])(
      "rejects the malformed role %s",
      (bad) => {
        expect(() => apiTemplate({ ...ec, ecMigrationRoleArn: bad })).toThrow(/ecMigrationRoleArn must be an IAM role ARN/);
      }
    );

    test("requires the EC pool keys", () => {
      expect(() => apiTemplate({ ecMigrationRoleArn: role })).toThrow(/ecMigrationRoleArn requires/);
    });
  });

  test.each([
    [{ ecUserPoolId: ec.ecUserPoolId }],
    [{ ecUserPoolId: ec.ecUserPoolId, ecUserPoolClientId: ec.ecUserPoolClientId }],
    [{ ecUserPoolClientId: ec.ecUserPoolClientId, ecUserPoolRegion: ec.ecUserPoolRegion }],
  ])("throws a clear error when the EC context is partial (%j)", (partial) => {
    expect(() => apiTemplate(partial)).toThrow(/ecUserPoolId, ecUserPoolClientId, ecUserPoolRegion to be set together/);
  });

  test("rejects a pool ID from another region", () => {
    expect(() => apiTemplate({ ...ec, ecUserPoolRegion: "us-east-1" })).toThrow(/must belong to ecUserPoolRegion/);
  });
});
