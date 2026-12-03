const fs = require("node:fs");
const path = require("node:path");

const DEFAULT_PERSONA_PROMPT = fs.readFileSync(
  path.join(__dirname, "..", "shared", "prompts", "defaultPersonaPrompt.txt"),
  "utf8",
).trim();

module.exports = { DEFAULT_PERSONA_PROMPT };
