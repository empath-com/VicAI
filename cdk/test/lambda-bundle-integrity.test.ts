/**
 * Packages each Node.js Lambda the way `cdk deploy` does (copy only the
 * `Code.fromAsset` directory), then requires the configured `handler` from
 * that copy. A handler whose relative imports reach outside its asset
 * directory fails here exactly as it would on a Lambda cold start, without
 * needing `cdk synth`, AWS credentials or Docker.
 *
 * Skipped on purpose (reported by the "skipped" test below): Python runtimes
 * and Docker image functions, which cannot be loaded with Node's `require`,
 * and functions with inline/non-asset code.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  ALLOWED_SKIP_REASONS,
  applyPathCall,
  discoverInSource,
  discoverLambdaFunctions,
  resolveAssetPath,
  toPosix,
  collectBareRequireSpecifiers,
  createStubNodeModules,
  splitHandler,
} from "./helpers/lambdaBundleDiscovery";

const cdkRoot = path.join(__dirname, "..");
const { targets, skipped, failures } = discoverLambdaFunctions(cdkRoot);

// Deployed functions that genuinely fail to load from their asset directory.
// Keyed by "<sourceFile>::<label>" with POSIX slashes; each entry runs as test.failing so the
// suite flags it when fixed. Intentionally empty unless a real bug is found.
const KNOWN_PACKAGING_ISSUES = new Set<string>([]);

let stubNodeModules: string;
let stubRoot: string;

beforeAll(() => {
  const bareSpecifiers = collectBareRequireSpecifiers(path.join(cdkRoot, "lambda"));
  stubRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lambda-stub-deps-"));
  stubNodeModules = path.join(stubRoot, "node_modules");
  createStubNodeModules(stubNodeModules, bareSpecifiers);
});

afterAll(() => {
  if (stubRoot) fs.rmSync(stubRoot, { recursive: true, force: true });
});

describe("discovery", () => {
  test("finds the expected GENRx2 Node.js functions", () => {
    const handlers = targets.map((t) => path.posix.basename(t.handler.replace(/\\/g, "/")));
    const assets = targets.map((t) => path.relative(cdkRoot, t.assetAbs).replace(/\\/g, "/"));
    const expected: Array<[string, string]> = [
      ["studentFunction.handler", "lambda/lib"],
      ["instructorFunction.handler", "lambda/lib"],
      ["adminFunction.handler", "lambda/adminFunction"],
      ["jwtAuthorizer.handler", "lambda/jwtAuthorizer"],
      ["addStudentOnSignUp.handler", "lambda/lib"],
      ["preSignup.handler", "lambda/lib"],
      ["index.handler", "lambda/db_setup"],
      ["index.handler", "lambda/ecrImageWaiter"],
    ];
    for (const [handler, asset] of expected) {
      const found = targets.some(
        (t, i) => handlers[i] === handler && assets[i] === asset
      );
      expect({ handler, asset, found }).toEqual({ handler, asset, found: true });
    }
    // student, instructor and admin authorizers share one asset/handler
    expect(targets.filter((t) => t.handler === "jwtAuthorizer.handler").length).toBeGreaterThanOrEqual(3);
    expect(targets.length).toBeGreaterThanOrEqual(10);
  });

  test("does not scan legacy/", () => {
    expect(targets.every((t) => !t.sourceFile.startsWith("legacy"))).toBe(true);
  });

  test("every Lambda construct is analysable (no unexpected skips)", () => {
    expect(failures.map((f) => `${f.sourceFile} [${f.label}]: ${f.reason}`)).toEqual([]);
    const unexpected = skipped.filter(
      (s) => !ALLOWED_SKIP_REASONS.some((r) => s.reason.startsWith(r))
    );
    expect(unexpected.map((s) => `${s.sourceFile} [${s.label}]: ${s.reason}`)).toEqual([]);
  });

  test("skips Python and Docker image functions", () => {
    expect(skipped.some((s) => s.reason.includes("PYTHON"))).toBe(true);
    expect(skipped.some((s) => s.reason.includes("Docker"))).toBe(true);
    expect(targets.every((t) => !/lambda_handler$/.test(t.handler))).toBe(true);
  });
});

describe("path resolver", () => {
  const root = path.resolve("/app/cdk");
  const abs = path.resolve("/abs/dir");

  test("join is lexical and keeps relative results", () => {
    expect(applyPathCall("join", ["/src/lib", "..", "lambda"], root)).toBe(path.join("/src/lib", "..", "lambda"));
    expect(resolveAssetPath(applyPathCall("join", ["lambda", "x"], root), root)).toBe(path.join(root, "lambda", "x"));
  });

  test("resolve is relative to the cdk root and an absolute later component wins", () => {
    expect(applyPathCall("resolve", ["lambda", "x"], root)).toBe(path.join(root, "lambda", "x"));
    expect(applyPathCall("resolve", ["lambda", abs, "y"], root)).toBe(path.join(abs, "y"));
    // join does not reset on an absolute component
    expect(applyPathCall("join", ["lambda", abs], root)).toBe(path.join("lambda", abs));
  });

  test("normalises reported paths to POSIX slashes", () => {
    expect(toPosix("lib\\constructs\\x.ts")).toBe("lib/constructs/x.ts");
  });
});

describe("AST discovery rules", () => {
  const file = path.join(cdkRoot, "lib", "fixture.ts");
  const fn = (props: string, ctor = "lambda.Function") =>
    `const x = new ${ctor}(this, \`\${id}-Fx\`, { ${props} });`;
  const node = "runtime: lambda.Runtime.NODEJS_22_X, handler: 'index.handler'";

  test("ignores comments and strings, survives unbalanced parens in strings", () => {
    const src = `// new lambda.Function(this, "c", {})\nconst s = "new lambda.Function(";\n` +
      fn(`${node}, code: lambda.Code.fromAsset("lambda/db_setup"), description: "(("`);
    const r = discoverInSource(src, file, cdkRoot);
    expect(r.failures).toEqual([]);
    expect(r.targets).toHaveLength(1);
    expect(r.targets[0]).toMatchObject({ sourceFile: "lib/fixture.ts", label: "${id}-Fx", assetPath: "lambda/db_setup" });
  });

  test("evaluates path.join/resolve with __dirname", () => {
    const r = discoverInSource(
      fn(`${node}, code: lambda.Code.fromAsset(path.join(__dirname, "..", "lambda", "lib"))`),
      file,
      cdkRoot
    );
    expect(r.targets[0].assetPath).toBe("lambda/lib");
  });

  test.each([
    ["asset options", fn(`${node}, code: lambda.Code.fromAsset("lambda/lib", { exclude: ["x"] })`), "asset options not supported"],
    ["NodejsFunction", fn(node, "NodejsFunction"), "NodejsFunction"],
    ["dynamic runtime", fn(`runtime: rt, handler: "a.b", code: lambda.Code.fromAsset("l")`), "runtime not statically declared"],
    ["non-literal handler", fn(`runtime: lambda.Runtime.NODEJS_22_X, handler: h, code: lambda.Code.fromAsset("l")`), "handler not a string literal"],
    ["unknown code", fn(`${node}, code: makeCode()`), "not a recognised Code"],
    ["unresolvable path", fn(`${node}, code: lambda.Code.fromAsset(dir)`), "not statically resolvable"],
  ])("fails explicitly on %s", (_name, src, reason) => {
    const r = discoverInSource(src, file, cdkRoot);
    expect(r.targets).toEqual([]);
    expect(r.failures).toHaveLength(1);
    expect(r.failures[0]).toMatchObject({ sourceFile: "lib/fixture.ts", label: "${id}-Fx" });
    expect(r.failures[0].reason).toContain(reason);
  });

  test("allows only Python, Docker and inline code to skip", () => {
    const r = discoverInSource(
      [
        fn(`runtime: lambda.Runtime.PYTHON_3_12, handler: "a.b", code: lambda.Code.fromAsset("l")`),
        fn(`${node}, code: lambda.Code.fromInline("x")`),
        fn(`${node}, code: lambda.Code.fromAssetImage("d")`),
        `new lambda.DockerImageFunction(this, "d", {});`,
      ].join("\n"),
      file,
      cdkRoot
    );
    expect(r.failures).toEqual([]);
    expect(r.skipped.every((s) => ALLOWED_SKIP_REASONS.some((a) => s.reason.startsWith(a)))).toBe(true);
    expect(r.skipped).toHaveLength(4);
  });
});

describe("stub node_modules", () => {
  test("subpath requires resolve", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stub-sub-"));
    try {
      createStubNodeModules(path.join(dir, "node_modules"), ["pkg/sub/path", "@scope/pkg/sub", "plain"]);
      fs.writeFileSync(path.join(dir, "probe.js"), "module.exports = ['pkg/sub/path','@scope/pkg/sub','@scope/pkg','plain'].map(s => typeof require(s));");
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      expect(require(path.join(dir, "probe.js"))).toEqual(["function", "function", "function", "function"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.each(targets)("$label ($sourceFile)", ({ label, sourceFile, assetPath, assetAbs, handler }) => {
  const run = KNOWN_PACKAGING_ISSUES.has(`${sourceFile}::${label}`) ? test.failing : test;
  run(`handler "${handler}" loads from its bundled asset "${assetPath}"`, () => {
    expect(fs.existsSync(assetAbs)).toBe(true);

    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "lambda-asset-"));
    try {
      fs.cpSync(assetAbs, sandbox, { recursive: true });
      // Stub only packages not already bundled in the asset.
      fs.cpSync(stubNodeModules, path.join(sandbox, "node_modules"), {
        recursive: true,
        force: false,
        errorOnExist: false,
      });

      const { modulePath, exportName } = splitHandler(handler);
      const moduleAbsPath = path.join(sandbox, modulePath);

      let loaded: Record<string, unknown> = {};
      expect(() => {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        loaded = require(moduleAbsPath);
      }).not.toThrow();

      expect(typeof loaded[exportName]).toBe("function");
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });
});
