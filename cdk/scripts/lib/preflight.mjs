import { devNull } from "node:os";
import { isBoolish, toBool } from "./config.mjs";

const CRED_VARS = ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"];
const DROP_AWS = /^(?:AWS_ENDPOINT_URL.*|AWS_CONTAINER_CREDENTIALS_.*|AWS_(?:CONFIG_FILE|SHARED_CREDENTIALS_FILE|CA_BUNDLE|ROLE_ARN|WEB_IDENTITY_TOKEN_FILE|PROFILE|DEFAULT_PROFILE|SECURITY_TOKEN|ACCESS_KEY|SECRET_KEY|CREDENTIAL_FILE|CREDENTIAL_EXPIRATION|REGION|DEFAULT_REGION|IGNORE_CONFIGURED_ENDPOINT_URLS))$/;
// Unreserved concurrency AWS always keeps free, and what the stacks reserve
// (text generation 25 + data ingestion 10).
const LAMBDA_MIN_UNRESERVED = 100;
const LAMBDA_RESERVED_BY_STACK = 35;
const AGENTCORE_VPC_AZ_IDS = {
  // docs.aws.amazon.com/bedrock-agentcore/latest/devguide/agentcore-vpc.html, checked 2026-11-30
  "ca-central-1": ["cac1-az1", "cac1-az2", "cac1-az4"],
};

export function buildChildEnv(baseEnv, { account, region, ci = false, offline = false, extra = {} }) {
  const env = { ...baseEnv };
  const session = {};
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (CRED_VARS.includes(upper)) {
      if (ci && key === upper) session[upper] = env[key];
      delete env[key];
    } else if (upper.startsWith("CDK_") || DROP_AWS.test(upper) || Object.hasOwn(extra, upper) ||
               ((ci || offline) && upper === "AWS_EC2_METADATA_DISABLED")) {
      delete env[key];
    }
  }
  if (ci && CRED_VARS.some((key) => !session[key]?.trim())) {
    throw new Error(`--ci requires ${CRED_VARS.join(", ")}.`);
  }
  if (ci || offline) env.AWS_EC2_METADATA_DISABLED = "true";
  if (offline) {
    // Do not let the SDK fall back to credentials or credential_process in ~/.aws.
    env.AWS_CONFIG_FILE = devNull;
    env.AWS_SHARED_CREDENTIALS_FILE = devNull;
  } else if (ci) {
    Object.assign(env, session);
  }
  env.CDK_DEFAULT_ACCOUNT = account;
  env.CDK_DEFAULT_REGION = region;
  env.AWS_REGION = region;
  env.AWS_DEFAULT_REGION = region;
  env.AWS_IGNORE_CONFIGURED_ENDPOINT_URLS = "true";
  return { ...env, ...extra };
}

// Builds argv for the aws CLI. The profile is always explicit outside CI so a
// default profile can never be used by accident.
export function awsArgv(base, { profile, region, ci = false }) {
  const argv = [...base];
  if (!ci) argv.push("--profile", profile);
  if (region) argv.push("--region", region);
  argv.push("--output", "json");
  return argv;
}

export function createAws({ run, env, config, ci = false }) {
  const call = (base, { region = config.region } = {}) => {
    const res = run("aws", awsArgv(base, { profile: config.profile, region, ci }), { env });
    let data;
    if (res.status === 0 && res.stdout && res.stdout.trim()) {
      try {
        data = JSON.parse(res.stdout);
      } catch {
        data = undefined;
      }
    }
    return { ok: res.status === 0 && !res.error, data, stderr: firstLine(res.stderr || (res.error && res.error.message) || "") };
  };
  return { call };
}

function firstLine(text) {
  return String(text).trim().split(/\r?\n/).pop().slice(0, 200);
}

export function getIdentity({ run, env, config, ci = false }) {
  const argv = awsArgv(["sts", "get-caller-identity"], { ...config, ci });
  const res = run("aws", argv, { env });
  if (res.status !== 0 || res.error) {
    return { ok: false, error: firstLine(res.stderr || (res.error && res.error.message) || "aws sts get-caller-identity failed") };
  }
  try {
    return { ok: true, account: JSON.parse(res.stdout).Account };
  } catch {
    return { ok: false, error: "Could not parse aws sts get-caller-identity output." };
  }
}

