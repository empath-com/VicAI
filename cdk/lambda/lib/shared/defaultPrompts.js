const fs = require("fs");
const path = require("path");

const directory = path.join(__dirname, "prompts");
const DEFAULT_DEBRIEF_PROMPT = fs.readFileSync(path.join(directory, "defaultDebriefPrompt.txt"), "utf8").trim();
const DEFAULT_SYSTEM_PROMPT = fs.readFileSync(path.join(directory, "defaultSystemPrompt.txt"), "utf8").trim();

module.exports = { DEFAULT_DEBRIEF_PROMPT, DEFAULT_SYSTEM_PROMPT };
