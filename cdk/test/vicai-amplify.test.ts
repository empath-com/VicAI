import { App, Stack } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import type { ApiServiceStack } from "../lib/api-service-stack";

// Local tsc builds leave sibling .js files that Jest would otherwise prefer.
const { AmplifyStack } = jest.requireActual<typeof import("../lib/amplify-stack")>("../lib/amplify-stack.ts");

const env = { account: "111111111111", region: "ca-central-1" };
const fakeApi = {
  getUserPoolId: () => "pool",
  getUserPoolClientId: () => "client",
  getEndpointUrl: () => "https://api.example.com",
  getIdentityPoolId: () => "identity",
  appSyncApi: { graphqlUrl: "https://appsync.example.com/graphql" },
} as unknown as ApiServiceStack;

function synth(context: Record<string, unknown>) {
  const app = new App({ context: { StackPrefix: "Test", githubRepo: "repo", ...context } });
  // The SecretValue lookup for the GitHub token needs no real secret at synth time.
  return Template.fromStack(new AmplifyStack(app, "Test-Amplify", fakeApi, { env }) as Stack);
}

test("VicAI gives the Amplify app a permissionless build role, trusted like EC's", () => {
  const template = synth({ amplifyBranches: '["main"]' });
  template.resourceCountIs("AWS::IAM::Role", 1);
  template.resourceCountIs("AWS::IAM::Policy", 0);
  template.hasResourceProperties("AWS::IAM::Role", {
    AssumeRolePolicyDocument: {
      Statement: [
        {
          Action: "sts:AssumeRole",
          Effect: "Allow",
          Principal: { Service: "amplify.amazonaws.com" },
        },
      ],
    },
    Policies: Match.absent(),
    ManagedPolicyArns: Match.absent(),
  });
  template.hasResourceProperties("AWS::Amplify::App", { IAMServiceRole: Match.anyValue() });
});

test("Default GENRx2 Amplify app keeps no service role", () => {
  const template = synth({});
  template.resourceCountIs("AWS::IAM::Role", 0);
  template.hasResourceProperties("AWS::Amplify::App", { IAMServiceRole: Match.absent() });
});
