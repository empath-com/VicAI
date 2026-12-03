\set ON_ERROR_STOP on
\pset pager off
BEGIN ISOLATION LEVEL REPEATABLE READ;
SET LOCAL statement_timeout = 0;
SET LOCAL idle_in_transaction_session_timeout = 0;
SET LOCAL TIME ZONE 'UTC';
SELECT set_config('ec_migration.org', :'org'::uuid::text, true) AS org;

CREATE TEMP TABLE ec_counts (
  relation text, expected bigint, migrated bigint, missing_keys bigint
) ON COMMIT DROP;
CREATE TEMP TABLE ec_orphans (
  reference text, missing_or_outside_org bigint
) ON COMMIT DROP;

-- Count direct org tags and follow parent links for children. For nullable
-- links, staged keys also identify imported rows that have no route to an
-- organization; the reference checks below reject non-null foreign links.
DO $$
DECLARE
  m record;
  predicate text;
  expected bigint;
  migrated bigint;
  missing bigint;
BEGIN
  INSERT INTO ec_counts SELECT 'organizations', 1, count(*), 1 - count(*)
  FROM public.organizations WHERE organization_id = current_setting('ec_migration.org')::uuid;

  FOR m IN SELECT * FROM (VALUES
    (1, 'users', 'users', 's.user_id = t.user_id', 't.organization_id = current_setting(''ec_migration.org'')::uuid', false),
    (2, 'system_prompt_history', 'system_prompt_history', 's.history_id = t.history_id', 't.organization_id = current_setting(''ec_migration.org'')::uuid', false),
    (3, 'empathy_prompt_history', 'empathy_prompt_history', 's.history_id = t.history_id', 't.organization_id = current_setting(''ec_migration.org'')::uuid', false),
    (4, 'simulation_groups', 'simulation_groups', 's.simulation_group_id = t.simulation_group_id', 't.organization_id = current_setting(''ec_migration.org'')::uuid', false),
    (5, 'patients', 'personas', 's.patient_id = t.persona_id', 't.simulation_group_id IN (SELECT simulation_group_id FROM pg_temp.ec_scope_simulation_groups)', false),
    (6, 'patient_data', 'persona_data', 's.file_id = t.file_id', 't.persona_id IN (SELECT persona_id FROM pg_temp.ec_scope_personas)', true),
    (7, 'patient_prompt_history', 'persona_prompt_history', 's.history_id = t.history_id', 't.persona_id IN (SELECT persona_id FROM pg_temp.ec_scope_personas)', false),
    (8, 'enrolments', 'enrollments', 's.enrolment_id = t.enrollment_id', 't.simulation_group_id IN (SELECT simulation_group_id FROM pg_temp.ec_scope_simulation_groups) OR t.user_id IN (SELECT user_id FROM pg_temp.ec_scope_users)', true),
    (9, 'student_interactions', 'student_interactions', 's.student_interaction_id = t.student_interaction_id', 't.persona_id IN (SELECT persona_id FROM pg_temp.ec_scope_personas) OR t.enrollment_id IN (SELECT enrollment_id FROM pg_temp.ec_scope_enrollments)', true),
    (10, 'sessions', 'chats', 's.session_id = t.chat_id', 't.student_interaction_id IN (SELECT student_interaction_id FROM pg_temp.ec_scope_student_interactions)', false),
    (11, 'messages', 'messages', 's.message_id = t.message_id', 't.chat_id IN (SELECT chat_id FROM pg_temp.ec_scope_chats)', false),
    (12, 'user_engagement_log', 'user_engagement_log', 's.log_id = t.log_id', 't.user_id IN (SELECT user_id FROM pg_temp.ec_scope_users) OR t.simulation_group_id IN (SELECT simulation_group_id FROM pg_temp.ec_scope_simulation_groups) OR t.persona_id IN (SELECT persona_id FROM pg_temp.ec_scope_personas) OR t.enrollment_id IN (SELECT enrollment_id FROM pg_temp.ec_scope_enrollments)', true),
    (13, 'feedback', 'feedback', 's.feedback_id = t.feedback_id', 't.chat_id IN (SELECT chat_id FROM pg_temp.ec_scope_chats)', true),
    (14, 'conversation_analytics_jobs', 'conversation_analytics_jobs', 's.session_id = t.chat_id', 't.chat_id IN (SELECT chat_id FROM pg_temp.ec_scope_chats)', false),
    (15, 'conversation_analytics_snapshots', 'conversation_analytics_snapshots', 's.session_id = t.chat_id', 't.chat_id IN (SELECT chat_id FROM pg_temp.ec_scope_chats)', false),
    (16, 'conversation_metric_counts', 'conversation_metric_counts', '(s.session_id, s.metric_key) = (t.chat_id, t.metric_key)', 't.chat_id IN (SELECT chat_id FROM pg_temp.ec_scope_chats)', false),
    (17, 'conversation_recommendation_topics', 'conversation_recommendation_topics', '(s.session_id, s.topic_key) = (t.chat_id, t.topic_key)', 't.chat_id IN (SELECT chat_id FROM pg_temp.ec_scope_chats)', false)
  ) AS map(ordinal, source_table, target_table, key_match, org_filter, nullable_route)
  ORDER BY ordinal
  LOOP
    predicate := m.org_filter;
    IF m.nullable_route THEN
      predicate := predicate || format(
        ' OR EXISTS (SELECT FROM ec_legacy.%I s WHERE %s)', m.source_table, m.key_match);
    END IF;
    EXECUTE format('CREATE TEMP VIEW %I AS SELECT t.* FROM public.%I t WHERE %s',
      'ec_scope_' || m.target_table, m.target_table, predicate);
    EXECUTE format(
      'SELECT count(*), count(*) FILTER (WHERE NOT EXISTS (SELECT FROM pg_temp.%I t WHERE %s))
       FROM ec_legacy.%I s', 'ec_scope_' || m.target_table, m.key_match, m.source_table)
      INTO expected, missing;
    EXECUTE format('SELECT count(*) FROM pg_temp.%I', 'ec_scope_' || m.target_table) INTO migrated;
    INSERT INTO ec_counts VALUES (m.target_table, expected, migrated, missing);
  END LOOP;

  FOR m IN SELECT * FROM (VALUES
    ('system_prompt_history', 'modified_by', 'users', 'user_id'),
    ('empathy_prompt_history', 'modified_by', 'users', 'user_id'),
    ('simulation_groups', 'created_by', 'users', 'user_id'),
    ('personas', 'simulation_group_id', 'simulation_groups', 'simulation_group_id'),
    ('persona_data', 'persona_id', 'personas', 'persona_id'),
    ('persona_prompt_history', 'persona_id', 'personas', 'persona_id'),
    ('persona_prompt_history', 'modified_by', 'users', 'user_id'),
    ('enrollments', 'simulation_group_id', 'simulation_groups', 'simulation_group_id'),
    ('enrollments', 'user_id', 'users', 'user_id'),
    ('student_interactions', 'persona_id', 'personas', 'persona_id'),
    ('student_interactions', 'enrollment_id', 'enrollments', 'enrollment_id'),
    ('chats', 'student_interaction_id', 'student_interactions', 'student_interaction_id'),
    ('messages', 'chat_id', 'chats', 'chat_id'),
    ('messages', 'user_id', 'users', 'user_id'),
    ('user_engagement_log', 'user_id', 'users', 'user_id'),
    ('user_engagement_log', 'simulation_group_id', 'simulation_groups', 'simulation_group_id'),
    ('user_engagement_log', 'persona_id', 'personas', 'persona_id'),
    ('user_engagement_log', 'enrollment_id', 'enrollments', 'enrollment_id'),
    ('feedback', 'chat_id', 'chats', 'chat_id'),
    ('conversation_analytics_jobs', 'chat_id', 'chats', 'chat_id'),
    ('conversation_analytics_snapshots', 'chat_id', 'chats', 'chat_id'),
    ('conversation_metric_counts', 'chat_id', 'chats', 'chat_id'),
    ('conversation_recommendation_topics', 'chat_id', 'chats', 'chat_id')
  ) AS refs(child, fk, parent, pk)
  LOOP
    EXECUTE format(
      'INSERT INTO ec_orphans SELECT %L, count(*) FROM pg_temp.%I c
       WHERE c.%I IS NOT NULL AND NOT EXISTS (SELECT FROM pg_temp.%I p WHERE p.%I = c.%I)',
      m.child || '.' || m.fk, 'ec_scope_' || m.child, m.fk, 'ec_scope_' || m.parent, m.pk, m.fk);
  END LOOP;
END $$;

INSERT INTO ec_orphans
SELECT 'messages.student_sender', count(*)
FROM ec_scope_messages m
JOIN ec_scope_chats c USING (chat_id)
JOIN ec_scope_student_interactions i USING (student_interaction_id)
LEFT JOIN ec_scope_enrollments e USING (enrollment_id)
WHERE (m.sender_type = 'student' AND (e.user_id IS NULL OR m.user_id IS DISTINCT FROM e.user_id))
   OR (m.sender_type <> 'student' AND m.user_id IS NOT NULL);

-- Missing keys are reported separately in ec_counts. Compare the values of
-- matching rows, including NULLs; jsonb_send compares the stored JSONB value's
-- wire bytes (the original input JSON whitespace is not retained by JSONB).
CREATE TEMP TABLE ec_value_errors ON COMMIT DROP AS
SELECT 'messages' AS relation, count(*) AS mismatches
FROM ec_legacy.messages s JOIN ec_scope_messages t USING (message_id)
WHERE (t.chat_id, t.sender_type, jsonb_send(t.empathy_evaluation)) IS DISTINCT FROM
      (s.session_id, CASE s.student_sent WHEN true THEN 'student' WHEN false THEN 'ai' END,
       jsonb_send(s.empathy_evaluation))
UNION ALL
SELECT 'chats', count(*) FROM ec_legacy.sessions s JOIN ec_scope_chats t ON t.chat_id = s.session_id
WHERE (t.status, t.ended_at) IS DISTINCT FROM
      (CASE s.completion_status WHEN 'in_progress' THEN 'active' WHEN 'completed' THEN 'concluded'
         WHEN 'abandoned' THEN 'expired' END, s.completed_at)
UNION ALL
SELECT 'personas', count(*) FROM ec_legacy.patients s JOIN ec_scope_personas t ON t.persona_id = s.patient_id
WHERE (t.voice_id, t.voice_enabled, t.voice_persona_prompt, t.base_model_key, t.voice_module_key, t.voice_settings)
      IS DISTINCT FROM (s.voice_id, true, NULL::text, 'llama3-70b', 'voice_tts',
                        jsonb_build_object('voice_id', s.voice_id, 'engine', 'neural'))
UNION ALL
SELECT 'enrollments', count(*) FROM ec_legacy.enrolments s JOIN ec_scope_enrollments t ON t.enrollment_id = s.enrolment_id
WHERE (t.user_id, t.simulation_group_id, t.enrollment_type, t.group_completion_percentage, t.time_enrolled)
      IS DISTINCT FROM (s.user_id, s.simulation_group_id, s.enrolment_type, s.group_completion_percentage, s.time_enroled)
UNION ALL
SELECT 'conversation_analytics_jobs', count(*) FROM ec_legacy.conversation_analytics_jobs s
JOIN ec_scope_conversation_analytics_jobs t ON t.chat_id = s.session_id
WHERE (t.status, t.attempts, t.last_error, t.created_at, t.updated_at) IS DISTINCT FROM
      (s.status, s.attempts, s.last_error, s.created_at, s.updated_at)
UNION ALL
SELECT 'conversation_analytics_snapshots', count(*) FROM ec_legacy.conversation_analytics_snapshots s
JOIN ec_scope_conversation_analytics_snapshots t ON t.chat_id = s.session_id
WHERE (t.rubric_version, t.evaluated_at, t.dialogue_turn_count, t.message_span_seconds, t.active_duration_seconds,
       t.communication_score, t.objective_achieved, t.analysis_payload) IS DISTINCT FROM
      (s.rubric_version, s.evaluated_at, s.dialogue_turn_count, s.message_span_seconds, s.active_duration_seconds,
       s.communication_score, s.objective_achieved, s.analysis_payload)
UNION ALL
SELECT 'conversation_metric_counts', count(*) FROM ec_legacy.conversation_metric_counts s
JOIN ec_scope_conversation_metric_counts t ON (t.chat_id, t.metric_key) = (s.session_id, s.metric_key)
WHERE t.metric_count IS DISTINCT FROM s.metric_count;
-- Recommendation topics have no non-key values; ec_counts checks both key columns.

\echo 'Source-to-target value mismatches'
TABLE ec_value_errors ORDER BY relation;
\echo 'Row counts and missing source keys (expected organization count is one)'
TABLE ec_counts ORDER BY relation;
\echo 'Foreign-key checks (missing or outside the migration organization)'
TABLE ec_orphans ORDER BY reference;
\echo 'Cognito linkage (unlinked count should fall during the migration window)'
SELECT count(*) FILTER (WHERE cognito_sub IS NULL) AS users_without_cognito_sub,
       count(*) AS migrated_users FROM ec_scope_users;

DO $$
BEGIN
  IF EXISTS (SELECT FROM ec_counts WHERE expected <> migrated OR missing_keys <> 0)
     OR EXISTS (SELECT FROM ec_orphans WHERE missing_or_outside_org <> 0)
     OR EXISTS (SELECT FROM ec_value_errors WHERE mismatches <> 0) THEN
    RAISE EXCEPTION 'EC verification failed: check row counts, source keys, references and values above';
  END IF;
END $$;
ROLLBACK; -- discard temporary reporting objects
\echo 'EC verification passed.'
