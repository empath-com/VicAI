import * as cdk from "aws-cdk-lib";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as ssm from "aws-cdk-lib/aws-ssm";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as origins from "aws-cdk-lib/aws-cloudfront-origins";

interface DocsDistributionProps {
  id: string;
  stackPrefix: string;
  dataIngestionBucket: s3.Bucket;
  allowedOrigins: string[];
  cloudFrontWafArn?: string;
}

export function createDocsDistribution(stack: cdk.Stack, props: DocsDistributionProps) {
  const {
    id,
    stackPrefix,
    dataIngestionBucket,
    allowedOrigins,
    cloudFrontWafArn,
  } = props;

  /**
   * CloudFront distribution for secure document delivery.
   * Uses Origin Access Control (OAC) so only CloudFront can read from the bucket.
   * Signed URLs enforce that only authenticated users with valid tokens can access content.
   */

  // Read the public key from SSM (stored during pre-deploy setup)
  const cfPublicKeyPem = ssm.StringParameter.valueForStringParameter(
    stack,
    `/${stackPrefix}/CloudFrontPublicKey`
  );

  // CloudFront public keys are immutable — the encoded key cannot be updated in
  // place. Rotating the signing key pair therefore requires CloudFormation to
  // REPLACE the PublicKey resource. Because a public key that belongs to a key
  // group cannot be deleted, and a key group cannot be emptied, an in-place
  // replacement deadlocks ("key is part of a key group" / "at least one must be
  // associated"). To rotate safely, bump `cfKeyVersion` whenever you regenerate
  // the key pair (SSM public key + Secrets Manager private key). Changing it
  // creates a NEW PublicKey resource with a new name, lets the key group repoint
  // to it, and only then deletes the old key — avoiding the deadlock.
  //
  //   cdk deploy -c cfKeyVersion=2   (or set CF_KEY_VERSION=2)
  const cfKeyVersion =
    stack.node.tryGetContext("cfKeyVersion") ??
    process.env.CF_KEY_VERSION ??
    "1";

  const cfPublicKey = new cloudfront.PublicKey(
    stack,
    `${id}-CfSigningPublicKey-v${cfKeyVersion}`,
    {
      encodedKey: cfPublicKeyPem,
      comment: `RSA public key (v${cfKeyVersion}) for CloudFront signed URL verification`,
    }
  );

  const cfKeyGroup = new cloudfront.KeyGroup(
    stack,
    `${id}-CfSigningKeyGroup`,
    {
      items: [cfPublicKey],
      comment: "Key group for document delivery signed URLs",
    }
  );

  const docsCachePolicy = new cloudfront.CachePolicy(
    stack,
    `${id}-DocsCachePolicy`,
    {
      cachePolicyName: `${id}-DocsCachePolicy`,
      comment: "Cache policy for patient documents and profile pictures",
      defaultTtl: cdk.Duration.minutes(5),
      maxTtl: cdk.Duration.hours(1),
      minTtl: cdk.Duration.seconds(0),
      // Don't include query strings or headers in cache key — signed URLs are unique per request
      queryStringBehavior: cloudfront.CacheQueryStringBehavior.none(),
      headerBehavior: cloudfront.CacheHeaderBehavior.none(),
      cookieBehavior: cloudfront.CacheCookieBehavior.none(),
    }
  );

  // CORS response headers policy — CloudFront injects the correct
  // Access-Control-Allow-Origin at the edge using the same origin list.
  const docsCorsHeadersPolicy = new cloudfront.ResponseHeadersPolicy(
    stack,
    `${id}-DocsCorsHeadersPolicy`,
    {
      responseHeadersPolicyName: `${id}-DocsCorsHeadersPolicy`,
      comment: "CORS headers for document/profile picture delivery",
      corsBehavior: {
        accessControlAllowCredentials: false,
        accessControlAllowHeaders: ["*"],
        accessControlAllowMethods: ["GET", "HEAD"],
        accessControlAllowOrigins: allowedOrigins,
        accessControlMaxAge: cdk.Duration.seconds(3600),
        originOverride: true,
      },
    }
  );

  const docsDistribution = new cloudfront.Distribution(
    stack,
    `${id}-DocsDistribution`,
    {
      comment: "Document delivery CDN",
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(dataIngestionBucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
        cachePolicy: docsCachePolicy,
        trustedKeyGroups: [cfKeyGroup],
        responseHeadersPolicy: docsCorsHeadersPolicy,
      },
      ...(cloudFrontWafArn && { webAclId: cloudFrontWafArn }),
    }
  );

  new cdk.CfnOutput(stack, "CloudFrontDomain", {
    value: docsDistribution.domainName,
    description: "CloudFront distribution domain for document delivery",
  });

  new cdk.CfnOutput(stack, "CloudFrontKeyPairId", {
    value: cfPublicKey.publicKeyId,
    description: "CloudFront public key ID for signed URL generation",
  });

  // CloudWatch alarm: alert if CloudFront requests exceed 10,000 in 1 hour
  new cloudwatch.Alarm(
    stack,
    `${id}-CloudFrontHighRequestsAlarm`,
    {
      alarmName: `${id}-CloudFront-HighRequests`,
      alarmDescription:
        "Triggers when CloudFront document delivery requests exceed 10,000 in 1 hour — possible abuse or replay attack",
      metric: docsDistribution.metricRequests({
        period: cdk.Duration.hours(1),
        statistic: "Sum",
      }),
      threshold: 10000,
      evaluationPeriods: 1,
      comparisonOperator:
        cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    }
  );

  return { docsDistribution, cfPublicKey };
}
