import * as cdk from "aws-cdk-lib";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as iam from "aws-cdk-lib/aws-iam";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import { Duration } from "aws-cdk-lib";
import { VpcStack } from "../vpc-stack";
import { DatabaseStack } from "../database-stack";
import * as logs from "aws-cdk-lib/aws-logs";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import * as events from "aws-cdk-lib/aws-events";
import * as targets from "aws-cdk-lib/aws-events-targets";

interface ServiceAlarmsProps {
  id: string;
  dynamoTableName: string;
}

export function createServiceAlarms(stack: cdk.Stack, props: ServiceAlarmsProps) {
  const {
    id,
    dynamoTableName,
  } = props;

  new cloudwatch.Alarm(stack, `${id}-DynamoThrottleAlarm`, {
    alarmName: `${id}-DynamoDB-ThrottledRequests`,
    alarmDescription: "DynamoDB throttling on the conversation table — may need capacity increase",
    metric: new cloudwatch.Metric({
      namespace: "AWS/DynamoDB",
      metricName: "ThrottledRequests",
      dimensionsMap: { TableName: dynamoTableName },
      statistic: "Sum",
      period: cdk.Duration.minutes(5),
    }),
    threshold: 1,
    evaluationPeriods: 1,
    comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
    treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
  });

  new cloudwatch.Alarm(stack, `${id}-DynamoSystemErrorsAlarm`, {
    alarmName: `${id}-DynamoDB-SystemErrors`,
    alarmDescription: "DynamoDB system errors on the conversation table — indicates AWS-side issue",
    metric: new cloudwatch.Metric({
      namespace: "AWS/DynamoDB",
      metricName: "SystemErrors",
      dimensionsMap: { TableName: dynamoTableName },
      statistic: "Sum",
      period: cdk.Duration.minutes(5),
    }),
    threshold: 1,
    evaluationPeriods: 1,
    comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
    treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
  });

  new cloudwatch.Alarm(stack, `${id}-DynamoUserErrorsAlarm`, {
    alarmName: `${id}-DynamoDB-UserErrors`,
    alarmDescription: "DynamoDB user errors on the conversation table — missing keys or wrong attribute types",
    metric: new cloudwatch.Metric({
      namespace: "AWS/DynamoDB",
      metricName: "UserErrors",
      dimensionsMap: { TableName: dynamoTableName },
      statistic: "Sum",
      period: cdk.Duration.minutes(5),
    }),
    threshold: 1,
    evaluationPeriods: 1,
    comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
    treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
  });

  new cloudwatch.Alarm(stack, `${id}-BedrockInvocationAlarm`, {
    alarmName: `${id}-Bedrock-InvocationSpike`,
    alarmDescription: "Bedrock invocation spike — possible student abuse loop triggering repeated debriefs",
    metric: new cloudwatch.Metric({
      namespace: "AWS/Bedrock",
      metricName: "InvocationCount",
      dimensionsMap: { ModelId: "us.anthropic.claude-sonnet-4-6" },
      statistic: "Sum",
      period: cdk.Duration.minutes(5),
    }),
    threshold: 50,
    evaluationPeriods: 1,
    comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
    treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
  });

  new cloudwatch.Alarm(stack, `${id}-BedrockTokenAlarm`, {
    alarmName: `${id}-Bedrock-InputTokenSpike`,
    alarmDescription: "Bedrock input token spike — cost may be elevated, review usage",
    metric: new cloudwatch.Metric({
      namespace: "AWS/Bedrock",
      metricName: "InputTokenCount",
      dimensionsMap: { ModelId: "us.anthropic.claude-sonnet-4-6" },
      statistic: "Sum",
      period: cdk.Duration.hours(1),
    }),
    threshold: 500000,
    evaluationPeriods: 1,
    comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
    treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
  });
}

interface IngestionMonitoringProps {
  id: string;
  db: DatabaseStack;
  vpcStack: VpcStack;
  apiLambdaSg: ec2.ISecurityGroup;
  dataIngestLambdaDockerFunc: lambda.DockerImageFunction;
  psycopgLayer: lambda.LayerVersion;
  powertoolsLayer: lambda.ILayerVersion;
  lambdaRole: iam.Role;
}

