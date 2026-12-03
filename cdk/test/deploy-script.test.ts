import { spawnSync } from "child_process";
import * as path from "path";
import { pathToFileURL } from "url";

const scriptsDir = path.resolve(__dirname, "..", "scripts");
const url = (file: string) => pathToFileURL(path.join(scriptsDir, file)).href;

// The deploy script is plain ESM (.mjs), which jest's CommonJS transform cannot
// import, so each scenario runs in a short-lived node process and returns JSON.
function runScenario(body: string, input: unknown = {}): any {
  const script = `
    const config = await import(${JSON.stringify(url("lib/config.mjs"))});
    const runner = await import(${JSON.stringify(url("lib/runner.mjs"))});
    const input = JSON.parse(process.env.SCENARIO_INPUT);
    const result = await (async () => { ${body} })();
    process.stdout.write(JSON.stringify(result));
  `;
  const res = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    env: { ...process.env, SCENARIO_INPUT: JSON.stringify(input) },
  });
  if (res.status !== 0) throw new Error(res.stderr);
  return JSON.parse(res.stdout);
}

const account = "42".repeat(6);
const otherAccount = "91".repeat(6);
const profile = "vicai-staging";
const region = "ca-central-1";
const baseEnvFile = `AWS_ACCOUNT_ID=${account}
AWS_REGION=${region}
STACK_PREFIX=VicAI
GITHUB_REPO=GENRx2
`;
const empathEnv = "EXISTING_VPC_ID=vpc-fixture\nEXISTING_VPC_CIDR=10.0.0.0/16\n" +
  "SUBNET_PREFIX=vicai\nSOCKET_URL=wss://socket.invalid\n";
const viteEnv = {
  VITE_AWS_REGION: region,
  VITE_COGNITO_USER_POOL_ID: `${region}_TestPool`,
  VITE_COGNITO_USER_POOL_CLIENT_ID: "testclient",
  VITE_IDENTITY_POOL_ID: `${region}:a1b2c3d4-e5f6-4012-9123-123456789abc`,
  VITE_API_ENDPOINT: "https://api.invalid/staging/",
  VITE_SOCKET_URL: "wss://socket.invalid",
  VITE_APPSYNC_GRAPHQL_URL: "https://graphql.invalid/graphql",
};

// Runs main() with a fake spawn; every call is recorded.
const mainScenario = `
  const { existsSync, readdirSync } = await import("node:fs");
  const { devNull, tmpdir } = await import("node:os");
  const calls = [];
  const logs = [];
  const files = [];
  const writes = [];
  const removedTempDirs = [];
  const localEnvFs = {
    readFileSync: (file) => file.endsWith(".gitignore") ? (input.ignoreContents ?? ".env.local\\n") : input.existingLocal,
    lstatSync: () => input.existingLocal === undefined ? undefined : { isFile: () => !input.localSymlink },
    writeFileSync: (file, text, opts) => writes.push({ file, text, opts }),
    mkdtempSync: (prefix) => prefix + "temporary",
    renameSync: (from, to) => writes.push({ from, to }),
    existsSync: () => false,
    rmdirSync: (dir) => removedTempDirs.push(dir),
  };
  const run = (cmd, args, opts) => {
    if (cmd === "aws" && args[0] === "configure") {
      return input.sso ? { status: 0, stdout: input.callerAccount } : { status: 1, stdout: "" };
    }
    const call = { cmd, args, env: { ...opts.env }, cwd: opts.cwd };
    calls.push(call);
    const filter = (name) => args.find((arg) => arg.startsWith(name))?.slice(name.length);
    let response = {};
    if (cmd === "git") return { status: input.notIgnored ? 1 : 0 };
    if (args[1] === "bootstrap") {
      call.emptyDir = readdirSync(opts.cwd).length === 0;
      return { status: input.bootstrapStatus ?? 0 };
    }
    if (cmd === "aws" && args[0] === "sts") response = { Account: input.callerAccount };
    if (args[1] === "describe-secret") {
      const name = args[args.indexOf("--secret-id") + 1];
      response = { Name: name, DeletedDate: name === input.deletedSecret ? "pending" : null };
    }
    if (args[1] === "get-parameter" && args.includes("/VicAI/voiceAgentArn")) response = input.voiceArn ?? "placeholder";
    if (args[1] === "describe-vpcs") response = { Vpcs: [{ CidrBlockAssociationSet: [{ CidrBlock: "10.0.0.0/16" }] }] };
    if (args[1] === "describe-subnets") {
      const name = filter("Name=tag:Name,Values=");
      response = { Subnets: [{
        SubnetId: name, CidrBlock: "10.0.1.0/24",
        AvailabilityZoneId: name.includes("-front-") ? "cac1-az3" : (input.backendAzId ?? "cac1-az4"),
      }] };
    }
    if (args[1] === "describe-route-tables") {
      const subnet = filter("Name=association.subnet-id,Values=");
      const state = input.noFrontRoute && subnet?.includes("-front-") ? "blackhole" : "active";
      response = { RouteTables: subnet && (input.mainRoutes || (input.mainFrontRoutes && subnet.includes("-front-")))
        ? [] : [{ Routes: [{ DestinationCidrBlock: "0.0.0.0/0", State: state }] }] };
    }
    if (args[1] === "describe-vpc-endpoints") response = { VpcEndpoints: input.endpoints ?? [] };
    if (args[1] === "get-account-settings") response = input.unreserved ?? 200;
    if (args[1] === "get-function-configuration" && input.existingFunction) response = "VicAI-Api-TextGenLambdaDockerFunction";
    if (args[1] === "set-stack-policy" && input.stackPolicyFails) return { status: 254, stdout: "", stderr: "AccessDenied" };
    if (args[1] === "describe-stacks" && args.includes("Stacks[0].StackStatus") && input.noAmplifyStack) {
      return { status: 254, stdout: "", stderr: "Stack with id VicAI-Amplify does not exist" };
    }
    // AWS returns a list (or null) of outputs, never an object.
    if (args[1] === "describe-stacks") response = [];
    if (args[1] === "describe-stacks" && args.includes("VicAI-Api")) response = input.existingApi ? "synthetic-stack-id" : null;
    if (args[1] === "describe-stacks" && args.includes("VicAI-Amplify") && !input.noAppId) {
      response = [{ OutputKey: "AmplifyAppId", OutputValue: "app" }];
    }
    if (args[1] === "get-app") response = input.viteEnv;
    if (input.argv[0] === "local-env" && args[1] === "describe-stacks" && args.includes("VicAI-EcsSocket")) {
      response = [{ OutputKey: "NetworkLoadBalancerDnsName", OutputValue: "internal-nlb.elb.invalid" }];
    }
    if (args[1] === "describe-instances") {
      response = { Reservations: [{ Instances: input.noBastion ? [] : [{
        InstanceId: "i-abcdef123456789ab", State: { Name: input.bastionState ?? "running" },
      }] }] };
    }
    if (args[1] === "start-job") {
      if (args.includes(input.failedRelease)) return { status: 1, stderr: "release failed" };
      response = { jobSummary: { jobId: "job-test" } };
    }
    return { status: 0, stdout: JSON.stringify(response), stderr: "" };
  };
  const code = await runner.main(input.argv, {
    run,
    log: (m) => logs.push(m),
    env: input.env,
    cdkDir: "/cdk",
    nodePath: "node",
    listEnvFiles: () => [".env.example", ".env.vicai-staging"],
    readFile: (file) => { files.push(file); return input.text; },
    localEnvFs,
  });
  const bootstrap = calls.find(({ args }) => args[1] === "bootstrap");
  return { code, calls, logs, files, writes, removedTempDirs, devNull, tmpDir: tmpdir(),
    bootstrapDirRemoved: bootstrap && !existsSync(bootstrap.cwd) };
`;

