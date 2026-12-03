# EC relational data migration

**Not run yet against any live database or AWS service.** The scripts are for an
owner-approved cutover. The local harness uses only synthetic data and throwaway
PostgreSQL containers.

## Prerequisites

- Bash, Perl, `pg_dump`, and `psql`; use maintained PostgreSQL clients that support
  both server versions (`pg_dump` must be at least as new as the source).
- EC's imported PostgreSQL migrations applied on the source; GENRx2 001–006
  applied on the target. The target needs `uuid-ossp` and `citext` in `public`;
  the restore installs `citext` if needed. Use a source read-only account with
  read access to all in-scope tables and a target account with staging DDL,
  extension creation (unless preinstalled), and target DML privileges.
- Configure two libpq connection services in a private `PGSERVICEFILE` and export
  `EC_SOURCE_SERVICE` and `TARGET_SERVICE` with their respective section names.
  Specify host, port, dbname, user and `sslmode=verify-full` in each service;
  supply credentials via a protected libpq password file (`PGPASSFILE`).
  Clients select the service through `PGSERVICE`, never a URL in argv.
  Run on a trusted host with private temporary storage; staging
  holds a second copy of EC data and conflict reports can contain email addresses.
- Choose a new organization UUID (`ORG`). Rehearse on restored copies,
  confirm the source uses UTC for timezone-less message times, and reserve a
  maintenance window. Keep source data and schema stable across all three
  dump steps and keep the target closed to application writes through verify.

## Cutover order

1. Quiesce writes and take restorable snapshots of **both** databases. Confirm
   the recovery points before proceeding.
2. From this directory, restore, transform, then verify. Stop if any command
   fails. Restore refuses an existing `ec_legacy`; transform refuses an existing
   org, conflicting keys, or duplicate emails (including case variants). Do
   not merge or delete conflicting records merely to make the script pass.

   ```bash
   bash 00_restore_to_staging_schema.sh --confirm &&
   PGSERVICE="${TARGET_SERVICE:?}" psql -X -v org="$ORG" -f 10_transform.sql &&
   PGSERVICE="${TARGET_SERVICE:?}" psql -X -v org="$ORG" -f 20_verify.sql
   ```

3. Copy the in-scope S3 objects with unchanged keys (`patient_id == persona_id`).
   Template for each approved key prefix (replace all placeholders):

   ```bash
   aws s3 cp 's3://<EC_BUCKET>/<KEY_PREFIX>/' 's3://<TARGET_BUCKET>/<KEY_PREFIX>/' --recursive
   ```

   Review destination `persona_data.s3_bucket_reference` before enabling
   document access: the transform preserves EC's original bucket reference.
   Coordinate destination bucket bindings and re-trigger `cdk/data_ingestion`
   for the copied objects; verify `persona_data.ingestion_status` reflects
   successful re-ingestion rather than relying on imported status values.
   Do not copy `langchain_pg_*`: EC's Titan v2 and GENRx2's Cohere v4 vectors
   are incompatible. The DynamoDB conversation-memory table is also out of scope.
4. Enable the Cognito migration trigger per
   [EC user migration](../../../docs/EC_USER_MIGRATION.md). Users start with
   `cognito_sub` NULL; no passwords are imported. Monitor the unlinked count
   during the migration window. The count comparison is for cutover, before
   writes reopen; new application rows can legitimately change those totals.

## Mapping and rollback notes

- Source UUIDs are preserved. Latest system prompt and earliest instructor are
  selected by timestamp with UUID as the tie-breaker; a group without an
  instructor keeps a NULL creator. Nullable detached child rows are verified by
  their staged keys where no organization FK path exists.
- EC `ecs-socket-stack.ts`, `rag_chain.py`, and `voice_runtime.py` use
  `meta.llama3-70b-instruct-v1:0` for the patient LLM. Personas use `llama3-70b`
  and `voice_tts`. `voice_settings` records the stored Polly `voice_id` and the
  default `POLLY_ENGINE` (`neural`). EC selects supported engines dynamically
  by voice and region; the effective engine and runtime overrides are not
  stored in PostgreSQL and cannot be recovered by this ETL.
- Validate any EC values that the target schema disallows (for example NULL
  emails, roles, persona/group names, chat parents, or unsupported enrollment
  types). Target constraints abort the entire transform; no values are
  silently substituted. Preflight lists NULL sender flags, student messages
  without an enrolled user, and conflicting email, enrollment and interaction
  keys before any public insert.
- Restore, transform and verify disable statement and idle-in-transaction timeouts
  for their own transactions, without changing application database defaults.
  Verify compares staged values as well as organization-scoped keys and counts;
  empathy evaluation is checked using PostgreSQL's JSONB wire representation.
- The transform is one transaction. If it fails, it leaves public tables
  unchanged. If it commits but the cutover cannot proceed, keep application
  writes disabled and restore the target from its pre-cutover snapshot; the
  source is read-only throughout. Coordinate separate rollback for any S3 and
  Cognito changes already made. Keep `ec_legacy` access restricted and schedule
  disposal of that duplicate data under the approved retention policy.

## Local test

From the repository root, run `bash cdk/scripts/ec-migration/test-local.sh`.
Requires Bash (including Git Bash), Perl, Docker, Node.js, and Python 3 (`python`).
The test uses the bundled migration runners, dynamically allocated loopback
ports, and two disposable `pgvector/pgvector:pg16` containers. It does not use
caller-supplied database URLs and removes the containers on exit.
