#!/usr/bin/env node
import "source-map-support/register";
import * as cdk from "aws-cdk-lib";
import { AmplifyStack } from "../lib/amplify-stack";
import { ApiServiceStack } from "../lib/api-service-stack";
import { DatabaseStack } from "../lib/database-stack";
import { DBFlowStack } from "../lib/dbFlow-stack";
import { VpcStack } from "../lib/vpc-stack";
import { EcsSocketStack } from "../lib/ecs-socket-stack";
import { TurnServerStack } from "../lib/turn-server-stack";
import { CICDStack } from "../lib/cicd-stack";
import { CloudFrontWafStack } from "../lib/cloudfront-waf-stack";
import { getBooleanContext, getEnumContext } from "../lib/context-helpers";

const app = new cdk.App();

const StackPrefix = app.node.tryGetContext("StackPrefix");
if (typeof StackPrefix !== "string" || !StackPrefix.trim()) {
  throw new Error('CDK context "StackPrefix" is required. Set STACK_PREFIX in the deploy env file or pass -c StackPrefix=<name>.');
}
const imageSource = getEnumContext(app.node, "imageSource", ["asset", "ecr"]);
getEnumContext(app.node, "cicdSource", ["codeconnections", "pat"]);

const env = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: process.env.CDK_DEFAULT_REGION,
};
for (const [key, actual, variable] of [
  ["expectedAccount", env.account, "CDK_DEFAULT_ACCOUNT"],
  ["expectedRegion", env.region, "CDK_DEFAULT_REGION"],
] as const) {
  const expected = app.node.tryGetContext(key);
  if (expected !== undefined && actual !== expected) {
    throw new Error(`${variable} does not match CDK context "${key}".`);
  }
}

const githubRepo = app.node.tryGetContext("githubRepo");
const sesVerifiedDomain = app.node.tryGetContext("SesVerifiedDomain") || "";

const useImageAssets = imageSource === "asset";
const enableCicd = getBooleanContext(app.node, "enableCicd", true);
const enableCloudFrontWaf = getBooleanContext(app.node, "enableCloudFrontWaf", true);

if (!enableCicd && !useImageAssets) {
  throw new Error(
    'enableCicd=false requires imageSource="asset": without the pipeline nothing would build the container images.'
  );
}

// In asset mode the socket server ships through `cdk deploy` (local docker asset);
// the pipeline only handles the lambdas and the voice agent.
const cicdLambdaFunctions = [
  {
    name: "textGeneration",
    functionName: `${StackPrefix}-Api-TextGenLambdaDockerFunction`,
    sourceDir: "cdk/text_generation",
    buildContext: "cdk",
    extraPathFilters: ["cdk/shared"],
  },
  {
    name: "dataIngestion",
    functionName: `${StackPrefix}-Api-DataIngestLambdaDockerFunction`,
    sourceDir: "cdk/data_ingestion",
  },
  {
    name: "socketServer",
    functionName: `${StackPrefix}-EcsSocket-SocketServer`,
    sourceDir: "cdk/socket-server",
  },
  {
    name: "voiceAgent",
    functionName: `${StackPrefix}-VoiceAgent-VoiceAgentService`,
    sourceDir: "cdk/voice-agent",
  },
].filter((f) => !useImageAssets || f.name !== "socketServer");

// CI/CD pipeline — creates ECR repos, CodeBuild projects, and CodePipeline
const cicdStack = enableCicd
  ? new CICDStack(app, `${StackPrefix}-CICD`, {
      env,
      githubRepo,
      githubBranch: app.node.tryGetContext("githubBranch") || "main",
      lambdaFunctions: cicdLambdaFunctions,
    })
  : undefined;

const vpcStack = new VpcStack(app, `${StackPrefix}-VpcStack`, {
  env,
  terminationProtection: true,
});
const dbStack = new DatabaseStack(app, `${StackPrefix}-Database`, vpcStack, {
  env,
  terminationProtection: false,
});

// CloudFront WAF must be in us-east-1 (AWS requirement for CLOUDFRONT scope)
const cloudFrontWafStack = enableCloudFrontWaf
  ? new CloudFrontWafStack(app, `${StackPrefix}-CloudFrontWaf`, {
      env: { account: env.account, region: "us-east-1" },
      crossRegionReferences: true,
    })
  : undefined;
// Cross-region references are only needed to consume the us-east-1 WAF ARN.
const crossRegionProps = enableCloudFrontWaf
  ? { crossRegionReferences: true }
  : {};

const apiStack = new ApiServiceStack(
  app,
  `${StackPrefix}-Api`,
  dbStack,
  vpcStack,
  null, // ecsSocketStack will be passed later
  useImageAssets ? undefined : cicdStack?.ecrRepositories["textGeneration"],
  useImageAssets ? undefined : cicdStack?.ecrRepositories["dataIngestion"],
  useImageAssets ? undefined : cicdStack?.buildProjects["textGeneration"]?.projectName,
  useImageAssets ? undefined : cicdStack?.buildProjects["dataIngestion"]?.projectName,
  cloudFrontWafStack?.webAclArn,
  sesVerifiedDomain || undefined,
  { env, ...crossRegionProps }
);
const turnServerStack = new TurnServerStack(
  app,
  `${StackPrefix}-TurnServer`,
  vpcStack,
  { env }
);

// Voice agent is hosted on Bedrock AgentCore — pass the runtime ARN
// to the socket-server so it can connect via SigV4-signed WebSocket.
// In manual mode use the context override, then the SSM parameter fallback.
const voiceAgentArn = app.node.tryGetContext("voiceAgentArn");

const ecsSocketStack = new EcsSocketStack(
  app,
  `${StackPrefix}-EcsSocket`,
  vpcStack,
  dbStack,
  apiStack,
  useImageAssets ? undefined : cicdStack?.ecrRepositories["socketServer"],
  turnServerStack,
  voiceAgentArn,
  StackPrefix,
  apiStack.getDynamoTableName(),
  cloudFrontWafStack?.webAclArn,
  { env, ...crossRegionProps }
);
const dbFlowStack = new DBFlowStack(
  app,
  `${StackPrefix}-DBFlow`,
  vpcStack,
  dbStack,
  apiStack,
  { env }
);

const amplifyStack = new AmplifyStack(
  app,
  `${StackPrefix}-Amplify`,
  apiStack,
  {
    env,
  }
);
// Amplify reads the socket URL from SSM written by EcsSocket.
// addDependency ensures EcsSocket deploys first (creates the param)
// without creating a cross-stack CloudFormation export.
amplifyStack.addDependency(ecsSocketStack);
// Tag all resources for cost allocation.
// EcsSocket stack excluded entirely — AWS::CloudFront::VpcOrigin cannot be
// updated (even tag changes) while attached to a distribution. Any resource
// change in that stack triggers a cascading VpcOrigin update that fails.
// ECS/CloudFront costs are still trackable via AWS billing dimensions.
if (cicdStack) cdk.Tags.of(cicdStack).add("Project", StackPrefix);
cdk.Tags.of(vpcStack).add("Project", StackPrefix);
cdk.Tags.of(dbStack).add("Project", StackPrefix);
if (cloudFrontWafStack) cdk.Tags.of(cloudFrontWafStack).add("Project", StackPrefix);
cdk.Tags.of(apiStack).add("Project", StackPrefix);
cdk.Tags.of(turnServerStack).add("Project", StackPrefix);
cdk.Tags.of(dbFlowStack).add("Project", StackPrefix);
cdk.Tags.of(amplifyStack).add("Project", StackPrefix);
