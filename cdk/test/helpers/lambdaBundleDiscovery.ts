/**
 * Discovers every Lambda function defined under `cdk/lib/**` (recursively, so
 * files moved into `lib/constructs/` are still found) and extracts its runtime,
 * `Code.fromAsset(...)` directory and `handler` by walking the TypeScript AST
 * (comments and strings can't produce false matches). No CDK synth is needed,
 * so this stays fast and needs no AWS context.
 *
 * fromAsset paths are resolved the way CDK resolves them at synth time:
 * plain relative strings and `path.resolve(...)` are relative to the cdk/
 * directory (the cwd of `cdk synth`), `__dirname` is the source file's
 * directory, and `path.join(...)` is purely lexical.
 *
 * Anything that cannot be analysed statically is reported in `failures`
 * (never silently skipped). `skipped` only ever holds Python runtimes, Docker
 * image functions and genuine inline code.
 */
import * as fs from "fs";
import * as path from "path";
import * as ts from "typescript";
import { builtinModules } from "module";
import { IgnoreMode, IgnoreStrategy, CopyOptions } from "aws-cdk-lib";

export interface LambdaTarget {
  /** File that defines the Lambda, relative to cdk/, POSIX slashes. */
  sourceFile: string;
  /** CDK construct id / handler, for readable test names. */
  label: string;
  /** Asset directory relative to cdk/ (display only), POSIX slashes. */
  assetPath: string;
  /** Absolute asset directory, resolved like CDK does. */
  assetAbs: string;
  assetOptions: CopyOptions;
  /** Value passed to `handler:`, e.g. "lib/studentFunction.handler". */
  handler: string;
}

export interface SkippedLambda {
  sourceFile: string;
  label: string;
  reason: string;
}

export interface Discovery {
  targets: LambdaTarget[];
  /** Allowed skips only: Python, Docker image / container code, inline code. */
  skipped: SkippedLambda[];
  /** Constructs this test cannot analyse; any entry must fail the suite. */
  failures: SkippedLambda[];
}

export const ALLOWED_SKIP_REASONS = [
  "non-Node.js runtime (PYTHON",
  "Docker image function",
  "container image code",
  "inline code",
];

export function toPosix(p: string): string {
  return p.replace(/\\/g, "/");
}

function walk(dir: string, extension: string, excludeDirs: string[] = []): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (excludeDirs.includes(entry.name)) continue;
      results.push(...walk(full, extension, excludeDirs));
    } else if (
      entry.name.endsWith(extension) &&
      !entry.name.endsWith(".d.ts")
    ) {
      results.push(full);
    }
  }
  return results;
}

/** Applies `path.join` / `path.resolve` semantics; resolve is relative to the CDK app cwd. */
export function applyPathCall(
  fn: "join" | "resolve",
  parts: string[],
  cdkRoot: string
): string {
  return fn === "join" ? path.join(...parts) : path.resolve(cdkRoot, ...parts);
}

/** Final absolute directory for an evaluated fromAsset argument (relative values are cdk/-relative). */
export function resolveAssetPath(value: string, cdkRoot: string): string {
  return path.resolve(cdkRoot, value);
}

function stringValue(node: ts.Node | undefined): string | null {
  if (node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))) {
    return node.text;
  }
  return null;
}

function evalPathExpr(node: ts.Expression, sourcePath: string, cdkRoot: string): string | null {
  const literal = stringValue(node);
  if (literal !== null) return literal;
  if (ts.isIdentifier(node) && node.text === "__dirname") return path.dirname(sourcePath);
  if (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    ts.isIdentifier(node.expression.expression) &&
    node.expression.expression.text === "path" &&
    (node.expression.name.text === "join" || node.expression.name.text === "resolve")
  ) {
    const parts: string[] = [];
    for (const arg of node.arguments) {
      const value = evalPathExpr(arg, sourcePath, cdkRoot);
      if (value === null) return null;
      parts.push(value);
    }
    return applyPathCall(node.expression.name.text as "join" | "resolve", parts, cdkRoot);
  }
  return null;
}

const FUNCTION_CONSTRUCTORS = new Set([
  "Function",
  "TriggerFunction",
  "DockerImageFunction",
  "NodejsFunction",
]);

function constructorName(expr: ts.Expression): string | null {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  return null;
}

