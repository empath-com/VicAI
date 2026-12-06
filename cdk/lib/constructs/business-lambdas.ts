import * as cdk from "aws-cdk-lib";
import * as apigateway from "aws-cdk-lib/aws-apigateway";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as lambdaEventSources from "aws-cdk-lib/aws-lambda-event-sources";
import * as iam from "aws-cdk-lib/aws-iam";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import { Duration } from "aws-cdk-lib";
import * as cognito from "aws-cdk-lib/aws-cognito";
import { VpcStack } from "../vpc-stack";
import { DatabaseStack } from "../database-stack";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import * as ssm from "aws-cdk-lib/aws-ssm";
import * as logs from "aws-cdk-lib/aws-logs";
import * as appsync from "aws-cdk-lib/aws-appsync";
import * as ecr from "aws-cdk-lib/aws-ecr";
import * as cr from "aws-cdk-lib/custom-resources";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as ecrAssets from "aws-cdk-lib/aws-ecr-assets";
import { getBooleanContext } from "../context-helpers";
import { isModelId, isObject, loadModelCatalogue } from "../model-catalogue";
import { getSocketCallbackUrlParameterName } from "../socket-callback-parameter";

interface EmbeddingStorageBucketProps {
  id: string;
  allowedOrigins: string[];
}

export function createEmbeddingStorageBucket(stack: cdk.Stack, props: EmbeddingStorageBucketProps) {
  const {
    id,
    allowedOrigins,
  } = props;

  const embeddingStorageBucket = new s3.Bucket(
    stack,
    `${id}-embeddingStorageBucket`,
    {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      cors: [
        {
          allowedHeaders: ["Content-Type", "x-amz-content-sha256"],
          allowedMethods: [
            s3.HttpMethods.GET,
            s3.HttpMethods.PUT,
          ],
          allowedOrigins,
        },
      ],
      lifecycleRules: [
        { abortIncompleteMultipartUploadAfter: cdk.Duration.days(1) },
      ],
      // When deleting the stack, need to empty the Bucket and delete it manually
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      enforceSSL: true,
    }
  );

  return embeddingStorageBucket;
}

interface ApiLambdaSecurityGroupProps {
  id: string;
  db: DatabaseStack;
  vpcStack: VpcStack;
}

export function createApiLambdaSecurityGroup(stack: cdk.Stack, props: ApiLambdaSecurityGroupProps) {
  const {
    id,
    db,
    vpcStack,
  } = props;

  const apiLambdaSg = new ec2.SecurityGroup(stack, `${id}-apiLambdaSg`, {
    vpc: vpcStack.vpc,
    description: "Security group for API Lambda functions to access RDS Proxy",
    allowAllOutbound: true,
  });
  const importedDbSg = ec2.SecurityGroup.fromSecurityGroupId(
    stack,
    `${id}-imported-db-sg`,
    db.dbSecurityGroup.securityGroupId
  );
  importedDbSg.addIngressRule(
    apiLambdaSg,
    ec2.Port.tcp(5432),
    "Allow API Lambda functions to access RDS Proxy"
  );

  return apiLambdaSg;
}

interface RoleLambdasProps {
  id: string;
  db: DatabaseStack;
  vpcStack: VpcStack;
  apiLambdaSg: ec2.ISecurityGroup;
  allowedOriginsEnv: string;
  api: apigateway.SpecRestApi;
  userPool: cognito.UserPool;
  postgres: lambda.LayerVersion;
  lambdaRole: iam.Role;
  embeddingStorageBucket: s3.Bucket;
  bedrockLLMParameter: ssm.StringParameter;
}

