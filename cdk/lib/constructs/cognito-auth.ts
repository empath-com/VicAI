import * as cdk from "aws-cdk-lib";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as iam from "aws-cdk-lib/aws-iam";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import { Duration } from "aws-cdk-lib";
import * as cognito from "aws-cdk-lib/aws-cognito";
import { VpcStack } from "../vpc-stack";
import { DatabaseStack } from "../database-stack";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import * as logs from "aws-cdk-lib/aws-logs";
import * as ses from "aws-cdk-lib/aws-ses";
import * as route53 from "aws-cdk-lib/aws-route53";

interface CognitoAuthProps {
  id: string;
  sesVerifiedDomain?: string;
}

export function createCognitoAuth(stack: cdk.Stack, props: CognitoAuthProps) {
  const { id, sesVerifiedDomain } = props;

  // Create Cognito user pool

  /**
   * SES Email Identity for Cognito emails (verification codes, password resets).
   * When SesVerifiedDomain is provided, CDK looks up the Route 53 hosted zone
   * and creates an SES EmailIdentity with automatic DKIM/MAIL FROM DNS records.
   *
   * Skip identity creation with SesSkipIdentityCreation=true when the identity
   * already exists (e.g., created by another stack in the same account).
   *
   * Without SesVerifiedDomain, Cognito uses its built-in email (50/day sandbox limit).
   */
  const skipIdentityCreation = stack.node.tryGetContext("SesSkipIdentityCreation") === "true";

  if (sesVerifiedDomain && !skipIdentityCreation) {
    const hostedZone = route53.HostedZone.fromLookup(
      stack,
      `${id}-HostedZone`,
      { domainName: sesVerifiedDomain }
    );

    new ses.EmailIdentity(stack, `${id}-SesIdentity`, {
      identity: ses.Identity.publicHostedZone(hostedZone),
    });
  }

  const emailConfig = sesVerifiedDomain
    ? cognito.UserPoolEmail.withSES({
        fromEmail: `noreply@${sesVerifiedDomain}`,
        fromName: "PIPT",
        sesVerifiedDomain: sesVerifiedDomain,
      })
    : cognito.UserPoolEmail.withCognito();

  // NOTE: emailConfig is applied to the UserPool ONLY after the SES identity is verified.
  // On first deploy with a new domain, deploy once WITHOUT the email property on the UserPool
  // to let SES verify the domain, then deploy again to wire Cognito to SES.
  // Set this to true after the SES identity shows "Verified" in the console.
  const sesIdentityVerified = stack.node.tryGetContext("SesIdentityVerified") === "true";

  /**
   *
   * Create Cognito User Pool
   * Using verification code
   * Inspiration from http://buraktas.com/create-cognito-user-pool-aws-cdk/
   */
  const userPoolName = `${id}-UserPool`;
  const userPool = new cognito.UserPool(stack, `${id}-pool`, {
    userPoolName: userPoolName,
    signInAliases: {
      email: true,
    },
    selfSignUpEnabled: true,
    autoVerify: {
      email: true,
    },
    userVerification: {
      emailSubject: "Confirm your email for PIPT",
      emailBody: `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Verify your email</title>
  <link href="https://fonts.googleapis.com/css2?family=Outfit:wght@400;500;600;700&display=swap" rel="stylesheet" />
  <style>
    body { margin:0; padding:0; background:#f3faf6; font-family:'Outfit',Arial,'Helvetica Neue',Helvetica,sans-serif; -webkit-font-smoothing:antialiased; color:#203128; }
    a { color:#0d6b47; text-decoration:none; }
    .full { width:100%; }
    .container { max-width:600px; margin:0 auto; }
    .shadow { box-shadow:0 4px 16px rgba(0,0,0,0.06); }
    .rounded { border-radius:18px; }
    .p { padding:40px 44px 36px; }
    h1 { margin:0 0 16px; font-size:26px; line-height:1.25; font-weight:600; letter-spacing:0.3px; color:#0d6b47; }
    p { margin:0 0 18px; font-size:15px; line-height:1.55; }
    .header-bar { background:linear-gradient(135deg,#0d6b47,#15915d); padding:24px 44px 70px; text-align:left; border-radius:24px 24px 0 0; position:relative; overflow:hidden; }
    .brand { font-size:18px; font-weight:600; color:#ffffff; letter-spacing:0.5px; }
    .panel { background:#ffffff; position:relative; top:-56px; border:1px solid #dcefe3; }
    .code-wrap { text-align:center; margin:28px 0 10px; }
    .code-label { font-size:12px; font-weight:600; letter-spacing:1px; color:#3d5a4b; text-transform:uppercase; margin-bottom:10px; }
    .code { display:inline-block; background:#0d6b47; color:#ffffff; font-weight:700; font-size:34px; letter-spacing:10px; padding:18px 26px 18px 32px; border-radius:14px; box-shadow:0 4px 10px rgba(13,107,71,0.25); font-family:'Outfit',Arial,sans-serif; }
    .divider { height:1px; background:linear-gradient(to right,rgba(13,107,71,0.15),rgba(13,107,71,0.05),rgba(13,107,71,0.15)); margin:34px 0 26px; border:none; }
    ul { margin:0 0 18px 20px; padding:0; }
    li { margin:0 0 8px; }
    .muted { font-size:12px; line-height:1.45; color:#5c6b61; margin-top:6px; }
    .footer { text-align:center; font-size:11px; line-height:1.4; color:#6f7d74; padding:0 24px 40px; }
    .btn-wrap { text-align:center; margin-top:30px; }
    .btn { background:#15915d; background:linear-gradient(135deg,#15915d,#0d6b47); color:#ffffff !important; padding:14px 30px; font-size:15px; font-weight:600; border-radius:40px; display:inline-block; letter-spacing:0.4px; box-shadow:0 4px 12px rgba(21,145,93,0.35); }
    .btn:hover { filter:brightness(1.05); }
    @media (max-width:640px){ .p { padding:34px 28px 30px; } .header-bar { padding:22px 28px 62px; } h1 { font-size:24px; } .code { font-size:30px; letter-spacing:8px; padding:16px 22px 16px 28px; } }
    @media (prefers-color-scheme: dark){ body { background:#0c1410; color:#e6efe9; } .panel { background:#15221b; border-color:#1e3027; } h1 { color:#6ee7b7; } p, .muted, .footer, li { color:#d9e7dd; } .code { background:#16a34a; box-shadow:0 4px 12px rgba(0,0,0,0.5); } .header-bar { background:linear-gradient(135deg,#0f5132,#157347); } .btn { background:linear-gradient(135deg,#16a34a,#0f5132); box-shadow:0 4px 12px rgba(0,0,0,0.6); } .divider { background:linear-gradient(to right,rgba(110,231,183,0.25),rgba(110,231,183,0.05),rgba(110,231,183,0.25)); } }
  </style>
</head>
<body>
  <table role="presentation" class="full" cellpadding="0" cellspacing="0" border="0" style="width:100%; background:#f3faf6; padding:32px 14px;">
    <tr>
      <td>
        <div class="container">
          <div class="header-bar">
            <div class="brand">PIPT</div>
          </div>
          <div class="panel rounded shadow">
            <div class="p">
              <h1>Confirm your email</h1>
              <p>Welcome to <strong>PIPT</strong>!</p>
              <p>Use the verification code below to complete your sign up:</p>
              <div class="code-wrap">
                <div class="code-label">Your verification code</div>
                <div class="code">{####}</div>
              </div>
              <hr class="divider" />
              <p style="margin:0 0 12px; font-weight:600; color:#0d6b47;">Don't remember signing up?</p>
              <ul>
                <li>If you didn't request this email you can ignore it safely.</li>
              </ul>
            </div>
            <div class="footer">You are receiving this email because a sign-up was initiated for this address. If this wasn't you, no further action is required.</div>
          </div>
        </div>
      </td>
    </tr>
  </table>
</body>
</html>`,
      emailStyle: cognito.VerificationEmailStyle.CODE,
    },
    email: sesIdentityVerified ? emailConfig : cognito.UserPoolEmail.withCognito(),
    passwordPolicy: {
      minLength: 8,
      requireLowercase: true,
      requireUppercase: true,
      requireDigits: true,
      requireSymbols: false,
    },
    accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
    removalPolicy: cdk.RemovalPolicy.DESTROY,
  });

  // Create app client
  const appClient = userPool.addClient(`${id}-pool`, {
    userPoolClientName: userPoolName,
    authFlows: {
      userPassword: true,
      custom: true,
      userSrp: true,
    },
  });

  // Unauthenticated identities disabled — the app requires sign-in for all functionality.
  const identityPool = new cognito.CfnIdentityPool(
    stack,
    `${id}-identity-pool`,
    {
      allowUnauthenticatedIdentities: false,
      identityPoolName: `${id}-IdentityPool`,
      cognitoIdentityProviders: [
        {
          clientId: appClient.userPoolClientId,
          providerName: userPool.userPoolProviderName,
        },
      ],
    }
  );

  const secretsName = `${id}-Cognito_Secrets`;

  const streamCallbackSecret = new secretsmanager.Secret(stack, `${id}-StreamCallbackSecret`, {
    secretName: `${id}-StreamCallbackSecret`,
    description: "Shared token authenticating text-gen Lambda → socket server /stream-callback POSTs",
    generateSecretString: { excludePunctuation: true, passwordLength: 32 },
    removalPolicy: cdk.RemovalPolicy.DESTROY,
  });

  const secret = new secretsmanager.Secret(stack, secretsName, {
    secretName: secretsName,
    description: "Cognito Secrets for authentication",
    secretObjectValue: {
      VITE_COGNITO_USER_POOL_ID: cdk.SecretValue.unsafePlainText(
        userPool.userPoolId
      ),
      VITE_COGNITO_USER_POOL_CLIENT_ID: cdk.SecretValue.unsafePlainText(
        appClient.userPoolClientId
      ),
      VITE_AWS_REGION: cdk.SecretValue.unsafePlainText(stack.region),
      VITE_IDENTITY_POOL_ID: cdk.SecretValue.unsafePlainText(
        identityPool.ref
      ),
    },
    removalPolicy: cdk.RemovalPolicy.DESTROY,
  });

  return { userPool, appClient, identityPool, streamCallbackSecret, secret };
}

