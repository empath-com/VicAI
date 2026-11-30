import * as cdk from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { createSesEmailEvents } from "../lib/constructs/ses-email-events";

describe("createSesEmailEvents", () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "SesTestStack", {
    env: { account: "123456789012", region: "ca-central-1" },
  });
  createSesEmailEvents(stack, "Test");
  const template = Template.fromStack(stack);

  const deliveryEvents = [
    "send",
    "delivery",
    "bounce",
    "complaint",
    "reject",
    "deliveryDelay",
    "renderingFailure",
  ];

  test("creates a named configuration set", () => {
    template.hasResourceProperties("AWS::SES::ConfigurationSet", {
      Name: "Test-cognito-email",
    });
  });

  test("publishes delivery events to CloudWatch metrics", () => {
    template.hasResourceProperties("AWS::SES::ConfigurationSetEventDestination", {
      EventDestination: Match.objectLike({
        Enabled: true,
        MatchingEventTypes: deliveryEvents,
        CloudWatchDestination: Match.anyValue(),
      }),
    });
  });

  test("publishes delivery events to SNS with a logging subscriber", () => {
    template.hasResourceProperties("AWS::SES::ConfigurationSetEventDestination", {
      EventDestination: Match.objectLike({
        MatchingEventTypes: deliveryEvents,
        SnsDestination: Match.anyValue(),
      }),
    });
    template.hasResourceProperties("AWS::SNS::Subscription", {
      Protocol: "lambda",
    });
    template.hasResourceProperties("AWS::Logs::LogGroup", {
      RetentionInDays: 90,
    });
  });

  test("does not enable open or click tracking", () => {
    const destinations = template.findResources(
      "AWS::SES::ConfigurationSetEventDestination"
    );
    for (const resource of Object.values(destinations)) {
      const types: string[] =
        resource.Properties.EventDestination.MatchingEventTypes;
      expect(types).not.toContain("open");
      expect(types).not.toContain("click");
    }
  });
});
