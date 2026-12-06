import { App, Fn, Stack } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { Repository } from "aws-cdk-lib/aws-ecr";
import { Secret } from "aws-cdk-lib/aws-secretsmanager";
import type { TurnServerStack } from "../lib/turn-server-stack";

// Local tsc builds leave sibling .js files that Jest would otherwise prefer.
const { DatabaseStack } = jest.requireActual<typeof import("../lib/database-stack")>("../lib/database-stack.ts");
const { EcsSocketStack } = jest.requireActual<typeof import("../lib/ecs-socket-stack")>("../lib/ecs-socket-stack.ts");
const { VpcStack } = jest.requireActual<typeof import("../lib/vpc-stack")>("../lib/vpc-stack.ts");

const region = "us-west-2";
const env = { region };
const context = {
  subnetPrefix: "test-empath",
  existingVpcId: Fn.importValue("ExistingVpc"),
  existingVpcCidr: "10.98.0.0/16",
  socketUrl: "wss://socket.example.com",
};

test("Empath imports tagged subnets and adds only interface endpoints and bastion networking", () => {
  const app = new App({ context: { ...context, subnetAzs: '["a","c"]' } });
  const stack = new VpcStack(app, "Network", { env });
  const template = Template.fromStack(stack);
  for (const resource of [
    "VPC", "InternetGateway", "VPCGatewayAttachment", "NatGateway", "Subnet", "Route",
  ]) {
    template.resourceCountIs(`AWS::EC2::${resource}`, 0);
  }
  template.resourceCountIs("AWS::EC2::FlowLog", 1);
  const flowLogParts = Object.entries(template.toJSON().Resources as Record<string, any>)
    .filter(([logicalId]) => logicalId.includes("vpcFlowLog"));
  expect(flowLogParts.map(([, { Type }]) => Type).sort()).toEqual([
    "AWS::EC2::FlowLog", "AWS::IAM::Policy", "AWS::IAM::Role", "AWS::Logs::LogGroup",
  ]);
  for (const [, part] of flowLogParts) expect(part.DeletionPolicy).toBe("Retain");
  template.resourceCountIs("AWS::EC2::VPCEndpoint", 3);
  for (const service of ["ssm", "secretsmanager", "cognito-idp"]) {
    template.hasResourceProperties("AWS::EC2::VPCEndpoint", {
      VpcEndpointType: "Interface",
      ServiceName: `com.amazonaws.${region}.${service}`,
      PrivateDnsEnabled: true,
      SubnetIds: stack.resolve(stack.vpc.privateSubnets.map((subnet) => subnet.subnetId)),
    });
  }
  const lookups = template.findResources("Custom::AWS");
  expect(Object.keys(lookups)).toHaveLength(6);
  for (const tier of ["back", "front"]) {
    for (const zone of [`${region}a`, `${region}c`]) {
      expect(JSON.stringify(lookups)).toContain(`test-empath-${tier}-${zone}`);
    }
  }
  expect(stack.vpc.privateSubnets).toHaveLength(2);
  expect(stack.frontPrivateSubnets?.map((subnet) => subnet.availabilityZone)).toEqual([`${region}a`, `${region}c`]);
  expect(stack.privateSubnetsCidrStrings).toEqual([]);
  template.hasResourceProperties("AWS::EC2::Instance", { InstanceType: "t4g.nano" });
  template.hasResourceProperties("AWS::Events::Rule", { ScheduleExpression: "cron(0 8 * * ? *)" });
});