interface CognitoRolesProps {
  id: string;
  db: DatabaseStack;
  dynamoTableName: string;
  userPool: cognito.UserPool;
  identityPool: cognito.CfnIdentityPool;
}

export function createCognitoRoles(stack: cdk.Stack, props: CognitoRolesProps) {
  const { id, db, dynamoTableName, userPool, identityPool } = props;

  // Create roles and policies
  const createPolicyStatement = (actions: string[], resources: string[]) => {
    return new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: actions,
      resources: resources,
    });
  };

  // Default authenticated role for Identity Pool (used by Nova Sonic voice feature)
  // Carries the permissions previously on studentRole: DynamoDB, Bedrock, Secrets Manager
  const authenticatedRole = new iam.Role(stack, `${id}-AuthenticatedRole`, {
    assumedBy: new iam.FederatedPrincipal(
      "cognito-identity.amazonaws.com",
      {
        StringEquals: {
          "cognito-identity.amazonaws.com:aud": identityPool.ref,
        },
        "ForAnyValue:StringLike": {
          "cognito-identity.amazonaws.com:amr": "authenticated",
        },
      },
      "sts:AssumeRoleWithWebIdentity"
    ),
  });

  authenticatedRole.attachInlinePolicy(
    new iam.Policy(stack, `${id}-AuthenticatedPolicy`, {
      statements: [
        // DynamoDB permissions for Nova Sonic
        createPolicyStatement(
          [
            "dynamodb:GetItem",
            "dynamodb:Query",
            "dynamodb:Scan",
            "dynamodb:PutItem",
            "dynamodb:UpdateItem",
          ],
          [
            `arn:aws:dynamodb:${stack.region}:${stack.account}:table/${dynamoTableName}`,
          ]
        ),
        // Bedrock permissions for Nova Sonic
        createPolicyStatement(
          [
            "bedrock:InvokeModel",
            "bedrock:InvokeModelWithBidirectionalStream",
            "bedrock:Converse",
            "bedrock:ConverseStream",
            "bedrock:InvokeModelWithResponseStream",
          ],
          ["*"]
        ),
        // Secrets Manager permissions for Nova Sonic
        createPolicyStatement(
          ["secretsmanager:GetSecretValue"],
          [db.secretPathUser.secretArn]
        ),
      ],
    })
  );

  // Create unauthenticated role with no permissions
  const unauthenticatedRole = new iam.Role(
    stack,
    `${id}-UnauthenticatedRole`,
    {
      assumedBy: new iam.FederatedPrincipal(
        "cognito-identity.amazonaws.com",
        {
          StringEquals: {
            "cognito-identity.amazonaws.com:aud": identityPool.ref,
          },
          "ForAnyValue:StringLike": {
            "cognito-identity.amazonaws.com:amr": "unauthenticated",
          },
        },
        "sts:AssumeRoleWithWebIdentity"
      ),
    }
  );

  // REVIEW: A single lambdaRole is shared across student, instructor, admin, and file-operation
  // Lambda functions. This means every function has the union of all permissions. Create separate
  // roles per function group (studentRole, instructorRole, adminRole, fileOpsRole) to follow
  // least privilege. The EC2 network interface permissions (required for VPC Lambdas) can be
  // shared via a managed policy.
  const lambdaRole = new iam.Role(
    stack,
    `${id}-postgresLambdaRole-${stack.region}`,
    {
      roleName: `${id}-postgresLambdaRole-${stack.region}`,
      assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
    }
  );

  // REVIEW: Secrets Manager access is granted on `*` (all secrets in the account).
  // Scope this to the specific secret ARNs that each Lambda actually needs:
  //   resources: [db.secretPathUser.secretArn]
  // This applies to lambdaRole, coglambdaRole, and every per-function grant below.
  lambdaRole.addToPolicy(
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

  // Grant access to EC2
  lambdaRole.addToPolicy(
    new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: [
        "ec2:CreateNetworkInterface",
        "ec2:DescribeNetworkInterfaces",
        "ec2:DeleteNetworkInterface",
        "ec2:AssignPrivateIpAddresses",
        "ec2:UnassignPrivateIpAddresses",
      ],
      resources: ["*"], // must be *
    })
  );

  // Grant access to log
  lambdaRole.addToPolicy(
    new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: [
        //Logs
        "logs:CreateLogGroup",
        "logs:CreateLogStream",
        "logs:PutLogEvents",
      ],
      resources: ["arn:aws:logs:*:*:*"],
    })
  );

  // Grant access to RDS proxy
  lambdaRole.addToPolicy(
    new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ["rds-db:connect"],
      resources: [
        `arn:aws:rds-db:${stack.region}:${stack.account}:dbuser:*/applicationUsername`,
      ],
    })
  );

  // Grant access to Cognito AdminGetUser (used by admin function to validate users before elevation)
  lambdaRole.addToPolicy(
    new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ["cognito-idp:AdminGetUser"],
      resources: [userPool.userPoolArn],
    })
  );

  // Attach roles to the identity pool
  new cognito.CfnIdentityPoolRoleAttachment(stack, `${id}-IdentityPoolRoles`, {
    identityPoolId: identityPool.ref,
    roles: {
      authenticated: authenticatedRole.roleArn,
      unauthenticated: unauthenticatedRole.roleArn,
    },
  });

  return lambdaRole;
}

