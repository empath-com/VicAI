import { App, Fn, Stack } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { Repository } from "aws-cdk-lib/aws-ecr";
import { mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiServiceStack } from "../lib/api-service-stack";
import { DatabaseStack } from "../lib/database-stack";
import { VpcStack } from "../lib/vpc-stack";
import { loadModelCatalogue } from "../lib/model-catalogue";

const region = "ca-central-1";
const account = "111111111111";
const models = loadModelCatalogue();

function synth(context: Record<string, unknown> = {}) {
  const env = { region, account };
  const app = new App({ context: {
    existingVpcId: Fn.importValue("ExistingVpc"), existingVpcCidr: "10.98.0.0/16",
    subnetPrefix: "test-vicai", socketUrl: "wss://socket.example.com",
    skipVpcEndpoints: true, enableBastion: false, ...context,
  } });
  const vpc = new VpcStack(app, "Network", { env });
  const db = new DatabaseStack(app, "Database", vpc, { env });
  const deps = new Stack(app, "Dependencies", { env });
  const repo = (name: string) => Repository.fromRepositoryName(deps, name, name);
  return Template.fromStack(new ApiServiceStack(app, "Api", db, vpc, null, repo("text-gen"),
    repo("data-ingest"), undefined, undefined, undefined, undefined, { env }));
}

test("generation reads exactly the provisioned slots and invokes only catalogue text models", () => {
  const template = synth();
  const parameters = template.findResources("AWS::SSM::Parameter");
  const resources = template.toJSON().Resources;
  const fn = resources.TextGenLambdaDockerFunc.Properties;
  const env = fn.Environment.Variables;
  const legacy: Record<string, string> = {
    bedrock_llm: "BedrockLLMId", empathy_judge: "EmpathyModelId",
    conversation_analytics: "ConversationAnalyticsModelId",
  };
  const names: Record<string, string> = { "AWS::Partition": "aws", "AWS::AccountId": account };
  for (const [logicalId, p] of Object.entries(parameters)) names[logicalId] = p.Properties.Name;
  function render(value: string | { Ref: string } | { "Fn::Join": [string, Parameters<typeof render>[0][]] }): string {
    if (typeof value === "string") return value;
    if ("Ref" in value) return names[value.Ref];
    const [sep, parts] = value["Fn::Join"];
    return parts.map(render).join(sep);
  }
  const statements = Object.values(template.findResources("AWS::IAM::Policy"))
    .filter(p => p.Properties.Roles.some((r: { Ref: string }) => r.Ref === fn.Role["Fn::GetAtt"][0]))
    .flatMap(p => p.Properties.PolicyDocument.Statement);
  const grants = statements.filter(s => s.Effect === "Allow" && [s.Action].flat()
    .some(a => a === "bedrock:InvokeModel" || a === "ssm:GetParameter")).map(s => ({
    actions: [s.Action].flat() as string[], resources: [s.Resource].flat().map(render),
    condition: s.Condition && render(s.Condition.ArnEquals["bedrock:InferenceProfileArn"]),
  }));
  const expected: Record<string, string> = {};
  for (const m of models) {
    const name = `/Api/${legacy[m.slot] ?? `Models/${m.key}`}`;
    if (m.enabled) {
      expected[m.slot] = name;
      template.hasResourceProperties("AWS::SSM::Parameter", { Name: name, Value: m.modelId });
      expect(grants.some(g => g.actions.includes("ssm:GetParameter") &&
        g.resources.includes(`arn:aws:ssm:${region}:${account}:parameter${name}`))).toBe(true);
    } else {
      expect(Object.values(names)).not.toContain(name);
    }
    const foundation = m.modelId.replace(/^(ca|us|eu|global)\./, "");
    if (!m.enabled || !m.text) {
      expect(grants.flatMap(g => g.resources).some(arn => arn.endsWith(`/${m.modelId}`) ||
        arn.endsWith(`/${foundation}`))).toBe(false);
      continue;
    }
    const actions = ["bedrock:InvokeModel", ...(m.streaming ? ["bedrock:InvokeModelWithResponseStream"] : [])];
    if (foundation === m.modelId) {
      expect(grants).toContainEqual({ actions, resources: [`arn:aws:bedrock:${region}::foundation-model/${foundation}`],
        condition: undefined });
    } else {
      const us = m.modelId.startsWith("us.");
      const profile = `arn:aws:bedrock:${us ? "us-east-1" : region}:${account}:inference-profile/${m.modelId}`;
      expect(grants.some(g => !g.condition && g.resources.includes(profile) &&
        actions.every(a => g.actions.includes(a)))).toBe(true);
      const destinations = us ? ["us-east-1", "us-east-2", "us-west-2"] : ["ca-central-1", "ca-west-1"];
      if (m.modelId === "ca.amazon.nova-lite-v1:0") destinations.push("us-east-1");
      expect(grants).toContainEqual({ actions, condition: profile,
        resources: destinations.map(r => `arn:aws:bedrock:${r}::foundation-model/${foundation}`) });
    }
  }
  expect(JSON.parse(render(env.MODEL_PARAMETERS))).toEqual(expected);
  expect(render(env.BEDROCK_LLM_PARAM)).toBe(expected.bedrock_llm);
  expect(render(env.EMPATHY_MODEL_PARAM)).toBe(expected.empathy_judge);
  expect(render(env.CONVERSATION_ANALYTICS_MODEL_PARAM)).toBe(expected.conversation_analytics);
  expect(env).not.toHaveProperty("EMPATHY_SAMPLE_MODEL_PARAM");
  expect(Object.values(names)).not.toContain("/Api/EmpathySampleModelId");
});

test("honors new slot overrides and rejects wildcard IDs", () => {
  const name = "/Api/Models/nova-2-sonic";
  synth({ modelIds: { "nova-2-sonic": "amazon.nova-2-sonic-v1:1" } })
    .hasResourceProperties("AWS::SSM::Parameter", { Name: name, Value: "amazon.nova-2-sonic-v1:1" });
  expect(() => synth({ modelIds: { "nova-2-sonic": "amazon.*" } })).toThrow(/modelIds/);
});

test("synth loader rejects conflicting slots before generating resources", () => {
  const catalogue = JSON.parse(readFileSync(join(__dirname, "../shared/models/catalogue.json"), "utf8"));
  catalogue.models["nova-2-sonic"].parameter = "bedrock_llm";
  const dir = mkdtempSync(join(tmpdir(), "model-catalogue-"));
  const path = join(dir, "catalogue.json");
  try {
    writeFileSync(path, JSON.stringify(catalogue));
    expect(() => loadModelCatalogue(path)).toThrow(/duplicate parameter slot/);
  } finally {
    unlinkSync(path);
    rmdirSync(dir);
  }
});