function socketFixture(extraContext: Record<string, unknown>, endpoint?: string, prefix = "VicAI", empath = true) {
  const app = new App({
    context: {
      ...(empath ? context : {
        availabilityZones: [`${region}a`, `${region}b`, `${region}c`],
        existingPublicSubnetId: Fn.importValue("ExistingPublicSubnet"),
      }),
      skipVpcEndpoints: "true", enableBastion: "false", albIngressCidr: "172.20.0.0/16",
      ...extraContext,
    },
  });
  const vpc = new VpcStack(app, "Network", { env });
  const db = new DatabaseStack(app, "Database", vpc, { env });
  const dependencies = new Stack(app, "Dependencies", { env });
  const apiSecret = Secret.fromSecretNameV2(dependencies, "ApiSecret", "test-api");
  const api = {
    secret: apiSecret,
    streamCallbackSecret: apiSecret,
    getUserPoolId: () => "pool",
    getUserPoolClientId: () => "client",
    getIdentityPoolId: () => "identity",
    getEndpointUrl: () => "https://api.example.com",
    appSyncApi: { graphqlUrl: "https://graphql.example.com" },
    getGuardrailId: () => "guardrail",
    getGuardrailArn: () => "arn:aws:bedrock:ca-central-1:111111111111:guardrail/guardrail",
    getGuardrailVersionParameterName: () => "/PIPT/BedrockGuardrailVersion",
    getAllowedOriginsEnv: () => "https://app.example.com",
  };
  const turn = {
    turnSecret: new Secret(dependencies, "TurnSecret"),
    turnServerUrl: "turn:turn.example.com",
    stunServerUrl: "stun:turn.example.com",
  } satisfies Pick<TurnServerStack, "turnSecret" | "turnServerUrl" | "stunServerUrl">;
  const repo = Repository.fromRepositoryName(dependencies, "Repo", "socket");
  const socket = new EcsSocketStack(
    app, "Socket", vpc, db, api, repo, turn as TurnServerStack,
    endpoint, prefix, "test-table", undefined, { env },
  );
  return { app, vpc, db, socket };
}