interface CognitoTriggersProps {
  id: string;
  stackPrefix: string;
  db: DatabaseStack;
  vpcStack: VpcStack;
  apiLambdaSg: ec2.ISecurityGroup;
  userPool: cognito.UserPool;
  postgres: lambda.LayerVersion;
}

export function createCognitoTriggers(stack: cdk.Stack, props: CognitoTriggersProps) {
  const {
    id,
    stackPrefix,
    db,
    vpcStack,
    apiLambdaSg,
    userPool,
    postgres,
  } = props;

  const coglambdaRole = new iam.Role(
    stack,
    `${id}-cognitoLambdaRole-${stack.region}`,
    {
      roleName: `${id}-cognitoLambdaRole-${stack.region}`,
      assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
    }
  );

  // Grant access to Secret Manager
  coglambdaRole.addToPolicy(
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

  // Grant access to EC2
  coglambdaRole.addToPolicy(
    new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: [
        "ec2:CreateNetworkInterface",
        "ec2:DescribeNetworkInterfaces",
        "ec2:DeleteNetworkInterface",
        "ec2:AssignPrivateIpAddresses",
        "ec2:UnassignPrivateIpAddresses",
      ],
      resources: ["*"], // must be *
    })
  );

  // Grant access to log
  coglambdaRole.addToPolicy(
    new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: [
        //Logs
        "logs:CreateLogGroup",
        "logs:CreateLogStream",
        "logs:PutLogEvents",
      ],
      resources: ["arn:aws:logs:*:*:*"],
    })
  );

  // Grant access to RDS proxy
  coglambdaRole.addToPolicy(
    new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ["rds-db:connect"],
      resources: [
        `arn:aws:rds-db:${stack.region}:${stack.account}:dbuser:*/applicationUsername`,
      ],
    })
  );

  // Grant permission to add users to an IAM group
  coglambdaRole.addToPolicy(
    new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ["iam:AddUserToGroup"],
      resources: [
        `arn:aws:iam::${stack.account}:user/*`,
        `arn:aws:iam::${stack.account}:group/*`,
      ],
    })
  );

  coglambdaRole.addToPolicy(
    new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: [
        // Secrets Manager
        "secretsmanager:GetSecretValue",
        "secretsmanager:PutSecretValue",
      ],
      resources: [
        `arn:aws:secretsmanager:${stack.region}:${stack.account}:secret:*`,
      ],
    })
  );

  coglambdaRole.addToPolicy(
    new iam.PolicyStatement({
      actions: ["ssm:GetParameter"],
      resources: [`arn:aws:ssm:${stack.region}:${stack.account}:parameter/*`],
    })
  );

  // Grant access to RDS proxy
  coglambdaRole.addToPolicy(
    new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ["rds-db:connect"],
      resources: [
        `arn:aws:rds-db:${stack.region}:${stack.account}:dbuser:*/applicationUsername`,
      ],
    })
  );

  const AutoSignupLambda = new lambda.Function(
    stack,
    `${id}-addStudentOnSignUp`,
    {
      runtime: lambda.Runtime.NODEJS_22_X,
      code: lambda.Code.fromAsset("lambda/lib"),
      handler: "addStudentOnSignUp.handler",
      timeout: Duration.seconds(15),
      environment: {
        SM_DB_CREDENTIALS: db.secretPathTableCreator.secretName,
        RDS_PROXY_ENDPOINT: db.rdsProxyEndpoint,
      },
      vpc: vpcStack.vpc,
      securityGroups: [apiLambdaSg],
      functionName: `${id}-addStudentOnSignUp`,
      memorySize: 128,
      layers: [postgres],
      role: coglambdaRole,
      logRetention: logs.RetentionDays.INFINITE,
    }
  );

  //cognito auto assign authenticated users to the student group

  userPool.addTrigger(
    cognito.UserPoolOperation.POST_CONFIRMATION,
    AutoSignupLambda
  );

  // Create 'admin' Cognito group for bootstrap admin access on fresh deployments.
  // After deploying, run:
  //   aws cognito-idp admin-add-user-to-group --user-pool-id <pool-id> --username <email> --group-name admin
  new cognito.CfnUserPoolGroup(stack, `${id}-AdminGroup`, {
    userPoolId: userPool.userPoolId,
    groupName: "admin",
    description: "Organization administrators — grants admin API access via cognito:groups claim",
  });

  // const authorizer = new apigateway.CognitoUserPoolsAuthorizer(stack, 'apiAuthorizer', {
  //   cognitoUserPools: [userPool],
  // });
  new cdk.CfnOutput(stack, `${id}-UserPoolIdOutput`, {
    value: userPool.userPoolId,
    description: "The ID of the Cognito User Pool",
  });

  const preSignupLambda = new lambda.Function(stack, `preSignupLambda`, {
    runtime: lambda.Runtime.NODEJS_22_X,
    code: lambda.Code.fromAsset("lambda/lib"),
    handler: "preSignup.handler",
    timeout: Duration.seconds(15),
    environment: {
      ALLOWED_EMAIL_DOMAINS: `/${stackPrefix}/AllowedEmailDomains`,
    },
    vpc: vpcStack.vpc,
    functionName: `${id}-preSignupLambda`,
    memorySize: 128,
    role: coglambdaRole,
    logRetention: logs.RetentionDays.INFINITE,
  });
  userPool.addTrigger(
    cognito.UserPoolOperation.PRE_SIGN_UP,
    preSignupLambda
  );
}
