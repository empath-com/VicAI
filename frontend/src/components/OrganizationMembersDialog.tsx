import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog';
import { UI_COLORS } from '@/lib/colors';
import { assignUserOrganization } from '@/services/adminApiService';

interface OrganizationMembersDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  organizationId: string;
  organizationName?: string;
}

/** Super-admin control to assign an instructor/admin to, or remove them from, an organization. */
function OrganizationMembersDialog({ open, onOpenChange, organizationId, organizationName }: OrganizationMembersDialogProps) {
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  const submit = async (assign: boolean) => {
    const userEmail = email.trim();
    if (!userEmail) {
      setError('Enter the member\'s email address.');
      setSuccess(null);
      return;
    }
    setBusy(true);
    setError(null);
    setSuccess(null);
    try {
      await assignUserOrganization(userEmail, assign ? organizationId : null);
      setSuccess(assign ? `${userEmail} was added to this organization.` : `${userEmail} was removed from their organization.`);
      setEmail('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update membership.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle style={{ color: UI_COLORS.text.heading }}>
            Members{organizationName ? ` — ${organizationName}` : ''}
          </DialogTitle>
          <DialogDescription style={{ color: UI_COLORS.text.body }}>
            Add an instructor or admin to this organization by email, or remove their organization assignment.
          </DialogDescription>
        </DialogHeader>
        <Input
          type="email"
          placeholder="user@example.com"
          aria-label="Member email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
        {error && <p role="alert" className="text-sm" style={{ color: UI_COLORS.text.error }}>{error}</p>}
        {success && <p role="status" className="text-sm" style={{ color: UI_COLORS.text.body }}>{success}</p>}
        <div className="flex justify-end gap-3">
          <Button variant="outline" disabled={busy} onClick={() => submit(false)}>Remove</Button>
          <Button disabled={busy} onClick={() => submit(true)} className="bg-gray-900 hover:bg-gray-800 text-white">Add</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export default OrganizationMembersDialog;
