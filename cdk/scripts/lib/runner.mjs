import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { contextArgs, isMutating, listEnvFiles, loadConfig, parseArgs } from "./config.mjs";
import { runLocalEnv } from "./local-env.mjs";
import {
  assertAccount,
  buildChildEnv,
  createAws,
  getIdentity,
  runPreflight,
  summarize,
} from "./preflight.mjs";

// Spawns a program directly (never through a shell string).
export function defaultRun(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    env: opts.env,
    cwd: opts.cwd,
    encoding: "utf8",
    stdio: opts.inherit ? "inherit" : "pipe",
    shell: false,
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "", error: res.error };
}

function outputValue(outputs, key) {
  const hit = (outputs ?? []).find((o) => o.OutputKey === key || o.OutputKey.startsWith(key));
  return hit?.OutputValue;
}

// The Amplify app's GitHub connection is managed in the console (Amplify GitHub App), not by CDK.
// Any CloudFormation update to the app would resend the stored token and repository URL, so a stack
// policy denies all updates to it: a deploy that would change the app fails instead of overwriting.
export const AMPLIFY_STACK_POLICY = JSON.stringify({
  Statement: [
    { Effect: "Allow", Action: "Update:*", Principal: "*", Resource: "*" },
    {
      Effect: "Deny", Action: "Update:*", Principal: "*", Resource: "*",
      Condition: { StringEquals: { ResourceType: ["AWS::Amplify::App"] } },
    },
  ],
});

function protectAmplifyApp({ run, env, config, ci, log }) {
  const aws = createAws({ run, env, config, ci });
  const stackName = `${config.context.StackPrefix}-Amplify`;
  const existing = aws.call(["cloudformation", "describe-stacks", "--stack-name", stackName, "--query", "Stacks[0].StackStatus"]);
  if (!existing.ok) {
    if (/does not exist/.test(existing.stderr)) {
      log(`${stackName} does not exist yet; CDK will create the Amplify app. Protect it after connecting GitHub.`);
      return;
    }
    throw new Error(`Could not check ${stackName} before deploying: ${existing.stderr}`);
  }
  const set = aws.call(["cloudformation", "set-stack-policy", "--stack-name", stackName, "--stack-policy-body", AMPLIFY_STACK_POLICY]);
  if (!set.ok) throw new Error(`Could not protect the Amplify app in ${stackName}; not deploying: ${set.stderr}`);
  log(`Protected the Amplify app in ${stackName}: CloudFormation will refuse to update it.`);
}

function postDeploy({ run, env, config, ci, noFrontend, log }) {
  const aws = createAws({ run, env, config, ci });
  const prefix = config.context.StackPrefix;
  const stackOutputs = (stack) =>
    aws.call(["cloudformation", "describe-stacks", "--stack-name", `${prefix}-${stack}`, "--query", "Stacks[0].Outputs"]);

  const amplify = stackOutputs("Amplify");
  const appId = amplify.ok ? outputValue(amplify.data, "AmplifyAppId") : undefined;
  const domain = amplify.ok ? outputValue(amplify.data, "AmplifyDefaultDomain") : undefined;
  const failedBranches = [];
  if (!appId) {
    log(`WARN: could not read AmplifyAppId from ${prefix}-Amplify: ${amplify.stderr}`);
    if (!noFrontend) failedBranches.push(...config.context.amplifyBranches);
  } else if (!noFrontend) {
    for (const branch of config.context.amplifyBranches) {
      const job = aws.call(["amplify", "start-job", "--app-id", appId, "--branch-name", branch, "--job-type", "RELEASE"]);
      const jobId = job.data?.jobSummary?.jobId;
      if (job.ok && jobId) log(`Started Amplify RELEASE job ${jobId} for branch ${branch}; the release is pending.`);
      else {
        failedBranches.push(branch);
        log(`WARN: could not confirm Amplify RELEASE job for ${branch}: ${job.stderr || "no job ID returned"}`);
      }
    }
  }
  if (domain) {
    log(`App URL: https://${config.context.githubBranch}.${domain}`);
  }

  const socket = stackOutputs("EcsSocket");
  const nlb = socket.ok ? outputValue(socket.data, "NetworkLoadBalancerDnsName") : undefined;
  if (nlb) log(`NLB DNS: ${nlb}\nConfigure the external TLS endpoint for SOCKET_URL to forward to this NLB.`);
  if (failedBranches.length) {
    throw new Error(`Infrastructure deployed, but the frontend release did not start for: ${failedBranches.join(", ")}.`);
  }
}

