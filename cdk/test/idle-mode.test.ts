import { App, Fn, Stack } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { Repository } from "aws-cdk-lib/aws-ecr";
import { Secret } from "aws-cdk-lib/aws-secretsmanager";
import type { TurnServerStack } from "../lib/turn-server-stack";

// Local tsc builds leave sibling .js files that Jest would otherwise prefer.
const { ApiServiceStack } = jest.requireActual<typeof import("../lib/api-service-stack")>("../lib/api-service-stack.ts");
const { DatabaseStack } = jest.requireActual<typeof import("../lib/database-stack")>("../lib/database-stack.ts");
const { EcsSocketStack } = jest.requireActual<typeof import("../lib/ecs-socket-stack")>("../lib/ecs-socket-stack.ts");
const { VpcStack } = jest.requireActual<typeof import("../lib/vpc-stack")>("../lib/vpc-stack.ts");

function fixture(idleMode?: string) {
  const region = "ca-central-1";
  const env = { region };
  const app = new App({
    context: {
      existingVpcId: Fn.importValue("ExistingVpc"),
      existingVpcCidr: "10.98.0.0/16",
      subnetPrefix: "test-vicai",
      socketUrl: "wss://socket.example.com",
      skipVpcEndpoints: true,
      enableBastion: false,
      ...(idleMode === undefined ? {} : { idleMode }),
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
  const turn = {
    turnSecret: new Secret(dependencies, "TurnSecret"),
    turnServerUrl: "turn:turn.example.com",
    stunServerUrl: "stun:turn.example.com",
  } satisfies Pick<TurnServerStack, "turnSecret" | "turnServerUrl" | "stunServerUrl">;
  const socket = new EcsSocketStack(
    app, "Socket", vpc, db, api, repo("socket"), turn as TurnServerStack,
    "test-runtime", "VicAI", api.getDynamoTableName(), undefined, { env },
  );
  return { db, api, socket };
}

test.each([
  [undefined, 7, 60, 1],
  ["false", 7, 60, 1],
  ["true", 1, 0, 0],
] as const)("synthesizes cost settings with idleMode=%s", (idleMode, backupDays, monitoringSeconds, desiredCount) => {
  const { db, api, socket } = fixture(idleMode);
  const database = Template.fromStack(db);
  const idle = idleMode === "true";
  database.hasResourceProperties("AWS::RDS::DBInstance", {
    BackupRetentionPeriod: backupDays,
    MonitoringInterval: monitoringSeconds,
    MonitoringRoleArn: idle ? Match.absent() : Match.objectLike({ "Fn::GetAtt": [Match.anyValue(), "Arn"] }),
    DeletionProtection: true,
    StorageEncrypted: true,
  });
  database.hasResourceProperties("AWS::RDS::DBProxy", { RequireTLS: true });

  const ecs = Template.fromStack(socket);
  ecs.hasResourceProperties("AWS::ECS::Service", { DesiredCount: desiredCount });
  ecs.resourceCountIs("AWS::ApplicationAutoScaling::ScalableTarget", 0);

  const apiTemplate = Template.fromStack(api);
  expect(apiTemplate.getResourceId("AWS::Lambda::Alias", {
    Properties: {
      Name: "live",
      FunctionName: { Ref: "TextGenLambdaDockerFunc" },
      ProvisionedConcurrencyConfig: idle ? Match.absent() : { ProvisionedConcurrentExecutions: 1 },
    },
  })).toBe("TextGenLambdaDockerFuncLiveAlias");
});