export function createRoleLambdas(stack: cdk.Stack, props: RoleLambdasProps) {
  const {
    id,
    db,
    vpcStack,
    apiLambdaSg,
    allowedOriginsEnv,
    api,
    userPool,
    postgres,
    lambdaRole,
    embeddingStorageBucket,
    bedrockLLMParameter,
  } = props;

  const lambdaStudentFunction = new lambda.Function(
    stack,
    `${id}-studentFunction`,
    {
      runtime: lambda.Runtime.NODEJS_22_X,
      code: lambda.Code.fromAsset("lambda/lib", { ignoreMode: cdk.IgnoreMode.GIT, exclude: ["**/__tests__"] }),
      handler: "studentFunction.handler",
      timeout: Duration.seconds(30),
      vpc: vpcStack.vpc,
      securityGroups: [apiLambdaSg],
      environment: {
        SM_DB_CREDENTIALS: db.secretPathUser.secretName,
        RDS_PROXY_ENDPOINT: db.rdsProxyEndpoint,
        ALLOWED_ORIGINS: allowedOriginsEnv,
      },
      functionName: `${id}-studentFunction`,
      memorySize: 256,
      layers: [postgres],
      role: lambdaRole,
      logRetention: logs.RetentionDays.INFINITE,
    }
  );

  // Add the permission to the Lambda function's policy to allow API Gateway access
  lambdaStudentFunction.addPermission("AllowApiGatewayInvoke", {
    principal: new iam.ServicePrincipal("apigateway.amazonaws.com"),
    action: "lambda:InvokeFunction",
    sourceArn: `arn:aws:execute-api:${stack.region}:${stack.account}:${api.restApiId}/*/*/student*`,
  });

  const cfnLambda_student = lambdaStudentFunction.node
    .defaultChild as lambda.CfnFunction;
  cfnLambda_student.overrideLogicalId("studentFunction");

  const lambdaInstructorFunction = new lambda.Function(
    stack,
    `${id}-instructorFunction`,
    {
      runtime: lambda.Runtime.NODEJS_22_X,
      code: lambda.Code.fromAsset("lambda/lib", { ignoreMode: cdk.IgnoreMode.GIT, exclude: ["**/__tests__"] }),
      handler: "instructorFunction.handler",
      timeout: Duration.seconds(30),
      vpc: vpcStack.vpc,
      securityGroups: [apiLambdaSg],
      environment: {
        SM_DB_CREDENTIALS: db.secretPathUser.secretName,
        RDS_PROXY_ENDPOINT: db.rdsProxyEndpoint,
        ALLOWED_ORIGINS: allowedOriginsEnv,
      },
      functionName: `${id}-instructorFunction`,
      memorySize: 256,
      layers: [postgres],
      role: lambdaRole,
      logRetention: logs.RetentionDays.INFINITE,
    }
  );

  // Add the permission to the Lambda function's policy to allow API Gateway access
  lambdaInstructorFunction.addPermission("AllowApiGatewayInvoke", {
    principal: new iam.ServicePrincipal("apigateway.amazonaws.com"),
    action: "lambda:InvokeFunction",
    sourceArn: `arn:aws:execute-api:${stack.region}:${stack.account}:${api.restApiId}/*/*/instructor*`,
  });

  const cfnLambda_Instructor = lambdaInstructorFunction.node
    .defaultChild as lambda.CfnFunction;
  cfnLambda_Instructor.overrideLogicalId("instructorFunction");

  // Match text_generation/src/helpers/chat.py's source region for the default profile.
  const analyticsBedrockRegion = "us-east-1";
  const lambdaAdminFunction = new lambda.Function(
    stack,
    `${id}-adminFunction`,
    {
      runtime: lambda.Runtime.NODEJS_22_X,
      code: lambda.Code.fromAsset("lambda", {
        ignoreMode: cdk.IgnoreMode.GIT,
        // Allowlist the admin code and shared runtime, not other Lambda assets.
        exclude: [
          "/*", "!/adminFunction/", "!/lib/", "/lib/*", "!/lib/shared/",
          "**/__tests__", "**/node_modules/", "**/.env*",
        ],
      }),
      handler: "adminFunction/adminFunction.handler",
      timeout: Duration.seconds(30),
      vpc: vpcStack.vpc,
      securityGroups: [apiLambdaSg],
      environment: {
        SM_DB_CREDENTIALS: db.secretPathTableCreator.secretName,
        RDS_PROXY_ENDPOINT: db.rdsProxyEndpoint,
        USER_POOL_ID: userPool.userPoolId,
        EMBEDDING_STORAGE_BUCKET: embeddingStorageBucket.bucketName,
        ALLOWED_ORIGINS: allowedOriginsEnv,
        BEDROCK_LLM_PARAM: bedrockLLMParameter.parameterName,
        ANALYTICS_BEDROCK_REGION: analyticsBedrockRegion,
      },
      functionName: `${id}-adminFunction`,
      memorySize: 256,
      layers: [postgres],
      role: lambdaRole,
      logRetention: logs.RetentionDays.INFINITE,
    }
  );

  // Add the permission to the Lambda function's policy to allow API Gateway access
  lambdaAdminFunction.addPermission("AllowApiGatewayInvoke", {
    principal: new iam.ServicePrincipal("apigateway.amazonaws.com"),
    action: "lambda:InvokeFunction",
    sourceArn: `arn:aws:execute-api:${stack.region}:${stack.account}:${api.restApiId}/*/*/admin*`,
  });

  const cfnLambda_Admin = lambdaAdminFunction.node
    .defaultChild as lambda.CfnFunction;
  cfnLambda_Admin.overrideLogicalId("adminFunction");

  // This execution role is shared by the role Lambdas. Grant only the admin route's
  // parameter and the deployment default model/profile, not the text generation role's other capabilities.
  lambdaAdminFunction.addToRolePolicy(new iam.PolicyStatement({
    actions: ["ssm:GetParameter"],
    resources: [bedrockLLMParameter.parameterArn],
  }));
  const analyticsProfile = `arn:${stack.partition}:bedrock:${analyticsBedrockRegion}:${stack.account}:inference-profile/us.anthropic.claude-sonnet-4-6`;
  lambdaAdminFunction.addToRolePolicy(new iam.PolicyStatement({
    actions: ["bedrock:InvokeModel"],
    resources: [analyticsProfile],
  }));
  lambdaAdminFunction.addToRolePolicy(new iam.PolicyStatement({
    actions: ["bedrock:InvokeModel"],
    resources: [`arn:${stack.partition}:bedrock:*::foundation-model/anthropic.claude-sonnet-4-6`],
    conditions: { ArnEquals: { "bedrock:InferenceProfileArn": analyticsProfile } },
  }));

  return { lambdaStudentFunction, lambdaInstructorFunction, lambdaAdminFunction };
}

