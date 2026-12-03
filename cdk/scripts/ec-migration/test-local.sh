#!/usr/bin/env bash
set +x
set -euo pipefail
# EC's filepath migration must never query S3 during this local test.
unset DATA_INGESTION_BUCKET

cd "$(dirname "$0")"
scripts=$PWD
repo=$(cd ../../.. && pwd)
work=$(mktemp -d)
source_db=
target_db=
cleanup() {
  local status=$?
  for db in "$source_db" "$target_db"; do
    if [[ -n $db ]]; then
      if docker rm -f "$db" >/dev/null; then
        echo 'Removed disposable container.'
      else
        echo "Could not remove container $db" >&2
        status=1
      fi
    fi
  done
  rm -r -- "$work"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# These are disposable credentials; the Docker port is assigned dynamically on loopback.
password=$(node -p "require('node:crypto').randomUUID()")
start_db() {
  POSTGRES_PASSWORD="$password" docker run -d --rm -e POSTGRES_PASSWORD -e POSTGRES_DB=pipt \
    -p 127.0.0.1::5432 pgvector/pgvector:pg16
}
source_db=$(start_db)
target_db=$(start_db)

# Reuse the bundled migration runner and local connection approach from test-migrations.mjs.
# Copy EC migrations to a temporary directory instead of running inside legacy/.
mkdir "$work/ec"
cp "$repo"/legacy/ec/cdk/lambda/db_setup/migrations/*.js "$work/ec/"
# Native Windows Node needs native paths when the harness is run in Git Bash.
native_path() { if command -v cygpath >/dev/null; then cygpath -w "$1"; else printf '%s\n' "$1"; fi; }
apply_migrations() {
  local bound
  bound=$(docker port "$1" 5432/tcp)
  [[ $bound =~ ^127\.0\.0\.1:([0-9]+)$ ]] || return 1
  (
    cd "$work"
    python -m zipfile -e "$(native_path "$3")" "$4"
    TEST_DB_PORT=${BASH_REMATCH[1]} TEST_DB_PASSWORD=$password \
      node - "$(native_path "$2")" "$4" "$5" <<'JS'
const assert = require("node:assert/strict");
const { join } = require("node:path");
const { createRequire } = require("node:module");
const { setTimeout: delay } = require("node:timers/promises");
const [dir, layer, expected] = process.argv.slice(2);
const layerRequire = createRequire(join(process.cwd(), layer, "nodejs", "package.json"));
const migrate = layerRequire("node-pg-migrate").default;
const { Client } = layerRequire("pg");
(async () => {
  let release;
  for (let attempt = 0; ; attempt++) {
    const client = new Client({
      host: "127.0.0.1", port: Number(process.env.TEST_DB_PORT), database: "pipt",
      user: "postgres", password: process.env.TEST_DB_PASSWORD, ssl: false,
      connectionTimeoutMillis: 1000,
    });
    try { await client.connect(); }
    catch (error) {
      await client.end();
      if (attempt === 59) throw error;
      await delay(500);
      continue;
    }
    release = client;
    break;
  }
  try {
    await migrate({ dbClient: release, dir, direction: "up", count: Infinity,
      migrationsTable: "pgmigrations", createSchema: false,
      logger: { debug() {}, info() {}, warn: console.warn, error: console.error } });
    const { rows } = await release.query("SELECT name FROM pgmigrations ORDER BY id");
    if (expected === "ec") {
      assert.equal(rows.length, 23);
      assert.equal(rows.at(-1).name, "1704111720000_canonicalize_user_emails");
    } else {
      assert.deepEqual(rows.map(row => row.name), ["baseline_schema", "001_baseline",
        "002_database_settings", "003_question_bank_clinical_intent", "004_ec_union_columns",
        "005_ec_new_tables", "006_model_voice_settings"]);
    }
    console.log(`${expected}: ${rows.length} migration files applied.`);
  } finally { await release.end(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
JS
  )
}
apply_migrations "$source_db" "$work/ec" "$repo/legacy/ec/cdk/layers/node-pg-migrate.zip" ec-layer ec
apply_migrations "$target_db" "$repo/cdk/lambda/db_setup/migrations" "$repo/cdk/layers/node-pg-migrate.zip" merged-layer merged

source_sql() { docker exec -i "$source_db" psql -X -v ON_ERROR_STOP=1 -U postgres -d pipt "$@"; }
target_sql() { docker exec -i "$target_db" psql -X -v ON_ERROR_STOP=1 -U postgres -d pipt "$@"; }
source_sql <<'SQL'
INSERT INTO users (user_id, user_email, first_name, roles)
SELECT ('10000000-0000-0000-0000-' || lpad(i::text, 12, '0'))::uuid,
       'fixture' || i || '@example.com', 'Fixture ' || i,
       ARRAY[CASE WHEN i <= 2 THEN 'instructor' ELSE 'student' END]
FROM generate_series(1, 5) i;
INSERT INTO system_prompt_history (prompt_content, created_at)
VALUES ('Old synthetic prompt', '2025-01-01'), ('Latest synthetic prompt', '2025-01-02');
INSERT INTO empathy_prompt_history (prompt_content, empathy_tool, schema_identifier, schema_variant, schema_version, created_at)
VALUES ('Synthetic empathy prompt', 'NURSE_RELAXED', 'fixture-schema', 'relaxed', 'v2', '2025-01-03');
INSERT INTO simulation_groups (group_name) VALUES ('No instructor');
INSERT INTO simulation_groups (simulation_group_id, group_name, empathy_enabled, empathy_tool_override,
  empathy_prompt_override, admin_voice_enabled, instructor_voice_enabled)
VALUES ('20000000-0000-0000-0000-000000000001', 'Fixture group', true, 'NURSE_RELAXED', 'Synthetic override', true, false);
INSERT INTO enrolments (enrolment_id, user_id, simulation_group_id, enrolment_type, time_enroled)
SELECT ('30000000-0000-0000-0000-' || right(user_id::text, 12))::uuid,
       user_id, '20000000-0000-0000-0000-000000000001', roles[1],
       CASE user_email::text WHEN 'fixture1@example.com' THEN '2025-01-02'::timestamp ELSE '2025-01-01'::timestamp END
FROM users;
INSERT INTO patients (patient_id, simulation_group_id, patient_name, voice_id)
VALUES ('40000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-000000000001', 'Fixture patient A', 'tiffany'),
       ('40000000-0000-0000-0000-000000000002', '20000000-0000-0000-0000-000000000001', 'Fixture patient B', 'matthew');
INSERT INTO patient_data (patient_id, filename, filepath, s3_bucket_reference)
VALUES ('40000000-0000-0000-0000-000000000001', 'fixture.txt', '40000000-0000-0000-0000-000000000001/fixture.txt', 'fixture-bucket');
INSERT INTO patient_prompt_history (patient_id, prompt_content)
VALUES ('40000000-0000-0000-0000-000000000001', 'Synthetic persona prompt');
INSERT INTO student_interactions (student_interaction_id, patient_id, enrolment_id, patient_score, patient_context_embedding)
VALUES ('50000000-0000-0000-0000-000000000001', '40000000-0000-0000-0000-000000000001',
        '30000000-0000-0000-0000-000000000003', 84, ARRAY[0.1, 0.2]);
INSERT INTO sessions (session_id, student_interaction_id, session_name, completion_status, completed_at,
  active_duration_seconds, session_context_embeddings, started_at, last_activity_at, completion_reason)
SELECT ('60000000-0000-0000-0000-' || lpad(i::text, 12, '0'))::uuid,
  '50000000-0000-0000-0000-000000000001', 'Fixture session ' || i, status,
  CASE WHEN i > 1 THEN '2025-01-02 12:00Z'::timestamptz END, 30, ARRAY[0.3, 0.4],
  '2025-01-02 11:59Z', '2025-01-02 11:59:30Z', CASE WHEN i = 2 THEN 'fixture completion' END
FROM unnest(ARRAY['in_progress', 'completed', 'abandoned']) WITH ORDINALITY AS statuses(status, i);
INSERT INTO messages (session_id, student_sent, message_content, time_sent, empathy_evaluation)
VALUES ('60000000-0000-0000-0000-000000000002', true, 'Synthetic student message', '2025-01-02 11:59', '{"score":4}'),
       ('60000000-0000-0000-0000-000000000002', false, E'Synthetic reply\nCOPY public.users', '2025-01-02 11:59:30', NULL);
INSERT INTO user_engagement_log (user_id, simulation_group_id, patient_id, enrolment_id, engagement_type)
VALUES ('10000000-0000-0000-0000-000000000003', '20000000-0000-0000-0000-000000000001',
        '40000000-0000-0000-0000-000000000001', '30000000-0000-0000-0000-000000000003', 'fixture'),
       (NULL, NULL, NULL, NULL, 'unlinked fixture');
INSERT INTO feedback (session_id, score) VALUES ('60000000-0000-0000-0000-000000000002', 95);
INSERT INTO conversation_analytics_jobs (session_id, status)
VALUES ('60000000-0000-0000-0000-000000000002', 'completed');
INSERT INTO conversation_analytics_snapshots (session_id, rubric_version, communication_score)
VALUES ('60000000-0000-0000-0000-000000000002', 'fixture-v1', 93);
INSERT INTO conversation_metric_counts (session_id, metric_key, metric_count)
VALUES ('60000000-0000-0000-0000-000000000002', 'empathy_statements', 1);
INSERT INTO conversation_recommendation_topics (session_id, topic_key)
VALUES ('60000000-0000-0000-0000-000000000002', 'fixture-topic');
CREATE TABLE langchain_pg_fixture (content text);
INSERT INTO langchain_pg_fixture VALUES ('out of scope');
SQL

# Each service exists only in its own container and points at its own loopback.
export EC_SOURCE_SERVICE=fixture_source TARGET_SERVICE=fixture_target
install_service() {
  printf '[%s]\nhost=127.0.0.1\ndbname=pipt\nuser=postgres\n' "$2" |
    docker exec -i "$1" sh -c 'cat > /tmp/fixture-service.conf'
}
install_service "$source_db" "$EC_SOURCE_SERVICE"
install_service "$target_db" "$TARGET_SERVICE"
# Inside the containers, the generated password is already present in POSTGRES_PASSWORD.
pg_dump() {
  MSYS2_ARG_CONV_EXCL='*' docker exec -i -e PGSERVICE -e PGSERVICEFILE=/tmp/fixture-service.conf "$source_db" \
    sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" exec pg_dump "$@"' sh "$@"
}
psql() {
  MSYS2_ARG_CONV_EXCL='*' docker exec -i -e PGSERVICE -e PGSERVICEFILE=/tmp/fixture-service.conf \
    -e PGAPPNAME=ec_etl_test "$target_db" sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" exec psql "$@"' sh "$@"
}
export source_db target_db
export -f pg_dump psql
[[ $(target_sql -Atc "SHOW statement_timeout") == 30s ]]
[[ $(target_sql -Atc "SHOW idle_in_transaction_session_timeout") == 1min ]]
# Observe settings inside the unmodified ETL sessions, before staging DDL
# (including indexes) and before transform/verify create their temp tables.
target_sql <<'SQL'
CREATE FUNCTION assert_etl_timeouts() RETURNS event_trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('application_name') = 'ec_etl_test' AND
     (current_setting('statement_timeout'), current_setting('idle_in_transaction_session_timeout')) <> ('0','0') THEN
    RAISE EXCEPTION 'ETL did not disable both timeouts';
  END IF;
END $$;
CREATE EVENT TRIGGER check_etl_timeouts ON ddl_command_start EXECUTE FUNCTION assert_etl_timeouts();
SQL
if bash "$scripts/00_restore_to_staging_schema.sh"; then
  echo 'Restore unexpectedly accepted a missing --confirm.' >&2
  exit 1
fi
bash "$scripts/00_restore_to_staging_schema.sh" --confirm
[[ $(target_sql -Atc "SELECT count(*) FROM pg_tables WHERE schemaname = 'ec_legacy'") == 17 ]]
echo 'Restore: confirmation gate enforced; only the 17 mapped EC tables staged.'
if bash "$scripts/00_restore_to_staging_schema.sh" --confirm > "$work/restore-again.log" 2>&1; then
  echo 'Restore unexpectedly accepted existing staging schema.' >&2; exit 1
fi
grep -Fq 'schema "ec_legacy" already exists' "$work/restore-again.log"

org=70000000-0000-0000-0000-000000000001
transform() { PGSERVICE=$TARGET_SERVICE psql -X -v "org=$org" < "$scripts/10_transform.sql"; }
verify() { PGSERVICE=$TARGET_SERVICE psql -X -v "org=$org" < "$scripts/20_verify.sql"; }
dump_target() {
  docker exec "$target_db" pg_dump -U postgres -d pipt --schema=public --data-only |
    sed -E '/^\\(un)?restrict /d'
}

existing=80000000-0000-0000-0000-000000000001
target_sql -v id="$existing" <<'SQL'
INSERT INTO organizations (organization_id, name) VALUES (:'id', 'Existing organization');
INSERT INTO users (user_id, organization_id, user_email) VALUES (:'id', :'id', 'existing@example.com'),
  (gen_random_uuid(), :'id', 'other@example.com');
INSERT INTO simulation_groups (simulation_group_id, organization_id, group_name, created_by)
VALUES (:'id', :'id', 'Existing group', :'id');
INSERT INTO personas (persona_id, simulation_group_id, persona_name) VALUES (:'id', :'id', 'Existing persona');
INSERT INTO enrollments (enrollment_id, user_id, simulation_group_id, enrollment_type) VALUES (:'id', :'id', :'id', 'student');
INSERT INTO student_interactions (student_interaction_id, persona_id, enrollment_id) VALUES (:'id', :'id', :'id');
INSERT INTO chats (chat_id, student_interaction_id, chat_name) VALUES (:'id', :'id', 'Existing chat');
SQL
dump_target | grep -F "$existing" > "$work/existing-before"
target_sql <<'SQL'
INSERT INTO users (user_email) VALUES ('Fixture3@example.com');
-- The normal EC constraints prevent these first two kinds of duplicates;
-- simulate a staging copy missing those constraints, not a weaker real source.
ALTER TABLE ec_legacy.users DROP CONSTRAINT users_user_email_key;
ALTER TABLE ec_legacy.enrolments DROP CONSTRAINT enrolments_simulation_group_id_user_id_key;
INSERT INTO ec_legacy.users (user_email) VALUES ('fixture1@example.com');
INSERT INTO ec_legacy.enrolments (user_id, simulation_group_id)
SELECT user_id, simulation_group_id FROM ec_legacy.enrolments WHERE enrolment_type = 'student' LIMIT 1;
INSERT INTO ec_legacy.student_interactions (patient_id, enrolment_id)
SELECT patient_id, enrolment_id FROM ec_legacy.student_interactions;
INSERT INTO ec_legacy.messages (student_sent, message_content) VALUES (NULL, 'bad sender'), (true, 'missing enrollment');
SQL
dump_target > "$work/before.sql"
if transform > "$work/conflict.log" 2>&1; then
  echo 'Transform unexpectedly accepted a conflicting email.' >&2
  exit 1
fi
cat "$work/conflict.log"
grep -Fq 'email already exists: fixture3@example.com' "$work/conflict.log"
for pair in 'duplicate EC email' 'duplicate EC group/user' 'duplicate EC patient/enrolment'; do
  [[ $(grep -Fc "$pair" "$work/conflict.log") == 2 ]]
done
grep -Fq 'NULL student_sent' "$work/conflict.log"
grep -Fq 'student message without an enrolled user' "$work/conflict.log"
grep -Fq 'EC migration conflicts found; no rows imported' "$work/conflict.log"
dump_target > "$work/after.sql"
cmp "$work/before.sql" "$work/after.sql"
echo 'Preflight: all duplicate keys and invalid senders reported; public data unchanged.'
target_sql <<'SQL'
DELETE FROM users WHERE user_email = 'Fixture3@example.com';
DELETE FROM ec_legacy.messages WHERE session_id IS NULL;
DELETE FROM ec_legacy.student_interactions WHERE patient_score IS NULL;
DELETE FROM ec_legacy.enrolments WHERE enrolment_type IS NULL;
DELETE FROM ec_legacy.users WHERE first_name IS NULL;
SQL

transform
verify
dump_target | grep -F "$existing" > "$work/existing-after"
cmp "$work/existing-before" "$work/existing-after"
dump_target > "$work/before.sql"
if transform > "$work/rerun.log" 2>&1; then echo 'Transform unexpectedly accepted existing org.' >&2; exit 1; fi
grep -Fq 'organization UUID' "$work/rerun.log"
grep -Fq 'no rows imported' "$work/rerun.log"
dump_target > "$work/after.sql"
cmp "$work/before.sql" "$work/after.sql"
echo 'Isolation: existing GENRx2 rows unchanged; restore and transform reruns refused.'
target_sql <<'SQL'
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM organizations WHERE user_role = 'Pharmacist' AND ai_persona = 'Patient'
                    AND system_prompt = 'Latest synthetic prompt')
    OR NOT EXISTS (SELECT FROM simulation_groups WHERE created_by = '10000000-0000-0000-0000-000000000002'
                    AND empathy_enabled AND empathy_tool_override = 'NURSE_RELAXED' AND NOT instructor_voice_enabled)
    OR NOT EXISTS (SELECT FROM simulation_groups WHERE group_name = 'No instructor' AND created_by IS NULL)
    OR NOT EXISTS (SELECT FROM empathy_prompt_history WHERE organization_id = '70000000-0000-0000-0000-000000000001'
                    AND prompt_content = 'Synthetic empathy prompt' AND empathy_tool = 'NURSE_RELAXED'
                    AND schema_identifier = 'fixture-schema' AND schema_variant = 'relaxed' AND schema_version = 'v2'
                    AND created_at = '2025-01-03' AND modified_by IS NULL)
    OR (SELECT count(*) FROM personas WHERE base_model_key = 'llama3-70b' AND voice_module_key = 'voice_tts'
                    AND voice_settings = jsonb_build_object('voice_id', voice_id, 'engine', 'neural')
                    AND voice_enabled AND voice_persona_prompt IS NULL) <> 2
    OR NOT EXISTS (SELECT FROM persona_data WHERE display_name = 'fixture.txt'
                    AND filepath = '40000000-0000-0000-0000-000000000001/fixture.txt')
    OR NOT EXISTS (SELECT FROM persona_prompt_history WHERE prompt_kind = 'text')
    OR NOT EXISTS (SELECT FROM student_interactions WHERE persona_score = 84)
    OR (SELECT array_agg(status ORDER BY chat_id) FROM chats WHERE chat_id IN (SELECT session_id FROM ec_legacy.sessions))
       IS DISTINCT FROM ARRAY['active','concluded','expired']::varchar[]
    OR NOT EXISTS (SELECT FROM chats WHERE status = 'concluded' AND ended_at = '2025-01-02 12:00Z'
                    AND active_duration_seconds = 30 AND completion_reason = 'fixture completion')
    OR NOT EXISTS (SELECT FROM messages WHERE sender_type = 'student'
                    AND user_id = '10000000-0000-0000-0000-000000000003' AND empathy_evaluation = '{"score":4}'
                    AND sent_at = '2025-01-02 11:59Z' AND matched_question_ids IS NULL)
    OR NOT EXISTS (SELECT FROM messages WHERE sender_type = 'ai' AND user_id IS NULL
                    AND message_content = E'Synthetic reply\nCOPY public.users')
    OR NOT EXISTS (SELECT FROM conversation_analytics_snapshots WHERE communication_score = 93)
    OR (SELECT count(*) FROM users WHERE cognito_sub IS NULL AND organization_id = '70000000-0000-0000-0000-000000000001') <> 5 THEN
    RAISE EXCEPTION 'fixture mappings differ from expectations';
  END IF;
END $$;
SQL
echo 'Mappings: fixture values match, including all three statuses, sender, Polly and empathy.'

target_sql -c "UPDATE messages SET empathy_evaluation = '{\"score\":4.00}' WHERE sender_type = 'student';"
if verify > "$work/value.log" 2>&1; then echo 'Verify unexpectedly accepted changed JSONB bytes.' >&2; exit 1; fi
grep -Eq '^ messages +\| +1 *$' "$work/value.log"
grep -Fq 'EC verification failed' "$work/value.log"
echo 'Verify: rejected changed empathy JSONB bytes with keys, counts and references intact.'
target_sql -c "UPDATE messages SET user_id = '99999999-0000-0000-0000-000000000001' WHERE sender_type = 'student';
  DELETE FROM conversation_metric_counts;
  UPDATE messages SET empathy_evaluation = '{\"score\":4}' WHERE sender_type = 'student';"
if verify > "$work/mismatch.log" 2>&1; then
  echo 'Verify unexpectedly accepted missing rows and an orphan sender.' >&2
  exit 1
fi
grep -Eq 'conversation_metric_counts +\| +1 +\| +0 +\| +1' "$work/mismatch.log"
grep -Eq 'messages.user_id +\| +1' "$work/mismatch.log"
grep -Fq 'EC verification failed' "$work/mismatch.log"
echo 'Verify: rejected a missing analytics row and an orphan student sender.'
echo 'Local EC ETL test passed.'
