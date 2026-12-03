\set ON_ERROR_STOP on
BEGIN;
SET LOCAL statement_timeout = 0;
SET LOCAL idle_in_transaction_session_timeout = 0;
SET LOCAL TIME ZONE 'UTC';

-- Prevent target writes between the conflict report and the inserts. Freeze EC
-- and keep ec_legacy read-only from the end of restore through verification.
LOCK TABLE public.organizations, public.users, public.system_prompt_history,
  public.empathy_prompt_history, public.simulation_groups, public.personas, public.persona_data,
  public.persona_prompt_history, public.enrollments, public.student_interactions, public.chats,
  public.messages, public.user_engagement_log, public.feedback, public.conversation_analytics_jobs,
  public.conversation_analytics_snapshots, public.conversation_metric_counts,
  public.conversation_recommendation_topics IN SHARE ROW EXCLUSIVE MODE;

CREATE TEMP TABLE ec_conflicts (relation text, reason text, key text) ON COMMIT DROP;
INSERT INTO ec_conflicts
SELECT 'organizations', 'organization UUID', organization_id::text
FROM public.organizations WHERE organization_id = :'org'::uuid
UNION ALL
SELECT 'users', 'email already exists: ' || s.user_email::text, s.user_id::text
FROM ec_legacy.users s
WHERE EXISTS (SELECT FROM public.users t WHERE lower(t.user_email) = lower(s.user_email::text))
UNION ALL
SELECT 'enrollments', 'group/user already enrolled', s.enrolment_id::text
FROM ec_legacy.enrolments s JOIN public.enrollments t USING (simulation_group_id, user_id)
UNION ALL
SELECT 'student_interactions', 'persona/enrollment interaction already exists', s.student_interaction_id::text
FROM ec_legacy.student_interactions s JOIN public.student_interactions t
  ON (s.patient_id, s.enrolment_id) = (t.persona_id, t.enrollment_id);

-- Source PKs (including the analytics composite keys) are preserved by restore.
-- cognito_sub is always inserted as NULL. For the other UNIQUE keys, ignore
-- nullable components just as PostgreSQL's NULLS DISTINCT indexes do.
INSERT INTO ec_conflicts
SELECT 'users', 'duplicate EC email: ' || email, user_id::text
FROM (SELECT user_id, lower(user_email::text) AS email,
             count(*) OVER (PARTITION BY lower(user_email::text)) AS n
      FROM ec_legacy.users WHERE user_email IS NOT NULL) d WHERE n > 1
UNION ALL
SELECT 'enrollments', 'duplicate EC group/user: ' || simulation_group_id || '/' || user_id, enrolment_id::text
FROM (SELECT *, count(*) OVER (PARTITION BY simulation_group_id, user_id) AS n
      FROM ec_legacy.enrolments WHERE simulation_group_id IS NOT NULL AND user_id IS NOT NULL) d WHERE n > 1
UNION ALL
SELECT 'student_interactions', 'duplicate EC patient/enrolment: ' || patient_id || '/' || enrolment_id,
       student_interaction_id::text
FROM (SELECT student_interaction_id, patient_id, enrolment_id,
             count(*) OVER (PARTITION BY patient_id, enrolment_id) AS n
      FROM ec_legacy.student_interactions WHERE patient_id IS NOT NULL AND enrolment_id IS NOT NULL) d WHERE n > 1
UNION ALL
SELECT 'messages', 'NULL student_sent', message_id::text FROM ec_legacy.messages WHERE student_sent IS NULL
UNION ALL
SELECT 'messages', 'student message without an enrolled user', m.message_id::text
FROM ec_legacy.messages m
LEFT JOIN ec_legacy.sessions s USING (session_id)
LEFT JOIN ec_legacy.student_interactions i USING (student_interaction_id)
LEFT JOIN ec_legacy.enrolments e USING (enrolment_id)
WHERE m.student_sent IS TRUE AND e.user_id IS NULL;

