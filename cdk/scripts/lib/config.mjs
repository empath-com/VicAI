import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

const PLACEHOLDER_PATTERNS = [
  /^<.*>$/,
  /^\$\{.*\}$/,
  /(^|[^a-z])(replace|changeme|change-me|your|example|placeholder|todo|tbd)([^a-z]|$)/i,
  /^0{12}$/,
  /^123456789012$/,
  /vpc-0{8,}/i,
  /x{4,}/i,
];

export const ACTIONS = ["deploy", "diff", "synth", "preflight", "bootstrap", "local-env"];
const MUTATING_ACTIONS = new Set(["deploy", "bootstrap"]);

export function isMutating(action) {
  return MUTATING_ACTIONS.has(action);
}

export function isPlaceholder(value) {
  return typeof value === "string" && PLACEHOLDER_PATTERNS.some((p) => p.test(value.trim()));
}

export function isBoolish(v) {
  return v === true || v === false || v === "true" || v === "false";
}

export function toBool(v) {
  return v === true || v === "true";
}

function collectPlaceholders(value, trail, found) {
  if (typeof value === "string") {
    if (isPlaceholder(value)) found.push(trail);
  } else if (Array.isArray(value)) {
    value.forEach((v, i) => collectPlaceholders(v, `${trail}[${i}]`, found));
  } else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      collectPlaceholders(v, trail ? `${trail}.${k}` : k, found);
    }
  }
}

const PROFILE_NAME = /^[A-Za-z0-9_-]+$/;
const CDK_ARG_ALLOWLIST = {
  deploy: /^(?:--no-rollback|--concurrency=[1-8]|--verbose)$/,
  diff: /^(?:--verbose|--strict|--no-change-set)$/,
};
const USAGE = `Usage: node scripts/deploy.mjs <${ACTIONS.join("|")}> (--profile <name> | --env-file <path>) [--ci] [--no-frontend] [-- <CDK args for deploy/diff>]
local-env options: [--force] [--tunnel [--port <local-port>]]`;

export function parseArgs(argv, { npmProfile, listEnvFiles = () => [] } = {}) {
  const args = { action: undefined, profile: undefined, envFile: undefined, ci: false, noFrontend: false, extraCdkArgs: [] };
  const separator = argv.indexOf("--");
  const rest = separator === -1 ? [...argv] : argv.slice(0, separator);
  const npmProfileError = (name) =>
    new Error(`npm consumed --profile. Use: npm run ${args.action} -- --profile ${name ?? "<name>"}`);
  if (separator !== -1) args.extraCdkArgs = argv.slice(separator + 1);
  while (rest.length) {
    const a = rest.shift();
    const [option] = a.split("=", 1);
    if (option === "--profile" || option === "--env-file") {
      const value = a === option ? rest.shift() : a.slice(option.length + 1);
      if (!value?.trim() || (a === option && value.startsWith("-"))) throw new Error(`${option} requires a value.`);
      const key = option === "--profile" ? "profile" : "envFile";
      if (args[key] !== undefined) throw new Error(`${option} can only be specified once.`);
      args[key] = value;
    } else if (option === "--port") {
      const value = a === option ? rest.shift() : a.slice(option.length + 1);
      if (args.port !== undefined || !/^[1-9]\d{0,4}$/.test(value ?? "") || Number(value) > 65535) {
        throw new Error("--port must be specified once at most and be an integer from 1 to 65535.");
      }
      args.port = Number(value);
    } else if (a === "--tunnel") args.tunnel = true;
    else if (a === "--force") args.force = true;
    else if (a === "--ci") args.ci = true;
    else if (a === "--no-frontend") args.noFrontend = true;
    else if (!args.action && !a.startsWith("-")) args.action = a;
    else if (npmProfile === "true" && !args.profile && ACTIONS.includes(args.action) && PROFILE_NAME.test(a) && !a.startsWith("-")) {
      throw npmProfileError(a);
    } else throw new Error(`Unknown argument: ${a}`);
  }
  if (npmProfile !== undefined && !args.profile && ACTIONS.includes(args.action)) {
    throw npmProfileError(npmProfile !== "true" && PROFILE_NAME.test(npmProfile) ? npmProfile : undefined);
  }
  if (args.ci && args.profile) throw new Error("--ci cannot be combined with --profile.");
  if (!args.profile && !args.envFile) {
    throw new Error(`${USAGE}\nAvailable .env.* files in cdk: ${listEnvFiles().join(", ") || "(none)"}`);
  }
  if (!ACTIONS.includes(args.action)) throw new Error(USAGE);
  if (args.action === "local-env") {
    if (args.ci || args.noFrontend) throw new Error("local-env does not accept --ci or --no-frontend.");
    if (args.port !== undefined && !args.tunnel) throw new Error("--port requires --tunnel.");
  } else if (args.tunnel || args.force || args.port !== undefined) {
    throw new Error("--tunnel, --force and --port are only allowed for local-env.");
  }
  if (args.profile && !PROFILE_NAME.test(args.profile)) {
    throw new Error("--profile must contain only letters, digits, hyphens and underscores.");
  }
  if (separator !== -1 && !["deploy", "diff"].includes(args.action)) {
    throw new Error("Extra CDK arguments are only allowed for deploy and diff.");
  }
  for (const arg of args.extraCdkArgs) {
    if (!CDK_ARG_ALLOWLIST[args.action].test(arg) || /\s/.test(arg)) {
      throw new Error(`Extra CDK argument not allowed for ${args.action}: ${arg}`);
    }
  }
  return args;
}