test("Empath uses internal front-subnet load balancers and publishes the external socket URL", () => {
  const { app, vpc, db, socket } = socketFixture({}, "test-runtime");
  // Synthesize the whole assembly so cross-stack references are checked as well.
  const assembly = app.synth();
  expect(assembly.getStackArtifact(socket.artifactId).dependencies.map(({ id }) => id)).toContain(db.artifactId);
  expect(assembly.getStackArtifact(db.artifactId).dependencies.map(({ id }) => id)).not.toContain(socket.artifactId);
  const vpcTemplate = Template.fromStack(vpc);
  vpcTemplate.resourceCountIs("AWS::EC2::VPCEndpoint", 0);
  vpcTemplate.resourceCountIs("AWS::EC2::Instance", 0);

  const template = Template.fromStack(socket);
  template.resourceCountIs("AWS::BedrockAgentCore::Runtime", 0);
  template.hasResourceProperties("AWS::ECS::TaskDefinition", {
    ContainerDefinitions: Match.arrayWith([Match.objectLike({ Environment: Match.arrayWith([
      { Name: "VOICE_AGENT_ENDPOINT", Value: "test-runtime" },
    ]) })]),
  });
  template.resourceCountIs("AWS::CloudFront::Distribution", 0);
  template.resourceCountIs("AWS::CloudFront::VpcOrigin", 0);
  template.resourceCountIs("AWS::ElasticLoadBalancingV2::LoadBalancer", 2);
  const frontIds = (template.toJSON().Outputs.FrontSubnetIds.Value["Fn::Join"] as [string, unknown[]])[1];
  for (const type of ["application", "network"]) {
    template.hasResourceProperties("AWS::ElasticLoadBalancingV2::LoadBalancer", {
      Type: type, Scheme: "internal", Subnets: frontIds,
    });
  }
  const [httpListener] = Object.keys(template.findResources("AWS::ElasticLoadBalancingV2::Listener", {
    Properties: { Protocol: "HTTP", Port: 80 },
  }));
  template.hasResource("AWS::ElasticLoadBalancingV2::TargetGroup", {
    Properties: { TargetType: "alb", Protocol: "TCP", Port: 80, HealthCheckPath: "/health" },
    DependsOn: Match.arrayWith([httpListener]),
  });
  template.hasResourceProperties("AWS::ElasticLoadBalancingV2::TargetGroup", {
    TargetType: "ip", Protocol: "HTTP", Port: 80, HealthCheckPath: "/health",
  });
  const [albSecurityGroup] = Object.keys(template.findResources("AWS::EC2::SecurityGroup", {
    Properties: { SecurityGroupIngress: Match.arrayWith([
      Match.objectLike({ CidrIp: "172.20.0.0/16", FromPort: 80, ToPort: 80 }),
      Match.objectLike({ CidrIp: context.existingVpcCidr, FromPort: 80, ToPort: 80 }),
    ]) },
  }));
  // Depending on the CDK inline rule setting, the service ingress may be separate.
  const allowAlb = Match.objectLike({
    SourceSecurityGroupId: { "Fn::GetAtt": [albSecurityGroup, "GroupId"] }, FromPort: 80, ToPort: 80,
  });
  const socketIngress = template.findResources("AWS::EC2::SecurityGroupIngress", { Properties: allowAlb });
  if (Object.keys(socketIngress).length === 0) {
    template.hasResourceProperties("AWS::EC2::SecurityGroup", {
      GroupDescription: "Security group for ECS socket service",
      SecurityGroupIngress: Match.arrayWith([allowAlb]),
    });
  }
  template.hasResourceProperties("AWS::ECS::Service", {
    NetworkConfiguration: { AwsvpcConfiguration: { Subnets: frontIds } },
    DesiredCount: 1,
    DeploymentConfiguration: { DeploymentCircuitBreaker: { Enable: true, Rollback: true } },
  });
  template.hasResourceProperties("AWS::SSM::Parameter", {
    Name: "/VicAI/socket-url",
    Value: context.socketUrl,
  });
  const dbTemplate = Template.fromStack(db);
  dbTemplate.hasResourceProperties("AWS::EC2::SecurityGroup", {
    SecurityGroupIngress: Match.arrayWith([
      Match.objectLike({ CidrIp: context.existingVpcCidr, FromPort: 5432, ToPort: 5432 }),
    ]),
  });
  const [socketSecurityGroup] = Object.keys(template.findResources("AWS::EC2::SecurityGroup", {
    Properties: { GroupDescription: "Security group for ECS socket service" },
  }));
  const dbGroupId = db.resolve(db.dbSecurityGroup.securityGroupId);
  const outputs: Record<string, { Value: unknown; Export?: { Name: string } }> = dbTemplate.toJSON().Outputs;
  const dbGroupExport = Object.values(outputs).find((output) =>
    JSON.stringify(output.Value) === JSON.stringify(dbGroupId) && output.Export,
  )?.Export?.Name;
  expect(dbGroupExport).toBeDefined();
  template.hasResourceProperties("AWS::EC2::SecurityGroupIngress", {
    Description: "Allow ECS socket service to access RDS Proxy",
    GroupId: { "Fn::ImportValue": dbGroupExport },
    SourceSecurityGroupId: { "Fn::GetAtt": [socketSecurityGroup, "GroupId"] },
    IpProtocol: "tcp",
    FromPort: 5432,
    ToPort: 5432,
  });
});

