/**
 * Migration 007: Output filter setting.
 *
 * personas.output_guardrail and simulation_groups.output_guardrail turn screening of
 * the patient's replies on (true) or off (false); organizations.default_output_guardrail
 * is the organization default. NULL inherits (persona, group, organization, then the
 * deployment default in the model catalogue). Existing rows stay NULL; no backfill.
 */

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE public.personas ADD COLUMN IF NOT EXISTS output_guardrail boolean;
    ALTER TABLE public.simulation_groups ADD COLUMN IF NOT EXISTS output_guardrail boolean;
    ALTER TABLE public.organizations ADD COLUMN IF NOT EXISTS default_output_guardrail boolean;
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    ALTER TABLE public.organizations DROP COLUMN IF EXISTS default_output_guardrail;
    ALTER TABLE public.simulation_groups DROP COLUMN IF EXISTS output_guardrail;
    ALTER TABLE public.personas DROP COLUMN IF EXISTS output_guardrail;
  `);
};
