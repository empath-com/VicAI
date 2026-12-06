import * as cdk from "aws-cdk-lib";
import * as apigateway from "aws-cdk-lib/aws-apigateway";
import * as cognito from "aws-cdk-lib/aws-cognito";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import * as appsync from "aws-cdk-lib/aws-appsync";
import * as ecr from "aws-cdk-lib/aws-ecr";
import { Construct } from "constructs";
import { LayerVersion } from "aws-cdk-lib/aws-lambda";
import { VpcStack } from "./vpc-stack";
import { DatabaseStack } from "./database-stack";
import { createLambdaLayers } from "./constructs/lambda-layers";
import { createApiGateway, createRegionalWaf } from "./constructs/api-gateway";
import { createCognitoAuth, createCognitoRoles, createCognitoTriggers } from "./constructs/cognito-auth";
import { createAuthorizerLambdas } from "./constructs/authorizer-lambdas";
import { createConversationTable, getConversationTableName } from "./constructs/conversation-table";
import { createAppSyncApi } from "./constructs/appsync-streaming";
import { createGuardrail } from "./constructs/guardrail";
import {
  createApiLambdaSecurityGroup,
  createDataIngestionBucket,
  createDataIngestionLambda,
  createEmbeddingStorageBucket,
  createModelParameters,
  createRoleLambdas,
  configureInstructorPersonaAssets,
  createGenerationResources,
} from "./constructs/business-lambdas";
import { createFileLambdas, createPresignedUrlLambda } from "./constructs/file-lambdas";
import { createDocsDistribution } from "./constructs/docs-distribution";
import { createIngestionMonitoring, createServiceAlarms } from "./constructs/monitoring";

export class ApiServiceStack extends cdk.Stack {
  private readonly api: apigateway.SpecRestApi;
  public readonly appClient: cognito.UserPoolClient;
  public readonly userPool: cognito.UserPool;
  public readonly identityPool: cognito.CfnIdentityPool;
  private readonly dynamoTableName: string;
  private readonly layerList: { [key: string]: LayerVersion };
  private readonly guardrailId: string;
  private readonly guardrailArn: string;
  private readonly guardrailVersionParameterName: string;
  private readonly allowedOriginsEnv: string;
  public readonly stageARN_APIGW: string;
  public readonly apiGW_basedURL: string;
  public readonly secret: secretsmanager.ISecret;
  public readonly streamCallbackSecret: secretsmanager.ISecret;
  public readonly appSyncApi: appsync.GraphqlApi;
  public getEndpointUrl = () => this.api.url;
  public getUserPoolId = () => this.userPool.userPoolId;
  public getUserPoolClientId = () => this.appClient.userPoolClientId;
  public getIdentityPoolId = () => this.identityPool.ref;
  public getGuardrailId = () => this.guardrailId;
  public getGuardrailArn = () => this.guardrailArn;
  public getGuardrailVersionParameterName = () => this.guardrailVersionParameterName;
  public getDynamoTableName = () => this.dynamoTableName;
  public getAllowedOriginsEnv = () => this.allowedOriginsEnv;
  public addLayer = (name: string, layer: LayerVersion) =>
    (this.layerList[name] = layer);
  public getLayers = () => this.layerList;

