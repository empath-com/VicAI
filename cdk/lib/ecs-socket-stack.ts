import { Stack, StackProps, CfnOutput, Duration, Fn } from "aws-cdk-lib";
import { Construct } from "constructs";
import * as agentcore from "aws-cdk-lib/aws-bedrockagentcore";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as ecs from "aws-cdk-lib/aws-ecs";
import * as elbv2 from "aws-cdk-lib/aws-elasticloadbalancingv2";
import * as elbv2targets from "aws-cdk-lib/aws-elasticloadbalancingv2-targets";
import * as logs from "aws-cdk-lib/aws-logs";
import * as iam from "aws-cdk-lib/aws-iam";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as origins from "aws-cdk-lib/aws-cloudfront-origins";
import * as ecr from "aws-cdk-lib/aws-ecr";
import * as ecrAssets from "aws-cdk-lib/aws-ecr-assets";
import * as ssm from "aws-cdk-lib/aws-ssm";
import { VpcStack } from "./vpc-stack";
import { DatabaseStack } from "./database-stack";
import { TurnServerStack } from "./turn-server-stack";
import { getBooleanContext, getEmpathSocketUrl } from "./context-helpers";
import { getSocketCallbackUrlParameterName } from "./socket-callback-parameter";
import { loadModelCatalogue } from "./model-catalogue";

/** SSM parameter name where the socket URL is published for other stacks to read. */
export const getSocketUrlSsmParam = (stackPrefix: string) => `/${stackPrefix}/socket-url`;

export class EcsSocketStack extends Stack {
  public readonly socketUrl: string;