DO $$
DECLARE m record;
BEGIN
  FOR m IN SELECT * FROM (VALUES
    ('users', 'users', 's.user_id = t.user_id', 's.user_id::text'),
    ('system_prompt_history', 'system_prompt_history', 's.history_id = t.history_id', 's.history_id::text'),
    ('empathy_prompt_history', 'empathy_prompt_history', 's.history_id = t.history_id', 's.history_id::text'),
    ('simulation_groups', 'simulation_groups', 's.simulation_group_id = t.simulation_group_id', 's.simulation_group_id::text'),
    ('patients', 'personas', 's.patient_id = t.persona_id', 's.patient_id::text'),
    ('patient_data', 'persona_data', 's.file_id = t.file_id', 's.file_id::text'),
    ('patient_prompt_history', 'persona_prompt_history', 's.history_id = t.history_id', 's.history_id::text'),
    ('enrolments', 'enrollments', 's.enrolment_id = t.enrollment_id', 's.enrolment_id::text'),
    ('student_interactions', 'student_interactions', 's.student_interaction_id = t.student_interaction_id', 's.student_interaction_id::text'),
    ('sessions', 'chats', 's.session_id = t.chat_id', 's.session_id::text'),
    ('messages', 'messages', 's.message_id = t.message_id', 's.message_id::text'),
    ('user_engagement_log', 'user_engagement_log', 's.log_id = t.log_id', 's.log_id::text'),
    ('feedback', 'feedback', 's.feedback_id = t.feedback_id', 's.feedback_id::text'),
    ('conversation_analytics_jobs', 'conversation_analytics_jobs', 's.session_id = t.chat_id', 's.session_id::text'),
    ('conversation_analytics_snapshots', 'conversation_analytics_snapshots', 's.session_id = t.chat_id', 's.session_id::text'),
    ('conversation_metric_counts', 'conversation_metric_counts', '(s.session_id, s.metric_key) = (t.chat_id, t.metric_key)', 'concat_ws(''/'', s.session_id, s.metric_key)'),
    ('conversation_recommendation_topics', 'conversation_recommendation_topics', '(s.session_id, s.topic_key) = (t.chat_id, t.topic_key)', 'concat_ws(''/'', s.session_id, s.topic_key)')
  ) AS mapping(source_table, target_table, key_match, key_text)
  LOOP
    EXECUTE format(
      'INSERT INTO ec_conflicts SELECT %L, ''primary key already exists'', %s
       FROM ec_legacy.%I s JOIN public.%I t ON %s',
      m.target_table, m.key_text, m.source_table, m.target_table, m.key_match);
  END LOOP;
END $$;

\echo 'Conflict report (must be empty)'
SELECT * FROM ec_conflicts ORDER BY relation, reason, key;
DO $$
BEGIN
  IF EXISTS (SELECT FROM ec_conflicts) THEN
    RAISE EXCEPTION 'EC migration conflicts found; no rows imported';
  END IF;
END $$;

INSERT INTO public.organizations (organization_id, name, ai_persona, user_role, system_prompt)
VALUES (:'org'::uuid, 'EC', 'Patient', 'Pharmacist', (
  SELECT prompt_content FROM ec_legacy.system_prompt_history
  ORDER BY created_at DESC NULLS LAST, history_id DESC LIMIT 1
));

INSERT INTO public.users (user_id, organization_id, user_email, username, first_name, last_name,
  time_account_created, roles, last_sign_in, cognito_sub)
SELECT user_id, :'org'::uuid, user_email::text, username, first_name, last_name,
  time_account_created, roles, last_sign_in, NULL
FROM ec_legacy.users;

INSERT INTO public.system_prompt_history (history_id, organization_id, prompt_content, created_at)
SELECT history_id, :'org'::uuid, prompt_content, created_at
FROM ec_legacy.system_prompt_history;

INSERT INTO public.empathy_prompt_history (history_id, organization_id, prompt_content, empathy_tool,
  schema_identifier, schema_variant, schema_version, created_at)
SELECT history_id, :'org'::uuid, prompt_content, empathy_tool,
  schema_identifier, schema_variant, schema_version, created_at
FROM ec_legacy.empathy_prompt_history;

INSERT INTO public.simulation_groups (simulation_group_id, organization_id, created_by, group_name,
  group_description, group_access_code, group_student_access, system_prompt, empathy_enabled,
  empathy_tool_override, empathy_prompt_override, admin_voice_enabled, instructor_voice_enabled)
SELECT g.simulation_group_id, :'org'::uuid, (
  SELECT e.user_id FROM ec_legacy.enrolments e
  WHERE e.simulation_group_id = g.simulation_group_id AND e.enrolment_type = 'instructor'
    AND e.user_id IS NOT NULL
  ORDER BY e.time_enroled ASC NULLS LAST, e.enrolment_id LIMIT 1
), g.group_name, g.group_description, g.group_access_code, g.group_student_access, g.system_prompt,
  g.empathy_enabled, g.empathy_tool_override, g.empathy_prompt_override, g.admin_voice_enabled,
  g.instructor_voice_enabled
FROM ec_legacy.simulation_groups g;

INSERT INTO public.personas (persona_id, simulation_group_id, persona_name, persona_age, persona_gender,
  persona_number, persona_prompt, llm_completion, voice_id, voice_enabled, voice_persona_prompt,
  base_model_key, voice_module_key, voice_settings)