export function configureInstructorPersonaAssets(
  lambdaInstructorFunction: lambda.Function,
  dataIngestionBucket: s3.Bucket
) {
  lambdaInstructorFunction.addEnvironment("DATA_INGESTION_BUCKET", dataIngestionBucket.bucketName);

  // The shared lambdaRole already has GetObject, ListBucket and cleanup
  // DeleteObject via the admin grants in file-lambdas.ts. Only add copy writes.
  const uuidPattern = "????????-????-????-????-????????????";
  lambdaInstructorFunction.addToRolePolicy(new iam.PolicyStatement({
    actions: ["s3:PutObject"],
    resources: [dataIngestionBucket.arnForObjects(`${uuidPattern}/${uuidPattern}/*`)],
  }));
}

interface ModelParametersProps {
  id: string;
  dynamoTableName: string;
}

const studentResponseDeployment = "us.anthropic.claude-sonnet-4-6";
const profileRegions: Record<string, string[]> = {
  ca: ["ca-central-1", "ca-west-1"],
  us: ["us-east-1", "us-east-2", "us-west-2"],
};

function grantTextModel(stack: cdk.Stack, fn: lambda.Function, modelId: string, streaming: boolean) {
  const actions = ["bedrock:InvokeModel"];
  if (streaming) actions.push("bedrock:InvokeModelWithResponseStream");
  const foundation = (region: string, model: string) =>
    `arn:${stack.partition}:bedrock:${region}::foundation-model/${model}`;
  const profile = /^(ca|us|eu|global)\.(.+)$/.exec(modelId);
  if (!profile) {
    fn.addToRolePolicy(new iam.PolicyStatement({ actions, resources: [foundation(stack.region, modelId)] }));
    return;
  }
  const [, geography, model] = profile;
  const source = geography === "ca" ? "ca-central-1" : geography === "us" ? "us-east-1" : stack.region;
  const arn = `arn:${stack.partition}:bedrock:${source}:${stack.account}:inference-profile/${modelId}`;
  // EU/global destinations depend on the qualified profile. Never guess or grant a wildcard.
  const regions: unknown = modelId === "ca.amazon.nova-lite-v1:0"
    ? [...profileRegions.ca, "us-east-1"]
    : profileRegions[geography] ?? stack.node.tryGetContext("modelProfileRegions")?.[modelId];
  if (!Array.isArray(regions) || !regions.length ||
      !regions.every(r => typeof r === "string" && /^[a-z]{2}(?:-[a-z]+)+-\d+$/.test(r))) {
    throw new Error(`Specify destination regions in modelProfileRegions for ${modelId}`);
  }
  fn.addToRolePolicy(new iam.PolicyStatement({ actions, resources: [arn] }));
  fn.addToRolePolicy(new iam.PolicyStatement({
    actions, resources: regions.map(region => foundation(region, model)),
    conditions: { ArnEquals: { "bedrock:InferenceProfileArn": arn } },
  }));
}

