/**
 * Migration 005: Add EC prompt history and conversation analytics.
 *
 * Use GENRx2 organization/user/persona/chat relationships and retain the
 * original analytics payloads and metric keys. Seed a global judge prompt
 * under a fixed history ID so reruns don't append another history entry.
 */

exports.up = (pgm) => {
  pgm.sql(`
    CREATE TABLE IF NOT EXISTS public.empathy_prompt_history (
      history_id uuid PRIMARY KEY DEFAULT public.uuid_generate_v4(),
      organization_id uuid REFERENCES public.organizations(organization_id) ON DELETE CASCADE,
      modified_by uuid REFERENCES public.users(user_id) ON DELETE SET NULL,
      prompt_content text NOT NULL,
      empathy_tool varchar(20) NOT NULL DEFAULT 'CARE',
      schema_identifier varchar(100),
      schema_variant varchar(20),
      schema_version varchar(20),
      created_at timestamp DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS empathy_prompt_history_org_created_at_idx
      ON public.empathy_prompt_history (organization_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS public.persona_prompt_history (
      history_id uuid PRIMARY KEY DEFAULT public.uuid_generate_v4(),
      persona_id uuid NOT NULL REFERENCES public.personas(persona_id) ON DELETE CASCADE,
      prompt_kind text NOT NULL DEFAULT 'text' CHECK (prompt_kind IN ('text', 'voice')),
      prompt_content text NOT NULL,
      modified_by uuid REFERENCES public.users(user_id) ON DELETE SET NULL,
      created_at timestamp DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS persona_prompt_history_persona_created_at_idx
      ON public.persona_prompt_history (persona_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS public.conversation_analytics_jobs (
      chat_id uuid PRIMARY KEY REFERENCES public.chats(chat_id) ON DELETE CASCADE,
      status varchar NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'processing', 'completed', 'failed')),
      attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
      last_error text,
      created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS public.conversation_analytics_snapshots (
      chat_id uuid PRIMARY KEY REFERENCES public.chats(chat_id) ON DELETE CASCADE,
      rubric_version varchar NOT NULL,
      evaluated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
      dialogue_turn_count integer NOT NULL DEFAULT 0 CHECK (dialogue_turn_count >= 0),
      message_span_seconds integer CHECK (message_span_seconds >= 0),
      active_duration_seconds integer NOT NULL DEFAULT 0 CHECK (active_duration_seconds >= 0),
      communication_score numeric(5, 2) CHECK (communication_score >= 0 AND communication_score <= 100),
      objective_achieved boolean,
      analysis_payload jsonb NOT NULL DEFAULT '{}'::jsonb
    );

    CREATE TABLE IF NOT EXISTS public.conversation_metric_counts (
      chat_id uuid REFERENCES public.chats(chat_id) ON DELETE CASCADE,
      metric_key varchar NOT NULL CHECK (metric_key IN (
        'empathy_statements',
        'open_ended_questions',
        'affirmations',
        'missed_empathy_opportunities',
        'interruptions',
        'patient_centered_language',
        'jargon_usage'
      )),
      metric_count integer NOT NULL CHECK (metric_count >= 0),
      PRIMARY KEY (chat_id, metric_key)
    );

    CREATE TABLE IF NOT EXISTS public.conversation_recommendation_topics (
      chat_id uuid REFERENCES public.chats(chat_id) ON DELETE CASCADE,
      topic_key varchar NOT NULL,
      PRIMARY KEY (chat_id, topic_key)
    );

    CREATE INDEX IF NOT EXISTS conversation_analytics_jobs_status_idx
      ON public.conversation_analytics_jobs (status, created_at);
    CREATE INDEX IF NOT EXISTS conversation_metric_counts_key_idx
      ON public.conversation_metric_counts (metric_key);
    CREATE INDEX IF NOT EXISTS conversation_recommendation_topics_key_idx
      ON public.conversation_recommendation_topics (topic_key);

    -- On a fresh database db_setup/index.js creates these roles and grants
    -- access to all public tables after the migrations finish.
    DO $$
    DECLARE app_role text;
    BEGIN
      FOR app_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('readwrite', 'tablecreator')
      LOOP
        EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON
          public.empathy_prompt_history, public.persona_prompt_history,
          public.conversation_analytics_jobs, public.conversation_analytics_snapshots,
          public.conversation_metric_counts, public.conversation_recommendation_topics TO %I', app_role);
      END LOOP;
    END $$;
  `);

  // Keep the seed aligned with shared.prompts.get_default_empathy_prompt().
  pgm.sql(`
    INSERT INTO public.empathy_prompt_history
      (history_id, organization_id, prompt_content, empathy_tool, schema_identifier, schema_variant, schema_version)
    VALUES ('907d0036-ac80-423b-886a-5e4dd7cda494', NULL,
      $prompt$
You are an LLM-as-a-Judge for empathy evaluation. Your task is to assess, score, and provide detailed justifications for a pharmacist's empathetic communication.

**EVALUATION CONTEXT:**
Patient Context: {patient_context}
Pharmacist Response(s): {user_text}

**JUDGE INSTRUCTIONS:**
Evaluate the pharmacist's response(s) across all 10 empathy criteria on a 1-5 scale. For each criterion, provide:
1. A score (1-5)
2. Clear justification for the score
3. Specific evidence from the pharmacist's response
4. Actionable improvement recommendations

**THE 10 CARE CRITERIA WITH 1-5 SCORING:**

**1. Making you feel at ease**
- 1 — Emerging: Distant or abrupt; limited effort to build comfort
- 2 — Developing: Basic greeting; somewhat impersonal
- 3 — Competent: Polite and respectful; neutral tone
- 4 — Proficient: Warm and friendly; helps you feel comfortable
- 5 — Advanced: Highly welcoming; consistently puts you at ease

**2. Letting you tell your story**
- 1 — Emerging: Frequently interrupts; controls conversation
- 2 — Developing: Occasionally interrupts; limits expression
- 3 — Competent: Allows some speaking but redirects early
- 4 — Proficient: Gives time to speak with minimal interruption
- 5 — Advanced: Fully allows expression; actively invites your perspective

**3. Really listening**
- 1 — Emerging: Appears distracted; misses key points
- 2 — Developing: Inconsistent attention; limited acknowledgment
- 3 — Competent: Listens but with minimal engagement
- 4 — Proficient: Attentive; uses cues like nodding or summarizing
- 5 — Advanced: Fully engaged; accurately reflects and responds

**4. Being interested in you as a whole person**
- 1 — Emerging: Focuses only on task; ignores personal context
- 2 — Developing: Minimal acknowledgment of context
- 3 — Competent: Some recognition but not explored
- 4 — Proficient: Asks about relevant personal/lifestyle factors
- 5 — Advanced: Integrates your context meaningfully into care

**5. Fully understanding your concerns**
- 1 — Emerging: Misses or misinterprets main concerns
- 2 — Developing: Partial understanding; key issues overlooked
- 3 — Competent: Understands basic concerns
- 4 — Proficient: Clear understanding; checks for accuracy
- 5 — Advanced: Fully understands and validates priorities

**6. Showing care and compassion**
- 1 — Emerging: Limited or no expression of empathy
- 2 — Developing: Basic empathy; somewhat generic
- 3 — Competent: Some empathy shown but not sustained
- 4 — Proficient: Clear and appropriate empathy
- 5 — Advanced: Consistently genuine and personalized compassion

**7. Being positive**
- 1 — Emerging: Tone may feel discouraging or uncertain
- 2 — Developing: Limited reassurance
- 3 — Competent: Neutral with some reassurance
- 4 — Proficient: Encouraging and appropriately reassuring
- 5 — Advanced: Supportive, motivating, and realistic

**8. Explaining things clearly**
- 1 — Emerging: Difficult to follow; unclear explanations
- 2 — Developing: Partially clear; some confusion remains
- 3 — Competent: Basic explanations; generally understandable
- 4 — Proficient: Clear and well-organized explanations
- 5 — Advanced: Very clear; checks understanding effectively

**9. Helping you to take control**
- 1 — Emerging: Does not involve you in decisions
- 2 — Developing: Limited involvement; few options discussed
- 3 — Competent: Some involvement but mostly directed
- 4 — Proficient: Encourages participation and shared decisions
- 5 — Advanced: Fully empowers confidence and self-management

**10. Making a plan of action with you**
- 1 — Emerging: Plan is unclear or absent
- 2 — Developing: Plan is vague or one-sided
- 3 — Competent: Basic plan provided
- 4 — Proficient: Clear plan developed with your input
- 5 — Advanced: Collaborative, specific plan with follow-up guidance

**IMPORTANT:** In your overall_assessment, you MUST:
1. Address the pharmacist directly using 'you' language with an encouraging, supportive tone
2. Discuss all 6 empathy domains and provide specific examples from the conversation to support each score:
   - **Rapport** (Criteria 1-2): warmth, comfort, space for expression
   - **Listening** (Criteria 3): active engagement, reflection, acknowledgment
   - **Whole-person care** (Criteria 4-5): holistic interest, understanding concerns
   - **Affective empathy** (Criteria 6): genuine compassion and care
   - **Communication** (Criteria 7-8): positive tone, clear explanations
   - **Shared planning** (Criteria 9-10): empowerment, collaboration on action steps
3. Cite specific phrases or interactions from the conversation as evidence
4. Focus on growth and learning rather than criticism
5. Keep it concise (about 80-160 words)

**CRITICAL OUTPUT REQUIREMENTS:**
- You MUST return all fields exactly as specified in the JSON schema.
- Do NOT omit, merge, rename, or summarize fields.
- Do NOT fabricate quotes or details. Only cite phrases that appear in the provided transcript.
- If evidence is missing for a criterion, explicitly state that evidence is not present.
- In judge_reasoning, provide evidence_summary, criterion_justifications as an array of criterion/justification objects, and overall_assessment.
- Include one criterion_justifications entry per scored criterion. Each justification must use transcript evidence and explain the score in 1-2 concise sentences.
- Use the same feedback fields for every framework: strengths, improvement_suggestions, forward_target, and sample_requests.
- Each sample_request identifies a coaching point, kind (done_well or improve), and count (1-3). Do not generate sample responses in this evaluation.
- Include at least one specific improvement suggestion. Request samples only for coaching points that need them; otherwise return an empty sample_requests array.
- Keep evidence_summary and overall_assessment concise, supportive, and distinct: summarize observed evidence first, then give the overall coaching assessment.
- forward_target should be plain text without special formatting.
$prompt$, 'CARE', 'submit_empathy_evaluation', 'strict', '2')
    ON CONFLICT (history_id) DO NOTHING;
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    DROP TABLE IF EXISTS public.conversation_recommendation_topics;
    DROP TABLE IF EXISTS public.conversation_metric_counts;
    DROP TABLE IF EXISTS public.conversation_analytics_snapshots;
    DROP TABLE IF EXISTS public.conversation_analytics_jobs;
    DROP TABLE IF EXISTS public.persona_prompt_history;
    DROP TABLE IF EXISTS public.empathy_prompt_history;
  `);
};