// Throws unless the credentials in use belong to config.account.
export function assertAccount(identity, config) {
  if (!identity.ok) {
    throw new Error(`Could not verify AWS identity (profile "${config.profile ?? "<env credentials>"}"): ${identity.error}`);
  }
  if (identity.account !== config.account) {
    throw new Error(
      `Account mismatch: credentials belong to ${identity.account} but the config targets ${config.account}. Aborting.`
    );
  }
}

function ipv4ToInt(ip) {
  const p = ip.split(".").map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return NaN;
  return p[0] * 16777216 + p[1] * 65536 + p[2] * 256 + p[3];
}

export function cidrContains(outer, inner) {
  const [oIp, oLen] = outer.split("/");
  const [iIp, iLen] = inner.split("/");
  const oBits = Number(oLen);
  const iBits = Number(iLen);
  const o = ipv4ToInt(oIp);
  const i = ipv4ToInt(iIp);
  if (Number.isNaN(o) || Number.isNaN(i) || !(oBits >= 0 && oBits <= 32) || !(iBits >= 0 && iBits <= 32)) return false;
  if (iBits < oBits) return false;
  const size = 2 ** (32 - oBits);
  return Math.floor(o / size) === Math.floor(i / size);
}

function contextArray(value, fallback) {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      /* fall through */
    }
  }
  return fallback;
}

