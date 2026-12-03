/**
 * Migration 006: Store model selections and resolved run provenance.
 *
 * personas: base_model_key selects the patient text model; voice_module_key
 * selects native voice LLM or the speech/TTS pipeline; voice_model_key selects
 * the voice model; voice_settings holds module-specific configuration.
 * simulation_groups: empathy_model_key selects the judge,
 * empathy_sample_model_key the separate example generator, debrief_model_key
 * the debrief generator. organizations.default_*_model_key provide defaults
 * for the matching base, judge, sample and debrief purposes. NULL inherits.
 * chats: config_snapshot captures the resolved configuration (including actual
 * IDs, regions, voice module and prompt/tool versions); catalogue_version
 * identifies the catalogue used to resolve it. Legacy chats remain unpinned
 * by this migration, which cannot read their deployment configuration.
 * model_runs: run_id identifies the run; chat_id and optional message_id link
 * its inputs; purpose identifies the workflow; model_key is the catalogue
 * selection, model_id and region record the actual invocation target (NULL
 * if unresolved); prompt_version and schema_version identify the artifacts;
 * sample_model_key, sample_point and sample_count identify the optional
 * sampling model, position and size; status and error record the outcome;
 * idempotency_key deduplicates retries; created_at records run creation.
 */

const modelKeyCheck = (column) =>
  `CHECK (${column} ~ '^[a-z][a-z0-9]*(-[a-z0-9]+)*$')`;

exports.up = (pgm) => {
  pgm.sql(`
    DO $$
    DECLARE
      backfill_personas boolean := NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'personas' AND column_name = 'voice_module_key'
      );
      backfill_groups boolean := NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'simulation_groups' AND column_name = 'empathy_model_key'
      );
    BEGIN
      ALTER TABLE public.personas
        ADD COLUMN IF NOT EXISTS base_model_key text ${modelKeyCheck("base_model_key")},
        ADD COLUMN IF NOT EXISTS voice_module_key text CHECK (voice_module_key IN ('voice_llm', 'voice_tts')),
        ADD COLUMN IF NOT EXISTS voice_model_key text ${modelKeyCheck("voice_model_key")},
        ADD COLUMN IF NOT EXISTS voice_settings jsonb;

      ALTER TABLE public.simulation_groups
        ADD COLUMN IF NOT EXISTS empathy_model_key text ${modelKeyCheck("empathy_model_key")},
        ADD COLUMN IF NOT EXISTS empathy_sample_model_key text ${modelKeyCheck("empathy_sample_model_key")}
          CHECK (empathy_sample_model_key <> empathy_model_key),
        ADD COLUMN IF NOT EXISTS debrief_model_key text ${modelKeyCheck("debrief_model_key")};

      -- Only backfill when introducing the settings, not on a SQL replay:
      -- NULL may deliberately mean "inherit" on later inserts or updates.
      IF backfill_personas THEN
        UPDATE public.personas
        SET voice_module_key = 'voice_llm', voice_model_key = 'nova-2-sonic';
      END IF;
      IF backfill_groups THEN
        UPDATE public.simulation_groups SET empathy_model_key = 'claude-haiku-5-5';
      END IF;
    END $$;

    ALTER TABLE public.organizations
      ADD COLUMN IF NOT EXISTS default_base_model_key text ${modelKeyCheck("default_base_model_key")},
      ADD COLUMN IF NOT EXISTS default_empathy_model_key text ${modelKeyCheck("default_empathy_model_key")},
      ADD COLUMN IF NOT EXISTS default_empathy_sample_model_key text ${modelKeyCheck("default_empathy_sample_model_key")},
      ADD COLUMN IF NOT EXISTS default_debrief_model_key text ${modelKeyCheck("default_debrief_model_key")};

    ALTER TABLE public.chats
      ADD COLUMN IF NOT EXISTS config_snapshot jsonb,
      ADD COLUMN IF NOT EXISTS catalogue_version text;

    CREATE TABLE IF NOT EXISTS public.model_runs (
      run_id uuid PRIMARY KEY DEFAULT public.uuid_generate_v4(),
      chat_id uuid NOT NULL REFERENCES public.chats(chat_id) ON DELETE CASCADE,
      message_id uuid REFERENCES public.messages(message_id) ON DELETE SET NULL,
      purpose text NOT NULL CHECK (purpose IN ('empathy_evaluation', 'debrief', 'conversation_analytics')),
      model_key text NOT NULL ${modelKeyCheck("model_key")},
      model_id text,
      region text,
      prompt_version text,
      schema_version text,
      sample_model_key text ${modelKeyCheck("sample_model_key")},
      sample_point integer CHECK (sample_point >= 0),
      sample_count integer CHECK (sample_count >= 0),
      status text NOT NULL,
      error text,
      idempotency_key text NOT NULL UNIQUE,
      created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS model_runs_chat_id_idx ON public.model_runs (chat_id);

    -- Fresh databases receive these grants from db_setup/index.js afterward.
    DO $$
    DECLARE app_role text;
    BEGIN
      FOR app_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('readwrite', 'tablecreator')
      LOOP
        EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.model_runs TO %I', app_role);
      END LOOP;
    END $$;
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    DROP TABLE IF EXISTS public.model_runs;
    ALTER TABLE public.chats
      DROP COLUMN IF EXISTS catalogue_version,
      DROP COLUMN IF EXISTS config_snapshot;
    ALTER TABLE public.organizations
      DROP COLUMN IF EXISTS default_debrief_model_key,
      DROP COLUMN IF EXISTS default_empathy_sample_model_key,
      DROP COLUMN IF EXISTS default_empathy_model_key,
      DROP COLUMN IF EXISTS default_base_model_key;
    ALTER TABLE public.simulation_groups
      DROP COLUMN IF EXISTS debrief_model_key,
      DROP COLUMN IF EXISTS empathy_sample_model_key,
      DROP COLUMN IF EXISTS empathy_model_key;
    ALTER TABLE public.personas
      DROP COLUMN IF EXISTS voice_settings,
      DROP COLUMN IF EXISTS voice_model_key,
      DROP COLUMN IF EXISTS voice_module_key,
      DROP COLUMN IF EXISTS base_model_key;
  `);
};