describe("deploy script config validation", () => {
  it("parses BOM, CRLF, comments, export and quotes without interpolating values", () => {
    const parsed = runScenario("return config.parseDotenv(input.text);", {
      text: "\uFEFF# comment\r\nexport GITHUB_BRANCH = 'release#candidate' # trailing comment\r\n" +
        'GITHUB_REPO="literal-${GITHUB_BRANCH}"\r\nFRONTEND_ORIGIN= # optional\r\n',
    });
    expect(parsed).toEqual({ GITHUB_BRANCH: "release#candidate", GITHUB_REPO: "literal-${GITHUB_BRANCH}", FRONTEND_ORIGIN: "" });
  });

  it.each([
    ["ENABLE_CI_CD=false", /Unknown dotenv key/],
    ["AWS_SECRET_ACCESS_KEY=never-log-this", /Credential-like key/],
    ["GITHUB_REPO=duplicate", /Duplicate dotenv key/],
    ["FRONTEND_ORIGIN=https://ui.invalid/path", /FRONTEND_ORIGIN/],
    ["AMPLIFY_BRANCHES=main,REPLACE_ME", /Placeholder/],
    ["ENABLE_CICD=false\nIMAGE_SOURCE=ecr", /requires IMAGE_SOURCE=asset/],
    ["ENABLE_VOICE_AGENT=yes", /must be true or false/],
    ["IDLE_MODE=yes", /IDLE_MODE must be true or false/],
    ["ENABLE_VOICE_AGENT=true", /requires IMAGE_SOURCE=asset and Empath network mode/],
    [`${empathEnv}ENABLE_VOICE_AGENT=true\nIMAGE_SOURCE=ecr`, /requires IMAGE_SOURCE=asset and Empath network mode/],
    ["IMAGE_SOURCE=invalid", /IMAGE_SOURCE must be/],
    ["CICD_SOURCE=invalid", /CICD_SOURCE must be/],
  ])("rejects invalid dotenv data (%s) before spawning anything", (line, error) => {
    const { code, calls, logs } = runScenario(mainScenario, {
      argv: ["synth", "--profile", profile], text: baseEnvFile + line, env: {},
    });
    expect(code).toBe(1);
    expect(calls).toEqual([]);
    expect(logs.join("\n")).toMatch(error);
    expect(logs.join("\n")).not.toContain("never-log-this");
  });

  it.each(["true", "false"])("passes IDLE_MODE=%s to CDK as idleMode", (idleMode) => {
    const { code, calls } = runScenario(mainScenario, {
      argv: ["synth", "--profile", profile], text: `${baseEnvFile}IDLE_MODE=${idleMode}\n`, env: {},
    });
    expect(code).toBe(0);
    const args = calls[0].args as string[];
    expect(args[args.indexOf(`idleMode=${idleMode}`) - 1]).toBe("-c");
  });

  it("passes the empathy judge profile override to CDK", () => {
    const model = "us.anthropic.claude-haiku-5-5";
    const { code, calls } = runScenario(mainScenario, {
      argv: ["synth", "--profile", profile], text: `${baseEnvFile}EMPATHY_MODEL_ID=${model}\n`, env: {},
    });
    expect(code).toBe(0);
    const args = calls[0].args as string[];
    expect(args[args.indexOf(`empathyModelId=${model}`) - 1]).toBe("-c");
  });

  describe("EC user migration context", () => {
    const ec = "EC_USER_POOL_ID=ca-central-1_AbC123dEf\nEC_USER_POOL_CLIENT_ID=3n4b5urk1ft4fl3mg5e62d9ado\nEC_USER_POOL_REGION=ca-central-1\n";

    it("passes all three EC keys to CDK as context", () => {
      const { code, calls } = runScenario(mainScenario, {
        argv: ["synth", "--profile", profile], text: baseEnvFile + ec, env: {},
      });
      expect(code).toBe(0);
      const args = calls[0].args as string[];
      for (const pair of ["ecUserPoolId=ca-central-1_AbC123dEf", "ecUserPoolClientId=3n4b5urk1ft4fl3mg5e62d9ado", "ecUserPoolRegion=ca-central-1"]) {
        expect(args[args.indexOf(pair) - 1]).toBe("-c");
      }
    });

    it("passes no EC context when the keys are unset or empty", () => {
      const { code, calls } = runScenario(mainScenario, {
        argv: ["synth", "--profile", profile], text: `${baseEnvFile}EC_USER_POOL_ID=\n`, env: {},
      });
      expect(code).toBe(0);
      expect((calls[0].args as string[]).some((a) => a.startsWith("ecUserPool"))).toBe(false);
    });

    it("rejects a partial EC configuration before spawning anything", () => {
      const { code, calls, logs } = runScenario(mainScenario, {
        argv: ["synth", "--profile", profile], text: `${baseEnvFile}EC_USER_POOL_ID=ca-central-1_AbC123dEf\n`, env: {},
      });
      expect(code).toBe(1);
      expect(calls).toEqual([]);
      expect(logs.join("\n")).toMatch(/must be set together/);
    });

    it("passes the optional EC role ARN as context and validates it", () => {
      const role = "arn:aws:iam::222222222222:role/vicai-ec-migration-lookup";
      const ok = runScenario(mainScenario, {
        argv: ["synth", "--profile", profile], text: `${baseEnvFile}${ec}EC_MIGRATION_ROLE_ARN=${role}\n`, env: {},
      });
      expect(ok.code).toBe(0);
      const args = ok.calls[0].args as string[];
      expect(args[args.indexOf(`ecMigrationRoleArn=${role}`) - 1]).toBe("-c");

      for (const text of [`${baseEnvFile}${ec}EC_MIGRATION_ROLE_ARN=nope\n`, `${baseEnvFile}EC_MIGRATION_ROLE_ARN=${role}\n`]) {
        const bad = runScenario(mainScenario, { argv: ["synth", "--profile", profile], text, env: {} });
        expect(bad.code).toBe(1);
        expect(bad.calls).toEqual([]);
      }
    });
  });

  describe("automatic voice preflight", () => {
    it.each([
      ["ca-central-1", "cac1-az4", 0, /\[ OK \].*Backend subnet .*supported AgentCore AZ ID/],
      ["ca-central-1", "cac1-az3", 1, /\[FAIL\].*Backend subnet .*got cac1-az3/],
      ["us-west-2", "usw2-az1", 0, /\[WARN\].*No support table entry/],
    ] as const)("checks backend AZ IDs for %s / %s", (testRegion, backendAzId, expectedCode, message) => {
      const { code, calls, logs } = runScenario(mainScenario, {
        argv: ["preflight", "--profile", profile], callerAccount: account, env: {}, backendAzId,
        text: baseEnvFile.replace(region, testRegion) + empathEnv + "ENABLE_VOICE_AGENT=true\n",
      });
      expect(code).toBe(expectedCode);
      expect(logs.join("\n")).toMatch(message);
      expect(calls.some(({ args }: { args: string[] }) => args.includes("/VicAI/voiceAgentArn"))).toBe(false);
    });
  });

  describe("local-env", () => {
    const local = (extra: object = {}, flags: string[] = []) => runScenario(mainScenario, {
      argv: ["local-env", "--profile", profile, ...flags], callerAccount: account, env: {},
      text: baseEnvFile, viteEnv, ...extra,
    });

    it("verifies the account first, then writes only the seven app variables without logging values", () => {
      const { code, calls, logs, writes } = local({ viteEnv: { ...viteEnv, VITE_UNEXPECTED: "never-write" } });
      expect(code).toBe(0);
      expect(calls.filter(({ cmd }: { cmd: string }) => cmd === "aws").map(({ args }: { args: string[] }) => args.slice(0, 2)))
        .toEqual([["sts", "get-caller-identity"], ["cloudformation", "describe-stacks"], ["amplify", "get-app"]]);
      expect(calls[3].args).toEqual(expect.arrayContaining(["--app-id", "app", "--profile", profile, "--region", region]));
      expect(writes).toHaveLength(1);
      expect(writes[0].file).toMatch(/frontend[\\/]\.env\.local$/);
      const [header, ...lines] = writes[0].text.trimEnd().split("\n");
      expect(header).toBe("# Generated by VicAI local-env. Do not edit.");
      expect(Object.fromEntries(lines.map((line: string) => line.split("=")))).toEqual(viteEnv);
      for (const value of Object.values(viteEnv)) expect(logs.join("\n")).not.toContain(value);
      const blocked = local({ callerAccount: otherAccount });
      expect(blocked.code).toBe(1);
      expect(blocked.calls).toHaveLength(1);
      expect(blocked.writes).toEqual([]);
    });

    it.each([
      [{ notIgnored: true }, /untracked and ignored/],
      [{ ignoreContents: "" }, /untracked and ignored/],
      [{ existingLocal: "# handwritten" }, /use --force/],
      [{ existingLocal: "", localSymlink: true }, /not a regular file/],
      [{ viteEnv: { ...viteEnv, VITE_API_ENDPOINT: "https://bad.invalid/${never-log}" } }, /valid VITE_API_ENDPOINT/],
      [{ viteEnv: { ...viteEnv, VITE_IDENTITY_POOL_ID: undefined } }, /valid VITE_IDENTITY_POOL_ID/],
    ] as const)("does not write unsafe or invalid inputs (%j)", (extra, message) => {
      const { code, logs, writes } = local(extra);
      expect(code).toBe(1);
      expect(writes).toEqual([]);
      expect(logs.join("\n")).toMatch(message);
      expect(logs.join("\n")).not.toContain("never-log");
    });

    it.each([
      ["# handwritten", ["--force"]],
      ["# Generated by VicAI local-env. Do not edit.\r\n", []],
    ] as const)("replaces an authorized existing file (%j)", (existingLocal, flags) => {
      const { code, writes, removedTempDirs } = local({ existingLocal }, [...flags]);
      expect(code).toBe(0);
      expect(writes[1].to).toMatch(/frontend[\\/]\.env\.local$/);
      expect(removedTempDirs).toHaveLength(1);
    });

    it.each([
      ["running", [], 8080],
      ["stopped", ["--port", "8020"], 8020],
    ] as const)("prints but does not execute the tunnel commands for a %s bastion", (bastionState, flags, port) => {
      const { code, calls, writes, logs } = local({ bastionState }, ["--tunnel", ...flags]);
      expect(code).toBe(0);
      expect(writes[0].text).toContain(`VITE_SOCKET_URL=ws://localhost:${port}\n`);
      const bastion = calls.find(({ args }: { args: string[] }) => args.includes("describe-instances"));
      expect(bastion.args).toEqual(expect.arrayContaining([
        "Name=tag:Name,Values=bastion", "Name=tag:aws:cloudformation:stack-name,Values=VicAI-VpcStack",
      ]));
      expect(logs).toContain(`VicAI bastion state: ${bastionState}.`);
      const start = `aws ec2 start-instances --instance-ids i-abcdef123456789ab --profile ${profile} --region ${region}`;
      if (bastionState === "stopped") expect(logs).toContain(start);
      else expect(logs).not.toContain(start);
      expect(logs).toContain("aws ssm start-session --target i-abcdef123456789ab " +
        "--document-name AWS-StartPortForwardingSessionToRemoteHost " +
        `--parameters "host=internal-nlb.elb.invalid,portNumber=80,localPortNumber=${port}" --profile ${profile} --region ${region}`);
      expect(calls.some(({ args }: { args: string[] }) => args.includes("start-instances") || args.includes("start-session"))).toBe(false);
    });

    it("refuses a tunnel without a bastion or a valid port", () => {
      const missing = local({ noBastion: true }, ["--tunnel"]);
      expect(missing.code).toBe(1);
      expect(missing.logs.join("\n")).toMatch(/exactly one VicAI bastion/);
      expect(missing.writes).toEqual([]);
      for (const flags of [["--tunnel", "--port", "65536"], ["--port", "8020"]]) {
        const invalid = local({}, flags);
        expect(invalid.code).toBe(1);
        expect(invalid.calls).toEqual([]);
      }
    });
  });

  it("JSON-encodes non-string context values for -c", () => {
    const args = runScenario("return config.contextArgs(input.context);", {
      context: { StackPrefix: "VicAI", enableCicd: false, amplifyBranches: ["main"] },
    });
    expect(args).toEqual(["-c", "StackPrefix=VicAI", "-c", "enableCicd=false", "-c", 'amplifyBranches=["main"]']);
  });
});