test("automatic voice runtime uses the backend subnets and scoped execution role without a stack cycle", () => {
  const prefix = "VicAI-staging-with-a-deliberately-long-prefix";
  const { app, vpc, db, socket } = socketFixture(
    { imageSource: "asset", enableVoiceAgent: "true", skipVpcEndpoints: false }, undefined, prefix,
  );
  const assembly = app.synth();
  const deps = (stack: Stack) => assembly.getStackArtifact(stack.artifactId).dependencies.map(({ id }) => id);
  expect(deps(socket)).toEqual(expect.arrayContaining([db.artifactId, vpc.artifactId]));
  expect(deps(db)).not.toContain(socket.artifactId);
  expect(deps(vpc)).not.toContain(socket.artifactId);

  const template = Template.fromStack(socket);
  const json = template.toJSON();
  const [runtimeId] = Object.keys(template.findResources("AWS::BedrockAgentCore::Runtime"));
  const [sg] = Object.keys(template.findResources("AWS::EC2::SecurityGroup", {
    Properties: { GroupDescription: "Security group for ECS socket service" },
  }));
  const arn = { "Fn::GetAtt": [runtimeId, "AgentRuntimeArn"] };
  template.resourceCountIs("AWS::BedrockAgentCore::Runtime", 1);
  template.hasOutput("VoiceAgentRuntimeArn", { Value: arn });
  template.hasResourceProperties("AWS::ECS::TaskDefinition", {
    ContainerDefinitions: Match.arrayWith([Match.objectLike({ Environment: Match.arrayWith([
      { Name: "VOICE_AGENT_ENDPOINT", Value: arn },
    ]) })]),
  });
  expect(JSON.stringify(json)).not.toContain(`/${prefix}/voiceAgentArn`);

  const runtime = json.Resources[runtimeId];
  const roleId = runtime.Properties.RoleArn["Fn::GetAtt"][0];
  expect(runtime.DeletionPolicy).not.toBe("Retain");
  expect(runtime.Properties).toEqual(expect.objectContaining({
    AgentRuntimeName: "VicAI_staging_with_a_deliberately_lo_voice_agent",
    AgentRuntimeArtifact: { ContainerConfiguration: { ContainerUri: json.Outputs.VoiceAgentImageUri.Value } },
    ProtocolConfiguration: "HTTP",
    NetworkConfiguration: {
      NetworkMode: "VPC",
      NetworkModeConfig: {
        Subnets: socket.resolve(vpc.vpc.privateSubnets.map(({ subnetId }) => subnetId)),
        SecurityGroups: [{ "Fn::GetAtt": [sg, "GroupId"] }],
      },
    },
    EnvironmentVariables: {
      AWS_REGION: region, AWS_DEFAULT_REGION: region, BEDROCK_REGION: "us-east-1",
      SM_DB_CREDENTIALS: socket.resolve(db.secretPathUser.secretName),
      RDS_PROXY_ENDPOINT: socket.resolve(db.rdsProxyEndpoint),
      TABLE_NAME: "test-table",
      BEDROCK_GUARDRAIL_ID: "guardrail",
      BEDROCK_GUARDRAIL_VERSION: expect.objectContaining({ Ref: expect.stringContaining("SsmParameterValue") }),
    },
  }));
  const versionParams = Object.entries<any>(json.Parameters ?? {})
    .filter(([, p]) => p.Default === "/PIPT/BedrockGuardrailVersion");
  expect(versionParams).toHaveLength(1);
  expect(runtime.Properties.EnvironmentVariables.BEDROCK_GUARDRAIL_VERSION).toEqual({ Ref: versionParams[0][0] });
  const role = json.Resources[roleId].Properties;
  expect(role.ManagedPolicyArns).toBeUndefined();
  expect(role.AssumeRolePolicyDocument.Statement).toEqual([expect.objectContaining({
    Principal: { Service: "bedrock-agentcore.amazonaws.com" },
    Condition: {
      StringEquals: { "aws:SourceAccount": socket.resolve(socket.account) },
      ArnLike: { "aws:SourceArn": socket.resolve(`arn:${socket.partition}:bedrock-agentcore:${region}:${socket.account}:*`) },
    },
  })]);
  const [policyId] = Object.keys(template.findResources("AWS::IAM::Policy", { Properties: {
    Roles: [{ Ref: roleId }],
  } }));
  expect(runtime.DependsOn).toContain(policyId);
  const policy = json.Resources[policyId].Properties.PolicyDocument.Statement;
  const scoped = (action: string, resource: unknown, condition?: unknown) => {
    const matches = policy.filter((s: { Action: string | string[] }) => [s.Action].flat().includes(action));
    expect(matches).toEqual([expect.objectContaining({ Resource: resource, ...(condition ? { Condition: condition } : {}) })]);
  };
  const arnPrefix = `arn:${socket.partition}`;
  scoped("secretsmanager:GetSecretValue", socket.resolve(db.secretPathUser.secretArn));
  for (const action of ["dynamodb:GetItem", "dynamodb:PutItem"]) {
    scoped(action, socket.resolve(`${arnPrefix}:dynamodb:${region}:${socket.account}:table/test-table`));
  }
  for (const action of ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream", "bedrock:InvokeModelWithBidirectionalStream"]) {
    scoped(action, socket.resolve(`${arnPrefix}:bedrock:us-east-1::foundation-model/amazon.nova-2-sonic-v1:0`));
  }
  scoped("bedrock:ApplyGuardrail", "arn:aws:bedrock:ca-central-1:111111111111:guardrail/guardrail");
  const invokeAgent = Object.values<any>(json.Resources)
    .flatMap((r) => [
      ...(r.Type === "AWS::IAM::Policy" ? r.Properties.PolicyDocument.Statement : []),
      ...(r.Type === "AWS::IAM::Role" ? (r.Properties.Policies ?? []).flatMap((p: any) => p.PolicyDocument.Statement) : []),
    ])
    .filter((s: any) => JSON.stringify(s.Action).includes("InvokeAgentRuntime"));
  expect(invokeAgent).toHaveLength(1);
  expect(invokeAgent[0].Resource).toEqual([arn, { "Fn::Join": ["", [arn, "/runtime-endpoint/*"]] }]);
  scoped("logs:PutLogEvents", socket.resolve(`${arnPrefix}:logs:${region}:${socket.account}:log-group:/aws/bedrock-agentcore/runtimes/*`));
  scoped("xray:PutTraceSegments", "*");
  scoped("cloudwatch:PutMetricData", "*", { StringEquals: { "cloudwatch:namespace": "bedrock-agentcore" } });
  const ecrPull = policy.find((s: { Action: string | string[] }) => [s.Action].flat().includes("ecr:BatchGetImage"));
  expect(JSON.stringify(ecrPull.Resource)).toMatch(/:repository\/.*cdk-hnb659fds-container-assets-/);
  scoped("ecr:GetAuthorizationToken", "*");
});