  constructor(
    scope: Construct,
    id: string,
    db: DatabaseStack,
    vpcStack: VpcStack,
    ecsSocketStack: any = null, // eslint-disable-line @typescript-eslint/no-unused-vars — reserved for future cross-stack wiring
    textGenRepo?: ecr.IRepository,
    dataIngestRepo?: ecr.IRepository,
    textGenBuildProjectName?: string,
    dataIngestBuildProjectName?: string,
    cloudFrontWafArn?: string,
    sesVerifiedDomain?: string,
    props?: cdk.StackProps
  ) {
    super(scope, id, props);

    const stackPrefix = this.node.tryGetContext("StackPrefix") ?? "PIPT";

    const useImageAssets = this.node.tryGetContext("imageSource") === "asset";
    const frontendOrigin: string | undefined =
      this.node.tryGetContext("frontendOrigin") || undefined;

    const dynamoTableName = getConversationTableName(id);
    this.dynamoTableName = dynamoTableName;

    const allowedOrigins = [
      "https://main.d3sunerinpg5un.amplifyapp.com",
      //"https://genrx.pharmsci.ubc.ca",
      "https://*.amplifyapp.com",
      "http://localhost:5173",
      "http://localhost:5174",
      ...(sesVerifiedDomain ? [`https://${sesVerifiedDomain}`, `https://www.${sesVerifiedDomain}`] : []),
      ...(frontendOrigin ? [frontendOrigin] : []),
    ];

    // Comma-separated string for Lambda/ECS environment variables
    const allowedOriginsEnv = allowedOrigins.join(",");
    this.allowedOriginsEnv = allowedOriginsEnv;

    const embeddingStorageBucket = createEmbeddingStorageBucket(this, { id, allowedOrigins });
    const { layerList, postgres, joseLayer, psycopgLayer, powertoolsLayer, rsaLayer, corsLayer } =
      createLambdaLayers(this, { id });
    this.layerList = layerList;

    const { userPool, appClient, identityPool, secret, streamCallbackSecret } =
      createCognitoAuth(this, { id, sesVerifiedDomain });
    this.userPool = userPool;
    this.appClient = appClient;
    this.identityPool = identityPool;
    this.secret = secret;
    this.streamCallbackSecret = streamCallbackSecret;

    // CDKMetadata records construct creation order: keep API Gateway between auth and roles.
    const { api, stageArn, baseUrl } = createApiGateway(this, { id });
    this.api = api;
    this.stageARN_APIGW = stageArn;
    this.apiGW_basedURL = baseUrl;
    const lambdaRole = createCognitoRoles(this, { id, db, dynamoTableName, userPool, identityPool });

    const apiLambdaSg = createApiLambdaSecurityGroup(this, { id, db, vpcStack });
    const lambdaProps = { id, db, vpcStack, apiLambdaSg };
    const apiLambdaProps = { ...lambdaProps, api, allowedOriginsEnv };
    const modelParameters = createModelParameters(this, { id, dynamoTableName });
    const { lambdaStudentFunction, lambdaInstructorFunction, lambdaAdminFunction } = createRoleLambdas(this, {
      ...apiLambdaProps, lambdaRole, userPool, postgres, embeddingStorageBucket,
      bedrockLLMParameter: modelParameters.bedrockLLMParameter,
    });
    createCognitoTriggers(this, { ...lambdaProps, stackPrefix, userPool, postgres });
    createAuthorizerLambdas(this, { id, userPool, appClient, joseLayer, lambdaRole });

    const conversationTable = createConversationTable(this, { id, dynamoTableName });
    createServiceAlarms(this, { id, dynamoTableName });
    const appSyncApi = createAppSyncApi(this, { userPool });
    this.appSyncApi = appSyncApi;
    const { guardrailId, guardrailArn, guardrailVersion, guardrailVersionParameterName } = createGuardrail(this, { id });
    this.guardrailId = guardrailId;
    this.guardrailArn = guardrailArn;
    this.guardrailVersionParameterName = guardrailVersionParameterName;

    const { bedrockPolicyStatement } = createGenerationResources(this, {
      ...apiLambdaProps, ...modelParameters, stackPrefix, useImageAssets, textGenRepo, dataIngestRepo,
      textGenBuildProjectName, dataIngestBuildProjectName, appSyncApi, streamCallbackSecret,
      guardrailId, guardrailArn, guardrailVersion, conversationTable, embeddingStorageBucket, lambdaStudentFunction, lambdaAdminFunction,
    });
    const dataIngestionBucket = createDataIngestionBucket(this, { id, allowedOrigins });
    configureInstructorPersonaAssets(lambdaInstructorFunction, dataIngestionBucket);
    const docs = createDocsDistribution(this, { id, stackPrefix, dataIngestionBucket, allowedOrigins, cloudFrontWafArn });
    const fileProps = { ...apiLambdaProps, dataIngestionBucket, psycopgLayer, powertoolsLayer, corsLayer };
    createPresignedUrlLambda(this, fileProps);
    const dataIngestLambdaDockerFunc = createDataIngestionLambda(this, {
      ...lambdaProps, useImageAssets, dataIngestRepo, dataIngestionBucket, embeddingStorageBucket,
      embeddingModelParameter: modelParameters.embeddingModelParameter, bedrockPolicyStatement,
    });
    createIngestionMonitoring(this, {
      ...lambdaProps, dataIngestLambdaDockerFunc, psycopgLayer, powertoolsLayer, lambdaRole,
    });
    createFileLambdas(this, {
      ...fileProps, ...docs, stackPrefix, rsaLayer, lambdaAdminFunction, embeddingStorageBucket,
      tableNameParameter: modelParameters.tableNameParameter, conversationTable,
    });
    createRegionalWaf(this, { id, api, appSyncApi });

    // Export outputs for frontend configuration
    new cdk.CfnOutput(this, 'ApiEndpoint', {
      value: this.api.url,
      description: 'API Gateway endpoint URL',
      exportName: `${id}-ApiEndpoint`,
    });

    new cdk.CfnOutput(this, 'UserPoolId', {
      value: this.userPool.userPoolId,
      description: 'Cognito User Pool ID',
      exportName: `${id}-UserPoolId`,
    });

    new cdk.CfnOutput(this, 'UserPoolClientId', {
      value: this.appClient.userPoolClientId,
      description: 'Cognito User Pool Client ID',
      exportName: `${id}-UserPoolClientId`,
    });

    new cdk.CfnOutput(this, 'IdentityPoolId', {
      value: this.identityPool.ref,
      description: 'Cognito Identity Pool ID',
      exportName: `${id}-IdentityPoolId`,
    });

    new cdk.CfnOutput(this, 'Region', {
      value: this.region,
      description: 'AWS Region',
      exportName: `${id}-Region`,
    });

    new cdk.CfnOutput(this, 'AppSyncGraphQLUrl', {
      value: this.appSyncApi.graphqlUrl,
      description: 'AppSync GraphQL API URL',
      exportName: `${id}-AppSyncGraphQLUrl`,
    });

    new cdk.CfnOutput(this, 'CognitoSecretArn', {
      value: this.secret.secretArn,
      description: 'Secrets Manager ARN for Cognito credentials',
      exportName: `${id}-CognitoSecretArn`,
    });
  }
}