describe("deploy script safety", () => {
  it("aborts a mutating action on account mismatch before running cdk", () => {
    const { code, calls, logs } = runScenario(mainScenario, {
      argv: ["deploy", "--profile", profile],
      text: baseEnvFile,
      callerAccount: otherAccount,
      env: {},
    });
    expect(code).toBe(1);
    expect(logs.join("\n")).toMatch(/Account mismatch/);
    expect(calls).toHaveLength(1);
    expect(calls[0].args.slice(0, 2)).toEqual(["sts", "get-caller-identity"]);
    expect(calls[0].args).toEqual(expect.arrayContaining(["--profile", profile]));
  });

  it("refuses to run with a placeholder config and never calls AWS", () => {
    const { code, calls, logs } = runScenario(mainScenario, {
      argv: ["deploy", "--profile", profile],
      text: baseEnvFile.replace(account, "<AWS_ACCOUNT_ID>"),
      env: {},
    });
    expect(code).toBe(1);
    expect(logs.join("\n")).toMatch(/Placeholder/);
    expect(calls).toHaveLength(0);
  });

  it("strips ambient credentials and pins account/region/profile for cdk diff", () => {
    const { code, calls } = runScenario(mainScenario, {
      argv: ["diff", "--profile", profile],
      text: baseEnvFile,
      callerAccount: account,
      env: {
        PATH: "/bin",
        AWS_ACCESS_KEY_ID: "AKIAEXAMPLE",
        AWS_SECRET_ACCESS_KEY: "secret",
        AWS_SESSION_TOKEN: "token",
        AWS_PROFILE: "other",
        aws_default_profile: "other",
        aws_endpoint_url: "ignored",
        Aws_Endpoint_Url_Sts: "ignored",
        aws_config_file: "ignored",
        aws_shared_credentials_file: "ignored",
        aws_ca_bundle: "ignored",
        aws_role_arn: "ignored",
        aws_web_identity_token_file: "ignored",
        aws_container_credentials_full_uri: "ignored",
        aws_container_credentials_relative_uri: "ignored",
        cdk_context_json: "ignored",
        cdk_default_account: "ignored",
        aws_region: "ignored",
        aws_ignore_configured_endpoint_urls: "ignored",
      },
    });
    expect(code).toBe(0);
    const sts = calls[0];
    const cdk = calls[1];
    for (const call of [sts, cdk]) {
      expect(call.env).toEqual({
        PATH: "/bin",
        CDK_DEFAULT_ACCOUNT: account,
        CDK_DEFAULT_REGION: region,
        AWS_REGION: region,
        AWS_DEFAULT_REGION: region,
        AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: "true",
      });
    }
    expect(cdk.env.CDK_DEFAULT_ACCOUNT).toBe(account);
    expect(cdk.env.CDK_DEFAULT_REGION).toBe(region);
    expect(cdk.args).toEqual(expect.arrayContaining([
      "diff", "--all", "--profile", profile, `expectedAccount=${account}`, `expectedRegion=${region}`,
    ]));
    expect(cdk.args.at(-1)).toBe("--no-change-set");
  });

  it("keeps credentials and omits --profile with --ci", () => {
    const { code, calls } = runScenario(mainScenario, {
      argv: ["diff", "--env-file", ".env.ci", "--ci"],
      text: baseEnvFile,
      callerAccount: account,
      env: {
        AWS_ACCESS_KEY_ID: "test-key", AWS_SECRET_ACCESS_KEY: "test-secret", AWS_SESSION_TOKEN: "test-token",
        aws_session_token: "ignored", AWS_PROFILE: "ambient", AWS_SECURITY_TOKEN: "ignored",
      },
    });
    expect(code).toBe(0);
    expect(calls[0].env.AWS_ACCESS_KEY_ID).toBe("test-key");
    expect(calls[0].env.AWS_SECRET_ACCESS_KEY).toBe("test-secret");
    expect(calls[0].env.AWS_SESSION_TOKEN).toBe("test-token");
    expect(calls[0].env.aws_session_token).toBeUndefined();
    expect(calls[0].env.AWS_SECURITY_TOKEN).toBeUndefined();
    expect(calls[0].env.AWS_PROFILE).toBeUndefined();
    expect(calls[0].args).not.toContain("--profile");
    expect(calls[1].args).not.toContain("--profile");
  });

  it.each([
    [["--profile", profile], /--ci cannot be combined with --profile/],
    [["--env-file", "ci-deploy"], /--ci requires AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_SESSION_TOKEN/],
  ] as const)("rejects invalid CI credentials or arguments (%j) without spawning", (flags, error) => {
    const { code, calls, logs } = runScenario(mainScenario, {
      argv: ["diff", "--ci", ...flags], text: baseEnvFile, env: { AWS_ACCESS_KEY_ID: "test-key" },
    });
    expect(code).toBe(1);
    expect(calls).toEqual([]);
    expect(logs.join("\n")).toMatch(error);
  });

  it("synth needs no AWS call and passes context as repeated -c", () => {
    const { code, calls, files, devNull } = runScenario(mainScenario, {
      argv: ["synth", "--profile", profile],
      text: baseEnvFile + "GITHUB_BRANCH=staging\nSUBNET_AZS=\nENABLE_CICD=false\nFRONTEND_ORIGIN=\n",
      env: { AWS_SESSION_TOKEN: "token" },
    });
    expect(code).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0].cmd).toBe("node");
    expect(path.basename(files[0])).toBe(`.env.${profile}`);
    expect(calls[0].args).toEqual(expect.arrayContaining([
      "synth", "--no-lookups", "-c", "StackPrefix=VicAI", "githubBranch=staging", 'amplifyBranches=["staging"]',
      'subnetAzs=["a","b"]', "imageSource=asset", "cicdSource=codeconnections", "enableCicd=false",
    ]));
    expect(calls[0].args.some((arg: string) => arg.startsWith("frontendOrigin="))).toBe(false);
    expect(calls[0].env.AWS_SESSION_TOKEN).toBeUndefined();
    expect(calls[0].env.AWS_CONFIG_FILE).toBe(devNull);
    expect(calls[0].env.AWS_SHARED_CREDENTIALS_FILE).toBe(devNull);
    expect(calls[0].env.AWS_EC2_METADATA_DISABLED).toBe("true");
  });

  it.each([true, false])("hides stale static keys from CDK only for SSO profiles (sso=%s)", (sso) => {
    const { code, calls, devNull } = runScenario(mainScenario, {
      argv: ["diff", "--profile", profile], text: baseEnvFile, env: {}, callerAccount: account, sso,
    });
    expect(code).toBe(0);
    const cdk = calls.find(({ cmd }: any) => cmd === "node");
    const identities = calls.filter(({ args }: any) => args[0] === "sts");
    expect(cdk.env.AWS_SHARED_CREDENTIALS_FILE).toBe(sso ? devNull : undefined);
    expect(identities).toHaveLength(sso ? 2 : 1);
    expect(identities.at(-1).env.AWS_SHARED_CREDENTIALS_FILE).toBe(cdk.env.AWS_SHARED_CREDENTIALS_FILE);
  });

  it.each([
    [["--env-file", ".env.override"], 0, ""],
    [["--profile", profile, "--env-file", ".env.override"], 1, "does not match"],
  ] as const)("uses the override file and checks its profile (%j)", (args, expected, message) => {
    const { code, calls, logs, files } = runScenario(mainScenario, {
      argv: ["diff", ...args], text: baseEnvFile + "AWS_PROFILE_NAME=other-profile\n", callerAccount: account, env: {},
    });
    expect(code).toBe(expected);
    expect(path.basename(files[0])).toBe(".env.override");
    if (expected === 0) expect(calls[0].args).toEqual(expect.arrayContaining(["--profile", "other-profile"]));
    else {
      expect(calls).toEqual([]);
      expect(logs.join("\n")).toContain(message);
    }
  });

  it("prints usage and available env files instead of choosing a default profile", () => {
    const { code, calls, logs, files } = runScenario(mainScenario, {
      argv: ["deploy"], env: { AWS_PROFILE: "ambient" },
    });
    expect(code).toBe(1);
    expect(calls).toEqual([]);
    expect(files).toEqual([]);
    expect(logs.join("\n")).toMatch(/Usage:[\s\S]*\.env\.vicai-staging/);
  });

  it("detects an npm-consumed profile even with an env-file override", () => {
    const { code, calls, logs } = runScenario(mainScenario, {
      argv: ["deploy", "--env-file", ".env.override"], env: { npm_config_profile: profile },
    });
    expect(code).toBe(1);
    expect(calls).toEqual([]);
    expect(logs.join("\n")).toContain(`npm run deploy -- --profile ${profile}`);
  });

  it.each(["deploy", "diff", "synth", "preflight", "bootstrap"])("shows the npm correction for %s", (action) => {
    const { code, calls, logs } = runScenario(mainScenario, {
      argv: [action, "vicai-stg"], env: { npm_config_profile: "true" },
    });
    expect(code).toBe(1);
    expect(calls).toEqual([]);
    expect(logs).toEqual([`ERROR: npm consumed --profile. Use: npm run ${action} -- --profile vicai-stg`]);
  });

  it.each([
    ["deploy", "--profile=other"], ["deploy", "-cStackPrefix=wrong"], ["deploy", "--app"],
    ["deploy", "--concurrency=9"], ["deploy", "--concurrency"], ["deploy", "--strict"],
    ["deploy", "--verbose=false"], ["diff", "--change-set"], ["diff", "--no-rollback"], ["diff", "stack"],
  ])(
    "rejects %s CDK option %s before running CDK or AWS",
    (action, flag) => {
      const { code, calls, logs } = runScenario(mainScenario, { argv: [action, "--profile", profile, "--", flag], env: {} });
      expect(code).toBe(1);
      expect(calls).toEqual([]);
      expect(logs.join("\n")).toContain(`Extra CDK argument not allowed for ${action}`);
    },
  );

  it.each([0, 7])("bootstraps outside the app and cleans up on exit %i", (bootstrapStatus) => {
    const setup = { text: baseEnvFile + "ENABLE_CLOUDFRONT_WAF=false\n", callerAccount: account, env: {} };
    const { code, calls, bootstrapDirRemoved, tmpDir } = runScenario(mainScenario, {
      ...setup, argv: ["bootstrap", "--profile", profile], bootstrapStatus,
    });
    expect(code).toBe(bootstrapStatus);
    expect(calls[0].args.slice(0, 2)).toEqual(["sts", "get-caller-identity"]);
    expect(calls[1].args.slice(1)).toEqual(["bootstrap", `aws://${account}/${region}`, "--profile", profile, "--app="]);
    expect(calls[1].emptyDir).toBe(true);
    expect(path.dirname(calls[1].cwd)).toBe(tmpDir);
    expect(bootstrapDirRemoved).toBe(true);
  });

  it("disallows passthrough for synth", () => {
    const setup = { text: baseEnvFile, callerAccount: account, env: {} };
    const synth = runScenario(mainScenario, { ...setup, argv: ["synth", "--profile", profile, "--", "--quiet"] });
    expect(synth.code).toBe(1);
    expect(synth.calls).toEqual([]);
  });
});

