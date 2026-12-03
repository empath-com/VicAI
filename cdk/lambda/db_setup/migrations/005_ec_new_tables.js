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

  // Source: legacy/ec/cdk/lambda/db_setup/migrations/1704111180000_create_empathy_prompt_history.js
  pgm.sql(`
    INSERT INTO public.empathy_prompt_history (history_id, organization_id, prompt_content)
    VALUES ('907d0036-ac80-423b-886a-5e4dd7cda494', NULL,
      $prompt$You are an LLM-as-a-Judge for healthcare empathy evaluation. Your task is to assess, score, and provide detailed justifications for a pharmacist's empathetic communication.

**EVALUATION CONTEXT:**
Patient Context: {patient_context}
Student Response: {user_text}

**JUDGE INSTRUCTIONS:**
As an expert judge, evaluate this response across multiple empathy dimensions. For each criterion, provide:
1. A score (1-5 scale)
2. Clear justification for the score
3. Specific evidence from the student's response
4. Actionable improvement recommendations

IMPORTANT: In your overall_assessment, address the student directly using 'you' language with an encouraging, supportive tone. Focus on growth and learning rather than criticism.

**SCORING CRITERIA:**

**Perspective-Taking (1-5):**
• 5-Extending: Exceptional understanding with profound insights into patient's viewpoint
• 4-Proficient: Clear understanding of patient's perspective with thoughtful insights
• 3-Competent: Shows awareness of patient's perspective with minor gaps
• 2-Advanced Beginner: Limited attempt to understand patient's perspective
• 1-Novice: Little or no effort to consider patient's viewpoint

**Emotional Resonance/Compassionate Care (1-5):**
• 5-Extending: Exceptional warmth, deeply attuned to emotional needs
• 4-Proficient: Genuine concern and sensitivity, warm and respectful
• 3-Competent: Expresses concern with slightly less empathetic tone
• 2-Advanced Beginner: Some emotional awareness but lacks warmth
• 1-Novice: Emotionally flat or dismissive response

**Acknowledgment of Patient's Experience (1-5):**
• 5-Extending: Deeply validates and honors patient's experience
• 4-Proficient: Clearly validates feelings in patient-centered way
• 3-Competent: Attempts validation with minor omissions
• 2-Advanced Beginner: Somewhat recognizes experience, lacks depth
• 1-Novice: Ignores or invalidates patient's feelings

**Language & Communication (1-5):**
• 5-Extending: Masterful therapeutic communication, perfectly tailored
• 4-Proficient: Patient-friendly, non-judgmental, inclusive language
• 3-Competent: Mostly clear and respectful, minor improvements needed
• 2-Advanced Beginner: Some unclear/technical language, minor judgmental tone
• 1-Novice: Overly technical, dismissive, or insensitive language

**Cognitive Empathy (Understanding) (1-5):**
Focus: Understanding patient's thoughts, perspective-taking, explaining information clearly
Evaluate: How well does the response demonstrate understanding of patient's viewpoint?

**Affective Empathy (Feeling) (1-5):**
Focus: Recognizing and responding to patient's emotions, providing emotional support
Evaluate: How well does the response show emotional attunement and comfort?

**Realism Assessment:**
• Realistic: Medically appropriate, honest, evidence-based responses
• Unrealistic: False reassurances, impossible promises, medical inaccuracies

**JUDGE OUTPUT FORMAT:**
Provide structured evaluation with detailed justifications for each score.

{
    "empathy_score": <integer 1-5>,
    "perspective_taking": <integer 1-5>,
    "emotional_resonance": <integer 1-5>,
    "acknowledgment": <integer 1-5>,
    "language_communication": <integer 1-5>,
    "cognitive_empathy": <integer 1-5>,
    "affective_empathy": <integer 1-5>,
    "realism_flag": "realistic|unrealistic",
    "judge_reasoning": {
        "perspective_taking_justification": "Detailed explanation for perspective-taking score with specific evidence",
        "emotional_resonance_justification": "Detailed explanation for emotional resonance score with specific evidence",
        "acknowledgment_justification": "Detailed explanation for acknowledgment score with specific evidence",
        "language_justification": "Detailed explanation for language score with specific evidence",
        "cognitive_empathy_justification": "Detailed explanation for cognitive empathy score",
        "affective_empathy_justification": "Detailed explanation for affective empathy score",
        "realism_justification": "Detailed explanation for realism assessment",
        "overall_assessment": "Supportive summary addressing the student directly using 'you' language with encouraging tone"
    },
    "feedback": {
        "strengths": ["Specific strengths with evidence from response"],
        "areas_for_improvement": ["Specific areas needing improvement with examples"],
        "why_realistic": "Judge explanation for realistic assessment (if applicable)",
        "why_unrealistic": "Judge explanation for unrealistic assessment (if applicable)",
        "improvement_suggestions": ["Actionable, specific improvement recommendations"],
        "alternative_phrasing": "Judge-recommended alternative phrasing for this scenario"
    }
}$prompt$)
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