export function listEnvFiles(cdkDir) {
  return readdirSync(cdkDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.startsWith(".env."))
    .map((entry) => entry.name).sort();
}

const CONTEXT_KEYS = {
  STACK_PREFIX: "StackPrefix",
  GITHUB_REPO: "githubRepo",
  GITHUB_BRANCH: "githubBranch",
  EXISTING_VPC_ID: "existingVpcId",
  EXISTING_VPC_CIDR: "existingVpcCidr",
  SUBNET_PREFIX: "subnetPrefix",
  SUBNET_AZS: "subnetAzs",
  SOCKET_URL: "socketUrl",
  FRONTEND_ORIGIN: "frontendOrigin",
  ALB_INGRESS_CIDR: "albIngressCidr",
  SKIP_VPC_ENDPOINTS: "skipVpcEndpoints",
  IDLE_MODE: "idleMode",
  ENABLE_BASTION: "enableBastion",
  ENABLE_CLOUDFRONT_WAF: "enableCloudFrontWaf",
  ENABLE_CICD: "enableCicd",
  ENABLE_VOICE_AGENT: "enableVoiceAgent",
  IMAGE_SOURCE: "imageSource",
  CICD_SOURCE: "cicdSource",
  AMPLIFY_BRANCHES: "amplifyBranches",
  EC_USER_POOL_ID: "ecUserPoolId",
  EC_USER_POOL_CLIENT_ID: "ecUserPoolClientId",
  EC_USER_POOL_REGION: "ecUserPoolRegion",
  EC_MIGRATION_ROLE_ARN: "ecMigrationRoleArn",
  EMPATHY_MODEL_ID: "empathyModelId",
};
const BOOLEAN_KEYS = new Set([
  "SKIP_VPC_ENDPOINTS", "ENABLE_BASTION", "ENABLE_CLOUDFRONT_WAF", "ENABLE_CICD", "ENABLE_VOICE_AGENT", "DOCKER_BUILDKIT", "IDLE_MODE",
]);
const ALLOWED_KEYS = new Set([
  "AWS_ACCOUNT_ID", "AWS_REGION", "AWS_PROFILE_NAME", "DOCKER_BUILDKIT", ...Object.keys(CONTEXT_KEYS),
]);