describe("deploy preflight", () => {
  const network = baseEnvFile + "EXISTING_VPC_ID=test-vpc\nEXISTING_VPC_CIDR=10.0.0.0/16\n" +
    "SUBNET_PREFIX=network\nSUBNET_AZS=a,b\nSOCKET_URL=wss://socket.invalid\n";

  it("blocks deploy if the GitHub branch is missing or the front route is blackholed", () => {
    const { code, calls, logs } = runScenario(mainScenario, {
      argv: ["deploy", "--profile", profile], text: network + "GITHUB_BRANCH=staging\nAMPLIFY_BRANCHES=main\n",
      callerAccount: account, env: {}, noFrontRoute: true,
    });
    const output = logs.join("\n");
    expect(code).toBe(1);
    expect(calls.some(({ cmd }: { cmd: string }) => cmd === "node")).toBe(false);
    expect(output).toContain("[FAIL] Amplify branches include GITHUB_BRANCH");
    expect(output).toContain("[FAIL] Front subnet");
    expect(output).toContain("[WARN] SSM parameter /VicAI/voiceAgentArn is a placeholder");
  });

  it("accepts implicit main-table routes for front subnets, but not backend subnets", () => {
    const { code, logs } = runScenario(mainScenario, {
      argv: ["preflight", "--profile", profile], text: network, callerAccount: account, env: {},
      mainRoutes: true, voiceArn: "arn:synthetic:runtime",
    });
    expect(code).toBe(1);
    expect(logs.join("\n")).toContain("[ OK ] Front subnet");
    expect(logs.join("\n")).toMatch(/\[FAIL\] Backend subnet .* explicit route table association/);
    expect(logs.join("\n")).not.toContain("arn:synthetic:runtime");
  });

  it("filters subnet lookups by AZ and checks distinct letters before spawning", () => {
    const setup = { argv: ["preflight", "--profile", profile], callerAccount: account, env: {} };
    const rejected = runScenario(mainScenario, { ...setup, text: network.replace("a,b", "a,a") });
    expect(rejected.code).toBe(1);
    expect(rejected.calls).toEqual([]);
    expect(rejected.logs.join("\n")).toContain("two distinct AZ letters");
    const accepted = runScenario(mainScenario, { ...setup, text: network, mainFrontRoutes: true });
    expect(accepted.code).toBe(0);
    const subnets = accepted.calls.filter(({ args }: { args: string[] }) => args[1] === "describe-subnets");
    expect(subnets).toHaveLength(4);
    for (const { args } of subnets) {
      const az = args.find((arg: string) => arg.startsWith("Name=tag:Name,Values=")).slice(-1);
      expect(args).toContain(`Name=availability-zone,Values=${region}${az}`);
    }
  });

  it.each([false, true])("checks endpoint ownership (stack-owned: %s)", (owned) => {
    const { code } = runScenario(mainScenario, {
      argv: ["preflight", "--profile", profile], text: network, callerAccount: account, env: {},
      endpoints: [{
        ServiceName: `com.amazonaws.${region}.ssm`, PrivateDnsEnabled: true,
        Tags: [{ Key: "aws:cloudformation:stack-name", Value: owned ? "VicAI-VpcStack" : "OtherStack" }],
      }],
    });
    expect(code).toBe(owned ? 0 : 1);
  });

  it("fails for a secret scheduled for deletion without reading any value", () => {
    const { code, calls, logs } = runScenario(mainScenario, {
      argv: ["preflight", "--profile", profile], text: network, callerAccount: account, env: {},
      deletedSecret: "PIPTSecrets",
    });
    expect(code).toBe(1);
    expect(logs.join("\n")).toContain("Secret PIPTSecrets exists — scheduled for deletion");
    const secrets = calls.filter(({ args }: { args: string[] }) => args[0] === "secretsmanager");
    expect(secrets).toHaveLength(3);
    expect(secrets.every(({ args }: { args: string[] }) => args[1] === "describe-secret")).toBe(true);
  });

  it.each([[100, false, 1], [135, false, 0], [100, true, 0], [99, true, 1]])(
    "checks unreserved concurrency %i (redeploy: %s)",
    (unreserved, existingFunction, expected) => {
      const { code, calls } = runScenario(mainScenario, {
        argv: ["preflight", "--profile", profile], text: network, callerAccount: account, env: {},
        unreserved, existingFunction,
      });
      expect(code).toBe(expected);
      expect(calls.find(({ args }: { args: string[] }) => args[1] === "get-account-settings").args)
        .toContain("AccountLimit.UnreservedConcurrentExecutions");
    },
  );

  it.each([false, true])("gates ECR mode on an existing API stack (exists: %s)", (existingApi) => {
    const { code } = runScenario(mainScenario, {
      argv: ["preflight", "--profile", profile], text: network + "IMAGE_SOURCE=ecr\n",
      callerAccount: account, env: {}, existingApi,
    });
    expect(code).toBe(existingApi ? 0 : 1);
  });
});

