import * as cdk from "aws-cdk-lib";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as iam from "aws-cdk-lib/aws-iam";
import * as logs from "aws-cdk-lib/aws-logs";
import * as cr from "aws-cdk-lib/custom-resources";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";

export function getConversationTableName(id: string): string {
  return `${id}-DynamoDB-Conversation-Table`;
}

interface ConversationTableProps {
  id: string;
  dynamoTableName: string;
}

export function createConversationTable(stack: cdk.Stack, props: ConversationTableProps) {
  const {
    id,
    dynamoTableName,
  } = props;

  // The conversation table is referenced by name rather than owned by CDK. It was created
  // manually in the AWS console before this CDK app existed and already holds live chat history.
  // Handing ownership to CDK would require destroying it (losing data) or `cdk import`, which
  // we attempted but could not get working reliably.
  //
  // We can't use `new dynamodb.Table(...)` — CloudFormation would fail with "Table already exists".
  // We can't use only `Table.fromTableName` — on a fresh deploy the table wouldn't exist yet and
  // every Lambda would crash at runtime with ResourceNotFoundException, with no deploy-time warning.
  //
  // This custom resource solves both: it attempts CreateTable and swallows ResourceInUseException,
  // so existing deploys are a no-op and fresh deploys get the table created automatically before
  // any Lambda needs it. CDK never owns the lifecycle — cdk destroy will not delete it or its data.
  const ensureTableFunction = new lambda.Function(stack, `${id}-EnsureConversationTable`, {
    runtime: lambda.Runtime.PYTHON_3_12,
    code: lambda.Code.fromAsset("lambda/ensureConversationTable"),
    handler: "index.handler",
    timeout: cdk.Duration.seconds(300),
    functionName: `${id}-EnsureConversationTable`,
    memorySize: 128,
    logRetention: logs.RetentionDays.INFINITE,
    environment: {
      TABLE_NAME: dynamoTableName,
    },
  });

  ensureTableFunction.addToRolePolicy(
    new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: [
        "dynamodb:CreateTable",
        "dynamodb:DescribeTable",
        "dynamodb:UpdateTimeToLive",
      ],
      resources: [
        `arn:aws:dynamodb:${stack.region}:${stack.account}:table/${dynamoTableName}`,
      ],
    })
  );

  const ensureTableProvider = new cr.Provider(stack, `${id}-EnsureConversationTableProvider`, {
    onEventHandler: ensureTableFunction,
  });

  new cdk.CustomResource(stack, `${id}-EnsureConversationTableResource`, {
    serviceToken: ensureTableProvider.serviceToken,
  });

  // Shared table — not owned by this stack (used across multiple stack prefixes)
  const conversationTable = dynamodb.Table.fromTableName(
    stack,
    "ConversationTable",
    dynamoTableName
  );

  return conversationTable;
}
