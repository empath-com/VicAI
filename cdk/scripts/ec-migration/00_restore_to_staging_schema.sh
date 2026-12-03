#!/usr/bin/env bash
set +x
set -euo pipefail

if [[ $# != 1 || ${1-} != --confirm || -z ${EC_SOURCE_SERVICE-} || -z ${TARGET_SERVICE-} ]]; then
  echo 'Usage: set EC_SOURCE_SERVICE and TARGET_SERVICE, then run with --confirm.' >&2
  exit 2
fi

echo 'Dumping the in-scope EC public tables and restoring them into a new ec_legacy schema on the target.'
echo 'No public application tables will be written. An existing ec_legacy schema will cause the restore to fail.'

tables=(users system_prompt_history empathy_prompt_history simulation_groups patients patient_data
  patient_prompt_history enrolments student_interactions sessions messages user_engagement_log feedback
  conversation_analytics_jobs conversation_analytics_snapshots conversation_metric_counts
  conversation_recommendation_topics)
args=(--schema=public --strict-names --no-owner --no-acl)
for table in "${tables[@]}"; do args+=("--table=public.$table"); done

umask 077
work=$(mktemp -d)
trap 'rm -f -- "$work/pre.sql" "$work/data.sql" "$work/post.sql"; rmdir -- "$work"' EXIT

# Only retarget table references, not public.uuid_generate_v4(), public.citext, etc.
pattern=$(IFS='|'; echo "${tables[*]}")
dump() { PGSERVICE="$EC_SOURCE_SERVICE" pg_dump "${args[@]}" "$@"; }
for section in pre post; do
  dump --schema-only --section="$section-data" |
    EC_TABLE_PATTERN="$pattern" perl -pe 's/\bpublic\.($ENV{EC_TABLE_PATTERN})\b/ec_legacy.$1/g' > "$work/$section.sql"
done

# COPY payloads are opaque (including values containing the text "public.").
dump --data-only | awk '
  !in_copy && /^COPY public\./ { sub(/^COPY public\./, "COPY ec_legacy."); in_copy = 1 }
  in_copy && $0 == "\\." { in_copy = 0 }
  { print }
' > "$work/data.sql"

# Install FKs and indexes after COPY. Do not send COMMIT if any file read fails.
{
  echo 'BEGIN; SET LOCAL statement_timeout = 0; SET LOCAL idle_in_transaction_session_timeout = 0;'
  echo 'CREATE EXTENSION IF NOT EXISTS citext WITH SCHEMA public; CREATE SCHEMA ec_legacy;'
  cat "$work/pre.sql" "$work/data.sql" "$work/post.sql" && echo 'COMMIT;'
} | PGSERVICE="$TARGET_SERVICE" psql -X -v ON_ERROR_STOP=1