export function createModelParameters(stack: cdk.Stack, props: ModelParametersProps) {
  const {
    id,
    dynamoTableName,
  } = props;

  // Create parameters for Bedrock LLM ID, Embedding Model ID, and Table Name in Parameter Store
  const bedrockLLMParameter = new ssm.StringParameter(
    stack,
    "BedrockLLMParameter",
    {
      parameterName: `/${id}/BedrockLLMId`,
      description: "Parameter containing the Bedrock LLM ID",
      stringValue: studentResponseDeployment,
    }
  );

  const embeddingModelParameter = new ssm.StringParameter(
    stack,
    "EmbeddingModelParameter",
    {
      parameterName: `/${id}/EmbeddingModelId`,
      description: "Parameter containing the Embedding Model ID",
      stringValue: "cohere.embed-v4:0",
    }
  );

  const tableNameParameter = new ssm.StringParameter(
    stack,
    "TableNameParameter",
    {
      parameterName: `/${id}/TableName`,
      description: "Parameter containing the DynamoDB table name",
      stringValue: dynamoTableName,
    }
  );

  return { bedrockLLMParameter, embeddingModelParameter, tableNameParameter };
}

interface TextGenerationLambdaProps {
  id: string;
  stackPrefix: string;
  useImageAssets: boolean;
  textGenRepo?: ecr.IRepository;
  dataIngestRepo?: ecr.IRepository;
  textGenBuildProjectName?: string;
  dataIngestBuildProjectName?: string;
  db: DatabaseStack;
  vpcStack: VpcStack;
  apiLambdaSg: ec2.ISecurityGroup;
  api: apigateway.SpecRestApi;
  appSyncApi: appsync.GraphqlApi;
  streamCallbackSecret: secretsmanager.ISecret;
  guardrailId: string;
  guardrailArn: string;
  guardrailVersion: string;
  conversationTable: dynamodb.ITable;
  bedrockLLMParameter: ssm.StringParameter;
  embeddingModelParameter: ssm.StringParameter;
  tableNameParameter: ssm.StringParameter;
  embeddingStorageBucket: s3.Bucket;
  allowedOriginsEnv: string;
  lambdaStudentFunction: lambda.Function;
  lambdaAdminFunction: lambda.Function;
}