SELECT patient_id, simulation_group_id, patient_name, patient_age, patient_gender,
  patient_number, patient_prompt, llm_completion, voice_id, true, NULL,
  'llama3-70b', 'voice_tts', jsonb_build_object('voice_id', voice_id, 'engine', 'neural')
FROM ec_legacy.patients;

INSERT INTO public.persona_data (file_id, persona_id, filetype, s3_bucket_reference, filepath, filename,
  time_uploaded, metadata, file_number, ingestion_status, display_name)
SELECT file_id, patient_id, filetype, s3_bucket_reference, filepath, filename,
  time_uploaded, metadata, file_number, ingestion_status, filename
FROM ec_legacy.patient_data;

INSERT INTO public.persona_prompt_history (history_id, persona_id, prompt_kind, prompt_content, created_at)
SELECT history_id, patient_id, 'text', prompt_content, created_at
FROM ec_legacy.patient_prompt_history;

INSERT INTO public.enrollments (enrollment_id, user_id, simulation_group_id, enrollment_type,
  group_completion_percentage, time_enrolled)
SELECT enrolment_id, user_id, simulation_group_id, enrolment_type,
  group_completion_percentage, time_enroled
FROM ec_legacy.enrolments;

INSERT INTO public.student_interactions (student_interaction_id, persona_id, enrollment_id, persona_score,
  last_accessed, persona_context_embedding, is_completed)
SELECT student_interaction_id, patient_id, enrolment_id, patient_score,
  last_accessed, patient_context_embedding, is_completed
FROM ec_legacy.student_interactions;

INSERT INTO public.user_engagement_log (log_id, user_id, simulation_group_id, persona_id, enrollment_id,
  "timestamp", engagement_type, engagement_details)
SELECT log_id, user_id, simulation_group_id, patient_id, enrolment_id,
  "timestamp", engagement_type, engagement_details
FROM ec_legacy.user_engagement_log;

INSERT INTO public.chats (chat_id, student_interaction_id, chat_name, chat_context_embeddings,
  last_accessed, notes, started_at, ended_at, status, last_activity_at, active_duration_seconds, completion_reason)
SELECT session_id, student_interaction_id, session_name, session_context_embeddings, last_accessed,
  notes, started_at, completed_at, CASE completion_status WHEN 'in_progress' THEN 'active'
    WHEN 'completed' THEN 'concluded' WHEN 'abandoned' THEN 'expired' END,
  last_activity_at, active_duration_seconds, completion_reason
FROM ec_legacy.sessions;

INSERT INTO public.feedback (feedback_id, chat_id, score, analysis, areas_for_improvement, submitted_at)
SELECT feedback_id, session_id, score, analysis, areas_for_improvement, submitted_at
FROM ec_legacy.feedback;

INSERT INTO public.messages (message_id, chat_id, sender_type, message_content, sent_at, user_id,
  empathy_evaluation, matched_question_ids)
SELECT m.message_id, m.session_id, CASE m.student_sent WHEN true THEN 'student' WHEN false THEN 'ai' END,
  m.message_content, m.time_sent, CASE WHEN m.student_sent THEN e.user_id END,
  m.empathy_evaluation, NULL
FROM ec_legacy.messages m
LEFT JOIN ec_legacy.sessions s USING (session_id)
LEFT JOIN ec_legacy.student_interactions i USING (student_interaction_id)
LEFT JOIN ec_legacy.enrolments e USING (enrolment_id);

INSERT INTO public.conversation_analytics_jobs (chat_id, status, attempts, last_error, created_at, updated_at)
SELECT session_id, status, attempts, last_error, created_at, updated_at
FROM ec_legacy.conversation_analytics_jobs;

INSERT INTO public.conversation_analytics_snapshots (chat_id, rubric_version, evaluated_at,
  dialogue_turn_count, message_span_seconds, active_duration_seconds, communication_score,
  objective_achieved, analysis_payload)
SELECT session_id, rubric_version, evaluated_at, dialogue_turn_count, message_span_seconds,
  active_duration_seconds, communication_score, objective_achieved, analysis_payload
FROM ec_legacy.conversation_analytics_snapshots;

INSERT INTO public.conversation_metric_counts (chat_id, metric_key, metric_count)
SELECT session_id, metric_key, metric_count FROM ec_legacy.conversation_metric_counts;

INSERT INTO public.conversation_recommendation_topics (chat_id, topic_key)
SELECT session_id, topic_key FROM ec_legacy.conversation_recommendation_topics;

COMMIT;
