import { readFileSync } from "node:fs";
import { join } from "node:path";

const purposes = ["base", "debrief", "matching", "empathy_judge", "empathy_sample", "analytics", "voice_llm"];
const capabilities = ["tool_use", "streaming", "temperature", "system_prompt"];
const implementations = new Map([
  ["anthropic_claude", "anthropic:text"], ["amazon_nova", "amazon:text"],
  ["meta_llama", "meta:text"], ["nova_sonic", "amazon:speech"],
]);

export function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function check(ok: unknown, detail: string): asserts ok {
  if (!ok) throw new Error(`Invalid model catalogue: ${detail}`);
}

function exact(values: unknown[], expected: string[]) {
  return values.length === expected.length && expected.every(key => values.includes(key));
}

export function isModelId(value: unknown): value is string {
  return typeof value === "string" &&
    /^(?:(?:ca|us|eu|global)\.)?[a-z][a-z0-9-]*\.[a-z0-9][a-z0-9.-]*(?::[0-9]+)?$/.test(value) &&
    value.trim() === value;
}

export function loadModelCatalogue(file = join(__dirname, "../shared/models/catalogue.json")) {
  const data: unknown = JSON.parse(readFileSync(file, "utf8"));
  check(isObject(data) && nonempty(data.version), "missing version");
  check(Array.isArray(data.purposes) && exact(data.purposes, purposes), "invalid purposes");
  check(isObject(data.defaults) && exact(Object.keys(data.defaults), purposes), "invalid defaults");
  check(isObject(data.models) && Object.keys(data.models).length, "missing models");
  const slots = new Set<string>();
  const models = Object.entries(data.models).map(([key, m]) => {
    check(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(key) && isObject(m), `invalid entry ${key}`);
    check(typeof m.implementation === "string" &&
      implementations.get(m.implementation) === `${m.provider}:${m.modality}`, `invalid implementation for ${key}`);
    check(Array.isArray(m.purposes) && m.purposes.length && new Set(m.purposes).size === m.purposes.length &&
      m.purposes.every(p => purposes.includes(p) && (p === "voice_llm") === (m.modality === "speech")),
    `invalid purposes for ${key}`);
    check(isObject(m.capabilities) && exact(Object.keys(m.capabilities), capabilities) &&
      Object.values(m.capabilities).every(v => typeof v === "boolean"), `invalid capabilities for ${key}`);
    check(typeof m.enabled === "boolean" && (m.enabled || nonempty(m.disabled_reason)), `invalid enablement for ${key}`);
    check(nonempty(m.label) && isModelId(m.default_model_id) && nonempty(m.parameter), `invalid metadata for ${key}`);
    check(!slots.has(m.parameter), `duplicate parameter slot for ${key}`);
    slots.add(m.parameter);
    return { key, slot: m.parameter, modelId: m.default_model_id, enabled: m.enabled,
      purposes: m.purposes, text: m.modality === "text", streaming: m.capabilities.streaming === true };
  });
  check(data.defaults.empathy_judge !== data.defaults.empathy_sample, "judge and sample must differ");
  for (const [purpose, key] of Object.entries(data.defaults)) {
    check(models.some(m => m.key === key && m.enabled && m.purposes.includes(purpose)), `invalid default for ${purpose}`);
  }
  return models;
}
