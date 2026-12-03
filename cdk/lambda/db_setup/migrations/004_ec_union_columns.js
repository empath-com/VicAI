/**
 * Migration 004: Add EC empathy and conversation lifecycle fields.
 *
 * Keep GENRx2 chat status and ended_at; EC's completion_status and
 * completed_at map onto them rather than creating duplicate state.
 * The partial index supports fetching scored messages for a chat.
 */

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE public.simulation_groups
      ADD COLUMN IF NOT EXISTS empathy_enabled boolean NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS empathy_tool_override varchar(20)
        CHECK (empathy_tool_override IN ('CARE', 'CARE_RELAXED', 'PRISM', 'PRISM_RELAXED', 'NURSE', 'NURSE_RELAXED')),
      ADD COLUMN IF NOT EXISTS empathy_prompt_override text,
      ADD COLUMN IF NOT EXISTS admin_voice_enabled boolean DEFAULT true,
      ADD COLUMN IF NOT EXISTS analytics_enabled boolean NOT NULL DEFAULT true;

    ALTER TABLE public.messages
      ADD COLUMN IF NOT EXISTS empathy_evaluation jsonb;
    CREATE INDEX IF NOT EXISTS messages_empathy_evaluation_chat_idx
      ON public.messages (chat_id) WHERE empathy_evaluation IS NOT NULL;

    ALTER TABLE public.chats
      ADD COLUMN IF NOT EXISTS last_activity_at timestamptz,
      ADD COLUMN IF NOT EXISTS active_duration_seconds integer NOT NULL DEFAULT 0
        CHECK (active_duration_seconds >= 0),
      ADD COLUMN IF NOT EXISTS completion_reason varchar;
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    ALTER TABLE public.chats
      DROP COLUMN IF EXISTS completion_reason,
      DROP COLUMN IF EXISTS active_duration_seconds,
      DROP COLUMN IF EXISTS last_activity_at;
    DROP INDEX IF EXISTS public.messages_empathy_evaluation_chat_idx;
    ALTER TABLE public.messages DROP COLUMN IF EXISTS empathy_evaluation;
    ALTER TABLE public.simulation_groups
      DROP COLUMN IF EXISTS analytics_enabled,
      DROP COLUMN IF EXISTS admin_voice_enabled,
      DROP COLUMN IF EXISTS empathy_prompt_override,
      DROP COLUMN IF EXISTS empathy_tool_override,
      DROP COLUMN IF EXISTS empathy_enabled;
  `);
};
