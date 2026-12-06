import { useState } from 'react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { UI_COLORS } from '@/lib/colors';
import type { OrganizationModelDefaults } from '@/services/adminApiService';
import {
  emptyOrganizationDefaults,
  organizationDefaultsConflict,
  organizationDefaultsPayload,
} from '@/lib/organization-model-defaults';
import { OrganizationModelDefaultsFields } from '@/components/OrganizationModelDefaults';
import { useModelCatalogue } from '@/hooks/useModelCatalogue';

interface CreateOrganizationDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreate: (data: { name: string; description: string; aiPersonaTitle: string; userRoleTitle: string; systemPrompt: string; modelDefaults: OrganizationModelDefaults }) => Promise<void> | void;
}

function CreateOrganizationDialog({ 
  open, 
  onOpenChange, 
  onCreate 
}: CreateOrganizationDialogProps) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [aiPersonaTitle, setAiPersonaTitle] = useState('');
  const [userRoleTitle, setUserRoleTitle] = useState('');
  const [systemPrompt, setSystemPrompt] = useState('');
  const [modelDefaults, setModelDefaults] = useState(emptyOrganizationDefaults);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const { catalogue, failed: catalogueFailed } = useModelCatalogue('admin');
  const modelConflict = organizationDefaultsConflict(modelDefaults, catalogue?.defaults);

  const handleCreate = async () => {
    if (name.trim() && description.trim() && aiPersonaTitle.trim() && userRoleTitle.trim() && !modelConflict) {
      setIsSubmitting(true);
      setSubmitError(null);
      try {
        await onCreate({
          name: name.trim(),
          description: description.trim(),
          aiPersonaTitle: aiPersonaTitle.trim(),
          userRoleTitle: userRoleTitle.trim(),
          systemPrompt: systemPrompt.trim(),
          modelDefaults: organizationDefaultsPayload(
            modelDefaults,
            (Object.keys(modelDefaults) as (keyof typeof modelDefaults)[]).filter((field) => modelDefaults[field] !== ''),
          ),
        });
        // Reset form and close only on success
        setName('');
        setDescription('');
        setAiPersonaTitle('');
        setUserRoleTitle('');
        setSystemPrompt('');
        setModelDefaults(emptyOrganizationDefaults());
        onOpenChange(false);
      } catch (error) {
        // The draft stays open so the user can fix it.
        setSubmitError(error instanceof Error ? error.message : 'Failed to create organization. Please try again.');
      } finally {
        setIsSubmitting(false);
      }
    }
  };

  const resetForm = () => {
    setName('');
    setDescription('');
    setAiPersonaTitle('');
    setUserRoleTitle('');
    setSystemPrompt('');
    setModelDefaults(emptyOrganizationDefaults());
    setSubmitError(null);
  };

  const handleOpenChange = (open: boolean) => {
    // Escape, outside click and the close button cannot dismiss a pending submission.
    if (!open && isSubmitting) return;
    if (!open) {
      resetForm();
    }
    onOpenChange(open);
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="sm:max-w-[600px] max-h-[85vh] flex flex-col">
        <DialogHeader>
          <DialogTitle className="text-2xl font-bold">Create new Organization</DialogTitle>
          <DialogDescription className="sr-only">
            Create a new organization with name, description, AI persona, and system prompt
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-6 py-4 overflow-y-auto pr-2">
          {/* Name Field */}
          <div className="flex flex-col gap-2">
            <label 
              htmlFor="org-name" 
              className="text-sm font-medium"
              style={{ color: UI_COLORS.text.heading }}
            >
              Name <span style={{ color: UI_COLORS.status.error }}>*</span>
            </label>
            <Input
              id="org-name"
              placeholder="Pharmacy Practice"
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={100}
              className="text-base focus-visible:ring-0 focus-visible:ring-offset-0"
              style={{ 
                borderWidth: '1px', 
                borderStyle: 'solid', 
                borderColor: UI_COLORS.border.default 
              }}
            />
          </div>

          {/* Description Field */}
          <div className="flex flex-col gap-2">
            <label 
              htmlFor="org-description" 
              className="text-sm font-medium"
              style={{ color: UI_COLORS.text.heading }}
            >
              Description <span style={{ color: UI_COLORS.status.error }}>*</span>
            </label>
            <Input
              id="org-description"
              placeholder="Simulating interactions between pharmacy students and patients"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              maxLength={250}
              className="text-base focus-visible:ring-0 focus-visible:ring-offset-0"
              style={{ 
                borderWidth: '1px', 
                borderStyle: 'solid', 
                borderColor: UI_COLORS.border.default 
              }}
            />
          </div>

          {/* AI Persona Title Field */}
          <div className="flex flex-col gap-2">
            <label 
              htmlFor="ai-persona-title" 
              className="text-sm font-medium"
              style={{ color: UI_COLORS.text.heading }}
            >
              AI Persona title <span style={{ color: UI_COLORS.status.error }}>*</span>
            </label>
            <Input
              id="ai-persona-title"
              placeholder="Patient"
              value={aiPersonaTitle}
              onChange={(e) => setAiPersonaTitle(e.target.value)}
              maxLength={50}
              className="text-base focus-visible:ring-0 focus-visible:ring-offset-0"
              style={{ 
                borderWidth: '1px', 
                borderStyle: 'solid', 
                borderColor: UI_COLORS.border.default 
              }}
            />
          </div>

          {/* User Role Title Field */}
          <div className="flex flex-col gap-2">
            <label 
              htmlFor="user-role-title" 
              className="text-sm font-medium"
              style={{ color: UI_COLORS.text.heading }}
            >
              User Role title <span style={{ color: UI_COLORS.status.error }}>*</span>
            </label>
            <Input
              id="user-role-title"
              placeholder="Pharmacy Student"
              value={userRoleTitle}
              onChange={(e) => setUserRoleTitle(e.target.value)}
              maxLength={50}
              className="text-base focus-visible:ring-0 focus-visible:ring-offset-0"
              style={{ 
                borderWidth: '1px', 
                borderStyle: 'solid', 
                borderColor: UI_COLORS.border.default 
              }}
            />
          </div>

          {/* System Prompt Field */}
          <div className="flex flex-col gap-2">
            <label 
              htmlFor="system-prompt" 
              className="text-sm font-medium"
              style={{ color: UI_COLORS.text.heading }}
            >
              System Prompt
            </label>
            <p className="text-xs mb-1" style={{ color: UI_COLORS.text.muted }}>
              Defines HOW the AI should behave across all personas in this organization (tone, response length, rules).
            </p>
            <textarea
              id="system-prompt"
              placeholder="You are role-playing as a patient in a clinical training simulation. Keep responses brief (1-3 sentences). Speak in plain, everyday language. Only answer what is directly asked."
              value={systemPrompt}
              onChange={(e) => setSystemPrompt(e.target.value)}
              rows={4}
              className="text-base px-3 py-2 rounded-md resize-none focus-visible:outline-none focus-visible:ring-0 focus-visible:ring-offset-0"
              style={{ 
                borderWidth: '1px', 
                borderStyle: 'solid', 
                borderColor: UI_COLORS.border.default,
                backgroundColor: UI_COLORS.background.white
              }}
            />
          </div>

          {/* Model defaults */}
          <div className="flex flex-col gap-2">
            <span className="text-sm font-medium" style={{ color: UI_COLORS.text.heading }}>Default models</span>
            <OrganizationModelDefaultsFields
              catalogue={catalogue}
              failed={catalogueFailed}
              form={modelDefaults}
              onChange={(field, key) => { setModelDefaults((prev) => ({ ...prev, [field]: key })); setSubmitError(null); }}
              disabled={isSubmitting}
            />
          </div>

          {submitError && (
            <p role="alert" className="text-sm" style={{ color: UI_COLORS.status.error }}>{submitError}</p>
          )}

          {/* Create Organization Button */}
          <Button
            onClick={handleCreate}
            disabled={!name.trim() || !description.trim() || !aiPersonaTitle.trim() || !userRoleTitle.trim() || modelConflict !== null}
            loading={isSubmitting}
            className="w-full py-6 text-base font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
            style={{ 
              backgroundColor: UI_COLORS.button.primary, 
              color: UI_COLORS.button.text 
            }}
            onMouseEnter={(e) => {
              if (name.trim() && description.trim() && aiPersonaTitle.trim() && userRoleTitle.trim() && !isSubmitting) {
                e.currentTarget.style.backgroundColor = UI_COLORS.button.primaryHover;
              }
            }}
            onMouseLeave={(e) => e.currentTarget.style.backgroundColor = UI_COLORS.button.primary}
          >
            {isSubmitting ? 'Creating...' : 'Create Organization'}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export default CreateOrganizationDialog;