export function createGenerationResources(stack: cdk.Stack, props: TextGenerationLambdaProps) {
  const idleMode = getBooleanContext(stack.node, "idleMode", false);
  const {
    id,
    stackPrefix,
    useImageAssets,
    textGenRepo,
    dataIngestRepo,
    textGenBuildProjectName,
    dataIngestBuildProjectName,
    db,
    vpcStack,
    apiLambdaSg,
    api,
    appSyncApi,
    streamCallbackSecret,
    guardrailId,
    guardrailArn,
    guardrailVersion,
    conversationTable,
    bedrockLLMParameter,
    embeddingModelParameter,
    tableNameParameter,
    embeddingStorageBucket,
    allowedOriginsEnv,
    lambdaStudentFunction,
    lambdaAdminFunction,
  } = props;

  const socketCallbackUrlParameterName = getSocketCallbackUrlParameterName(stackPrefix);
  const analyticsModelId: unknown = stack.node.tryGetContext("conversationAnalyticsModelId") ?? "ca.amazon.nova-lite-v1:0";
  if (typeof analyticsModelId !== "string" || !/^(?:ca|us)\.amazon\.nova-lite-v1:0$/.test(analyticsModelId)) {
    throw new Error("conversationAnalyticsModelId must be a ca.* or us.* Nova Lite inference profile ID.");
  }
  const analyticsModel = new ssm.StringParameter(stack, "ConversationAnalyticsModelParameter", {
    parameterName: `/${id}/ConversationAnalyticsModelId`,
    stringValue: analyticsModelId,
  });

  const judgeId: unknown = stack.node.tryGetContext("empathyModelId") ?? "ca.anthropic.claude-haiku-5-5";
  const profile = typeof judgeId === "string" && /^(ca|us)\.(anthropic\.[a-z0-9-]+(?::\d+)?)$/.exec(judgeId);
  if (!profile || typeof judgeId !== "string") {
    throw new Error("empathyModelId must be a ca.* or us.* Anthropic inference profile ID.");
  }
  const empathyModel = new ssm.StringParameter(stack, "EmpathyModelParameter", {
    parameterName: `/${id}/EmpathyModelId`,
    stringValue: judgeId,
  });
  const slots = new Map<string, { parameter: ssm.StringParameter; modelId: string }>([
    ["bedrock_llm", { parameter: bedrockLLMParameter, modelId: studentResponseDeployment }],
    ["empathy_judge", { parameter: empathyModel, modelId: judgeId }],
    ["conversation_analytics", { parameter: analyticsModel, modelId: analyticsModelId }],
  ]);
  const enabled = loadModelCatalogue().filter(model => model.enabled);
  for (const slot of slots.keys()) {
    if (!enabled.some(m => m.slot === slot)) throw new Error(`Missing enabled legacy model slot: ${slot}`);
  }
  const overrides: unknown = stack.node.tryGetContext("modelIds");
  if (overrides !== undefined && (!isObject(overrides) || Object.entries(overrides).some(([key, value]) =>
    !enabled.some(m => m.key === key && m.slot === key && !slots.has(key)) || !isModelId(value)))) {
    throw new Error("modelIds must map enabled non-legacy model keys to Bedrock model or profile IDs.");
  }
  for (const model of enabled) {
    if (slots.has(model.slot)) continue;
    if (model.slot !== model.key) throw new Error(`Unknown parameter slot for ${model.key}: ${model.slot}`);
    const override = overrides?.[model.key];
    const modelId = typeof override === "string" ? override : model.modelId;
    const parameter = new ssm.StringParameter(stack, `ModelParameter-${model.key}`, {
      parameterName: `/${id}/Models/${model.key}`, stringValue: modelId,
    });
    slots.set(model.slot, { parameter, modelId });
  }

  /**
   * ECR Image Waiter Custom Resource
   * Waits for Docker images to exist in ECR before creating Lambda functions.
   * This prevents race conditions on first deploy when CodePipeline hasn't built images yet.
   */
  // Not needed with imageSource=asset: images are pushed by `cdk deploy` before the stack updates.
  if (!useImageAssets) {
    const imageWaiterFunction = new lambda.Function(stack, `${id}-EcrImageWaiter`, {
      runtime: lambda.Runtime.NODEJS_22_X,
      code: lambda.Code.fromAsset("lambda/ecrImageWaiter"),
      handler: "index.handler",
      timeout: cdk.Duration.seconds(900),
      functionName: `${id}-EcrImageWaiter`,
      memorySize: 128,
      logRetention: logs.RetentionDays.INFINITE,
    });

    // Grant ECR read permissions
    imageWaiterFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "ecr:DescribeImages",
          "ecr:DescribeRepositories",
        ],
        resources: ["*"],
      })
    );

    // Grant CodeBuild start permissions (for triggering builds)
    imageWaiterFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["codebuild:StartBuild"],
        resources: [`arn:aws:codebuild:${stack.region}:${stack.account}:project/*`],
      })
    );

    const imageWaiterProvider = new cr.Provider(stack, `${id}-EcrImageWaiterProvider`, {
      onEventHandler: imageWaiterFunction,
    });

    // Wait for text generation image
    if (textGenRepo) {
      const textGenImageWaiter = new cdk.CustomResource(stack, `${id}-TextGenImageWaiter`, {
        serviceToken: imageWaiterProvider.serviceToken,
        properties: {
          RepositoryName: textGenRepo.repositoryName,
          ImageTag: "latest",
          MaxRetries: "28",
          RetryDelaySeconds: "30",
          TriggerBuildOnMissing: textGenBuildProjectName ? "true" : "false",
          CodeBuildProjectName: textGenBuildProjectName || "",
        },
      });
    }

    // Wait for data ingestion image
    // Created here (not in createDataIngestionLambda) to share the waiter provider and keep construct creation order.
    if (dataIngestRepo) {
      const dataIngestImageWaiter = new cdk.CustomResource(stack, `${id}-DataIngestImageWaiter`, {
        serviceToken: imageWaiterProvider.serviceToken,
        properties: {
          RepositoryName: dataIngestRepo.repositoryName,
          ImageTag: "latest",
          MaxRetries: "28",
          RetryDelaySeconds: "30",
          TriggerBuildOnMissing: dataIngestBuildProjectName ? "true" : "false",
          CodeBuildProjectName: dataIngestBuildProjectName || "",
        },
      });
    }
  }

  /**
   *
   * Create Lambda with container image for text generation workflow in RAG pipeline
   */
  const textGenLambdaDockerFunc = new lambda.DockerImageFunction(
    stack,
    `${id}-TextGenLambdaDockerFunction`,
    {
      code: useImageAssets
        ? lambda.DockerImageCode.fromImageAsset(".", {
            file: "text_generation/Dockerfile",
            platform: ecrAssets.Platform.LINUX_AMD64,
            ignoreMode: cdk.IgnoreMode.DOCKER,
            // Context is cdk/; allowlist the image inputs so node_modules and cdk.out stay out of the context and hash.
            exclude: [
              "*",
              "!text_generation",
              "!text_generation/**",
              "!shared",
              "!shared/**",
              "**/__pycache__",
              "**/*.pyc",
              "**/tests",
              "**/.env*",
              "**/.pytest_cache",
              "**/*.log",
            ],
          })
        : lambda.DockerImageCode.fromEcr(textGenRepo!),
      memorySize: 1024,
      timeout: cdk.Duration.seconds(300),
      reservedConcurrentExecutions: 25,
      vpc: vpcStack.vpc, // Pass the VPC
      securityGroups: [apiLambdaSg],
      functionName: `${id}-TextGenLambdaDockerFunction`,
      environment: {
        SM_DB_CREDENTIALS: db.secretPathAdminName,
        RDS_PROXY_ENDPOINT: db.rdsProxyEndpoint,
        REGION: stack.region,
        BEDROCK_LLM_PARAM: bedrockLLMParameter.parameterName,
        EMPATHY_MODEL_PARAM: empathyModel.parameterName,
        MODEL_PARAMETERS: stack.toJsonString(Object.fromEntries(
          Array.from(slots, ([slot, { parameter }]) => [slot, parameter.parameterName]),
        )),
        CONVERSATION_ANALYTICS_MODEL_PARAM: analyticsModel.parameterName,
        EMBEDDING_MODEL_PARAM: embeddingModelParameter.parameterName,
        TABLE_NAME_PARAM: tableNameParameter.parameterName,
        BEDROCK_GUARDRAIL_ID: guardrailId,
        BEDROCK_GUARDRAIL_VERSION: guardrailVersion,
        APPSYNC_GRAPHQL_URL: appSyncApi.graphqlUrl,
        APPSYNC_API_ID: appSyncApi.apiId,
        EMBEDDING_STORAGE_BUCKET: embeddingStorageBucket.bucketName,
        SM_STREAM_CALLBACK_SECRET: streamCallbackSecret.secretName,
        SOCKET_CALLBACK_URL_PARAM: socketCallbackUrlParameterName,
        ALLOWED_ORIGINS: allowedOriginsEnv,
      },
    }
  );

  // Grant text_generation Lambda read access to the embedding storage bucket (for answer key retrieval)
  embeddingStorageBucket.grantRead(textGenLambdaDockerFunc);
  streamCallbackSecret.grantRead(textGenLambdaDockerFunc);

  // Override the Logical ID of the Lambda Function to get ARN in OpenAPI
  const cfnTextGenDockerFunc = textGenLambdaDockerFunc.node
    .defaultChild as lambda.CfnFunction;
  cfnTextGenDockerFunc.overrideLogicalId("TextGenLambdaDockerFunc");

  // Keep the alias in idle mode, but allow cold starts.
  const textGenAlias = new lambda.Alias(stack, `${id}-TextGenLiveAlias`, {
    aliasName: 'live',
    version: textGenLambdaDockerFunc.currentVersion,
    provisionedConcurrentExecutions: idleMode ? undefined : 1,
  });

  // Override the Logical ID of the alias so the OpenAPI spec can reference it
  const cfnTextGenAlias = textGenAlias.node.defaultChild as lambda.CfnAlias;
  cfnTextGenAlias.overrideLogicalId("TextGenLambdaDockerFuncLiveAlias");

  // Add the permission to the alias to allow API Gateway access
  textGenAlias.addPermission("AllowApiGatewayInvokeAlias", {
    principal: new iam.ServicePrincipal("apigateway.amazonaws.com"),
    action: "lambda:InvokeFunction",
    sourceArn: `arn:aws:execute-api:${stack.region}:${stack.account}:${api.restApiId}/*/*/student*`,
  });

  // Custom policy statement for Bedrock access
  const bedrockPolicyStatement = new iam.PolicyStatement({
    effect: iam.Effect.ALLOW,
    actions: [
      "bedrock:InvokeModel",
      "bedrock:InvokeModelWithResponseStream", // Required for streaming
      "bedrock:InvokeEndpoint",
    ],
    resources: [
      // Claude Sonnet 4.6 — US cross-region inference profile (the student-chat
      // baseline; kept as deployed, catalogue grants below are additive)
      "arn:aws:bedrock:*:*:inference-profile/us.anthropic.claude-sonnet-4-6",
      "arn:aws:bedrock:*::foundation-model/anthropic.claude-sonnet-4-6",
      "arn:aws:bedrock:" +
        stack.region +
        "::foundation-model/amazon.titan-embed-text-v2:0",
      "arn:aws:bedrock:us-east-1::foundation-model/amazon.nova-pro-v1:0",
      // Cohere Embed v4 — called directly in us-east-1
      "arn:aws:bedrock:us-east-1::foundation-model/cohere.embed-v4:0",
    ],
  });

  // Only the text Lambda screens with the guardrail; the shared statement above also goes to data ingestion.
  textGenLambdaDockerFunc.addToRolePolicy(new iam.PolicyStatement({
    effect: iam.Effect.ALLOW,
    actions: ["bedrock:ApplyGuardrail"],
    resources: [guardrailArn],
  }));

  // Attach the custom Bedrock policy to Lambda function
  textGenLambdaDockerFunc.addToRolePolicy(bedrockPolicyStatement);
  for (const model of enabled) {
    if (model.text) grantTextModel(stack, textGenLambdaDockerFunc, slots.get(model.slot)!.modelId, model.streaming);
  }

  // Grant access to Secret Manager
  textGenLambdaDockerFunc.addToRolePolicy(
    new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: [
        //Secrets Manager
        "secretsmanager:GetSecretValue",
      ],
      resources: [
        `arn:aws:secretsmanager:${stack.region}:${stack.account}:secret:*`,
      ],
    })
  );

  // Grant access to DynamoDB actions
  textGenLambdaDockerFunc.addToRolePolicy(
    new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: [
        "dynamodb:DescribeTable",
        "dynamodb:PutItem",
        "dynamodb:GetItem",
        "dynamodb:UpdateItem",
      ],
      resources: [conversationTable.tableArn],
    })
  );

  // Grant access to SSM Parameter Store for specific parameters
  textGenLambdaDockerFunc.addToRolePolicy(
    new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ["ssm:GetParameter"],
      resources: [
        ...Array.from(slots.values(), ({ parameter }) => parameter.parameterArn),
        embeddingModelParameter.parameterArn,
        tableNameParameter.parameterArn,
        stack.formatArn({ service: "ssm", resource: `parameter${socketCallbackUrlParameterName}` }),
      ],
    })
  );

  // Grant access to AppSync for streaming with comprehensive permissions
  textGenLambdaDockerFunc.addToRolePolicy(
    new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: [
        "appsync:GraphQL",
        "appsync:GetGraphqlApi",
        "appsync:ListGraphqlApis",
      ],
      resources: [
        appSyncApi.arn,
        appSyncApi.arn + "/*",
        appSyncApi.arn + "/types/Mutation/fields/publishTextStream",
      ],
    })
  );

  lambdaStudentFunction.addEnvironment("TEXT_GEN_FUNCTION_NAME", textGenAlias.functionArn);
  lambdaAdminFunction.addEnvironment("TEXT_GEN_FUNCTION_NAME", textGenAlias.functionArn);
  // lambdaRole is shared, so the student grant also covers admin; scope it to :live only.
  textGenAlias.grantInvoke(lambdaStudentFunction);

  return { bedrockPolicyStatement };
}

