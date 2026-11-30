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

test("Empath uses internal front-subnet load balancers and publishes the external socket URL", () => {
  const app = new App({
    context: { ...context, skipVpcEndpoints: "true", enableBastion: "false", albIngressCidr: "172.20.0.0/16" },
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
    "test-runtime", "VicAI", "test-table", undefined, { env },
  );
  // Synthesize the whole assembly so cross-stack references are checked as well.
  const assembly = app.synth();
  expect(assembly.getStackArtifact(socket.artifactId).dependencies.map(({ id }) => id)).toContain(db.artifactId);
  expect(assembly.getStackArtifact(db.artifactId).dependencies.map(({ id }) => id)).not.toContain(socket.artifactId);
  const vpcTemplate = Template.fromStack(vpc);
  vpcTemplate.resourceCountIs("AWS::EC2::VPCEndpoint", 0);
  vpcTemplate.resourceCountIs("AWS::EC2::Instance", 0);

  const template = Template.fromStack(socket);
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