test("manual SSM fallback synthesizes identically with no voice flag or with explicit false", () => {
  const normal = Template.fromStack(socketFixture({ imageSource: "asset" }).socket).toJSON();
  const off = Template.fromStack(socketFixture({ imageSource: "asset", enableVoiceAgent: false }).socket).toJSON();
  expect(JSON.stringify(normal)).toBe(JSON.stringify(off));
  expect(JSON.stringify(normal)).toContain("/VicAI/voiceAgentArn");
  expect(normal.Outputs.VoiceAgentRuntimeArn).toBeUndefined();
});

test.each([
  [{ enableVoiceAgent: true, imageSource: "ecr" }, true, /imageSource="asset"/],
  [{ enableVoiceAgent: true, imageSource: "asset" }, false, /Empath network mode/],
  [{ enableVoiceAgent: true, imageSource: "asset", voiceAgentArn: "" }, true, /voiceAgentArn/],
] as const)("rejects incompatible automatic voice configuration (%j)", (ctx, empath, error) => {
  expect(() => socketFixture(ctx, undefined, "VicAI", empath)).toThrow(error);
});

test.each(["existingVpcId", "existingVpcCidr", "socketUrl"] as const)(
  "Empath reports missing %s",
  (key) => {
    const app = new App({ context: { ...context, [key]: "" } });
    expect(() => new VpcStack(app, "Network", { env })).toThrow(`"${key}"`);
  },
);

test("Empath rejects a plain WebSocket URL", () => {
  const app = new App({ context: { ...context, socketUrl: "ws://socket.example.com" } });
  expect(() => new VpcStack(app, "Network", { env })).toThrow("wss:// URL");
});
