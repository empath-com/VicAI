import * as cdk from "aws-cdk-lib";
import * as cognito from "aws-cdk-lib/aws-cognito";
import * as appsync from "aws-cdk-lib/aws-appsync";

interface AppSyncApiProps {
  userPool: cognito.UserPool;
}

export function createAppSyncApi(stack: cdk.Stack, props: AppSyncApiProps) {
  const {
    userPool,
  } = props;

  // Create AppSync API for text streaming
  const appSyncApi = new appsync.GraphqlApi(stack, "TextStreamingApi", {
    name: "text-streaming-api",
    schema: appsync.SchemaFile.fromAsset("lib/schema.graphql"),
    authorizationConfig: {
      defaultAuthorization: {
        authorizationType: appsync.AuthorizationType.USER_POOL,
        userPoolConfig: {
          userPool: userPool,
        },
      },
      additionalAuthorizationModes: [
        {
          authorizationType: appsync.AuthorizationType.IAM,
        },
      ],
    },
  });

  // Create None data source for local resolvers
  const noneDataSource = appSyncApi.addNoneDataSource("NoneDataSource");

  // Mutation resolver for publishing text streams
  noneDataSource.createResolver("PublishTextStreamResolver", {
    typeName: "Mutation",
    fieldName: "publishTextStream",
    requestMappingTemplate: appsync.MappingTemplate.fromString(`
  {
    "version": "2018-05-29",
    "payload": {}
  }`),
    responseMappingTemplate: appsync.MappingTemplate.fromString(`
  $util.toJson({
    "sessionId": $ctx.args.sessionId,
    "data": $ctx.args.data
  })`),
  });

  // Output the API URL and ID
  new cdk.CfnOutput(stack, "AppSyncApiUrl", {
    value: appSyncApi.graphqlUrl,
  });

  new cdk.CfnOutput(stack, "AppSyncApiId", {
    value: appSyncApi.apiId,
  });

  return appSyncApi;
}
