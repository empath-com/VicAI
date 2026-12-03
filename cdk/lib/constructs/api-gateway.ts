import * as cdk from "aws-cdk-lib";
import * as apigateway from "aws-cdk-lib/aws-apigateway";
import * as wafv2 from "aws-cdk-lib/aws-wafv2";
import { Fn } from "aws-cdk-lib";
import { Asset } from "aws-cdk-lib/aws-s3-assets";
import * as appsync from "aws-cdk-lib/aws-appsync";

interface ApiGatewayProps {
  id: string;
}

export function createApiGateway(stack: cdk.Stack, props: ApiGatewayProps) {
  const {
    id,
  } = props;

  /**
   *
   * Load OpenAPI file into API Gateway using REST API
   */

  // Read OpenAPI file and load file to S3
  const asset = new Asset(stack, "SampleAsset", {
    path: "OpenAPI_Swagger_Definition.yaml",
  });

  const data = Fn.transform("AWS::Include", { Location: asset.s3ObjectUrl });

  // Create the API Gateway REST API
  const api = new apigateway.SpecRestApi(stack, `${id}-APIGateway`, {
    apiDefinition: apigateway.AssetApiDefinition.fromInline(data),
    endpointTypes: [apigateway.EndpointType.REGIONAL],
    restApiName: `${id}-API`,
    deploy: true,
    cloudWatchRole: true,
    deployOptions: {
      metricsEnabled: true,
      loggingLevel: apigateway.MethodLoggingLevel.ERROR,
      dataTraceEnabled: false,
      stageName: "prod",
      methodOptions: {
        "/*/*": {
          throttlingRateLimit: 100,
          throttlingBurstLimit: 200,
        },
      },
    },
  });

  const stageArn = api.deploymentStage.stageArn;
  const baseUrl = api.urlForPath();

  return { api, stageArn, baseUrl };
}

interface RegionalWafProps {
  id: string;
  api: apigateway.SpecRestApi;
  appSyncApi: appsync.GraphqlApi;
}

export function createRegionalWaf(stack: cdk.Stack, props: RegionalWafProps) {
  const {
    id,
    api,
    appSyncApi,
  } = props;

  // Waf Firewall
  const waf = new wafv2.CfnWebACL(stack, `${id}-waf`, {
    description: "API WAF",
    scope: "REGIONAL",
    defaultAction: { allow: {} },
    visibilityConfig: {
      sampledRequestsEnabled: true,
      cloudWatchMetricsEnabled: true,
      metricName: "virtualcareint-firewall",
    },
    rules: [
      {
        name: "AWS-AWSManagedRulesCommonRuleSet",
        priority: 1,
        statement: {
          managedRuleGroupStatement: {
            vendorName: "AWS",
            name: "AWSManagedRulesCommonRuleSet",
            // SizeRestrictions_BODY: large document/prompt payloads exceed the default size limit.
            // GenericLFI_BODY: clinical free-text (e.g. question bank entries asking for PHN, dosages,
            // path-like tokens) false-positives as local file inclusion. Backend uses parameterized
            // queries, so body inspection here adds little protection.
            // CrossSiteScripting_BODY: physical-assessment materials (persona_media) legitimately
            // contain <iframe> embed codes submitted by instructors, which this rule flags as XSS.
            // The stored HTML is sanitized on render with DOMPurify (iframe-only allowlist) and React
            // auto-escapes everywhere else, so XSS is controlled at the app layer. Scoping this rule to
            // a single path would require a second CommonRuleSet (700 WCU) that exceeds the 1500 WCU
            // WebACL limit, so it is counted API-wide here.
            // All are set to Count (via ruleActionOverrides) instead of Block — still logged for visibility.
            ruleActionOverrides: [
              { name: "SizeRestrictions_BODY", actionToUse: { count: {} } },
              { name: "GenericLFI_BODY", actionToUse: { count: {} } },
              { name: "CrossSiteScripting_BODY", actionToUse: { count: {} } },
            ],
          },
        },
        overrideAction: { none: {} },
        visibilityConfig: {
          sampledRequestsEnabled: true,
          cloudWatchMetricsEnabled: true,
          metricName: "AWS-AWSManagedRulesCommonRuleSet",
        },
      },
      {
        name: "LimitRequests1000",
        priority: 2,
        action: {
          block: {},
        },
        statement: {
          rateBasedStatement: {
            limit: 1000,
            aggregateKeyType: "IP",
          },
        },
        visibilityConfig: {
          sampledRequestsEnabled: true,
          cloudWatchMetricsEnabled: true,
          metricName: "LimitRequests1000",
        },
      },
      {
        name: "AWS-AWSManagedRulesKnownBadInputsRuleSet",
        priority: 3,
        statement: {
          managedRuleGroupStatement: {
            vendorName: "AWS",
            name: "AWSManagedRulesKnownBadInputsRuleSet",
          },
        },
        overrideAction: { none: {} },
        visibilityConfig: {
          sampledRequestsEnabled: true,
          cloudWatchMetricsEnabled: true,
          metricName: "AWS-AWSManagedRulesKnownBadInputsRuleSet",
        },
      },
      {
        name: "AWS-AWSManagedRulesAmazonIpReputationList",
        priority: 4,
        statement: {
          managedRuleGroupStatement: {
            vendorName: "AWS",
            name: "AWSManagedRulesAmazonIpReputationList",
          },
        },
        overrideAction: { none: {} },
        visibilityConfig: {
          sampledRequestsEnabled: true,
          cloudWatchMetricsEnabled: true,
          metricName: "AWS-AWSManagedRulesAmazonIpReputationList",
        },
      },
      {
        name: "AWS-AWSManagedRulesSQLiRuleSet",
        priority: 5,
        statement: {
          managedRuleGroupStatement: {
            vendorName: "AWS",
            name: "AWSManagedRulesSQLiRuleSet",
          },
        },
        overrideAction: { none: {} },
        visibilityConfig: {
          sampledRequestsEnabled: true,
          cloudWatchMetricsEnabled: true,
          metricName: "AWS-AWSManagedRulesSQLiRuleSet",
        },
      },
    ],
  });
  const wafAssociation = new wafv2.CfnWebACLAssociation(
    stack,
    `${id}-waf-association`,
    {
      resourceArn: `arn:aws:apigateway:${stack.region}::/restapis/${api.restApiId}/stages/${api.deploymentStage.stageName}`,
      webAclArn: waf.attrArn,
    }
  );

  new wafv2.CfnWebACLAssociation(stack, `${id}-appsync-waf-association`, {
    resourceArn: appSyncApi.arn,
    webAclArn: waf.attrArn,
  });
}
