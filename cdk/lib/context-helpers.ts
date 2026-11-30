import { Node } from "constructs";

export function getEnumContext<T extends string>(node: Node, key: string, allowed: readonly T[]): T | undefined {
  const value: unknown = node.tryGetContext(key);
  if (value === undefined) return undefined;
  const match = allowed.find((option) => option === value);
  if (match !== undefined) return match;
  throw new Error(`CDK context "${key}" must be one of: ${allowed.join(", ")}.`);
}

export function getBooleanContext(node: Node, key: string, defaultValue: boolean): boolean {
  const value: unknown = node.tryGetContext(key);
  if (value === undefined) return defaultValue;
  if (value === true || value === "true") return true;
  if (value === false || value === "false") return false;
  throw new Error(`CDK context "${key}" must be true or false.`);
}

export function getStringArrayContext(node: Node, key: string, defaultValue: string[]): string[] {
  let value: unknown = node.tryGetContext(key);
  if (value === undefined) return defaultValue;

  const error = `CDK context "${key}" must be an array of strings (a JSON array when passed via -c).`;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch (cause) {
      throw new Error(error, { cause });
    }
  }
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new Error(error);
  }
  return value;
}

export function getEmpathSocketUrl(node: Node): string {
  const value: unknown = node.tryGetContext("socketUrl");
  if (typeof value !== "string" || !/^wss:\/\/[^/\s?#]+(?:[/?#]\S*)?$/.test(value)) {
    throw new Error('Empath network mode requires CDK context "socketUrl" to be a public wss:// URL.');
  }
  return value;
}