export function runPreflight({ run, env, config, ci = false }) {
  const aws = createAws({ run, env, config, ci });
  const ctx = config.context;
  const prefix = ctx.StackPrefix;
  const results = [];
  const add = (status, name, detail = "") => results.push({ status, name, detail });
  const guard = (name, fn) => {
    try {
      fn();
    } catch (e) {
      add("fail", name, `unexpected error: ${e.message}`);
    }
  };
  const wafEnabled = !(isBoolish(ctx.enableCloudFrontWaf) && !toBool(ctx.enableCloudFrontWaf));
  const skipEndpoints = isBoolish(ctx.skipVpcEndpoints) && toBool(ctx.skipVpcEndpoints);
  const enableVoiceAgent = toBool(ctx.enableVoiceAgent);
  const agentCoreAzIds = AGENTCORE_VPC_AZ_IDS[config.region];

  const branch = ctx.githubBranch ?? "main";
  if (!contextArray(ctx.amplifyBranches, [branch]).includes(branch)) {
    add("fail", "Amplify branches include GITHUB_BRANCH", "Add GITHUB_BRANCH to AMPLIFY_BRANCHES.");
  }

  if (ctx.imageSource === "ecr") {
    guard("Existing API stack for ECR mode", () => {
      const r = aws.call(["cloudformation", "describe-stacks", "--stack-name", `${prefix}-Api`, "--query", "Stacks[0].StackId"]);
      if (r.ok && typeof r.data === "string" && r.data) add("ok", "Existing API stack for ECR mode");
      else add("fail", "Existing API stack for ECR mode", "Could not confirm the API stack exists. Use IMAGE_SOURCE=asset for the first deployment.");
    });
  }

  guard("Docker daemon", () => {
    const res = run("docker", ["info", "--format", "{{.ServerVersion}}"], { env });
    if (res.status === 0 && !res.error) add("ok", "Docker daemon running");
    else add("fail", "Docker daemon running", "docker info failed; start Docker Desktop / the docker service");
  });

  const regions = wafEnabled ? [config.region, "us-east-1"] : [config.region];
  for (const region of [...new Set(regions)]) {
    guard(`CDK bootstrap ${region}`, () => {
      const r = aws.call(["ssm", "get-parameter", "--name", "/cdk-bootstrap/hnb659fds/version", "--query", "Parameter.Value"], { region });
      if (r.ok) add("ok", `CDK bootstrapped in ${region}`);
      else add("fail", `CDK bootstrapped in ${region}`, `run: npm run bootstrap -- --profile <name> — ${r.stderr}`);
    });
  }

  for (const secret of ["PIPTSecrets", "github-personal-access-token", `${prefix}/CloudFrontSigningKey`]) {
    guard(`Secret ${secret}`, () => {
      const r = aws.call(["secretsmanager", "describe-secret", "--secret-id", secret, "--query", "{Name:Name,DeletedDate:DeletedDate}"]);
      if (r.ok && r.data?.DeletedDate != null) add("fail", `Secret ${secret} exists`, "scheduled for deletion");
      else if (r.ok && r.data?.Name === secret) add("ok", `Secret ${secret} exists`);
      else add("fail", `Secret ${secret} exists`, r.stderr || "could not confirm secret metadata");
    });
  }

  for (const param of ["pipt-owner-name", `/${prefix}/AllowedEmailDomains`, `/${prefix}/CloudFrontPublicKey`]) {
    guard(`SSM ${param}`, () => {
      const r = aws.call(["ssm", "get-parameter", "--name", param, "--query", "Parameter.Name"]);
      if (r.ok) add("ok", `SSM parameter ${param} exists`);
      else add("fail", `SSM parameter ${param} exists`, r.stderr);
    });
  }

  const voiceParam = `/${prefix}/voiceAgentArn`;
  if (enableVoiceAgent) {
    if (!agentCoreAzIds) {
      add("warn", `AgentCore VPC AZ IDs in ${config.region}`, "No support table entry for this region; verify backend AZ IDs before deploying.");
    }
  } else guard(`SSM ${voiceParam}`, () => {
    const r = aws.call(["ssm", "get-parameter", "--name", voiceParam, "--query", "Parameter.Value"]);
    if (!r.ok || typeof r.data !== "string") {
      add("fail", `SSM parameter ${voiceParam} is readable`, "could not read the runtime ARN");
    } else if (r.data.trim() === "placeholder") {
      add("warn", `SSM parameter ${voiceParam} is a placeholder`, "Voice is unavailable until an AgentCore runtime ARN is configured.");
    } else {
      add("ok", `SSM parameter ${voiceParam} is readable`);
    }
  });

  if (ctx.existingVpcId) {
    guard("VPC", () => {
      const r = aws.call(["ec2", "describe-vpcs", "--vpc-ids", ctx.existingVpcId]);
      if (!r.ok || !r.data?.Vpcs?.length) {
        add("fail", "VPC exists", r.stderr || "not found");
        return;
      }
      add("ok", "VPC exists");
      if (ctx.existingVpcCidr) {
        const cidrs = (r.data.Vpcs[0].CidrBlockAssociationSet ?? []).map((a) => a.CidrBlock);
        if (cidrs.includes(ctx.existingVpcCidr)) add("ok", "existingVpcCidr is a VPC CIDR association");
        else add("fail", "existingVpcCidr is a VPC CIDR association", `VPC CIDRs: ${cidrs.join(", ") || "none"}`);
      }
    });
  }

  if (ctx.existingVpcId && ctx.subnetPrefix) {
    const azs = contextArray(ctx.subnetAzs, ["a", "b"]);
    for (const tier of ["front", "back"]) {
      for (const az of azs) {
        const name = `${ctx.subnetPrefix}-${tier}-${config.region}${az}`;
        guard(`Subnet ${name}`, () => {
          const r = aws.call([
            "ec2", "describe-subnets", "--filters",
            `Name=vpc-id,Values=${ctx.existingVpcId}`,
            `Name=tag:Name,Values=${name}`,
            `Name=availability-zone,Values=${config.region}${az}`,
          ]);
          const subnets = r.data?.Subnets ?? [];
          if (!r.ok || subnets.length !== 1) {
            add("fail", `Subnet ${name} resolves to exactly one subnet`, r.ok ? `found ${subnets.length}` : r.stderr);
            return;
          }
          const subnet = subnets[0];
          if (enableVoiceAgent && tier === "back" && agentCoreAzIds) {
            const azId = subnet.AvailabilityZoneId;
            const supported = agentCoreAzIds.includes(azId);
            add(supported ? "ok" : "fail", `Backend subnet ${name} has a supported AgentCore AZ ID`,
              supported ? azId : `got ${azId ?? "(missing)"}; expected one of ${agentCoreAzIds.join(", ")}`);
          }
          if (ctx.existingVpcCidr && !cidrContains(ctx.existingVpcCidr, subnet.CidrBlock)) {
            add("fail", `Subnet ${name} inside existingVpcCidr`, `subnet CIDR ${subnet.CidrBlock} is outside ${ctx.existingVpcCidr}`);
            return;
          }
          add("ok", `Subnet ${name} resolves to one subnet inside the VPC CIDR`);
          checkDefaultRoute(aws, add, tier, name, subnet.SubnetId, ctx.existingVpcId);
        });
      }
    }

    guard("VPC endpoints", () => {
      const r = aws.call(["ec2", "describe-vpc-endpoints", "--filters", `Name=vpc-id,Values=${ctx.existingVpcId}`]);
      if (!r.ok || !Array.isArray(r.data?.VpcEndpoints)) {
        add(skipEndpoints ? "warn" : "fail", "Existing VPC endpoints", `could not list endpoints: ${r.stderr}`);
        return;
      }
      for (const svc of ["ssm", "secretsmanager", "cognito-idp"]) {
        const existing = (r.data?.VpcEndpoints ?? []).filter((e) => e.ServiceName === `com.amazonaws.${config.region}.${svc}`);
        if (!skipEndpoints && existing.some((e) => e.PrivateDnsEnabled &&
          !e.Tags?.some(({ Key, Value }) => Key === "aws:cloudformation:stack-name" && Value === `${prefix}-VpcStack`))) {
          add("fail", `Private DNS conflict for ${svc}`, "an endpoint with private DNS is not owned by the VPC stack. Set SKIP_VPC_ENDPOINTS=true to use shared endpoints.");
        } else if (skipEndpoints && existing.length === 0) {
          add("warn", `No ${svc} endpoint in the VPC`, "skipVpcEndpoints=true, so make sure the service is reachable another way (NAT or shared endpoint).");
        }
      }
    });
  }

  guard("RDS service-linked role", () => {
    const r = aws.call(["iam", "get-role", "--role-name", "AWSServiceRoleForRDS", "--query", "Role.RoleName"]);
    if (r.ok) add("ok", "RDS service-linked role exists");
    else add("fail", "RDS service-linked role exists", "run: aws iam create-service-linked-role --aws-service-name rds.amazonaws.com --profile <profile>");
  });

  guard("Lambda concurrency", () => {
    const r = aws.call(["lambda", "get-account-settings", "--query", "AccountLimit.UnreservedConcurrentExecutions"]);
    const limit = r.data;
    if (!r.ok || !Number.isInteger(limit)) {
      add("fail", "Lambda unreserved concurrency", r.stderr || "could not read limit");
      return;
    }
    const functionName = `${prefix}-Api-TextGenLambdaDockerFunction`;
    const existing = aws.call(["lambda", "get-function-configuration", "--function-name", functionName, "--query", "FunctionName"]);
    const redeploy = existing.ok && existing.data === functionName;
    const required = LAMBDA_MIN_UNRESERVED + (redeploy ? 0 : LAMBDA_RESERVED_BY_STACK);
    if (limit >= required) {
      add("ok", `Lambda unreserved concurrency ${limit} meets minimum ${required}`);
    } else {
      add("fail", "Lambda unreserved concurrency", `have ${limit}; need at least ${required}. Request a quota increase (new accounts often start at 10).`);
    }
  });

  return results;
}

