import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { UI_COLORS } from '@/lib/colors';
import { useNotification } from '@/components/notifications';
import { useModelCatalogue } from '@/hooks/useModelCatalogue';
import { INHERIT } from '@/lib/voice-options';
import { judgeSampleCheck, keyToWire, PURPOSE_FIELDS, type InheritSource } from '@/lib/model-options';
import { ModelSelect, ModelSelectsUnavailable } from '@/components/simulation-group/ModelSelect';
import { updateGroupModelSettings as updateInstructorGroupModelSettings, type GroupModelSettings } from '@/services/instructorService';
import { updateGroupModelSettings as updateAdminGroupModelSettings, type OrganizationModelDefaults } from '@/services/adminApiService';

/** Stored selections as the group payload carries them; null or missing inherits. */
export type GroupModelValues = Partial<Record<keyof GroupModelSettings, string | null>>;

interface GroupModelSettingsSectionProps {
  role: 'admin' | 'instructor';
  groupId: string;
  values: GroupModelValues;
  onSaved: (saved: GroupModelValues) => void;
  /**
   * The organization's defaults where the page has them (admin). Omitted means this screen cannot see them,
   * so Inherit is described as "organization default, or catalogue default".
   */
  organizationDefaults?: OrganizationModelDefaults | null;
}

const GROUP_FIELDS = [
  { purpose: 'empathy_judge', label: 'Empathy judge' },
  { purpose: 'empathy_sample', label: 'Empathy sample' },
  { purpose: 'debrief', label: 'Debrief' },
] as const;

type GroupField = typeof PURPOSE_FIELDS[typeof GROUP_FIELDS[number]['purpose']];

const toForm = (values: GroupModelValues): Record<GroupField, string> => ({
  empathy_model_key: values.empathy_model_key ?? INHERIT,
  empathy_sample_model_key: values.empathy_sample_model_key ?? INHERIT,
  debrief_model_key: values.debrief_model_key ?? INHERIT,
});

export function GroupModelSettingsSection({ role, groupId, values, onSaved, organizationDefaults }: GroupModelSettingsSectionProps) {
  const { showNotification } = useNotification();
  const { catalogue, failed } = useModelCatalogue(role);
  const [form, setForm] = useState(() => toForm(values));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const activeGroup = useRef<string | null>(groupId);
  const stored = toForm(values);

  // A save that finishes after unmount or after the group changed must not touch the page.
  useEffect(() => {
    activeGroup.current = groupId;
    return () => { activeGroup.current = null; };
  }, [groupId]);

  const organizationDefault = (field: GroupField): string | null | undefined =>
    organizationDefaults?.[`default_${field}`];
  const { error: conflict, advisory } = judgeSampleCheck(
    catalogue?.defaults,
    form.empathy_model_key,
    form.empathy_sample_model_key,
    organizationDefaults
      ? { judge: organizationDefault('empathy_model_key'), sample: organizationDefault('empathy_sample_model_key') }
      : null,
  );
  const changed = (Object.keys(form) as GroupField[]).filter((field) => form[field] !== stored[field]);

  const inheritFor = (field: GroupField): InheritSource => {
    if (!organizationDefaults) return { kind: 'unknown' };
    const key = organizationDefault(field);
    return key ? { kind: 'organization', key } : { kind: 'catalogue' };
  };

  const save = async () => {
    if (changed.length === 0) return;
    if (conflict) { setError(conflict); return; }
    // Only changed fields are sent, so an unchanged stored key that is no longer offered cannot block the save.
    const body: GroupModelSettings = Object.fromEntries(changed.map((field) => [field, keyToWire(form[field])]));
    setSaving(true);
    setError(null);
    try {
      const update = role === 'admin' ? updateAdminGroupModelSettings : updateInstructorGroupModelSettings;
      const saved = await update(groupId, body);
      if (activeGroup.current !== groupId) return;
      const savedValues: GroupModelValues = {
        empathy_model_key: saved.empathy_model_key,
        empathy_sample_model_key: saved.empathy_sample_model_key,
        debrief_model_key: saved.debrief_model_key,
      };
      onSaved(savedValues);
      setForm(toForm(savedValues));
      showNotification({ message: 'Model settings saved.', type: 'success' });
    } catch (err) {
      if (activeGroup.current !== groupId) return;
      setError(err instanceof Error ? err.message : 'Failed to save model settings.');
    } finally {
      if (activeGroup.current === groupId) setSaving(false);
    }
  };

  return (
    <div className="max-w-2xl space-y-4">
      <div>
        <h2 className="text-2xl font-bold mb-2" style={{ color: UI_COLORS.text.heading }}>Models</h2>
        <p className="text-sm" style={{ color: UI_COLORS.text.muted }}>
          Choose the models used to judge and sample empathy and to write debriefs for this group. Inherit uses the organization default if one is set, otherwise the catalogue default. Changes apply to chats started after you save; chats that already pinned their models keep them.
        </p>
      </div>
      {failed && <ModelSelectsUnavailable />}
      {catalogue && (
        <>
          <div className="grid gap-4 md:grid-cols-2">
            {GROUP_FIELDS.map(({ purpose, label }) => {
              const field = PURPOSE_FIELDS[purpose];
              return (
                <ModelSelect
                  key={purpose}
                  label={label}
                  catalogue={catalogue}
                  purpose={purpose}
                  value={form[field]}
                  onChange={(key) => { setForm((prev) => ({ ...prev, [field]: key })); setError(null); }}
                  disabled={saving}
                  inherit={inheritFor(field)}
                />
              );
            })}
          </div>
          {(conflict || error) && (
            <p role="alert" className="text-sm" style={{ color: UI_COLORS.status.error }}>{conflict ?? error}</p>
          )}
          {!conflict && !error && advisory && (
            <p role="status" className="text-sm" style={{ color: UI_COLORS.text.muted }}>{advisory}</p>
          )}
          <Button
            onClick={save}
            disabled={saving || changed.length === 0 || conflict !== null}
            className="px-6"
            style={{ backgroundColor: UI_COLORS.button.primary, color: UI_COLORS.button.text }}
          >
            {saving ? 'Saving...' : 'Save models'}
          </Button>
        </>
      )}
    </div>
  );
}
