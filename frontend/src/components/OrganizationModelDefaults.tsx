import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { UI_COLORS } from '@/lib/colors';
import { useNotification } from '@/components/notifications';
import { useModelCatalogue } from '@/hooks/useModelCatalogue';
import { ModelSelect, ModelSelectsUnavailable } from '@/components/simulation-group/ModelSelect';
import { OutputFilterSelect } from '@/components/simulation-group/OutputFilterSelect';
import type { ModelCatalogue } from '@/lib/model-options';
import { getOrganization, updateOrganization } from '@/services/adminApiService';
import {
  ORGANIZATION_PURPOSES,
  emptyOrganizationDefaults,
  organizationDefaultField,
  organizationDefaultsConflict,
  organizationDefaultsPayload,
  organizationDefaultsToForm,
  type OrganizationDefaultField,
  type OrganizationDefaultsForm,
} from '@/lib/organization-model-defaults';

interface FieldsProps {
  catalogue: ModelCatalogue | null;
  failed: boolean;
  form: OrganizationDefaultsForm;
  onChange: (field: OrganizationDefaultField, key: string) => void;
  disabled?: boolean;
}

/** The four organization default selects; the caller loads the admin catalogue with useModelCatalogue('admin'). */
export function OrganizationModelDefaultsFields({ catalogue, failed, form, onChange, disabled }: FieldsProps) {
  const conflict = organizationDefaultsConflict(form, catalogue?.defaults);

  return (
    <div className="space-y-3">
      {failed && <ModelSelectsUnavailable />}
      {catalogue && (
        <>
          <div className="grid gap-4 md:grid-cols-2">
            {ORGANIZATION_PURPOSES.map(({ purpose, label }) => (
              <ModelSelect
                key={purpose}
                label={label}
                catalogue={catalogue}
                purpose={purpose}
                value={form[organizationDefaultField(purpose)]}
                onChange={(key) => onChange(organizationDefaultField(purpose), key)}
                disabled={disabled}
                inherit={{ kind: 'catalogue' }}
              />
            ))}
          </div>
          <div className="max-w-sm">
            <OutputFilterSelect
              value={form.default_output_guardrail}
              onChange={(value) => onChange('default_output_guardrail', value)}
              catalogueDefault={catalogue.output_guardrail_default}
              source={{ kind: 'catalogue' }}
              disabled={disabled}
            />
          </div>
          {conflict && <p role="alert" className="text-sm" style={{ color: UI_COLORS.status.error }}>{conflict}</p>}
          <p className="text-xs" style={{ color: UI_COLORS.text.muted }}>
            Inherit uses the catalogue default. A persona or group setting overrides these defaults. Changes apply to chats started after you save; chats that already pinned their models keep them.
          </p>
        </>
      )}
    </div>
  );
}

/** Super-admin editor for an organization's model defaults only; mount with key={organizationId}. */
export function OrganizationModelDefaultsSection({ organizationId }: { organizationId: string }) {
  const { showNotification } = useNotification();
  const { catalogue, failed } = useModelCatalogue('admin');
  const [stored, setStored] = useState<OrganizationDefaultsForm | null>(null);
  const [form, setForm] = useState<OrganizationDefaultsForm>(emptyOrganizationDefaults);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const activeOrganization = useRef<string | null>(organizationId);

  // A save that finishes after unmount or after the organization changed must not touch the page.
  useEffect(() => {
    activeOrganization.current = organizationId;
    return () => { activeOrganization.current = null; };
  }, [organizationId]);

  useEffect(() => {
    let cancelled = false;
    getOrganization(organizationId)
      .then((org) => {
        if (cancelled) return;
        const loaded = organizationDefaultsToForm(org);
        setStored(loaded);
        setForm(loaded);
      })
      .catch(() => { if (!cancelled) setLoadFailed(true); });
    return () => { cancelled = true; };
  }, [organizationId]);

  if (loadFailed) {
    return <p role="alert" className="text-sm mt-4" style={{ color: UI_COLORS.status.error }}>Organization model defaults could not be loaded.</p>;
  }
  if (!stored) return null;

  const changed = (Object.keys(form) as OrganizationDefaultField[]).filter((field) => form[field] !== stored[field]);
  const conflict = organizationDefaultsConflict(form, catalogue?.defaults);

  const save = async () => {
    if (changed.length === 0 || conflict) return;
    setSaving(true);
    setError(null);
    try {
      // Only changed fields are sent, so a stored default that is no longer offered cannot block the save.
      const updated = await updateOrganization(organizationId, organizationDefaultsPayload(form, changed));
      if (activeOrganization.current !== organizationId) return;
      const saved = organizationDefaultsToForm(updated);
      setStored(saved);
      setForm(saved);
      showNotification({ message: 'Model defaults saved.', type: 'success' });
    } catch (err) {
      if (activeOrganization.current !== organizationId) return;
      setError(err instanceof Error ? err.message : 'Failed to save model defaults.');
    } finally {
      if (activeOrganization.current === organizationId) setSaving(false);
    }
  };

  return (
    <div className="max-w-2xl mt-4 space-y-4">
      <p className="text-sm" style={{ color: UI_COLORS.text.body }}>
        Default models for every persona and group in this organization that does not choose its own.
      </p>
      <OrganizationModelDefaultsFields
        catalogue={catalogue}
        failed={failed}
        form={form}
        onChange={(field, key) => { setForm((prev) => ({ ...prev, [field]: key })); setError(null); }}
        disabled={saving}
      />
      {error && <p role="alert" className="text-sm" style={{ color: UI_COLORS.status.error }}>{error}</p>}
      <Button
        onClick={save}
        disabled={saving || changed.length === 0 || conflict !== null}
        className="px-6"
        style={{ backgroundColor: UI_COLORS.button.primary, color: UI_COLORS.button.text }}
      >
        {saving ? 'Saving...' : 'Save model defaults'}
      </Button>
    </div>
  );
}