export function parseDotenv(text) {
  const values = {};
  for (const [index, raw] of text.replace(/^\uFEFF/, "").split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const at = `line ${index + 1}`;
    const assignment = /^(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!assignment) throw new Error(`Invalid dotenv assignment at ${at}.`);
    const [, key, value] = assignment;
    if (/(?:SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|ACCESS.?KEY|PRIVATE.?KEY|API.?KEY|AUTH.?KEY|^PAT$)/i.test(key)) {
      throw new Error(`Credential-like key "${key}" is not allowed at ${at}.`);
    }
    if (!ALLOWED_KEYS.has(key)) throw new Error(`Unknown dotenv key "${key}" at ${at}.`);
    if (Object.hasOwn(values, key)) throw new Error(`Duplicate dotenv key "${key}" at ${at}.`);
    if (value.startsWith('"') || value.startsWith("'")) {
      const quoted = /^(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)')\s*(?:#.*)?$/.exec(value);
      if (!quoted) throw new Error(`Invalid quoted value for ${key} at ${at}.`);
      values[key] = (quoted[1] ?? quoted[2]).replace(/\\([\\'"])/g, "$1").trim();
    } else {
      values[key] = value.split("#", 1)[0].trim();
    }
  }
  return values;
}

function configFromEnv(values, profile) {
  const fileProfile = values.AWS_PROFILE_NAME;
  if (profile && fileProfile && profile !== fileProfile) {
    throw new Error("--profile does not match AWS_PROFILE_NAME.");
  }
  const context = {};
  for (const [key, name] of Object.entries(CONTEXT_KEYS)) {
    if (!values[key]) continue;
    context[name] = BOOLEAN_KEYS.has(key) ? envBoolean(values, key)
      : key === "SUBNET_AZS" || key === "AMPLIFY_BRANCHES" ? envList(values, key)
      : values[key];
  }
  context.githubBranch ??= "main";
  context.subnetAzs ??= ["a", "b"];
  context.imageSource ??= "asset";
  context.cicdSource ??= "codeconnections";
  context.amplifyBranches ??= [context.githubBranch];
  return {
    profile: profile ?? (fileProfile || undefined),
    account: values.AWS_ACCOUNT_ID,
    region: values.AWS_REGION,
    context,
    dockerBuildkit: envBoolean(values, "DOCKER_BUILDKIT"),
  };
}

function envBoolean(values, key) {
  if (!values[key]) return undefined;
  if (!isBoolish(values[key])) throw new Error(`${key} must be true or false.`);
  return toBool(values[key]);
}

function envList(values, key) {
  const items = values[key].split(",").map((item) => item.trim());
  if (items.some((item) => !item)) throw new Error(`${key} must be a comma-separated list without empty entries.`);
  return items;
}

export function validateConfig(config, { ci = false } = {}) {
  const errors = [];
  if (!ci && !config.profile) errors.push("--profile or AWS_PROFILE_NAME is required outside CI.");
  if (config.profile && !PROFILE_NAME.test(config.profile)) errors.push("Invalid AWS_PROFILE_NAME.");
  if (!/^\d{12}$/.test(config.account ?? "")) errors.push("AWS_ACCOUNT_ID must contain 12 digits.");
  if (!/^[a-z]{2}(-[a-z]+)+-\d$/.test(config.region ?? "")) errors.push("AWS_REGION must be an AWS region such as ca-central-1.");
  const ctx = config.context;
  for (const key of ["STACK_PREFIX", "GITHUB_REPO"]) {
    if (!ctx[CONTEXT_KEYS[key]]) errors.push(`${key} is required.`);
  }
  if (!["asset", "ecr"].includes(ctx.imageSource)) errors.push("IMAGE_SOURCE must be asset or ecr.");
  if (!["codeconnections", "pat"].includes(ctx.cicdSource)) errors.push("CICD_SOURCE must be codeconnections or pat.");
  if (ctx.enableCicd === false && ctx.imageSource !== "asset") {
    errors.push("ENABLE_CICD=false requires IMAGE_SOURCE=asset.");
  }
  if (ctx.enableVoiceAgent && (ctx.imageSource !== "asset" || !ctx.subnetPrefix)) {
    errors.push("ENABLE_VOICE_AGENT=true requires IMAGE_SOURCE=asset and Empath network mode (SUBNET_PREFIX).");
  }
  const ecKeys = ["EC_USER_POOL_ID", "EC_USER_POOL_CLIENT_ID", "EC_USER_POOL_REGION"];
  const ecSet = ecKeys.filter((key) => ctx[CONTEXT_KEYS[key]]);
  if (ecSet.length && ecSet.length !== ecKeys.length) {
    errors.push("EC_USER_POOL_ID, EC_USER_POOL_CLIENT_ID and EC_USER_POOL_REGION must be set together.");
  }
  const ecRole = ctx[CONTEXT_KEYS.EC_MIGRATION_ROLE_ARN];
  if (ecRole) {
    if (!/^arn:aws[a-z-]*:iam::\d{12}:role\/[\w+=,.@\/-]+$/.test(ecRole)) {
      errors.push("EC_MIGRATION_ROLE_ARN must be an IAM role ARN in the EC account.");
    }
    if (!ecSet.length) errors.push("EC_MIGRATION_ROLE_ARN requires the EC_USER_POOL_* keys.");
  }
  if (ctx.frontendOrigin && !isHttpsOrigin(ctx.frontendOrigin)) {
    errors.push("FRONTEND_ORIGIN must be an https origin with no path, query or fragment.");
  }
  if (ctx.subnetPrefix) {
    for (const key of ["EXISTING_VPC_ID", "EXISTING_VPC_CIDR", "SOCKET_URL"]) {
      if (!ctx[CONTEXT_KEYS[key]]) errors.push(`${key} is required when SUBNET_PREFIX is set.`);
    }
  }
  const azs = ctx.subnetAzs ?? ["a", "b"];
  if (azs.length < 2 || new Set(azs).size !== azs.length || azs.some((az) => !/^[a-z]$/.test(az))) {
    errors.push("SUBNET_AZS must contain at least two distinct AZ letters and no duplicates.");
  }
  const placeholders = [];
  collectPlaceholders(config, "", placeholders);
  for (const p of placeholders) errors.push(`Placeholder value not replaced: ${p}`);
  return errors;
}

function isHttpsOrigin(value) {
  if (!/^https:\/\/[^/?#@\s\\]+$/.test(value)) return false;
  try {
    return Boolean(new URL(value).hostname);
  } catch {
    return false;
  }
}

export function loadConfig(cdkDir, { profile, envFile, ci = false }, readFile = readFileSync) {
  const file = path.resolve(cdkDir, envFile ?? `.env.${profile}`);
  let text;
  try {
    text = readFile(file, "utf8");
  } catch {
    throw new Error(`Cannot read ${file}. Copy cdk/.env.example to the selected file and fill it in.`);
  }
  let config;
  try {
    config = configFromEnv(parseDotenv(text), profile);
  } catch (e) {
    throw new Error(`Invalid ${file}: ${e.message}`);
  }
  const errors = validateConfig(config, { ci });
  if (errors.length) throw new Error(`Invalid ${file}:\n  - ${errors.join("\n  - ")}`);
  return ci ? { ...config, profile: undefined } : config;
}

// The CDK CLI hands every `-c key=value` to the app as a string, so arrays and
// objects are JSON-encoded here and parsed back by lib/context-helpers.ts.
export function contextArgs(context) {
  const out = [];
  for (const [key, value] of Object.entries(context ?? {})) {
    if (value === undefined || value === null) continue;
    out.push("-c", `${key}=${typeof value === "string" ? value : JSON.stringify(value)}`);
  }
  return out;
}
