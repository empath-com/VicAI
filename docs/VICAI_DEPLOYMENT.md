# VicAI deployment (new AWS account)

GENRx2 deploys as **VicAI** to a fresh AWS account with one command, the same way Empathetic-Communication (EC) is deployed: container images are built locally as CDK assets and pushed by `cdk deploy`; CI/CD is optional. There are no feature changes. The existing GENRx deployment is unaffected because every VicAI behaviour is gated on CDK context keys that are absent from the GENRx deployment.

> **Infrastructure deploys are initiated by a human.** The GitHub workflow is `workflow_dispatch` only and uses a protected GitHub environment. After setup, Amplify builds configured branches on push; the optional pipeline can update Lambda code independently of CDK. AI assistants must not run `deploy`, `bootstrap` or any other AWS-mutating command.

Names are kept on purpose (no feature changes): secret `PIPTSecrets`, SSM parameter `pipt-owner-name`, database `pipt`.

## 1. Prerequisites

- Node.js 22, Docker (running; amd64 builds natively, the arm64 voice agent needs QEMU/Docker Desktop on x86 hosts), AWS CLI v2.
- An AWS CLI **profile** for the target account (SSO or IAM). The script never uses the default profile.
- The target VPC and subnets already exist (VicAI uses EC's current network: the VPC, `<subnetPrefix>-front-<az>` and `<subnetPrefix>-back-<az>` subnets).
- `cd cdk && npm ci`

## 2. Configure

```bash
cp cdk/.env.example cdk/.env.vicai-stg
```

Fill in `cdk/.env.vicai-stg` privately. `--profile vicai-stg` selects it automatically. Profile-specific files are ignored by Git; do not commit them or add credentials. The parser accepts comments, quotes and `export`, but does not expand variables. Unknown keys and unfilled placeholders are errors; leave optional entries empty to use defaults.

### Translate the old Empath command

| Old `npx aws-cdk deploy` command line | VicAI equivalent |
|---|---|
| `cd cdk && npx aws-cdk deploy --all` | From `cdk/`, run `npm run deploy -- --profile vicai-stg`. The runner supplies `--all`. |
| `--parameters EmpathAI-VpcStack:vpcId=<VPC_ID>` | `EXISTING_VPC_ID=<VPC_ID>`; also set `EXISTING_VPC_CIDR=<VPC_CIDR>`. |
| `--parameters EmpathAI-VpcStack:subnetPrefix=<PREFIX>` | `SUBNET_PREFIX=<PREFIX>`; `SUBNET_AZS` is comma-separated zone suffixes (default `a,b`). |
| `--parameters EmpathAI-Amplify:githubRepoName=EMPATHETIC-COMMUNICATION` | `GITHUB_REPO=GENRx2` for VicAI. `GITHUB_BRANCH` defaults to `main`. |
| `--parameters EmpathAI-Amplify:socketUrl=<WSS_URL>` | `SOCKET_URL=<WSS_URL>`; confirm the exact VicAI domain spelling with the owner before filling this in. |
| `--context StackPrefix=EmpathAI` | `STACK_PREFIX=VicAI`. Empath hard-coded its prefix; VicAI uses this value for stack names and namespaced settings. |
| `--profile empath-staging` | `--profile vicai-stg`. Put `AWS_ACCOUNT_ID` (12 digits) and `AWS_REGION` in the file; the runner verifies the account against STS. |
| `--require-approval never` | Built into the deploy runner. |

VicAI passes these settings as CDK context, not CloudFormation `--parameters`. `IMAGE_SOURCE` defaults to `asset` and `CICD_SOURCE` to `codeconnections`. `ENABLE_CICD=false` requires `IMAGE_SOURCE=asset`. See [`.env.example`](../cdk/.env.example) for the other settings.

Use `--env-file <path>` to override the selected file (relative paths are resolved from `cdk/`). Outside CI, an override without `--profile` requires `AWS_PROFILE_NAME` in that file. If both specify a profile, they must match. With neither flag, the runner lists available `.env.*` files rather than using a default profile.

### Idle mode

Set `IDLE_MODE=true` in the deployment env file and run a normal deploy. The socket service scales to zero, so text streaming and voice are unavailable while idle. The text-generation Lambda keeps its `live` alias but can cold-start. RDS keeps one day of automated backups instead of seven and turns off enhanced monitoring. RDS and its proxy stay running, and security settings are unchanged.

The load balancers stay up, and students cannot start new chats while the socket is down. Switching idle mode deletes or recreates the RDS enhanced-monitoring role, and after switching back the socket can take a few minutes to pass the load balancer health checks once the deploy finishes.

With the optional pipeline on (`ENABLE_CICD=true`), the pipeline moves the text-generation `live` alias to newer versions outside CloudFormation. Switching idle mode makes CloudFormation update that alias and point it back at the version CloudFormation knows; run the pipeline again afterwards. VicAI staging has the pipeline off.

Set `IDLE_MODE=false` or remove the key and deploy normally to restore the defaults. Restoring longer retention does not recover backups that have already expired.

## 3. One-time account setup

Start by confirming the account. Replace `<REGION>` with `AWS_REGION` from your local deployment settings. Check the returned account against `AWS_ACCOUNT_ID` and stop if it differs.

**PowerShell**

```powershell
aws sts get-caller-identity --query Account --output text --profile vicai-stg --region '<REGION>'
```

**Bash**

```bash
aws sts get-caller-identity --query Account --output text --profile vicai-stg --region '<REGION>'
```

In the confirmed account and region, use the AWS console to create the following Secrets Manager entries. Alternatively, supply secret values from permission-restricted files **outside the repository**, created with an editor (not a shell command that includes the value). Delete those files when finished. Do not put secret values in command arguments, shell history, logs, or the deploy configuration.

| Secret name | Value |
|---|---|
| `PIPTSecrets` | JSON with the `DB_Username` field for the database admin username. |
| `github-personal-access-token` | JSON with the `my-github-token` field; used by Amplify and the legacy PAT pipeline. Required PAT scopes: `repo` and `admin:repo_hook`. |
| `<StackPrefix>/CloudFrontSigningKey` | The raw RSA private key in traditional PEM format. Generate the 2048-bit signing key pair outside the repository. |

In the Systems Manager Parameter Store console, create:

| Parameter name | Type | Value |
|---|---|---|
| `/<StackPrefix>/CloudFrontPublicKey` | String | Public PEM corresponding to the signing key. Delete the local PEM files after storing both keys. |
| `pipt-owner-name` | String | GitHub owner. |
| `/<StackPrefix>/AllowedEmailDomains` | SecureString | Comma-separated allowed email domains. Set this in the console, not in shell history. |
| `/<StackPrefix>/voiceAgentArn` | String | Manual voice setup only; initially `placeholder`. Omit with `ENABLE_VOICE_AGENT=true`. |

Create the RDS service-linked role once per account (skip if it already exists). The deploy principal needs permission to create IAM roles during CDK bootstrap. Bootstrap targets the configured region, plus `us-east-1` when CloudFront WAF is enabled.

**PowerShell**

```powershell
aws iam create-service-linked-role --aws-service-name rds.amazonaws.com --profile vicai-stg
Set-Location cdk
npm run bootstrap -- --profile vicai-stg
```

**Bash**

```bash
aws iam create-service-linked-role --aws-service-name rds.amazonaws.com --profile vicai-stg
cd cdk && npm run bootstrap -- --profile vicai-stg
```

Also: check Lambda's concurrent-execution quota (new accounts often start at 10; the stack reserves 35 and AWS requires 100 unreserved, so request at least 135), verify the SES domain/identity if you use email (see `docs/CUSTOM_DOMAIN_AND_SES.md`), and enable Bedrock model access.

## 4. Deploy (single command)

```bash
# From cdk/
npm run preflight -- --profile vicai-stg  # read-only; reports problems together
npm run synth -- --profile vicai-stg      # offline; fails if required CDK lookups are not already cached
npm run diff -- --profile vicai-stg       # read-only; no CloudFormation change set
npm run deploy -- --profile vicai-stg     # preflight, deploy all stacks, start Amplify builds
```

The first `--` forwards options through npm. For `deploy` and `diff`, a second `--` forwards allowlisted CDK options. Deploy accepts `--no-rollback`, `--concurrency=1` through `--concurrency=8`, and `--verbose`; diff accepts `--verbose`, `--strict`, and `--no-change-set` (already the default).

Outside CI, the runner strips ambient credentials and uses the named profile from the ordinary AWS config or credentials files. CI requires all three temporary session credential variables and cannot be combined with `--profile`. Before AWS-backed commands the runner checks the STS caller account against `AWS_ACCOUNT_ID`. Deploy runs preflight, invokes the local CDK, then starts an Amplify `RELEASE` job for each branch (skip with `--no-frontend`) and prints job IDs, the app URL and NLB DNS name. A started release is pending, not verified; if a requested release cannot start, deploy exits nonzero even though infrastructure deployed. `BUILDX_NO_DEFAULT_ATTESTATIONS=1` keeps Lambda image manifests compatible; set `DOCKER_BUILDKIT=false` to also use `DOCKER_BUILDKIT=0`.

Preflight checks Docker, CDK bootstrap, required Secrets Manager and SSM entries, the VPC CIDR, RDS's service-linked role and unreserved Lambda concurrency. Use at least two distinct AZ suffix letters. Each named subnet must resolve in its configured AZ, be inside `EXISTING_VPC_CIDR`, and have an active default route. Backend subnets also need explicit route table associations; front subnets can use the main table. `AMPLIFY_BRANCHES` must include `GITHUB_BRANCH`. Preflight rejects secrets scheduled for deletion and foreign private-DNS endpoint conflicts when creating endpoints. It warns about a `placeholder` voice runtime ARN and does not print secret or runtime values. Use `IMAGE_SOURCE=asset` for the first deployment; ECR mode requires an existing API stack.

## 5. Voice agent (AgentCore)

**Automatic (recommended for VicAI):** Set `ENABLE_VOICE_AGENT=true` in the deployment configuration, with `IMAGE_SOURCE=asset` and the Empath network settings (`SUBNET_PREFIX`). CDK deploys the arm64 asset as a Bedrock AgentCore runtime in the backend subnets and sets the socket task's endpoint directly. Read `VoiceAgentRuntimeArn` from `<StackPrefix>-EcsSocket`. Do not pass `voiceAgentArn` or create the SSM parameter for this mode. Subsequent deploys update the runtime when the image changes.

Automatic preflight checks the actual backend subnet AZ IDs (not their account-specific letters). The `ca-central-1` list (`cac1-az1`, `cac1-az2`, `cac1-az4`) is **TO BE CONFIRMED**; preflight warns for regions that have no list. Verify Nova Sonic model access in `us-east-1` regardless of the runtime region.

**Manual (default):** Omit `ENABLE_VOICE_AGENT` or set it to `false`. The voice image is still built as an arm64 asset. After the first deploy:

1. Read the `VoiceAgentImageUri` output of `<StackPrefix>-EcsSocket`.
2. Create the AgentCore runtime from that image following [the VicAI AgentCore setup](./AGENTCORE_VOICE_AGENT_SETUP.md#vicai-asset-images-existing-vpc).
3. Store the runtime ARN and deploy again from `cdk/`. Update the runtime image whenever `VoiceAgentImageUri` changes.

**PowerShell**

```powershell
aws ssm put-parameter --name '/<StackPrefix>/voiceAgentArn' --type String --overwrite --value '<RUNTIME_ARN>' --profile vicai-stg --region '<REGION>'
npm run deploy -- --profile vicai-stg
```

**Bash**

```bash
aws ssm put-parameter --name '/<StackPrefix>/voiceAgentArn' --type String --overwrite --value '<RUNTIME_ARN>' --profile vicai-stg --region '<REGION>'
npm run deploy -- --profile vicai-stg
```

## 6. Socket URL, DNS and TLS

With `SUBNET_PREFIX` (EC's network) the socket server sits behind an internal ALB/NLB and TLS terminates externally. Configure the external TLS endpoint for the confirmed `SOCKET_URL` host to forward to the NLB DNS name printed by deploy (`NetworkLoadBalancerDnsName`). Amplify reads the URL from SSM, so if it changes, redeploy and re-run the Amplify release.

### Local testing against staging

From `cdk/`, use the staging profile to copy the deployed Amplify app's seven frontend settings:

```bash
npm run local-env -- --profile vicai-stg
```

The command verifies the AWS account first and only reads from AWS. It writes ignored `frontend/.env.local` without printing the values. A hand-written file is protected unless you explicitly add `--force`. From `frontend/`, run `npm run dev` and open `http://localhost:5173`. The API and socket server already allow that origin in CORS.

If staging's external socket URL is unreachable, use the VicAI bastion to forward the socket connection only:

```bash
npm run local-env -- --profile vicai-stg --tunnel
# Optional: add --port 8020 to replace the default local port 8080.
```

The script writes a localhost WebSocket URL and prints the AWS CLI command for an SSM session to the internal NLB on port 80. It shows the bastion state and prints a start command if stopped; it executes neither command. Install the Session Manager plugin and use a profile permitted to start the session. If stopped, start the bastion and wait until it is online in Session Manager, then run the printed session command and keep it open while testing. The ALB security group allows HTTP from the VPC CIDR, including the bastion. API, Cognito, and AppSync still point to staging; use a staging account and test data.

## 7. Amplify and GitHub

Amplify uses the `github-personal-access-token` secret and automatically builds configured branches on push. The comma-separated branches in `AMPLIFY_BRANCHES` must exist in the GitHub repo; the list defaults to just `GITHUB_BRANCH`. If the GitHub token changes, update the secret and redeploy. Set `FRONTEND_ORIGIN` to add an extra HTTPS origin (no path or trailing slash) to API CORS.

## 8. Optional CI/CD

**Pipeline (`ENABLE_CICD=true`)**: Only enabled deployments have a push-triggered pipeline. Set `ENABLE_CICD=false` explicitly if you don't want it; omitting the setting currently defaults to enabled. The pipeline creates ECR repos and builds `textGeneration`, `dataIngestion` and `voiceAgent` (the socket server ships through CDK in asset mode). With `CICD_SOURCE=codeconnections`, authorize the GitHub connection once in the AWS console (Developer Tools > Settings > Connections > Update pending connection), then release the pipeline change. That source skips unchanged modules successfully when the path check has Git history; without history it builds rather than guessing. Like Empath, the pipeline may update live Lambda code outside CDK by publishing an image to ECR and updating an existing function.

**GitHub workflow (`.github/workflows/deploy-vicai.yml`)**: manual `workflow_dispatch` only. The deploy job requires `main` and the `vicai` GitHub environment (add required reviewers and restrict deployment to `main` there too). Configure these environment secrets:

- secret `VICAI_DEPLOY_ROLE_ARN`: IAM role trusted for GitHub OIDC (restrict `sub` to `repo:<owner>/<repo>:environment:vicai`; allow a three-hour maximum session),
- secret `VICAI_DEPLOY_ACCOUNT_ID`: expected account for both role assumption and deployment configuration,
- secret `VICAI_DEPLOY_ENV`: the full dotenv contents for the target account. Omit `AWS_PROFILE_NAME`; CI uses OIDC credentials instead of a profile.

The verify job runs `npm ci`, `npm run build` and `npm test` with read-only repository access and no deploy secrets or OIDC. After it passes, the deploy job installs dependencies and writes the deploy configuration under `$RUNNER_TEMP`, masks the account and VPC ID, then obtains temporary credentials just before deploying. It removes the temporary file even if deployment fails.

## 9. Verify afterwards

- All stacks `CREATE_COMPLETE` / `UPDATE_COMPLETE`; `<StackPrefix>-Amplify` outputs `AmplifyAppId`.
- Amplify jobs for each branch succeed; the app URL loads and sign-in works.
- The `SOCKET_URL` host accepts TLS and a chat connects through the NLB.
- Lambda `TextGen` and `DataIngest` run the intended image; DB migrations ran (DBFlow stack). The Api stack already creates the embedding bucket and passes its name to ingestion as `EMBEDDING_BUCKET_NAME`; no manual bucket is needed.
- Automatic voice: `VoiceAgentRuntimeArn` is present and the runtime is active. Manual voice: the ARN parameter is no longer `placeholder`.

## 10. Rollback

- Failed update: CloudFormation rolls back automatically unless you used `--no-rollback`; fix the issue before retrying with the same profile.
- Application rollback: deploy the previous known-good revision with the same target settings, using that revision's documented command. If the pipeline updated a Lambda's `live` alias, use the Lambda console in the verified account and region to restore its previous published version (recorded in the build log).
- Stateful resources (database, buckets, ECR) are retained or protected; the VPC stack has termination protection. Do not delete stacks without snapshotting the database.
- Tearing down: have the infrastructure owner verify the target account, region, dependencies, and backups, then use an approved, stack-by-stack teardown plan. Account for retained resources and termination protection separately.