function checkDefaultRoute(aws, add, tier, name, subnetId, vpcId) {
  let r = aws.call(["ec2", "describe-route-tables", "--filters", `Name=association.subnet-id,Values=${subnetId}`]);
  let tables = r.data?.RouteTables ?? [];
  if (r.ok && tables.length === 0) {
    if (tier === "back") {
      add("fail", `Backend subnet ${name} has an explicit route table association`, "CDK cannot look up an implicit main route table association.");
      return;
    }
    r = aws.call(["ec2", "describe-route-tables", "--filters", `Name=vpc-id,Values=${vpcId}`, "Name=association.main,Values=true"]);
    tables = r.data?.RouteTables ?? [];
  }
  const hasDefault = tables.some((t) =>
    (t.Routes ?? []).some((route) => route.DestinationCidrBlock === "0.0.0.0/0" && route.State === "active")
  );
  const label = `${tier === "front" ? "Front" : "Backend"} subnet ${name} has a default route`;
  const reason = tier === "front" ? "ECS needs egress to pull images" : "Lambdas need egress";
  if (r.ok && hasDefault) add("ok", label);
  else add("fail", label, r.ok ? `no active 0.0.0.0/0 route (${reason})` : r.stderr);
}

export function summarize(results, log) {
  const label = { ok: "[ OK ]", fail: "[FAIL]", warn: "[WARN]" };
  for (const r of results) log(`${label[r.status]} ${r.name}${r.detail ? ` — ${r.detail}` : ""}`);
  const failures = results.filter((r) => r.status === "fail").length;
  const warnings = results.filter((r) => r.status === "warn").length;
  log(`\nPreflight: ${failures} failure(s), ${warnings} warning(s).`);
  return failures === 0;
}
