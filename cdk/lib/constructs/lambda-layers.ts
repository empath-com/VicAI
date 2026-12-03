import * as cdk from "aws-cdk-lib";
import * as lambda from "aws-cdk-lib/aws-lambda";
import { Code, LayerVersion, Runtime } from "aws-cdk-lib/aws-lambda";

interface LambdaLayersProps {
  id: string;
}

export function createLambdaLayers(stack: cdk.Stack, props: LambdaLayersProps) {
  const {
    id,
  } = props;

  /**
   *
   * Create Integration Lambda layer for aws-jwt-verify
   */
  const jwt = new lambda.LayerVersion(stack, "aws-jwt-verify", {
    code: lambda.Code.fromAsset("./layers/aws-jwt-verify.zip"),
    compatibleRuntimes: [lambda.Runtime.NODEJS_22_X],
    description: "Contains the aws-jwt-verify library for JS",
  });

  /**
   *
   * Create Integration Lambda layer for jose (OIDC JWT verification)
   */
  const joseLayer = new lambda.LayerVersion(stack, "jose", {
    code: lambda.Code.fromAsset("./layers/jose.zip"),
    compatibleRuntimes: [lambda.Runtime.NODEJS_22_X],
    description: "Contains the jose library for provider-agnostic JWT verification",
  });

  /**
   *
   * Create Integration Lambda layer for PSQL
   */
  const postgres = new lambda.LayerVersion(stack, "postgres", {
    code: lambda.Code.fromAsset("./layers/postgres.zip"),
    compatibleRuntimes: [lambda.Runtime.NODEJS_22_X],
    description: "Contains the postgres library for JS",
  });

  /**
   *
   * Create Lambda layer for Psycopg2
   */
  const psycopgLayer = new LayerVersion(stack, "psycopgLambdaLayer", {
    code: Code.fromAsset("./layers/psycopg2.zip"),
    compatibleRuntimes: [Runtime.PYTHON_3_12],
    description: "Lambda layer containing the psycopg2 Python library",
  });

  // powertoolsLayer does not follow the format of layerList
  const powertoolsLayer = lambda.LayerVersion.fromLayerVersionArn(
    stack,
    `${id}-PowertoolsLayer`,
    `arn:aws:lambda:${stack.region}:017000801446:layer:AWSLambdaPowertoolsPythonV2:78`
  );

  // RSA library layer for CloudFront URL signing (pure Python, no C deps)
  const rsaLayer = new LayerVersion(stack, "rsaLambdaLayer", {
    code: Code.fromAsset("./layers/rsa.zip"),
    compatibleRuntimes: [Runtime.PYTHON_3_12],
    description: "RSA + pyasn1 for CloudFront signed URL generation",
  });

  // CORS helper layer for Python Lambdas
  const corsLayer = new LayerVersion(stack, "corsHelperLayer", {
    code: Code.fromAsset("./layers/cors"),
    compatibleRuntimes: [Runtime.PYTHON_3_12],
    description: "CORS origin helper (reads ALLOWED_ORIGINS env var)",
  });

  const layerList: { [key: string]: LayerVersion } = {
    psycopg2: psycopgLayer,
    postgres,
    jwt,
  };

  return { layerList, postgres, joseLayer, psycopgLayer, powertoolsLayer, rsaLayer, corsLayer };
}
