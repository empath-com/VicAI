import * as cdk from "aws-cdk-lib";
import * as ses from "aws-cdk-lib/aws-ses";
import * as sns from "aws-cdk-lib/aws-sns";
import * as subscriptions from "aws-cdk-lib/aws-sns-subscriptions";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";

export interface SesEmailEventsResult {
  configurationSet: ses.ConfigurationSet;
  eventsTopic: sns.Topic;
  eventLogGroup: logs.LogGroup;
}

// Delivery-related events only. Open/click tracking is deliberately excluded:
// it rewrites links and adds a tracking pixel to verification emails, which
// hurts deliverability with institutional spam filters.
const DELIVERY_EVENTS = [
  ses.EmailSendingEvent.SEND,
  ses.EmailSendingEvent.DELIVERY,
  ses.EmailSendingEvent.BOUNCE,
  ses.EmailSendingEvent.COMPLAINT,
  ses.EmailSendingEvent.REJECT,
  ses.EmailSendingEvent.DELIVERY_DELAY,
  ses.EmailSendingEvent.RENDERING_FAILURE,
];

// Flattens each SES event notification into one JSON log line so individual
// recipients can be traced with CloudWatch Logs Insights.
const EVENT_LOGGER_CODE = `
const DETAIL_KEYS = {
  Send: "send", Delivery: "delivery", Bounce: "bounce", Complaint: "complaint",
  Reject: "reject", DeliveryDelay: "deliveryDelay", RenderingFailure: "renderingFailure",
};
exports.handler = async (event) => {
  for (const record of event.Records || []) {
    let msg;
    try {
      msg = JSON.parse(record.Sns.Message);
    } catch (err) {
      console.error(JSON.stringify({ level: "error", event: "ses_event_parse_failed", error: String(err) }));
      continue;
    }
    const eventType = msg.eventType || msg.notificationType;
    const mail = msg.mail || {};
    console.log(JSON.stringify({
      level: eventType === "Bounce" || eventType === "Reject" || eventType === "RenderingFailure" ? "warn" : "info",
      event: "ses_email_event",
      eventType,
      messageId: mail.messageId,
      sentAt: mail.timestamp,
      source: mail.source,
      destination: mail.destination,
      recipientDomains: [...new Set((mail.destination || []).map((d) => d.split("@").pop().toLowerCase()))],
      detail: msg[DETAIL_KEYS[eventType]] || null,
    }));
  }
};
`;

/**
 * SES configuration set used by Cognito's DEVELOPER-mode email sender, with
 * event publishing to CloudWatch metrics (aggregate) and SNS → CloudWatch Logs
 * (per-recipient detail, including the receiving server's SMTP response).
 */
export function createSesEmailEvents(
  scope: cdk.Stack,
  id: string
): SesEmailEventsResult {
  const configurationSet = new ses.ConfigurationSet(
    scope,
    `${id}-CognitoEmailConfigSet`,
    {
      configurationSetName: `${id}-cognito-email`,
      reputationMetrics: true,
      sendingEnabled: true,
    }
  );

  // Aggregate counts per event type in the AWS/SES CloudWatch namespace,
  // split by the configuration set (auto-applied ses: message tag).
  configurationSet.addEventDestination("CloudWatchMetrics", {
    destination: ses.EventDestination.cloudWatchDimensions([
      {
        name: "ses:configuration-set",
        source: ses.CloudWatchDimensionSource.MESSAGE_TAG,
        defaultValue: "none",
      },
    ]),
    events: DELIVERY_EVENTS,
  });

  const eventsTopic = new sns.Topic(scope, `${id}-SesEmailEventsTopic`, {
    displayName: "Cognito SES email delivery events",
  });

  configurationSet.addEventDestination("SnsEvents", {
    destination: ses.EventDestination.snsTopic(eventsTopic),
    events: DELIVERY_EVENTS,
  });

  // Logs contain recipient addresses — keep retention bounded.
  const eventLogGroup = new logs.LogGroup(scope, `${id}-SesEmailEventsLogs`, {
    retention: logs.RetentionDays.THREE_MONTHS,
    removalPolicy: cdk.RemovalPolicy.DESTROY,
  });

  const eventLogger = new lambda.Function(scope, `${id}-SesEmailEventLogger`, {
    runtime: lambda.Runtime.NODEJS_20_X,
    handler: "index.handler",
    code: lambda.Code.fromInline(EVENT_LOGGER_CODE),
    timeout: cdk.Duration.seconds(10),
    memorySize: 128,
    logGroup: eventLogGroup,
    description: "Writes SES email delivery events for Cognito mail to CloudWatch Logs",
  });

  eventsTopic.addSubscription(new subscriptions.LambdaSubscription(eventLogger));

  new cdk.CfnOutput(scope, "SesEmailEventsTopicArn", {
    value: eventsTopic.topicArn,
    description: "SNS topic receiving SES delivery events for Cognito emails",
  });
  new cdk.CfnOutput(scope, "SesEmailEventsLogGroup", {
    value: eventLogGroup.logGroupName,
    description: "CloudWatch log group with per-recipient SES delivery events",
  });

  return { configurationSet, eventsTopic, eventLogGroup };
}
