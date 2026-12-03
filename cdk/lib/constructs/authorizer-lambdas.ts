import * as cdk from "aws-cdk-lib";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as iam from "aws-cdk-lib/aws-iam";
import { Duration } from "aws-cdk-lib";
import * as cognito from "aws-cdk-lib/aws-cognito";
import * as logs from "aws-cdk-lib/aws-logs";

interface AuthorizerLambdasProps {
  id: string;
  userPool: cognito.UserPool;
  appClient: cognito.UserPoolClient;
  joseLayer: lambda.LayerVersion;
  lambdaRole: iam.Role;
}

export function createAuthorizerLambdas(stack: cdk.Stack, props: AuthorizerLambdasProps) {
  const {
    id,
    userPool,
    appClient,
    joseLayer,
    lambdaRole,
  } = props;

  // Shared environment variables for all JWT authorizer deployments
  const authJwksUri = `https://cognito-idp.${stack.region}.amazonaws.com/${userPool.userPoolId}/.well-known/jwks.json`;
  const authIssuer = `https://cognito-idp.${stack.region}.amazonaws.com/${userPool.userPoolId}`;
  const authAudience = appClient.userPoolClientId;

  /**
   *
   * Create Lambda for Student Authorization endpoints
   * Pure authentication gate — validates JWT signature, issuer, audience, expiry.
   * Role-based authorization is enforced in the Lambda handlers via the DB.
   */
  const authorizationFunction_student = new lambda.Function(
    stack,
    `${id}-student-authorization-api-gateway`,
    {
      runtime: lambda.Runtime.NODEJS_22_X,
      code: lambda.Code.fromAsset("lambda/jwtAuthorizer"),
      handler: "jwtAuthorizer.handler",
      timeout: Duration.seconds(10),
      environment: {
        AUTH_JWKS_URI: authJwksUri,
        AUTH_ISSUER: authIssuer,
        AUTH_AUDIENCE: authAudience,
      },
      functionName: `${id}-studentLambdaAuthorizer`,
      memorySize: 128,
      layers: [joseLayer],
      role: lambdaRole,
      logRetention: logs.RetentionDays.INFINITE,
    }
  );

  // Add the permission to the Lambda function's policy to allow API Gateway access
  authorizationFunction_student.grantInvoke(
    new iam.ServicePrincipal("apigateway.amazonaws.com")
  );

  // Change Logical ID to match the one declared in YAML file of Open API
  const apiGW_authorizationFunction_student = authorizationFunction_student
    .node.defaultChild as lambda.CfnFunction;
  apiGW_authorizationFunction_student.overrideLogicalId(
    "studentLambdaAuthorizer"
  );

  /**
   *
   * Create Lambda for Instructor Authorization endpoints
   * Pure authentication gate — validates JWT signature, issuer, audience, expiry.
   * Role-based authorization is enforced in the Lambda handlers via the DB.
   */
  const authorizationFunction_instructor = new lambda.Function(
    stack,
    `${id}-instructor-authorization-api-gateway`,
    {
      runtime: lambda.Runtime.NODEJS_22_X,
      code: lambda.Code.fromAsset("lambda/jwtAuthorizer"),
      handler: "jwtAuthorizer.handler",
      timeout: Duration.seconds(10),
      environment: {
        AUTH_JWKS_URI: authJwksUri,
        AUTH_ISSUER: authIssuer,
        AUTH_AUDIENCE: authAudience,
      },
      functionName: `${id}-instructorLambdaAuthorizer`,
      memorySize: 128,
      layers: [joseLayer],
      role: lambdaRole,
      logRetention: logs.RetentionDays.INFINITE,
    }
  );

  // Add the permission to the Lambda function's policy to allow API Gateway access
  authorizationFunction_instructor.grantInvoke(
    new iam.ServicePrincipal("apigateway.amazonaws.com")
  );

  // Change Logical ID to match the one declared in YAML file of Open API
  const apiGW_authorizationFunction_instructor =
    authorizationFunction_instructor.node.defaultChild as lambda.CfnFunction;
  apiGW_authorizationFunction_instructor.overrideLogicalId(
    "instructorLambdaAuthorizer"
  );

  /**
   *
   * Create Lambda for Admin Authorization endpoints
   * Pure authentication gate — validates JWT signature, issuer, audience, expiry.
   * Role-based authorization is enforced in the Lambda handlers via the DB.
   */
  const authorizationFunction = new lambda.Function(
    stack,
    `${id}-admin-authorization-api-gateway`,
    {
      runtime: lambda.Runtime.NODEJS_22_X,
      code: lambda.Code.fromAsset("lambda/jwtAuthorizer"),
      handler: "jwtAuthorizer.handler",
      timeout: Duration.seconds(10),
      environment: {
        AUTH_JWKS_URI: authJwksUri,
        AUTH_ISSUER: authIssuer,
        AUTH_AUDIENCE: authAudience,
      },
      functionName: `${id}-adminLambdaAuthorizer`,
      memorySize: 128,
      layers: [joseLayer],
      role: lambdaRole,
      logRetention: logs.RetentionDays.INFINITE,
    }
  );

  // Add the permission to the Lambda function's policy to allow API Gateway access
  authorizationFunction.grantInvoke(
    new iam.ServicePrincipal("apigateway.amazonaws.com")
  );

  // Change Logical ID to match the one declared in YAML file of Open API
  const apiGW_authorizationFunction = authorizationFunction.node
    .defaultChild as lambda.CfnFunction;
  apiGW_authorizationFunction.overrideLogicalId("adminLambdaAuthorizer");
}