export function createIngestionMonitoring(stack: cdk.Stack, props: IngestionMonitoringProps) {
  const {
    id,
    db,
    vpcStack,
    apiLambdaSg,
    dataIngestLambdaDockerFunc,
    psycopgLayer,
    powertoolsLayer,
    lambdaRole,
  } = props;

  // Create Log Group for dataIngestLambdaDockerFunc
  const logGroup = new logs.LogGroup(stack, `${id}-DataIngestLambdaLogGroup`, {
    logGroupName: `/aws/lambda/${dataIngestLambdaDockerFunc.functionName}`,
    retention: logs.RetentionDays.INFINITE,
    removalPolicy: cdk.RemovalPolicy.DESTROY,
  });

  // Define a CloudWatch Log Metric Filter to detect timeouts
  const timeoutMetricFilter = new logs.MetricFilter(
    stack,
    `${id}-LambdaTimeoutMetricFilter`,
    {
      logGroup: logGroup,
      metricNamespace: "LambdaTimeouts",
      metricName: "DataIngestLambdaTimeouts",
      filterPattern: logs.FilterPattern.literal("Task timed out after"),
      metricValue: "1",
    }
  );

  // Define the CloudWatch Alarm for Lambda timeout
  const timeoutAlarm = new cloudwatch.Alarm(
    stack,
    `${id}-DataIngestLambdaTimeoutAlarm`,
    {
      metric: timeoutMetricFilter.metric({
        statistic: "Sum",
        period: cdk.Duration.seconds(10),
      }),
      alarmDescription: `Alarm when ${dataIngestLambdaDockerFunc.functionName} Lambda function times out`,
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator:
        cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING, // Avoid false positives
    }
  );

  // This rule will help invoke timeout Lambda function when the alarm is triggered
  const timeoutRule = new events.Rule(
    stack,
    `${id}-DataIngestLambdaTimeoutRule`,
    {
      eventPattern: {
        source: ["aws.cloudwatch"],
        detailType: ["CloudWatch Alarm State Change"],
        detail: {
          state: { value: ["ALARM", "OK"] },
        },
      },
    }
  );

  // This Lambda function checks set the ingestion_status of LLM files to "error" if they are still "processing" when dataIngestLambdaDockerFunc times out
  const timeoutHandlerLambda = new lambda.Function(
    stack,
    `${id}-TimeoutHandlerLambda`,
    {
      runtime: lambda.Runtime.PYTHON_3_12,
      code: lambda.Code.fromAsset("lambda/timeoutHandler"),
      handler: "timeoutHandler.lambda_handler",
      timeout: Duration.seconds(60),
      memorySize: 128,
      vpc: vpcStack.vpc,
      securityGroups: [apiLambdaSg],
      environment: {
        SM_DB_CREDENTIALS: db.secretPathUser.secretName,
        RDS_PROXY_ENDPOINT: db.rdsProxyEndpoint,
      },
      functionName: `${id}-TimeoutHandlerLambda`,
      layers: [psycopgLayer, powertoolsLayer],
      role: lambdaRole,
      logRetention: logs.RetentionDays.INFINITE,
    }
  );

  // Override the Logical ID of the Lambda Function to get ARN in OpenAPI
  const cfnTimeoutHandlerLambda = timeoutHandlerLambda.node
    .defaultChild as lambda.CfnFunction;
  cfnTimeoutHandlerLambda.overrideLogicalId("TimeoutHandlerLambda");

  // Ensure EventBridge can invoke the timeout Lambda
  timeoutHandlerLambda.addPermission("AllowEventBridgeInvoke", {
    principal: new iam.ServicePrincipal("events.amazonaws.com"),
    action: "lambda:InvokeFunction",
    sourceArn: timeoutRule.ruleArn,
  });

  // Link the EventBridge rule to trigger timeoutHandlerLambda
  timeoutRule.addTarget(new targets.LambdaFunction(timeoutHandlerLambda));
}
