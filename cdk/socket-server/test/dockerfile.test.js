"use strict";

// The image copies files one by one, so a new local module that server.js reaches but the Dockerfile
// does not copy builds fine and then crashes the task on start. Walk the local require graph from
// server.js and check that every file it reaches is copied.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");

function copiedPaths() {
  const lines = fs.readFileSync(path.join(root, "Dockerfile"), "utf8").split(/\r?\n/);
  return lines
    .map((line) => line.match(/^COPY\s+(\S+)\s+\S+\s*$/))
    .filter(Boolean)
    .map((m) => m[1]);
}

function isCopied(rel, copies) {
  return copies.some((c) => c === rel || rel.startsWith(`${c}/`));
}

function localRequires(file) {
  const src = fs.readFileSync(file, "utf8");
  const out = [];
  for (const m of src.matchAll(/require\(\s*["'](\.{1,2}\/[^"']+)["']\s*\)/g)) {
    let target = path.resolve(path.dirname(file), m[1]);
    if (!target.endsWith(".js") && !target.endsWith(".json")) target += ".js";
    out.push(target);
  }
  return out;
}

test("Dockerfile copies every local module server.js loads", () => {
  const copies = copiedPaths();
  const seen = new Set();
  const queue = [path.join(root, "server.js")];
  const missing = [];
  while (queue.length) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const rel = path.relative(root, file).split(path.sep).join("/");
    if (!isCopied(rel, copies)) missing.push(rel);
    if (fs.existsSync(file) && file.endsWith(".js")) queue.push(...localRequires(file));
  }
  assert.deepStrictEqual(missing, []);
  assert.ok(seen.size > 5, "the walk should reach the voice modules");
});

test("Dockerfile copies every Python script the server can run", () => {
  const copies = copiedPaths();
  const scripts = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === "test" || entry.name === "__pycache__") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".py")) scripts.push(path.relative(root, full).split(path.sep).join("/"));
    }
  };
  walk(root);
  assert.ok(scripts.length > 0, "the walk should find the Python children");
  assert.deepStrictEqual(scripts.filter((rel) => !isCopied(rel, copies)), []);
});