interface DataIngestionBucketProps {
  id: string;
  allowedOrigins: string[];
}

export function createDataIngestionBucket(stack: cdk.Stack, props: DataIngestionBucketProps) {
  const {
    id,
    allowedOrigins,
  } = props;

  // Create S3 Bucket to handle documents for each simulation group
  const dataIngestionBucket = new s3.Bucket(
    stack,
    `${id}-DataIngestionBucket`,
    {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      cors: [
        {
          allowedHeaders: ["*"],
          allowedMethods: [
            s3.HttpMethods.GET,
            s3.HttpMethods.PUT,
            s3.HttpMethods.POST,
          ],
          allowedOrigins,
        },
      ],
      lifecycleRules: [
        { abortIncompleteMultipartUploadAfter: cdk.Duration.days(1) },
      ],
      // When deleting the stack, need to empty the Bucket and delete it manually
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      enforceSSL: true,
    }
  );

  return dataIngestionBucket;
}

interface DataIngestionLambdaProps {
  id: string;
  useImageAssets: boolean;
  dataIngestRepo?: ecr.IRepository;
  db: DatabaseStack;
  vpcStack: VpcStack;
  apiLambdaSg: ec2.ISecurityGroup;
  dataIngestionBucket: s3.Bucket;
  embeddingStorageBucket: s3.Bucket;
  embeddingModelParameter: ssm.StringParameter;
  bedrockPolicyStatement: iam.PolicyStatement;
}