describe("Amplify app protection", () => {
  const deploy = (extra: object = {}) => runScenario(mainScenario, {
    argv: ["deploy", "--profile", profile, "--no-frontend"], text: baseEnvFile, callerAccount: account, env: {}, ...extra,
  });
  const index = (calls: { cmd: string; args: string[] }[], pred: (c: { cmd: string; args: string[] }) => boolean) =>
    calls.findIndex(pred);

  it("denies CloudFormation updates to the Amplify app before CDK deploys", () => {
    const { code, calls, logs } = deploy();
    expect(code).toBe(0);
    const policyAt = index(calls, ({ args }) => args[1] === "set-stack-policy");
    const cdkAt = index(calls, ({ cmd }) => cmd === "node");
    expect(policyAt).toBeGreaterThan(-1);
    expect(policyAt).toBeLessThan(cdkAt);
    const args = calls[policyAt].args;
    expect(args).toEqual(expect.arrayContaining(["--stack-name", "VicAI-Amplify", "--profile", profile, "--region", region]));
    const policy = JSON.parse(args[args.indexOf("--stack-policy-body") + 1]);
    expect(policy.Statement).toContainEqual(expect.objectContaining({
      Effect: "Deny", Action: "Update:*", Condition: { StringEquals: { ResourceType: ["AWS::Amplify::App"] } },
    }));
    expect(policy.Statement).toContainEqual({ Effect: "Allow", Action: "Update:*", Principal: "*", Resource: "*" });
    expect(logs.join("\n")).toContain("Protected the Amplify app in VicAI-Amplify");
  });

  it("lets the first deploy create the app", () => {
    const { code, calls, logs } = deploy({ noAmplifyStack: true });
    expect(code).toBe(0);
    expect(calls.some(({ args }: { args: string[] }) => args[1] === "set-stack-policy")).toBe(false);
    expect(calls.some(({ cmd }: { cmd: string }) => cmd === "node")).toBe(true);
    expect(logs.join("\n")).toContain("does not exist yet");
  });

  it("does not deploy if the app cannot be protected", () => {
    const { code, calls, logs } = deploy({ stackPolicyFails: true });
    expect(code).toBe(1);
    expect(calls.some(({ cmd }: { cmd: string }) => cmd === "node")).toBe(false);
    expect(logs.join("\n")).toContain("Could not protect the Amplify app");
  });

  it("leaves read-only actions alone", () => {
    const { calls } = runScenario(mainScenario, {
      argv: ["diff", "--profile", profile], text: baseEnvFile, callerAccount: account, env: {},
    });
    expect(calls.some(({ args }: { args: string[] }) => args[1] === "set-stack-policy")).toBe(false);
  });
});

