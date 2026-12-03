import * as cdk from "aws-cdk-lib";
import * as apigateway from "aws-cdk-lib/aws-apigateway";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as iam from "aws-cdk-lib/aws-iam";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import { Duration } from "aws-cdk-lib";
import { VpcStack } from "../vpc-stack";
import { DatabaseStack } from "../database-stack";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as ssm from "aws-cdk-lib/aws-ssm";
import * as logs from "aws-cdk-lib/aws-logs";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";

interface PresignedUrlLambdaProps {
  id: string;
  db: DatabaseStack;
  vpcStack: VpcStack;
  apiLambdaSg: ec2.ISecurityGroup;
  api: apigateway.SpecRestApi;
  allowedOriginsEnv: string;
  dataIngestionBucket: s3.Bucket;
  psycopgLayer: lambda.LayerVersion;
  powertoolsLayer: lambda.ILayerVersion;
  corsLayer: lambda.LayerVersion;
}

export function createPresignedUrlLambda(stack: cdk.Stack, props: PresignedUrlLambdaProps) {
  const {
    id,
    db,
    vpcStack,
    apiLambdaSg,
    api,
    allowedOriginsEnv,
    dataIngestionBucket,
    psycopgLayer,
    powertoolsLayer,
    corsLayer,
  } = props;

  // Create the Lambda function for generating presigned URLs
  const generatePreSignedURL = new lambda.Function(
    stack,
    `${id}-GeneratePreSignedURLFunction`,
    {
      runtime: lambda.Runtime.PYTHON_3_12,
      code: lambda.Code.fromAsset("lambda/generatePreSignedURL"),
      handler: "generatePreSignedURL.lambda_handler",
      timeout: Duration.seconds(60),
      memorySize: 128,
      vpc: vpcStack.vpc,
      securityGroups: [apiLambdaSg],
      environment: {
        BUCKET: dataIngestionBucket.bucketName,
        REGION: stack.region,
        SM_DB_CREDENTIALS: db.secretPathUser.secretName,
        RDS_PROXY_ENDPOINT: db.rdsProxyEndpoint,
        ALLOWED_ORIGINS: allowedOriginsEnv,
      },
      functionName: `${id}-GeneratePreSignedURLFunction`,
      layers: [psycopgLayer, powertoolsLayer, corsLayer],
      logRetention: logs.RetentionDays.INFINITE,
    }
  );

  // Override the Logical ID of the Lambda Function to get ARN in OpenAPI
  const cfnGeneratePreSignedURL = generatePreSignedURL.node
    .defaultChild as lambda.CfnFunction;
  cfnGeneratePreSignedURL.overrideLogicalId("GeneratePreSignedURLFunc");

  // Grant the Lambda function the necessary permissions
  dataIngestionBucket.grantReadWrite(generatePreSignedURL);
  generatePreSignedURL.addToRolePolicy(
    new iam.PolicyStatement({
      actions: ["s3:PutObject", "s3:GetObject"],
      resources: [
        dataIngestionBucket.bucketArn,
        `${dataIngestionBucket.bucketArn}/*`,
      ],
    })
  );

  // Grant access to Secrets Manager for DB credentials
  generatePreSignedURL.addToRolePolicy(
    new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ["secretsmanager:GetSecretValue"],
      resources: [db.secretPathUser.secretArn],
    })
  );

  // Add the permission to the Lambda function's policy to allow API Gateway access
  generatePreSignedURL.addPermission("AllowApiGatewayInvoke", {
    principal: new iam.ServicePrincipal("apigateway.amazonaws.com"),
    action: "lambda:InvokeFunction",
    sourceArn: `arn:aws:execute-api:${stack.region}:${stack.account}:${api.restApiId}/*/*/instructor*`,
  });
}

interface FileLambdasProps {
  id: string;
  stackPrefix: string;
  db: DatabaseStack;
  vpcStack: VpcStack;
  apiLambdaSg: ec2.ISecurityGroup;
  api: apigateway.SpecRestApi;
  allowedOriginsEnv: string;
  dataIngestionBucket: s3.Bucket;
  embeddingStorageBucket: s3.Bucket;
  docsDistribution: cloudfront.Distribution;
  cfPublicKey: cloudfront.PublicKey;
  psycopgLayer: lambda.LayerVersion;
  powertoolsLayer: lambda.ILayerVersion;
  rsaLayer: lambda.LayerVersion;
  corsLayer: lambda.LayerVersion;
  lambdaAdminFunction: lambda.Function;
  tableNameParameter: ssm.StringParameter;
  conversationTable: dynamodb.ITable;
}

