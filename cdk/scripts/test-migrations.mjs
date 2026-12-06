/**
 * From the repo root: node cdk/scripts/test-migrations.mjs
 * Requires Node.js, Python 3 (python), and local Docker. Uses the bundled
 * migration runner and a disposable pgvector/Postgres 16 container.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const dir = fileURLToPath(new URL("../lambda/db_setup/migrations/", import.meta.url));
const layer = fileURLToPath(new URL("../layers/node-pg-migrate.zip", import.meta.url));
const temp = mkdtempSync(join(tmpdir(), "vicai-migrations-"));
const name = `vicai-mig-test-${randomUUID()}`;
const password = randomUUID();
const docker = (...args) => execFileSync("docker", args, { encoding: "utf8" }).trim();
let container;
let db;

function cleanup() {
  try {
    if (container) {
      docker("rm", "-f", container);
      console.log("Removed disposable container.");
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]]) {
  process.once(signal, () => {
    cleanup();
    process.exit(code);
  });
}

try {
  execFileSync("python", ["-m", "zipfile", "-e", layer, temp], { stdio: "inherit" });
  const layerRequire = createRequire(join(temp, "nodejs", "package.json"));
  const migrate = layerRequire("node-pg-migrate").default;
  const version = layerRequire("node-pg-migrate/package.json").version;
  const { Client } = layerRequire("pg");

  container = docker("run", "-d", "--rm", "--name", name,
    "-e", `POSTGRES_PASSWORD=${password}`, "-e", "POSTGRES_DB=pipt",
    "-p", "127.0.0.1::5432", "pgvector/pgvector:pg16");
  const port = /^127\.0\.0\.1:(\d+)$/.exec(docker("port", container, "5432/tcp"))?.[1];
  assert.ok(port, "expected a dynamically assigned loopback port");
  for (let attempt = 0; ; attempt++) {
    db = new Client({
      host: "127.0.0.1", port: Number(port), database: "pipt", user: "postgres",
      password, connectionTimeoutMillis: 1000, ssl: false,
    });
    try {
      await db.connect();
      break;
    } catch (error) {
      await db.end();
      db = undefined;
      if (attempt === 59) throw error;
      await delay(500);
    }
  }
  const query = (...args) => db.query(...args);
  const [{ server_version_num }] = (await query("SHOW server_version_num")).rows;
  assert.equal(Math.floor(Number(server_version_num) / 10000), 16);
  console.log(`PostgreSQL 16 + node-pg-migrate ${version}`);
  const run = (direction, count) => migrate({
    dbClient: db, dir, direction, count, migrationsTable: "pgmigrations",
    createSchema: false,
    logger: { debug() {}, info() {}, warn: console.warn, error: console.error },
  });
  const applied = async () => (await query("SELECT name FROM pgmigrations ORDER BY id"))
    .rows.map(({ name }) => name);
  // The shipped runner also discovers the SQL baseline that 001 loads.
  const old = ["baseline_schema", "001_baseline", "002_database_settings", "003_question_bank_clinical_intent"];
  const added = ["004_ec_union_columns", "005_ec_new_tables", "006_model_voice_settings", "007_output_guardrail"];
  const all = [...old, ...added];
  await run("up", Infinity);
  assert.deepEqual(await applied(), all);
  console.log("UP from empty: baseline SQL and 001-007 applied (no pre-created roles or RDS stand-ins).");

  await run("down", 4);
  assert.deepEqual(await applied(), old);
  assert.equal((await query("SELECT to_regclass('public.model_runs') AS result")).rows[0].result, null);
  console.log("DOWN: rolled back 007-004; 001-003 remain.");

  // Test the upgrade path with app roles and pre-006 data already present.
  await query("CREATE ROLE readwrite; CREATE ROLE tablecreator");
  const [{ simulation_group_id: group }] = (await query(
    "INSERT INTO simulation_groups (group_name) VALUES ('Migration fixture') RETURNING simulation_group_id",
  )).rows;
  const [{ persona_id: persona }] = (await query(
    "INSERT INTO personas (simulation_group_id, persona_name, voice_id) VALUES ($1, 'Fixture', 'matthew') RETURNING persona_id",
    [group],
  )).rows;
  const [{ chat_id: chat }] = (await query(`
    WITH interaction AS (
      INSERT INTO student_interactions (persona_id, persona_score) VALUES ($1, 87)
      RETURNING student_interaction_id
    )
    INSERT INTO chats (student_interaction_id) SELECT student_interaction_id FROM interaction
    RETURNING chat_id
  `, [persona])).rows;
  await query("INSERT INTO messages (chat_id, sender_type) VALUES ($1, 'student')", [chat]);
  await run("up", Infinity);
  assert.deepEqual(await applied(), all);
  console.log("UP again: 004-007 reapplied over legacy fixtures.");

  assert.deepEqual((await query(`
    SELECT voice_module_key, voice_model_key, voice_id, base_model_key, voice_settings
    FROM personas WHERE persona_id = $1
  `, [persona])).rows, [{
    voice_module_key: "voice_llm", voice_model_key: "nova-2-sonic", voice_id: "matthew",
    base_model_key: null, voice_settings: null,
  }]);
  assert.deepEqual((await query(`
    SELECT empathy_enabled, analytics_enabled, admin_voice_enabled,
           empathy_model_key, empathy_sample_model_key, debrief_model_key
    FROM simulation_groups WHERE simulation_group_id = $1
  `, [group])).rows, [{
    empathy_enabled: false, analytics_enabled: true, admin_voice_enabled: true,
    empathy_model_key: "claude-haiku-5-5", empathy_sample_model_key: null, debrief_model_key: null,
  }]);
  assert.deepEqual((await query(`
    SELECT persona_score, status, active_duration_seconds, config_snapshot, empathy_evaluation
    FROM student_interactions JOIN chats USING (student_interaction_id) JOIN messages USING (chat_id)
    WHERE chat_id = $1
  `, [chat])).rows, [{
    persona_score: 87, status: "active", active_duration_seconds: 0,
    config_snapshot: null, empathy_evaluation: null,
  }]);
  console.log("Backfill: expected model keys set; inherited settings, voice ID and score preserved.");

  assert.deepEqual((await query(`
    SELECT p.output_guardrail AS persona, g.output_guardrail AS "group"
    FROM personas p JOIN simulation_groups g USING (simulation_group_id) WHERE p.persona_id = $1
  `, [persona])).rows, [{ persona: null, group: null }]);
  assert.equal((await query("SELECT count(*)::int AS rows FROM organizations WHERE default_output_guardrail IS NOT NULL")).rows[0].rows, 0);
  await query("UPDATE personas SET output_guardrail = false WHERE persona_id = $1", [persona]);
  await query("UPDATE personas SET output_guardrail = NULL WHERE persona_id = $1", [persona]);
  console.log("Output filter: nullable booleans on personas, groups and organizations; existing rows stay NULL.");

  const rejects = (sql, params, code = "23514") => assert.rejects(query(sql, params), { code });
  for (const tool of ["CARE", "CARE_RELAXED", "PRISM", "PRISM_RELAXED", "NURSE", "NURSE_RELAXED"]) {
    await query("UPDATE simulation_groups SET empathy_tool_override = $1 WHERE simulation_group_id = $2", [tool, group]);
  }
  await rejects("UPDATE simulation_groups SET empathy_tool_override = 'unknown' WHERE simulation_group_id = $1", [group]);
  await rejects("UPDATE chats SET active_duration_seconds = -1 WHERE chat_id = $1", [chat]);
  await rejects("UPDATE personas SET voice_module_key = 'invalid' WHERE persona_id = $1", [persona]);
  await rejects("UPDATE personas SET voice_model_key = 'Nova_2' WHERE persona_id = $1", [persona]);
  await rejects("UPDATE simulation_groups SET empathy_sample_model_key = empathy_model_key WHERE simulation_group_id = $1", [group]);
  await rejects("INSERT INTO persona_prompt_history (persona_id, prompt_kind, prompt_content) VALUES ($1, 'invalid', 'fixture')", [persona]);
  const insertRun = `INSERT INTO model_runs (chat_id, purpose, model_key, status, idempotency_key)
    VALUES ($1, $2, 'claude-haiku-5-5', 'failed', 'test-run')`;
  await rejects(insertRun, [chat, "invalid"]);
  await query(insertRun, [chat, "empathy_evaluation"]);
  await rejects(insertRun, [chat, "empathy_evaluation"], "23505");
  console.log("CHECKs: accepted all six EC tools; rejected invalid tools, durations, modes, keys, purposes and duplicate runs.");

  const tables = [
    "empathy_prompt_history", "persona_prompt_history", "conversation_analytics_jobs",
    "conversation_analytics_snapshots", "conversation_metric_counts", "conversation_recommendation_topics", "model_runs",
  ];
  for (const table of tables) {
    for (const role of ["readwrite", "tablecreator"]) {
      for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE"]) {
        assert.equal((await query("SELECT has_table_privilege($1, $2, $3) AS granted",
          [role, `public.${table}`, privilege])).rows[0].granted, true);
      }
    }
  }
  console.log("Grants: readwrite and tablecreator can read and write all seven new tables.");

  // Replay the migration SQL itself as well as the runner's tracking cycle.
  const require = createRequire(import.meta.url);
  await query("UPDATE simulation_groups SET empathy_model_key = NULL WHERE simulation_group_id = $1", [group]);
  for (const filename of added) {
    const sql = [];
    require(join(dir, `${filename}.js`)).up({ sql: (statement) => sql.push(statement) });
    await query(sql.join("\n"));
  }
  assert.equal((await query("SELECT empathy_model_key FROM simulation_groups WHERE simulation_group_id = $1", [group])).rows[0].empathy_model_key, null);
  const prompts = (await query("SELECT organization_id, empathy_tool, prompt_content FROM empathy_prompt_history")).rows;
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].organization_id, null);
  assert.equal(prompts[0].empathy_tool, "CARE");
  assert.match(prompts[0].prompt_content, /You are an LLM-as-a-Judge/);
  console.log("SQL replay: one global CARE prompt, explicit NULL preserved.");
} finally {
  try {
    await db?.end();
  } finally {
    cleanup();
  }
}