describe("post-deploy frontend releases", () => {
  it.each([undefined, "staging"])("reports pending jobs and fails if a requested release didn't start (%s)", (failedRelease) => {
    const { code, calls, logs } = runScenario(mainScenario, {
      argv: ["deploy", "--profile", profile, "--", "--no-rollback", "--concurrency=8", "--verbose"],
      text: baseEnvFile + "AMPLIFY_BRANCHES=main,staging\n", callerAccount: account, env: {}, failedRelease,
    });
    expect(calls.find(({ cmd }: { cmd: string }) => cmd === "node").args.slice(-3))
      .toEqual(["--no-rollback", "--concurrency=8", "--verbose"]);
    expect(code).toBe(failedRelease ? 1 : 0);
    expect(logs.join("\n")).toContain("Started Amplify RELEASE job job-test for branch main; the release is pending.");
    if (failedRelease) expect(logs.join("\n")).toContain("Infrastructure deployed, but the frontend release did not start for: staging.");
  });

  it.each([false, true])("handles a missing Amplify app ID (frontend skipped: %s)", (noFrontend) => {
    const { code, calls, logs } = runScenario(mainScenario, {
      argv: ["deploy", "--profile", profile, ...(noFrontend ? ["--no-frontend"] : [])],
      text: baseEnvFile, callerAccount: account, env: {}, noAppId: true,
    });
    expect(code).toBe(noFrontend ? 0 : 1);
    expect(calls.some(({ args }: { args: string[] }) => args[1] === "start-job")).toBe(false);
    if (!noFrontend) expect(logs.join("\n")).toContain("Infrastructure deployed, but the frontend release did not start");
  });
});