export function createFileLambdas(stack: cdk.Stack, props: FileLambdasProps) {
  const {
    id,
    stackPrefix,
    db,
    vpcStack,
    apiLambdaSg,
    api,
    allowedOriginsEnv,
    dataIngestionBucket,
    embeddingStorageBucket,
    docsDistribution,
    cfPublicKey,
    psycopgLayer,
    powertoolsLayer,
    rsaLayer,
    corsLayer,
    lambdaAdminFunction,
    tableNameParameter,
    conversationTable,
  } = props;

  /**
   *
   * Create Lambda function that will return all file names for a specified simulation group and patient
   */
  const getFilesFunction = new lambda.Function(
    stack,
    `${id}-GetFilesFunction`,
    {
      runtime: lambda.Runtime.PYTHON_3_12,
      code: lambda.Code.fromAsset("lambda/getFilesFunction"),
      handler: "getFilesFunction.lambda_handler",
      timeout: Duration.seconds(60),
      memorySize: 128,
      vpc: vpcStack.vpc,
      securityGroups: [apiLambdaSg],
      environment: {
        SM_DB_CREDENTIALS: db.secretPathUser.secretName,
        RDS_PROXY_ENDPOINT: db.rdsProxyEndpoint,
        BUCKET: dataIngestionBucket.bucketName,
        REGION: stack.region,
        CLOUDFRONT_DOMAIN: docsDistribution.domainName,
        CLOUDFRONT_KEY_PAIR_ID: cfPublicKey.publicKeyId,
        SM_CLOUDFRONT_PRIVATE_KEY: `${stackPrefix}/CloudFrontSigningKey`,
        ALLOWED_ORIGINS: allowedOriginsEnv,
      },
      functionName: `${id}-GetFilesFunction`,
      layers: [psycopgLayer, powertoolsLayer, rsaLayer, corsLayer],
      logRetention: logs.RetentionDays.INFINITE,
    }
  );

  // Override the Logical ID of the Lambda Function to get ARN in OpenAPI
  const cfnGetFilesFunction = getFilesFunction.node
    .defaultChild as lambda.CfnFunction;
  cfnGetFilesFunction.overrideLogicalId("GetFilesFunction");

  // Grant the Lambda function read-only permissions to the S3 bucket
  dataIngestionBucket.grantRead(getFilesFunction);

  // Grant access to Secret Manager
  getFilesFunction.addToRolePolicy(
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

  // Add the permission to the Lambda function's policy to allow API Gateway access
  getFilesFunction.addPermission("AllowApiGatewayInvoke", {
    principal: new iam.ServicePrincipal("apigateway.amazonaws.com"),
    action: "lambda:InvokeFunction",
    sourceArn: `arn:aws:execute-api:${stack.region}:${stack.account}:${api.restApiId}/*/*/instructor*`,
  });

  /**
   *
   * Create Lambda function that will return all file names for a specified simulation group and patient for a student
   */
  const getFilesFunctionStudent = new lambda.Function(
    stack,
    `${id}-GetFilesFunctionStudent`,
    {
      runtime: lambda.Runtime.PYTHON_3_12,
      code: lambda.Code.fromAsset("lambda/getFilesFunction"),
      handler: "getFilesFunction.lambda_handler",
      timeout: Duration.seconds(60),
      memorySize: 128,
      vpc: vpcStack.vpc,
      securityGroups: [apiLambdaSg],
      environment: {
        SM_DB_CREDENTIALS: db.secretPathUser.secretName,
        RDS_PROXY_ENDPOINT: db.rdsProxyEndpoint,
        BUCKET: dataIngestionBucket.bucketName,
        REGION: stack.region,
        CLOUDFRONT_DOMAIN: docsDistribution.domainName,
        CLOUDFRONT_KEY_PAIR_ID: cfPublicKey.publicKeyId,
        SM_CLOUDFRONT_PRIVATE_KEY: `${stackPrefix}/CloudFrontSigningKey`,
        ALLOWED_ORIGINS: allowedOriginsEnv,
      },
      functionName: `${id}-GetFilesFunctionStudent`,
      layers: [psycopgLayer, powertoolsLayer, rsaLayer, corsLayer],
      logRetention: logs.RetentionDays.INFINITE,
    }
  );

  // Override the Logical ID of the Lambda Function to get ARN in OpenAPI
  const cfnGetFilesFunctionStudent = getFilesFunctionStudent.node
    .defaultChild as lambda.CfnFunction;
  cfnGetFilesFunctionStudent.overrideLogicalId("GetFilesFunctionStudent");

  // Grant the Lambda function read-only permissions to the S3 bucket
  dataIngestionBucket.grantRead(getFilesFunctionStudent);

  // Grant access to Secret Manager
  getFilesFunctionStudent.addToRolePolicy(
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

  // Add the permission to the Lambda function's policy to allow API Gateway access
  getFilesFunctionStudent.addPermission("AllowApiGatewayInvoke", {
    principal: new iam.ServicePrincipal("apigateway.amazonaws.com"),
    action: "lambda:InvokeFunction",
    sourceArn: `arn:aws:execute-api:${stack.region}:${stack.account}:${api.restApiId}/*/*/student*`,
  });

  /**
   *
   * Create Lambda function that will return profile pictures of all patients within a simulation group
   */
  const getProfilePictures = new lambda.Function(
    stack,
    `${id}-GetProfilePictures`,
    {
      runtime: lambda.Runtime.PYTHON_3_12,
      code: lambda.Code.fromAsset("lambda/getProfilePictures"),
      handler: "getProfilePictures.lambda_handler",
      timeout: Duration.seconds(60),
      memorySize: 128,
      vpc: vpcStack.vpc,
      securityGroups: [apiLambdaSg],
      environment: {
        SM_DB_CREDENTIALS: db.secretPathUser.secretName,
        RDS_PROXY_ENDPOINT: db.rdsProxyEndpoint,
        BUCKET: dataIngestionBucket.bucketName,
        REGION: stack.region,
        CLOUDFRONT_DOMAIN: docsDistribution.domainName,
        CLOUDFRONT_KEY_PAIR_ID: cfPublicKey.publicKeyId,
        SM_CLOUDFRONT_PRIVATE_KEY: `${stackPrefix}/CloudFrontSigningKey`,
        ALLOWED_ORIGINS: allowedOriginsEnv,
      },
      functionName: `${id}-GetProfilePictures`,
      layers: [psycopgLayer, powertoolsLayer, rsaLayer, corsLayer],
      logRetention: logs.RetentionDays.INFINITE,
    }
  );

  // Override the Logical ID of the Lambda Function to get ARN in OpenAPI
  const cfnGetProfilePictures = getProfilePictures.node
    .defaultChild as lambda.CfnFunction;
  cfnGetProfilePictures.overrideLogicalId("GetProfilePictures");

  // Grant access to Secret Manager
  getProfilePictures.addToRolePolicy(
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

  // Add the permission to the Lambda function's policy to allow API Gateway access
  getProfilePictures.addPermission("AllowApiGatewayInvoke", {
    principal: new iam.ServicePrincipal("apigateway.amazonaws.com"),
    action: "lambda:InvokeFunction",
    sourceArn: `arn:aws:execute-api:${stack.region}:${stack.account}:${api.restApiId}/*/*/instructor*`,
  });

  /**
   *
   * Create Lambda function that will return profile pictures of all patients within a simulation group for students
   */
  const getProfilePicturesStudent = new lambda.Function(
    stack,
    `${id}-GetProfilePicturesStudent`,
    {
      runtime: lambda.Runtime.PYTHON_3_12,
      code: lambda.Code.fromAsset("lambda/getProfilePictures"),
      handler: "getProfilePictures.lambda_handler",
      timeout: Duration.seconds(60),
      memorySize: 128,
      vpc: vpcStack.vpc,
      securityGroups: [apiLambdaSg],
      environment: {
        SM_DB_CREDENTIALS: db.secretPathUser.secretName,
        RDS_PROXY_ENDPOINT: db.rdsProxyEndpoint,
        BUCKET: dataIngestionBucket.bucketName,
        REGION: stack.region,
        CLOUDFRONT_DOMAIN: docsDistribution.domainName,
        CLOUDFRONT_KEY_PAIR_ID: cfPublicKey.publicKeyId,
        SM_CLOUDFRONT_PRIVATE_KEY: `${stackPrefix}/CloudFrontSigningKey`,
        ALLOWED_ORIGINS: allowedOriginsEnv,
      },
      functionName: `${id}-GetProfilePicturesStudent`,
      layers: [psycopgLayer, powertoolsLayer, rsaLayer, corsLayer],
      logRetention: logs.RetentionDays.INFINITE,
    }
  );

  // Override the Logical ID of the Lambda Function to get ARN in OpenAPI
  const cfnGetProfilePicturesStudent = getProfilePicturesStudent.node
    .defaultChild as lambda.CfnFunction;
  cfnGetProfilePicturesStudent.overrideLogicalId("GetProfilePicturesStudent");

  // Grant access to Secret Manager
  getProfilePicturesStudent.addToRolePolicy(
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

  // Add the permission to the Lambda function's policy to allow API Gateway access
  getProfilePicturesStudent.addPermission("AllowApiGatewayInvoke", {
    principal: new iam.ServicePrincipal("apigateway.amazonaws.com"),
    action: "lambda:InvokeFunction",
    sourceArn: `arn:aws:execute-api:${stack.region}:${stack.account}:${api.restApiId}/*/*/student*`,
  });

  /**
   *
   * Create Lambda function to delete certain file
   */
  const deleteFile = new lambda.Function(stack, `${id}-DeleteFileFunction`, {
    runtime: lambda.Runtime.PYTHON_3_12,
    code: lambda.Code.fromAsset("lambda/deleteFile"),
    handler: "deleteFile.lambda_handler",
    timeout: Duration.seconds(60),
    memorySize: 128,
    vpc: vpcStack.vpc,
    securityGroups: [apiLambdaSg],
    environment: {
      SM_DB_CREDENTIALS: db.secretPathUser.secretName, // Database User Credentials
      RDS_PROXY_ENDPOINT: db.rdsProxyEndpoint, // RDS Proxy Endpoint
      BUCKET: dataIngestionBucket.bucketName,
      REGION: stack.region,
      ALLOWED_ORIGINS: allowedOriginsEnv,
    },
    functionName: `${id}-DeleteFileFunction`,
    layers: [psycopgLayer, powertoolsLayer, corsLayer],
    logRetention: logs.RetentionDays.INFINITE,
  });

  // Override the Logical ID of the Lambda Function to get ARN in OpenAPI
  const cfndeleteFile = deleteFile.node.defaultChild as lambda.CfnFunction;
  cfndeleteFile.overrideLogicalId("DeleteFileFunc");

  // Grant the Lambda function the necessary permissions
  dataIngestionBucket.grantDelete(deleteFile);

  // Grant access to Secret Manager
  deleteFile.addToRolePolicy(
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

  // Add the permission to the Lambda function's policy to allow API Gateway access
  deleteFile.addPermission("AllowApiGatewayInvoke", {
    principal: new iam.ServicePrincipal("apigateway.amazonaws.com"),
    action: "lambda:InvokeFunction",
    sourceArn: `arn:aws:execute-api:${stack.region}:${stack.account}:${api.restApiId}/*/*/instructor*`,
  });

  /**
   *
   * Create Lambda function to delete an entire patient directory
   */
  const deletePatientFunction = new lambda.Function(
    stack,
    `${id}-DeletePatientFunction`,
    {
      runtime: lambda.Runtime.PYTHON_3_12,
      code: lambda.Code.fromAsset("lambda/deletePatient"),
      handler: "deletePatient.lambda_handler",
      timeout: Duration.seconds(60),
      memorySize: 128,
      vpc: vpcStack.vpc,
      securityGroups: [apiLambdaSg],
      environment: {
        BUCKET: dataIngestionBucket.bucketName,
        REGION: stack.region,
        SM_DB_CREDENTIALS: db.secretPathUser.secretName,
        RDS_PROXY_ENDPOINT: db.rdsProxyEndpoint,
        ALLOWED_ORIGINS: allowedOriginsEnv,
      },
      functionName: `${id}-DeletePatientFunction`,
      layers: [psycopgLayer, powertoolsLayer, corsLayer],
      logRetention: logs.RetentionDays.INFINITE,
    }
  );

  // Override the Logical ID of the Lambda Function to get ARN in OpenAPI
  const cfnDeletePatientFunction = deletePatientFunction.node
    .defaultChild as lambda.CfnFunction;
  cfnDeletePatientFunction.overrideLogicalId("DeletePatientFunc");

  // Grant the Lambda function the necessary permissions
  dataIngestionBucket.grantRead(deletePatientFunction);
  dataIngestionBucket.grantDelete(deletePatientFunction);

  // Grant access to Secrets Manager for DB credentials
  deletePatientFunction.addToRolePolicy(
    new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ["secretsmanager:GetSecretValue"],
      resources: [db.secretPathUser.secretArn],
    })
  );

  // Grant admin function S3 access for cleaning up group files on delete
  lambdaAdminFunction.addEnvironment(
    "DATA_INGESTION_BUCKET",
    dataIngestionBucket.bucketName
  );
  dataIngestionBucket.grantRead(lambdaAdminFunction);
  dataIngestionBucket.grantDelete(lambdaAdminFunction);
  embeddingStorageBucket.grantRead(lambdaAdminFunction);
  embeddingStorageBucket.grantDelete(lambdaAdminFunction);

  // Add the permission to the Lambda function's policy to allow API Gateway access
  deletePatientFunction.addPermission("AllowApiGatewayInvoke", {
    principal: new iam.ServicePrincipal("apigateway.amazonaws.com"),
    action: "lambda:InvokeFunction",
    sourceArn: `arn:aws:execute-api:${stack.region}:${stack.account}:${api.restApiId}/*/*/instructor*`,
  });

  /**
   *
   * Create a Lambda function that deletes the last message in a conversation
   */
  const deleteLastMessage = new lambda.Function(
    stack,
    `${id}-DeleteLastMessage`,
    {
      runtime: lambda.Runtime.PYTHON_3_12,
      code: lambda.Code.fromAsset("lambda/deleteLastMessage"),
      handler: "deleteLastMessage.lambda_handler",
      timeout: Duration.seconds(300),
      memorySize: 128,
      vpc: vpcStack.vpc,
      securityGroups: [apiLambdaSg],
      environment: {
        SM_DB_CREDENTIALS: db.secretPathUser.secretName,
        RDS_PROXY_ENDPOINT: db.rdsProxyEndpoint,
        TABLE_NAME_PARAM: tableNameParameter.parameterName,
        REGION: stack.region,
        ALLOWED_ORIGINS: allowedOriginsEnv,
      },
      functionName: `${id}-DeleteLastMessage`,
      layers: [psycopgLayer, powertoolsLayer, corsLayer],
      logRetention: logs.RetentionDays.INFINITE,
    }
  );

  // Override the Logical ID of the Lambda Function to get ARN in OpenAPI
  const cfnDeleteLastMessage = deleteLastMessage.node
    .defaultChild as lambda.CfnFunction;
  cfnDeleteLastMessage.overrideLogicalId("DeleteLastMessage");

  // Grant access to Secret Manager
  deleteLastMessage.addToRolePolicy(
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

  // Grant the Lambda function necessary permissions to access DynamoDB
  deleteLastMessage.addToRolePolicy(
    new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ["dynamodb:GetItem", "dynamodb:UpdateItem"],
      resources: [conversationTable.tableArn],
    })
  );

  // Add the permission to the Lambda function's policy to allow API Gateway access
  deleteLastMessage.addPermission("AllowApiGatewayInvoke", {
    principal: new iam.ServicePrincipal("apigateway.amazonaws.com"),
    action: "lambda:InvokeFunction",
    sourceArn: `arn:aws:execute-api:${stack.region}:${stack.account}:${api.restApiId}/*/*/student*`,
  });

  // Grant access to SSM Parameter Store for specific parameters
  deleteLastMessage.addToRolePolicy(
    new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ["ssm:GetParameter"],
      resources: [tableNameParameter.parameterArn],
    })
  );
}