export function createDataIngestionLambda(stack: cdk.Stack, props: DataIngestionLambdaProps) {
  const {
    id,
    useImageAssets,
    dataIngestRepo,
    db,
    vpcStack,
    apiLambdaSg,
    dataIngestionBucket,
    embeddingStorageBucket,
    embeddingModelParameter,
    bedrockPolicyStatement,
  } = props;

  /**
   *
   * Create Lambda with container image for data ingestion workflow in RAG pipeline
   * This function will be triggered when a file in uploaded or deleted fro, the S3 Bucket
   */
  const dataIngestLambdaDockerFunc = new lambda.DockerImageFunction(
    stack,
    `${id}-DataIngestLambdaDockerFunction`,
    {
      code: useImageAssets
        ? lambda.DockerImageCode.fromImageAsset("data_ingestion", {
            platform: ecrAssets.Platform.LINUX_AMD64,
          })
        : lambda.DockerImageCode.fromEcr(dataIngestRepo!),
      memorySize: 3008,
      timeout: cdk.Duration.seconds(900),
      reservedConcurrentExecutions: 10,
      vpc: vpcStack.vpc, // Pass the VPC
      securityGroups: [apiLambdaSg],
      functionName: `${id}-DataIngestLambdaDockerFunction`,
      environment: {
        SM_DB_CREDENTIALS: db.secretPathAdminName,
        RDS_PROXY_ENDPOINT: db.rdsProxyEndpoint,
        BUCKET: dataIngestionBucket.bucketName,
        REGION: stack.region,
        EMBEDDING_BUCKET_NAME: embeddingStorageBucket.bucketName,
        EMBEDDING_MODEL_PARAM: embeddingModelParameter.parameterName,
      },
    }
  );

  // Override the Logical ID of the Lambda Function to get ARN in OpenAPI
  const cfnDataIngestLambdaDockerFunc = dataIngestLambdaDockerFunc.node
    .defaultChild as lambda.CfnFunction;
  cfnDataIngestLambdaDockerFunc.overrideLogicalId(
    "DataIngestLambdaDockerFunc"
  );

  dataIngestionBucket.grantRead(dataIngestLambdaDockerFunc);

  // Add ListBucket permission explicitly
  dataIngestLambdaDockerFunc.addToRolePolicy(
    new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ["s3:ListBucket"],
      resources: [dataIngestionBucket.bucketArn], // Access to the specific bucket
    })
  );

  dataIngestLambdaDockerFunc.addToRolePolicy(
    new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ["s3:ListBucket"],
      resources: [embeddingStorageBucket.bucketArn], // Access to the specific bucket
    })
  );

  dataIngestLambdaDockerFunc.addToRolePolicy(
    new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: [
        "s3:PutObject",
        "s3:GetObject",
        "s3:DeleteObject",
        "s3:HeadObject",
      ],
      resources: [
        `arn:aws:s3:::${embeddingStorageBucket.bucketName}/*`, // Grant access to all objects within this bucket
      ],
    })
  );

  // Attach the custom Bedrock policy to Lambda function
  dataIngestLambdaDockerFunc.addToRolePolicy(bedrockPolicyStatement);

  // Add S3 event source triggers — only for embeddable file types
  // This avoids cold-starting the ingestion Lambda for profile pictures and other non-document uploads
  const embeddableSuffixes = [".pdf", ".docx", ".pptx", ".txt", ".xlsx", ".xps", ".mobi", ".cbz"];
  for (const suffix of embeddableSuffixes) {
    dataIngestLambdaDockerFunc.addEventSource(
      new lambdaEventSources.S3EventSource(dataIngestionBucket, {
        events: [
          s3.EventType.OBJECT_CREATED,
          s3.EventType.OBJECT_REMOVED,
        ],
        filters: [{ suffix }],
      })
    );
  }

  // Grant access to Secret Manager
  dataIngestLambdaDockerFunc.addToRolePolicy(
    new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: [
        //Secrets Manager
        "secretsmanager:GetSecretValue",
      ],
      resources: [
        `arn:aws:secretsmanager:${stack.region}:${stack.account}:secret:*`,
      ],
    })
  );

  // Grant access to SSM Parameter Store for specific parameters
  dataIngestLambdaDockerFunc.addToRolePolicy(
    new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ["ssm:GetParameter"],
      resources: [embeddingModelParameter.parameterArn],
    })
  );

  return dataIngestLambdaDockerFunc;
}
