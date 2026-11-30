import { CfnResource, Fn, RemovalPolicy, Stack, StackProps, Tags } from "aws-cdk-lib";
import { Construct } from "constructs";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as events from "aws-cdk-lib/aws-events";
import * as targets from "aws-cdk-lib/aws-events-targets";
import * as iam from "aws-cdk-lib/aws-iam";
import { AwsCustomResource, AwsCustomResourcePolicy, AwsSdkCall, PhysicalResourceId } from "aws-cdk-lib/custom-resources";
import { getBooleanContext, getEmpathSocketUrl, getStringArrayContext } from "./context-helpers";

export class VpcStack extends Stack {
  public readonly vpc: ec2.Vpc;
  public readonly vpcCidrString: string;
  public readonly privateSubnetsCidrStrings: string[];
  public readonly frontPrivateSubnets?: ec2.ISubnet[];

  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    // --- VPC configuration from CDK context (no source edits needed) ---
    // Deploy with existing VPC:  cdk deploy -c existingVpcId=vpc-0abc123...
    // All keys are optional; defaults preserve current behavior.
    const existingVpcId: string =
      this.node.tryGetContext("existingVpcId") ?? "";
    const subnetPrefix: string = this.node.tryGetContext("subnetPrefix") ?? "";

    if (subnetPrefix.trim() !== "") {
      const existingVpcCidr: string = this.node.tryGetContext("existingVpcCidr") ?? "";
      if (!existingVpcId.trim()) {
        throw new Error('Empath network mode requires CDK context "existingVpcId".');
      }
      if (!existingVpcCidr.trim()) {
        throw new Error('Empath network mode requires CDK context "existingVpcCidr".');
      }
      getEmpathSocketUrl(this.node);

      const azs = getStringArrayContext(this.node, "subnetAzs", ["a", "b"]);
      if (azs.length < 2 || new Set(azs).size !== azs.length || azs.some((az) => !/^[a-z]$/.test(az))) {
        throw new Error('Empath network mode requires "subnetAzs" to contain at least two distinct AZ letters.');
      }
      const availabilityZones = azs.map((az) => `${this.region}${az}`);

      const lookup = (lookupId: string, action: string, filters: { Name: string; Values: string[] }[], field: string) => {
        const call: AwsSdkCall = {
          service: "EC2",
          action,
          parameters: { Filters: [{ Name: "vpc-id", Values: [existingVpcId] }, ...filters] },
          physicalResourceId: PhysicalResourceId.fromResponse(field),
          outputPaths: [field],
        };
        // CDK uses onUpdate for Create too. A missing result fails the lookup;
        // changed filters re-run it, but replacing a subnet under the same tag does not.
        return new AwsCustomResource(this, lookupId, {
          onUpdate: call,
          // EC2 Describe APIs do not support resource-level permissions.
          policy: AwsCustomResourcePolicy.fromSdkCalls({ resources: AwsCustomResourcePolicy.ANY_RESOURCE }),
          installLatestAwsSdk: false,
        }).getResponseField(field);
      };
      const findSubnet = (tier: "back" | "front", zone: string) =>
        lookup(`${tier === "back" ? "Backend" : "Front"}SubnetLookup-${zone}`, "describeSubnets", [
          { Name: "tag:Name", Values: [`${subnetPrefix}-${tier}-${zone}`] },
          { Name: "availability-zone", Values: [zone] },
        ], "Subnets.0.SubnetId");

      const privateSubnetIds = availabilityZones.map((zone) => findSubnet("back", zone));
      const privateSubnetRouteTableIds = availabilityZones.map((zone, i) =>
        lookup(`BackendRouteTableLookup-${zone}`, "describeRouteTables", [
          { Name: "association.subnet-id", Values: [privateSubnetIds[i]] },
        ], "RouteTables.0.RouteTableId"),
      );
      this.frontPrivateSubnets = availabilityZones.map((zone) =>
        ec2.Subnet.fromSubnetAttributes(this, `FrontSubnet-${zone}`, {
          subnetId: findSubnet("front", zone),
          availabilityZone: zone,
        }),
      );

      this.vpcCidrString = existingVpcCidr;
      this.privateSubnetsCidrStrings = [];
      this.vpc = ec2.Vpc.fromVpcAttributes(this, `${id}-Vpc`, {
        vpcId: existingVpcId,
        vpcCidrBlock: existingVpcCidr,
        availabilityZones,
        privateSubnetIds,
        privateSubnetRouteTableIds,
      }) as ec2.Vpc;

      if (!getBooleanContext(this.node, "skipVpcEndpoints", false)) {
        const endpointSecurityGroup = new ec2.SecurityGroup(this, `${id}-EndpointSecurityGroup`, {
          vpc: this.vpc,
          description: "Security group for VPC endpoints",
          allowAllOutbound: false,
        });
        const vpcPeer = ec2.Peer.ipv4(this.vpcCidrString);
        endpointSecurityGroup.addIngressRule(vpcPeer, ec2.Port.tcp(443), "Allow HTTPS from VPC");
        endpointSecurityGroup.addEgressRule(vpcPeer, ec2.Port.tcp(443), "Allow HTTPS egress to VPC");

        const endpointOptions = {
          subnets: { subnets: this.vpc.privateSubnets },
          privateDnsEnabled: true,
          securityGroups: [endpointSecurityGroup],
          open: false,
        };
        this.vpc.addInterfaceEndpoint("SSM Endpoint", {
          ...endpointOptions,
          service: ec2.InterfaceVpcEndpointAwsService.SSM,
        });
        this.vpc.addInterfaceEndpoint("Secrets Manager Endpoint", {
          ...endpointOptions,
          service: ec2.InterfaceVpcEndpointAwsService.SECRETS_MANAGER,
        });
        this.vpc.addInterfaceEndpoint("Cognito IDP Endpoint", {
          ...endpointOptions,
          service: new ec2.InterfaceVpcEndpointService(`com.amazonaws.${this.region}.cognito-idp`, 443),
        });
      }
      // The hosting organization denies flow log deletion, which would strand a rollback.
      // Retain the log together with the role, policy and group it needs to keep delivering.
      const flowLog = this.vpc.addFlowLog(`${id}-vpcFlowLog`);
      for (const child of flowLog.node.findAll()) {
        if (CfnResource.isCfnResource(child)) child.applyRemovalPolicy(RemovalPolicy.RETAIN);
      }

      if (getBooleanContext(this.node, "enableBastion", true)) {
        const bastionSg = new ec2.SecurityGroup(this, `${id}-BastionSg`, {
          vpc: this.vpc,
          description: "Bastion host - SSM Session Manager only, no inbound ports required",
        });
        const bastion = new ec2.Instance(this, `${id}-Bastion`, {
          vpc: this.vpc,
          instanceType: ec2.InstanceType.of(ec2.InstanceClass.T4G, ec2.InstanceSize.NANO),
          machineImage: ec2.MachineImage.latestAmazonLinux2023({ cpuType: ec2.AmazonLinuxCpuType.ARM_64 }),
          securityGroup: bastionSg,
          vpcSubnets: { subnets: [this.vpc.privateSubnets[1]] },
          ssmSessionPermissions: true,
        });
        Tags.of(bastion).add("Name", "bastion");
        const stopBastionRule = new events.Rule(this, `${id}-StopBastionNightly`, {
          schedule: events.Schedule.cron({ hour: "8", minute: "0" }),
          description: "Stop bastion host nightly at 08:00 UTC",
        });
        stopBastionRule.addTarget(new targets.AwsApi({
          service: "EC2",
          action: "stopInstances",
          parameters: { InstanceIds: [bastion.instanceId] },
          policyStatement: new iam.PolicyStatement({
            actions: ["ec2:StopInstances"],
            resources: [`arn:${this.partition}:ec2:${this.region}:${this.account}:instance/${bastion.instanceId}`],
          }),
        }));
      }
    } else if (existingVpcId !== "") {
      const AWSControlTowerStackSet: string =
        this.node.tryGetContext("controlTowerStackSet") ??
        "StackSet-AWSControlTowerBP-VPC-ACCOUNT-FACTORY-V1-df80d055-f27d-4b9a-917f-f0db2da2ad91";

      const existingPublicSubnetID: string =
        this.node.tryGetContext("existingPublicSubnetId") ?? "";

      const stackPrefix: string =
        this.node.tryGetContext("StackPrefix") ?? "PIPT-production";

      this.vpcCidrString =
        this.node.tryGetContext("existingVpcCidr") ?? "172.31.128.0/20";

      // Public subnet CIDR — should be a small slice, NOT the whole VPC range.
      // Defaults to vpcCidrString for backward-compat with existing deployments.
      const publicSubnetCidr: string =
        this.node.tryGetContext("publicSubnetCidr") ?? this.vpcCidrString;

      // Availability zones — derive from context or fall back to stack environment
      const azs: string[] =
        this.node.tryGetContext("availabilityZones") ?? this.availabilityZones;

      // VPC for application
      this.vpc = ec2.Vpc.fromVpcAttributes(this, `${id}-Vpc`, {
        vpcId: existingVpcId,
        availabilityZones: azs,
        privateSubnetIds: [
          Fn.importValue(`${AWSControlTowerStackSet}-PrivateSubnet1AID`),
          Fn.importValue(`${AWSControlTowerStackSet}-PrivateSubnet2AID`),
          Fn.importValue(`${AWSControlTowerStackSet}-PrivateSubnet3AID`),
        ],
        privateSubnetRouteTableIds: [
          Fn.importValue(
            `${AWSControlTowerStackSet}-PrivateSubnet1ARouteTable`
          ),
          Fn.importValue(
            `${AWSControlTowerStackSet}-PrivateSubnet2ARouteTable`
          ),
          Fn.importValue(
            `${AWSControlTowerStackSet}-PrivateSubnet3ARouteTable`
          ),
        ],
        vpcCidrBlock: Fn.importValue(`${AWSControlTowerStackSet}-VPCCIDR`),
      }) as ec2.Vpc;

      // Extract CIDR ranges from the private subnets
      this.privateSubnetsCidrStrings = [
        Fn.importValue(`${AWSControlTowerStackSet}-PrivateSubnet1ACIDR`),
        Fn.importValue(`${AWSControlTowerStackSet}-PrivateSubnet2ACIDR`),
        Fn.importValue(`${AWSControlTowerStackSet}-PrivateSubnet3ACIDR`),
      ];

      if (existingPublicSubnetID === "") {
        console.log(
          "No public subnet exists. Creating new public subnet, IGW, and NAT GW."
        );

        // Create a public subnet
        const publicSubnet = new ec2.Subnet(this, `PublicSubnet`, {
          vpcId: this.vpc.vpcId,
          availabilityZone: azs[0],
          cidrBlock: publicSubnetCidr,
          mapPublicIpOnLaunch: true,
        });

        // Create an Internet Gateway and attach it to the VPC
        const internetGateway = new ec2.CfnInternetGateway(
          this,
          `InternetGateway`,
          {}
        );
        new ec2.CfnVPCGatewayAttachment(this, "VPCGatewayAttachment", {
          vpcId: this.vpc.vpcId,
          internetGatewayId: internetGateway.ref,
        });

        // Add a NAT Gateway in the public subnet
        const natGateway = new ec2.CfnNatGateway(this, `NatGateway`, {
          subnetId: publicSubnet.subnetId,
          allocationId: new ec2.CfnEIP(this, "EIP", {}).attrAllocationId,
        });

        // Use the route table associated with the public subnet
        const publicRouteTableId = publicSubnet.routeTable.routeTableId;

        // Add a route to the Internet Gateway in the existing public route table
        new ec2.CfnRoute(this, `PublicRoute`, {
          routeTableId: publicRouteTableId,
          destinationCidrBlock: "0.0.0.0/0",
          gatewayId: internetGateway.ref,
        });

        // Update route table for private subnets
        new ec2.CfnRoute(this, `${stackPrefix}PrivateSubnetRoute1`, {
          routeTableId: this.vpc.privateSubnets[0].routeTable.routeTableId,
          destinationCidrBlock: "0.0.0.0/0",
          natGatewayId: natGateway.ref,
        });

        new ec2.CfnRoute(this, `${stackPrefix}PrivateSubnetRoute2`, {
          routeTableId: this.vpc.privateSubnets[1].routeTable.routeTableId,
          destinationCidrBlock: "0.0.0.0/0",
          natGatewayId: natGateway.ref,
        });

        new ec2.CfnRoute(this, `${stackPrefix}PrivateSubnetRoute3`, {
          routeTableId: this.vpc.privateSubnets[2].routeTable.routeTableId,
          destinationCidrBlock: "0.0.0.0/0",
          natGatewayId: natGateway.ref,
        });
      } else {
        console.log(
          `Public subnet already exists. Skipping creation of public resources.`
        );
      }

      const skipVpcEndpoints = getBooleanContext(this.node, "skipVpcEndpoints", false);

      if (!skipVpcEndpoints) {
        // Add interface endpoints for private subnets
        this.vpc.addInterfaceEndpoint("SSM Endpoint", {
          service: ec2.InterfaceVpcEndpointAwsService.SSM,
          subnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
          privateDnsEnabled: true, // Enable private DNS for proper resolution
        });

        this.vpc.addInterfaceEndpoint("Secrets Manager Endpoint", {
          service: ec2.InterfaceVpcEndpointAwsService.SECRETS_MANAGER,
          subnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
          privateDnsEnabled: true, // Enable private DNS for proper resolution
        });

        // Free gateway endpoint — routes DynamoDB traffic within the AWS backbone instead of through NAT
        this.vpc.addGatewayEndpoint("DynamoDB Endpoint", {
          service: ec2.GatewayVpcEndpointAwsService.DYNAMODB,
          subnets: [{ subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS }],
        });

        // Free gateway endpoint — routes S3 traffic within the AWS backbone instead of through NAT
        this.vpc.addGatewayEndpoint("S3 Endpoint", {
          service: ec2.GatewayVpcEndpointAwsService.S3,
          subnets: [{ subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS }],
        });
      } else {
        console.log("Skipping VPC endpoint creation — endpoints already exist on this VPC.");
      }

      this.vpc.addFlowLog(`${id}-vpcFlowLog`);


    } else {
      this.vpcCidrString =
        this.node.tryGetContext("vpcCidr") ?? "10.0.0.0/16";
      const maxAzs: number =
        this.node.tryGetContext("maxAzs") ?? 2;
      const natGateways: number =
        this.node.tryGetContext("natGateways") ?? 1;

    // REVIEW: A single NAT Gateway is a single point of failure. If the AZ hosting the NAT GW
    // goes down, all private-subnet Lambda functions and ECS tasks lose internet access.
    // For production, consider natGateways: 2 (one per AZ) for high availability.
    // Cost trade-off: ~$32/month per NAT GW + data processing charges.
    const natGatewayProvider = ec2.NatProvider.gateway();

      // VPC for application
      this.vpc = new ec2.Vpc(this, `${id}-Vpc`, {
        ipAddresses: ec2.IpAddresses.cidr(this.vpcCidrString),
        natGatewayProvider: natGatewayProvider,
        natGateways: natGateways,
        maxAzs: maxAzs,
        subnetConfiguration: [
          {
            name: "public-subnet-1",
            subnetType: ec2.SubnetType.PUBLIC,
          },
          {
            name: "private-subnet-1",
            subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS,
          },
          {
            name: "isolated-subnet-1",
            subnetType: ec2.SubnetType.PRIVATE_ISOLATED,
          },
        ],
      });

      this.vpc.addFlowLog(`${id}-vpcFlowLog`);

      // Populate private subnet CIDRs for downstream security-group rules (e.g., DatabaseStack)
      this.privateSubnetsCidrStrings = this.vpc.privateSubnets.map(s => s.ipv4CidrBlock);

      // Add secrets manager endpoint to VPC
      this.vpc.addInterfaceEndpoint(`${id}-Secrets Manager Endpoint`, {
        service: ec2.InterfaceVpcEndpointAwsService.SECRETS_MANAGER,
        subnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      });

      this.vpc.addInterfaceEndpoint(`${id}-SSM Endpoint`, {
        service: ec2.InterfaceVpcEndpointAwsService.SSM,
        subnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
        privateDnsEnabled: true,
      });

      // Free gateway endpoint — routes DynamoDB traffic within the AWS backbone instead of through NAT
      this.vpc.addGatewayEndpoint(`${id}-DynamoDB Endpoint`, {
        service: ec2.GatewayVpcEndpointAwsService.DYNAMODB,
        subnets: [{ subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS }],
      });

      // Free gateway endpoint — routes S3 traffic within the AWS backbone instead of through NAT
      this.vpc.addGatewayEndpoint(`${id}-S3 Endpoint`, {
        service: ec2.GatewayVpcEndpointAwsService.S3,
        subnets: [{ subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS }],
      });
    }
  }
}