  constructor(
    scope: Construct,
    id: string,
    vpcStack: VpcStack,
    db: DatabaseStack,
    apiServiceStack: any,
    socketServerRepo: ecr.IRepository | undefined,
    turnServerStack: TurnServerStack,
    voiceAgentEndpoint: string | undefined,
    stackPrefix: string,
    dynamoTableName: string,
    cloudFrontWafArn: string | undefined,
    props?: StackProps
  ) {
    super(scope, id, props);

    const idleMode = getBooleanContext(this.node, "idleMode", false);
    const enableVoiceAgent = getBooleanContext(this.node, "enableVoiceAgent", false);
    if (enableVoiceAgent && (voiceAgentEndpoint !== undefined || this.node.tryGetContext("voiceAgentArn") !== undefined)) {
      throw new Error('enableVoiceAgent cannot be combined with "voiceAgentArn".');
    }
    const resolvedVoiceAgentEndpoint = enableVoiceAgent ? undefined : voiceAgentEndpoint ||
      ssm.StringParameter.valueForStringParameter(this, `/${stackPrefix}/voiceAgentArn`);

    const guardrailVersion = ssm.StringParameter.valueForStringParameter(
      this, apiServiceStack.getGuardrailVersionParameterName(),
    );

    const vpc = vpcStack.vpc;
    const frontSubnets = vpcStack.frontPrivateSubnets;
    const empathSocketUrl = frontSubnets ? getEmpathSocketUrl(this.node) : undefined;
    const socketSubnets: ec2.SubnetSelection = frontSubnets
      ? { subnets: frontSubnets }
      : { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS };
    const useAssets = this.node.tryGetContext("imageSource") === "asset";
    if (enableVoiceAgent && (!useAssets || !frontSubnets)) {
      throw new Error('enableVoiceAgent requires imageSource="asset" and Empath network mode.');
    }
    if (!useAssets && !socketServerRepo) {
      throw new Error('EcsSocketStack requires a socket server ECR repository unless "imageSource" is "asset".');
    }

    // 1) ECS cluster
    const cluster = new ecs.Cluster(this, "SocketCluster", { vpc });

    // 2) Task role
    const taskRole = new iam.Role(this, "SocketTaskRole", {
      assumedBy: new iam.ServicePrincipal("ecs-tasks.amazonaws.com"),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName(
          "service-role/AmazonECSTaskExecutionRolePolicy"
        ),
      ],
      inlinePolicies: {
        BedrockPolicy: new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: [
                "bedrock:InvokeModel",
                "bedrock:InvokeModelWithBidirectionalStream",
                "bedrock:Converse",
                "bedrock:ConverseStream",
                "bedrock:InvokeModelWithResponseStream",
              ],
              resources: ["*"],
            }),
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: ["bedrock:ApplyGuardrail"],
              resources: [apiServiceStack.getGuardrailArn()],
            }),
            // With enableVoiceAgent the grant is scoped to the stack's own runtime below.
            ...(enableVoiceAgent ? [] : [
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: [
                "bedrock-agentcore:InvokeAgentRuntime",
                "bedrock-agentcore:InvokeAgentRuntimeWithWebSocketStream",
              ],
              resources: ["*"],
            }),
            ]),
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: ["sts:AssumeRole", "sts:GetCallerIdentity"],
              resources: ["*"],
            }),
          ],
        }),
      },
    });

    // DynamoDB permissions for ECS task role
    taskRole.addToPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "dynamodb:GetItem",
          "dynamodb:Query",
          "dynamodb:Scan",
          "dynamodb:PutItem",
          "dynamodb:UpdateItem",
        ],
        resources: [
          `arn:aws:dynamodb:${this.region}:${this.account}:table/${dynamoTableName}`,
        ],
      })
    );

    // voice_tts speech: neither action supports resource-level permissions.
    taskRole.addToPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["transcribe:StartStreamTranscription", "polly:SynthesizeSpeech"],
        resources: ["*"],
      })
    );

    // Add VPC endpoint permissions for private subnet access
    taskRole.addToPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "ec2:CreateNetworkInterface",
          "ec2:DescribeNetworkInterfaces",
          "ec2:DeleteNetworkInterface",
        ],
        resources: ["*"],
      })
    );

    taskRole.addToPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["secretsmanager:GetSecretValue"],
        resources: [
          db.secretPathUser.secretArn,
          apiServiceStack.secret.secretArn,
          apiServiceStack.streamCallbackSecret.secretArn,
        ],
      })
    );

    // Grant ECS task role permission to read the TURN shared secret
    turnServerStack.turnSecret.grantRead(taskRole);

    // REVIEW: The task role is also used as the execution role. These should be separate:
    // - Task role: permissions the application code needs at runtime (Bedrock, DynamoDB, etc.)
    // - Execution role: permissions ECS needs to pull images and write logs
    // Sharing them means the ECS agent has access to Bedrock, DynamoDB, etc., which violates least privilege.
    const taskDef = new ecs.FargateTaskDefinition(this, "SocketTaskDef", {
      cpu: 1024,
      memoryLimitMiB: 2048,
      taskRole,
      executionRole: taskRole, // ← should be a separate, minimal execution role
    });

    const alb = frontSubnets ? new elbv2.ApplicationLoadBalancer(this, "SocketALB", {
      vpc,
      internetFacing: false,
      vpcSubnets: socketSubnets,
      idleTimeout: Duration.seconds(600),
    }) : undefined;
    if (alb) {
      const albSg = alb.connections.securityGroups[0];
      const albIngressCidr = this.node.tryGetContext("albIngressCidr") ?? "10.0.0.0/8";
      albSg.addIngressRule(ec2.Peer.ipv4(albIngressCidr), ec2.Port.tcp(80), "Allow HTTP from the external TLS network");
      if (albIngressCidr !== vpcStack.vpcCidrString) {
        albSg.addIngressRule(ec2.Peer.ipv4(vpcStack.vpcCidrString), ec2.Port.tcp(80), "Allow HTTP from the VPC");
      }
    }

    // CloudFront VPC Origin requires a security group; the Empath NLB uses the
    // downstream ALB's ingress rules, including for preserved client IPs.
    let nlbSg: ec2.SecurityGroup | undefined;
    if (!alb) {
      nlbSg = new ec2.SecurityGroup(this, "SocketNLBSG", {
        vpc,
        allowAllOutbound: true,
      });
      nlbSg.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(80), "CloudFront VPC Origin inbound");
    }

    const nlb = new elbv2.NetworkLoadBalancer(this, "SocketNLBInternal", {
      vpc,
      internetFacing: false,
      vpcSubnets: socketSubnets,
      securityGroups: nlbSg ? [nlbSg] : undefined,
    });

    const voiceAgentImage = useAssets
      ? new ecrAssets.DockerImageAsset(this, "VoiceAgentImage", {
        directory: "voice-agent",
        platform: ecrAssets.Platform.LINUX_ARM64,
      })
      : undefined;
    if (voiceAgentImage) {
      new CfnOutput(this, "VoiceAgentImageUri", { value: voiceAgentImage.imageUri });
    }

    const selfUrl = `http://${(alb ?? nlb).loadBalancerDnsName}`;
    new ssm.StringParameter(this, "SocketCallbackUrlParam", {
      parameterName: getSocketCallbackUrlParameterName(stackPrefix),
      stringValue: selfUrl,
    });

    // 4) Container listening on port 80
    const socketContainer = taskDef.addContainer("SocketContainer", {
      image: useAssets
        ? ecs.ContainerImage.fromAsset("socket-server", { platform: ecrAssets.Platform.LINUX_AMD64 })
        : ecs.ContainerImage.fromEcrRepository(socketServerRepo!, "latest"),
      portMappings: [{ containerPort: 80 }],
      logging: ecs.LogDrivers.awsLogs({
        streamPrefix: "Socket",
        logRetention: logs.RetentionDays.INFINITE,
      }),
      environment: {
        NODE_ENV: "production",
        SELF_URL: selfUrl,
        SM_DB_CREDENTIALS: db.secretPathUser.secretName,
        SM_COGNITO_CREDENTIALS: apiServiceStack.secret.secretName,
        RDS_PROXY_ENDPOINT: db.rdsProxyEndpoint,
        AWS_REGION: this.region,
        AWS_DEFAULT_REGION: this.region,
        // Transcribe and Polly region (generative voices are region-limited).
        VOICE_AWS_REGION: this.region,
        COGNITO_USER_POOL_ID: apiServiceStack.getUserPoolId(),
        COGNITO_CLIENT_ID: apiServiceStack.getUserPoolClientId(),
        TEXT_GENERATION_ENDPOINT: apiServiceStack.getEndpointUrl(),
        APPSYNC_GRAPHQL_URL: apiServiceStack.appSyncApi.graphqlUrl,
        SOCKET_EXECUTION_ROLE_ARN: taskRole.roleArn,
        TURN_SERVER_URL: turnServerStack.turnServerUrl,
        STUN_SERVER_URL: turnServerStack.stunServerUrl,
        BEDROCK_GUARDRAIL_ID: apiServiceStack.getGuardrailId(),
        BEDROCK_GUARDRAIL_VERSION: guardrailVersion,
        TABLE_NAME: dynamoTableName,
        SM_STREAM_CALLBACK_SECRET: apiServiceStack.streamCallbackSecret.secretName,
        ALLOWED_ORIGINS: apiServiceStack.getAllowedOriginsEnv(),
        ...(resolvedVoiceAgentEndpoint ? { VOICE_AGENT_ENDPOINT: resolvedVoiceAgentEndpoint } : {}),
      },
      secrets: {
        TURN_SHARED_SECRET: ecs.Secret.fromSecretsManager(turnServerStack.turnSecret),
      },
    });

    const socketServiceSg = new ec2.SecurityGroup(this, "SocketServiceSG", {
      vpc,
      description: "Security group for ECS socket service",
      allowAllOutbound: true,
    });
    // Keep the ingress rule in this stack so Database never depends on Socket.
    const importedDbSg = ec2.SecurityGroup.fromSecurityGroupId(
      this,
      `${id}-imported-db-sg`,
      db.dbSecurityGroup.securityGroupId
    );
    importedDbSg.addIngressRule(
      socketServiceSg,
      ec2.Port.tcp(5432),
      "Allow ECS socket service to access RDS Proxy"
    );

    if (enableVoiceAgent && voiceAgentImage) {
      const runtime = this.createVoiceAgentRuntime(
        stackPrefix, voiceAgentImage, vpc.privateSubnets, socketServiceSg, db, dynamoTableName,
        {
          id: apiServiceStack.getGuardrailId(),
          arn: apiServiceStack.getGuardrailArn(),
          version: guardrailVersion,
        },
      );
      taskRole.addToPolicy(new iam.PolicyStatement({
        actions: [
          "bedrock-agentcore:InvokeAgentRuntime",
          "bedrock-agentcore:InvokeAgentRuntimeWithWebSocketStream",
        ],
        // AgentCore authorizes both the runtime and the endpoint being invoked.
        resources: [runtime.attrAgentRuntimeArn, `${runtime.attrAgentRuntimeArn}/runtime-endpoint/*`],
      }));
      socketContainer.addEnvironment("VOICE_AGENT_ENDPOINT", runtime.attrAgentRuntimeArn);
      new CfnOutput(this, "VoiceAgentRuntimeArn", { value: runtime.attrAgentRuntimeArn });
    }

    const service = new ecs.FargateService(this, "SocketService", {
      cluster,
      taskDefinition: taskDef,
      desiredCount: idleMode ? 0 : 1, // Single task — textStreamSockets map is in-memory, requires all traffic on one container
      vpcSubnets: socketSubnets,
      securityGroups: [socketServiceSg],
      circuitBreaker: { enable: true, rollback: true },
    });

    if (alb && frontSubnets && empathSocketUrl) {
      const httpListener = alb.addListener("HttpListener", {
        port: 80,
        protocol: elbv2.ApplicationProtocol.HTTP,
        open: false,
      });
      // Adding the ECS target also grants the ALB's security group access to the service.
      httpListener.addTargets("AlbEcsTargets", {
        port: 80,
        targets: [service],
        healthCheck: { path: "/health" },
      });
      const tcpListener = nlb.addListener("TcpListener", {
        port: 80,
        protocol: elbv2.Protocol.TCP,
        tcpIdleTimeout: Duration.seconds(600),
      });
      tcpListener.addTargets("NlbAlbTarget", {
        port: 80,
        targets: [new elbv2targets.AlbListenerTarget(httpListener)],
        healthCheck: { protocol: elbv2.Protocol.HTTP, path: "/health" },
      });

      new CfnOutput(this, "ApplicationLoadBalancerDnsName", { value: alb.loadBalancerDnsName });
      new CfnOutput(this, "ApplicationLoadBalancerArn", { value: alb.loadBalancerArn });
      new CfnOutput(this, "NetworkLoadBalancerDnsName", { value: nlb.loadBalancerDnsName });
      new CfnOutput(this, "NetworkLoadBalancerArn", { value: nlb.loadBalancerArn });
      new CfnOutput(this, "FrontSubnetIds", { value: Fn.join(",", frontSubnets.map((subnet) => subnet.subnetId)) });

      this.socketUrl = empathSocketUrl;
      this.publishSocketUrl(stackPrefix, "WebSocket server URL with external TLS termination");
      return;
    }

    // 5.1) Allow the internal NLB to reach the service on port 80 (VPC traffic only)
    service.connections.allowFrom(
      ec2.Peer.ipv4(vpc.vpcCidrBlock),
      ec2.Port.tcp(80),
      "Allow NLB to reach ECS service"
    );



    // 6) NLB listener and target group
    // REVIEW: The NLB listener is on port 80 (unencrypted). WebSocket traffic from CloudFront
    // arrives over HTTP. While CloudFront enforces HTTPS on the viewer side (REDIRECT_TO_HTTPS),
    // the origin connection is HTTP_ONLY. Consider adding a TLS listener (port 443) with an
    // ACM certificate for end-to-end encryption.
    const listener = nlb.addListener("TcpListener", {
      port: 80,
      protocol: elbv2.Protocol.TCP,
    });
    listener.addTargets("EcsTargetGroupV2", {
      protocol: elbv2.Protocol.TCP,
      port: 80,
      targets: [service],
      healthCheck: {
        protocol: elbv2.Protocol.TCP,
        port: "80",
        healthyThresholdCount: 2,
        unhealthyThresholdCount: 3,
        interval: Duration.seconds(30),
        timeout: Duration.seconds(10),
      },
    });

    // 7) CloudFront distribution in front of the NLB
    const distro = new cloudfront.Distribution(this, "SocketDistro", {
      defaultBehavior: {
        origin: origins.VpcOrigin.withNetworkLoadBalancer(nlb, {
          protocolPolicy: cloudfront.OriginProtocolPolicy.HTTP_ONLY,
          readTimeout: Duration.seconds(60),
        }),
        allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
        cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
        originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER,
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      },
      webAclId: getBooleanContext(this.node, "enableCloudFrontWaf", true) ? cloudFrontWafArn : undefined,
    });

    // 8) Output CloudFront URL
    this.socketUrl = `wss://${distro.domainName}`;
    this.publishSocketUrl(stackPrefix, "WebSocket server URL via CloudFront + NLB");

    // TEMPORARY: Keep the old cross-stack export alive until Amplify's deployed
    // template no longer references it. After a successful --all deploy, remove this.
    new CfnOutput(this, "ExportsOutputFnGetAttSocketDistro6CB9A510DomainName3741F4F7", {
      value: distro.domainName,
      exportName: `${Stack.of(this).stackName}:ExportsOutputFnGetAttSocketDistro6CB9A510DomainName3741F4F7`,
    });
  }

  private createVoiceAgentRuntime(
    stackPrefix: string,
    image: ecrAssets.DockerImageAsset,
    subnets: ec2.ISubnet[],
    securityGroup: ec2.ISecurityGroup,
    db: DatabaseStack,
    tableName: string,
    guardrail: { id: string; arn: string; version: string },
  ) {
    const suffix = "_voice_agent";
    const normalized = stackPrefix.replace(/[^A-Za-z0-9_]/g, "_");
    const safePrefix = /^[A-Za-z]/.test(normalized) ? normalized : `v${normalized}`;
    const name = `${safePrefix.slice(0, 48 - suffix.length)}${suffix}`;
    const bedrock = `arn:${this.partition}:bedrock:us-east-1`;
    const logsArn = `arn:${this.partition}:logs:${this.region}:${this.account}:log-group:/aws/bedrock-agentcore/runtimes/*`;
    const role = new iam.Role(this, "VoiceAgentRuntimeRole", {
      assumedBy: new iam.ServicePrincipal("bedrock-agentcore.amazonaws.com", {
        conditions: {
          StringEquals: { "aws:SourceAccount": this.account },
          // Account-wide, as AWS documents: the runtime ID does not exist yet when AgentCore first assumes the role.
          ArnLike: { "aws:SourceArn": `arn:${this.partition}:bedrock-agentcore:${this.region}:${this.account}:*` },
        },
      }),
    });
    for (const statement of [
      { actions: ["logs:CreateLogGroup", "logs:CreateLogStream", "logs:DescribeLogStreams", "logs:PutLogEvents"], resources: [logsArn] },
      { actions: ["logs:DescribeLogGroups"], resources: [`arn:${this.partition}:logs:${this.region}:${this.account}:log-group:*`] },
      {
        // GetWorkloadAccessTokenForUserId is omitted: it trusts caller-supplied user IDs and is not used here.
        actions: ["bedrock-agentcore:GetWorkloadAccessToken", "bedrock-agentcore:GetWorkloadAccessTokenForJWT"],
        resources: [
          `arn:${this.partition}:bedrock-agentcore:${this.region}:${this.account}:workload-identity-directory/default`,
          `arn:${this.partition}:bedrock-agentcore:${this.region}:${this.account}:workload-identity-directory/default/workload-identity/${name}-*`,
        ],
      },
      { actions: ["xray:PutTraceSegments", "xray:PutTelemetryRecords", "xray:GetSamplingRules", "xray:GetSamplingTargets"], resources: ["*"] },
      {
        actions: ["cloudwatch:PutMetricData"],
        resources: ["*"],
        conditions: { StringEquals: { "cloudwatch:namespace": "bedrock-agentcore" } },
      },
      { actions: ["secretsmanager:GetSecretValue"], resources: [db.secretPathUser.secretArn] },
      {
        // DynamoDBChatMessageHistory reads and rewrites the item for the current session.
        actions: ["dynamodb:GetItem", "dynamodb:PutItem"],
        resources: [`arn:${this.partition}:dynamodb:${this.region}:${this.account}:table/${tableName}`],
      },
      { actions: ["bedrock:ApplyGuardrail"], resources: [guardrail.arn] },
      {
        actions: ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream", "bedrock:InvokeModelWithBidirectionalStream"],
        // Every enabled speech model in the catalogue, so enabling one there is enough to grant it.
        resources: loadModelCatalogue()
          .filter(model => model.enabled && model.purposes.includes("voice_llm"))
          .map(model => `${bedrock}::foundation-model/${model.modelId}`),
      },
    ]) {
      role.addToPolicy(new iam.PolicyStatement(statement));
    }
    const pull = image.repository.grantPull(role);
    const runtime = new agentcore.CfnRuntime(this, "VoiceAgentRuntime", {
      agentRuntimeName: name,
      agentRuntimeArtifact: { containerConfiguration: { containerUri: image.imageUri } },
      roleArn: role.roleArn,
      protocolConfiguration: "HTTP",
      networkConfiguration: {
        networkMode: "VPC",
        networkModeConfig: {
          subnets: subnets.map(({ subnetId }) => subnetId),
          securityGroups: [securityGroup.securityGroupId],
        },
      },
      environmentVariables: {
        AWS_REGION: this.region,
        AWS_DEFAULT_REGION: this.region,
        BEDROCK_REGION: "us-east-1",
        SM_DB_CREDENTIALS: db.secretPathUser.secretName,
        RDS_PROXY_ENDPOINT: db.rdsProxyEndpoint,
        TABLE_NAME: tableName,
        BEDROCK_GUARDRAIL_ID: guardrail.id,
        BEDROCK_GUARDRAIL_VERSION: guardrail.version,
      },
    });
    // grantPull and the runtime permissions share the role's default policy.
    pull.applyBefore(runtime);
    return runtime;
  }

  private publishSocketUrl(stackPrefix: string, description: string) {
    // Publish to SSM so other stacks can read without a cross-stack export dependency.
    new ssm.StringParameter(this, "SocketUrlParam", {
      parameterName: getSocketUrlSsmParam(stackPrefix),
      stringValue: this.socketUrl,
      description,
    });

    new CfnOutput(this, "SocketUrl", {
      value: this.socketUrl,
      description,
    });
  }
}