function findProperty(obj: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined {
  for (const prop of obj.properties) {
    if (
      ts.isPropertyAssignment(prop) &&
      (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) &&
      prop.name.text === name
    ) {
      return prop.initializer;
    }
  }
  return undefined;
}

function assetOptionsValue(node: ts.Expression | undefined): CopyOptions | null {
  if (!node) return {};
  if (!ts.isObjectLiteralExpression(node)) return null;
  const options: { exclude?: string[]; ignoreMode?: IgnoreMode } = {};
  for (const prop of node.properties) {
    if (!ts.isPropertyAssignment(prop) || !ts.isIdentifier(prop.name)) return null;
    const value = prop.initializer;
    if (prop.name.text === "exclude" && ts.isArrayLiteralExpression(value)) {
      const patterns = value.elements.map(stringValue);
      if (patterns.some((p) => p === null)) return null;
      options.exclude = patterns.filter((p): p is string => p !== null);
    } else if (prop.name.text === "ignoreMode") {
      const modes = new Map([
        ["cdk.IgnoreMode.GLOB", IgnoreMode.GLOB],
        ["cdk.IgnoreMode.GIT", IgnoreMode.GIT],
        ["cdk.IgnoreMode.DOCKER", IgnoreMode.DOCKER],
      ]);
      const mode = modes.get(value.getText());
      if (!mode) return null;
      options.ignoreMode = mode;
    } else {
      return null;
    }
  }
  return options;
}

/** Stage the same excluded paths as CDK, including re-included subtrees. */
export function copyAsset(assetAbs: string, destination: string, options: CopyOptions): void {
  const strategy = IgnoreStrategy.fromCopyOptions(options, assetAbs);
  fs.cpSync(assetAbs, destination, {
    recursive: true,
    filter: (source) => source === assetAbs || (fs.lstatSync(source).isDirectory()
      ? !strategy.completelyIgnores(source)
      : !strategy.ignores(source)),
  });
}

/** Analyses one source text; exported so the discovery rules can be unit tested on fixtures. */
export function discoverInSource(
  text: string,
  absFile: string,
  cdkRoot: string
): Discovery {
  const result: Discovery = { targets: [], skipped: [], failures: [] };
  const sourceFile = toPosix(path.relative(cdkRoot, absFile));
  const ast = ts.createSourceFile(absFile, text, ts.ScriptTarget.Latest, true);

  const visit = (node: ts.Node): void => {
    if (ts.isNewExpression(node)) {
      const ctor = constructorName(node.expression);
      if (ctor && FUNCTION_CONSTRUCTORS.has(ctor)) analyse(node, ctor);
    }
    ts.forEachChild(node, visit);
  };

  const analyse = (node: ts.NewExpression, ctor: string): void => {
    const args = node.arguments ?? [];
    const idArg = args[1];
    const label = idArg
      ? stringValue(idArg) ??
        (ts.isTemplateExpression(idArg) ? idArg.getText(ast).slice(1, -1) : idArg.getText(ast))
      : "(unnamed)";
    const skip = (reason: string): void => {
      result.skipped.push({ sourceFile, label, reason });
    };
    const fail = (reason: string): void => {
      result.failures.push({ sourceFile, label, reason });
    };

    if (ctor === "DockerImageFunction") return skip("Docker image function (no handler bundle to load)");
    if (ctor === "NodejsFunction") return fail("NodejsFunction is not supported by this test");

    const props = args[2];
    if (!props || !ts.isObjectLiteralExpression(props)) {
      return fail("props argument is not an object literal");
    }

    const runtimeExpr = findProperty(props, "runtime");
    if (
      !runtimeExpr ||
      !ts.isPropertyAccessExpression(runtimeExpr) ||
      constructorName(runtimeExpr.expression) !== "Runtime"
    ) {
      return fail("runtime not statically declared");
    }
    const runtimeName = runtimeExpr.name.text;
    if (runtimeName.startsWith("PYTHON")) return skip(`non-Node.js runtime (${runtimeName})`);
    if (!runtimeName.startsWith("NODEJS")) return fail(`unsupported runtime (${runtimeName})`);

    const codeExpr = findProperty(props, "code");
    if (
      !codeExpr ||
      !ts.isCallExpression(codeExpr) ||
      !ts.isPropertyAccessExpression(codeExpr.expression) ||
      constructorName(codeExpr.expression.expression) !== "Code"
    ) {
      return fail("code is not a recognised Code.* call");
    }
    const codeMethod = codeExpr.expression.name.text;
    if (codeMethod === "fromInline") return skip("inline code");
    if (codeMethod === "fromAssetImage" || codeMethod === "fromEcrImage") {
      return skip("container image code");
    }
    if (codeMethod !== "fromAsset") return fail(`unsupported Code.${codeMethod}`);

    const assetOptions = assetOptionsValue(codeExpr.arguments[1]);
    if (codeExpr.arguments.length > 2 || !assetOptions) {
      return fail("asset options not supported (expected literal exclude and/or ignoreMode)");
    }

    const handler = stringValue(findProperty(props, "handler"));
    if (handler === null) return fail("handler not a string literal");

    const value = evalPathExpr(codeExpr.arguments[0], absFile, cdkRoot);
    if (value === null) return fail("fromAsset path not statically resolvable");

    const assetAbs = resolveAssetPath(value, cdkRoot);
    result.targets.push({
      sourceFile,
      label,
      assetPath: toPosix(path.relative(cdkRoot, assetAbs)),
      assetAbs,
      assetOptions,
      handler,
    });
  };

  visit(ast);
  return result;
}

/** Scans every .ts file under `<cdkRoot>/lib` for Lambda function constructors. */
export function discoverLambdaFunctions(cdkRoot: string): Discovery {
  const merged: Discovery = { targets: [], skipped: [], failures: [] };
  for (const file of walk(path.join(cdkRoot, "lib"), ".ts")) {
    const found = discoverInSource(fs.readFileSync(file, "utf8"), file, cdkRoot);
    merged.targets.push(...found.targets);
    merged.skipped.push(...found.skipped);
    merged.failures.push(...found.failures);
  }
  return merged;
}

/**
 * Collects every bare (non-relative, non-builtin) `require("...")` specifier
 * used under `lambdaDir`, keeping subpaths (`pkg/sub/path`, `@scope/pkg/sub`).
 * These are packages the real Lambda runtime/layers provide but that aren't
 * installed locally; we stub them so the smoke-require only fails on relative
 * requires that escape the bundled asset directory.
 */
export function collectBareRequireSpecifiers(lambdaDir: string): Set<string> {
  const builtins = new Set(builtinModules);
  const specifiers = new Set<string>();
  const requireRegex = /require\(\s*["']([^"']+)["']\s*\)/g;

  for (const file of walk(lambdaDir, ".js", ["node_modules", "__tests__"])) {
    const text = fs.readFileSync(file, "utf8");
    let match: RegExpExecArray | null;
    while ((match = requireRegex.exec(text))) {
      const spec = match[1];
      if (spec.startsWith(".") || spec.startsWith("/") || spec.startsWith("node:")) continue;
      if (builtins.has(spec) || builtins.has(packageName(spec))) continue;
      specifiers.add(spec);
    }
  }
  return specifiers;
}

function packageName(specifier: string): string {
  return specifier.startsWith("@")
    ? specifier.split("/").slice(0, 2).join("/")
    : specifier.split("/")[0];
}

/**
 * Writes a throwaway node_modules tree where every package resolves to a
 * Proxy that accepts any property access / call / `new`, enough for top-level
 * `require(...)` and client construction to succeed without the real
 * dependency (which normally comes from a Lambda layer or runtime image).
 * Each package maps both its root and every subpath to the same stub through
 * an `exports` map, so `pkg/sub/path` resolves too.
 */
export function createStubNodeModules(
  nodeModulesDir: string,
  specifiers: Iterable<string>
): void {
  fs.mkdirSync(nodeModulesDir, { recursive: true });
  const stubBody = `
    function stub() { return proxy; }
    const proxy = new Proxy(stub, {
      get(_target, prop) {
        if (prop === "__esModule") return true;
        if (prop === "then") return undefined; // don't look thenable
        return stub;
      },
      construct() { return proxy; },
      apply() { return proxy; },
    });
    module.exports = proxy;
  `;
  const packages = new Set<string>();
  for (const spec of specifiers) packages.add(packageName(spec));
  for (const pkgName of packages) {
    const pkgDir = path.join(nodeModulesDir, pkgName);
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify({
        name: pkgName,
        version: "0.0.0-stub",
        main: "index.js",
        exports: { ".": "./index.js", "./*": "./index.js" },
      })
    );
    fs.writeFileSync(path.join(pkgDir, "index.js"), stubBody);
  }
}

/** Splits an AWS Lambda handler string into its module path and export name. */
export function splitHandler(handler: string): { modulePath: string; exportName: string } {
  const lastDot = handler.lastIndexOf(".");
  if (lastDot === -1) {
    throw new Error(`Handler "${handler}" is missing a ".exportName" suffix`);
  }
  return {
    modulePath: handler.slice(0, lastDot),
    exportName: handler.slice(lastDot + 1),
  };
}