export async function main(argv, deps = {}) {
  const run = deps.run ?? defaultRun;
  const log = deps.log ?? ((m) => console.log(m));
  const baseEnv = deps.env ?? process.env;
  const cdkDir = deps.cdkDir ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const nodePath = deps.nodePath ?? process.execPath;

  try {
    const args = parseArgs(argv, {
      npmProfile: baseEnv.npm_config_profile,
      listEnvFiles: deps.listEnvFiles ?? (() => listEnvFiles(cdkDir)),
    });
    const config = loadConfig(cdkDir, args, deps.readFile);
    const { action, ci, extraCdkArgs } = args;
    const ctxArgs = contextArgs({ ...config.context, expectedAccount: config.account, expectedRegion: config.region });

    const extraEnv = { BUILDX_NO_DEFAULT_ATTESTATIONS: "1" };
    if (config.dockerBuildkit !== undefined) extraEnv.DOCKER_BUILDKIT = config.dockerBuildkit ? "1" : "0";
    const env = buildChildEnv(baseEnv, {
      account: config.account,
      region: config.region,
      ci,
      offline: action === "synth",
      extra: action === "deploy" ? extraEnv : {},
    });
    const profileArgs = ci ? [] : ["--profile", config.profile];
    const cdkBin = path.join(cdkDir, "node_modules", "aws-cdk", "bin", "cdk");
    const runCdk = (cdkArgs, cwd = cdkDir) => run(nodePath, [cdkBin, ...cdkArgs], { env, cwd, inherit: true });

    if (action === "synth") {
      return runCdk(["synth", "--quiet", "--no-lookups", ...ctxArgs]).status ?? 1;
    }

    // Every remaining action talks to AWS: confirm the account first, never default to another one.
    const identity = getIdentity({ run, env, config, ci });
    assertAccount(identity, config);
    if (action === "local-env") {
      log("Verified the configured AWS account.");
      runLocalEnv({ run, env, config, args, cdkDir, log, io: deps.localEnvFs });
      return 0;
    }
    // The AWS CLI prefers a profile's SSO sign-in, but CDK prefers static keys stored under the same
    // name. Hide the shared credentials file so CDK uses the sign-in that was verified.
    if (!ci) {
      const sso = run("aws", ["configure", "get", "sso_account_id", "--profile", config.profile], { env });
      if (sso.status === 0 && sso.stdout?.trim()) {
        env.AWS_SHARED_CREDENTIALS_FILE = devNull;
        assertAccount(getIdentity({ run, env, config, ci }), config);
      }
    }
    log(`Verified AWS account ${identity.account} (${config.region}).`);

    if (action === "diff") {
      const readOnlyArgs = extraCdkArgs.includes("--no-change-set") ? extraCdkArgs : ["--no-change-set", ...extraCdkArgs];
      return runCdk(["diff", "--all", ...profileArgs, ...ctxArgs, ...readOnlyArgs]).status ?? 1;
    }

    if (action === "bootstrap") {
      const targets = [`aws://${config.account}/${config.region}`];
      const wafOff = config.context.enableCloudFrontWaf === false || config.context.enableCloudFrontWaf === "false";
      if (!wafOff && config.region !== "us-east-1") targets.push(`aws://${config.account}/us-east-1`);
      const emptyDir = mkdtempSync(path.join(tmpdir(), "vicai-bootstrap-"));
      try {
        // Also override any app command inherited from the user's CDK settings.
        return runCdk(["bootstrap", ...targets, ...profileArgs, "--app="], emptyDir).status ?? 1;
      } finally {
        rmSync(emptyDir, { recursive: true, force: true });
      }
    }

    if (action === "preflight" || action === "deploy") {
      const results = runPreflight({ run, env, config, ci });
      const ok = summarize(results, log);
      if (action === "preflight") return ok ? 0 : 1;
      if (!ok) {
        log("Preflight failed; not deploying.");
        return 1;
      }
    }

    if (!isMutating(action)) throw new Error(`Unhandled action ${action}`);
    protectAmplifyApp({ run, env, config, ci, log });

    const res = runCdk(["deploy", "--all", "--require-approval", "never", ...profileArgs, ...ctxArgs, ...extraCdkArgs]);
    if (res.status !== 0) return res.status ?? 1;
    postDeploy({ run, env, config, ci, noFrontend: args.noFrontend, log });
    return 0;
  } catch (e) {
    log(`ERROR: ${e.message}`);
    return 1;
  }
}
