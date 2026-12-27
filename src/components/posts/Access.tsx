import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Check, Link2, Loader2 } from 'lucide-react';
import {
  AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { WidgetCard } from '@/components/dashboard/widgets';
import { useInviteLink, useManagerId, useMembers, type Member } from '@/hooks/usePostsSpace';
import { cn } from '@/lib/utils';
import { removeMember, setMemberRole } from '@/integrations/thoughtos/write';
import { selectClass } from './PostEditor';
import { Loaded } from './shared';

const ROLES: Record<string, string> = {
  member: 'Can view',
  creator: 'Can write and publish',
  admin: 'Can also manage people',
  owner: 'Owner',
};
const nameOf = (m: Member) => m.email ?? 'No email saved';

/** Opens the workspace's invite link. Shown only to people who may manage access. */
export function InviteButton({ workspaceId }: { workspaceId: string }) {
  const managerId = useManagerId(workspaceId);
  const [open, setOpen] = useState(false);
  if (!managerId) return null;
  return (
    <>
      <Button onClick={() => setOpen(true)}>Invite people</Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Invite people</DialogTitle>
            <DialogDescription>
              Send this link. They sign in with LinkedIn and get this client in ThoughtOS, view only, and are added as a writer.
              You can change what they may do afterwards.
            </DialogDescription>
          </DialogHeader>
          {open && <InviteLink workspaceId={workspaceId} />}
        </DialogContent>
      </Dialog>
    </>
  );
}

function InviteLink({ workspaceId }: { workspaceId: string }) {
  const invite = useInviteLink(workspaceId);
  const [copied, setCopied] = useState<boolean | null>(null);
  const copy = async () => setCopied(await navigator.clipboard.writeText(invite.data!).then(() => true, () => false));
  return (
    <Loaded q={invite}>
      {invite.data ? (
        <div className="min-w-0 space-y-3">
          <div className="flex gap-2">
            <Input readOnly aria-label="Invite link" value={invite.data} onFocus={(e) => e.target.select()} className="min-w-0" />
            <Button onClick={copy} className="shrink-0">
              {copied ? <Check className="mr-1.5 h-4 w-4" /> : <Link2 className="mr-1.5 h-4 w-4" />}
              {copied ? 'Copied' : 'Copy link'}
            </Button>
          </div>
          {copied === false && <p role="alert" className="text-sm text-destructive">The browser did not allow copying. Select the link and copy it.</p>}
          <p className="text-sm text-text-2">
            Only for people new to ThoughtOS. Someone who already writes for another client would be moved out of it.
          </p>
        </div>
      ) : (
        <p className="text-sm text-text-2">The invite link is off for this client. Turn it on in ThoughtOS, in the client's settings.</p>
      )}
    </Loaded>
  );
}

/** Who can open this client in ThoughtOS, and what each may do. */
export function Access({ workspaceId }: { workspaceId: string }) {
  const members = useMembers(workspaceId);
  const managerId = useManagerId(workspaceId);
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState<Member | null>(null);

  const run = async (member: Member, action: () => Promise<void>) => {
    setBusy(member.id);
    setError(null);
    try {
      await action();
      setRemoving(null);
    } catch (e) {
      setError((e as Error).message);
    }
    await queryClient.invalidateQueries({ queryKey: ['thoughtos'] });
    setBusy(null);
  };

  return (
    <div className="mt-10 max-w-3xl">
      <Loaded q={members}>
        <WidgetCard title="Who has access" subtitle="To this client in ThoughtOS. Access to the ads side is set in the Admin Panel.">
          {error && !removing && <p role="alert" className="pb-3 text-sm text-destructive">{error}</p>}
          {!members.data?.length && <p className="text-sm text-muted-foreground">No one has been added to this client yet.</p>}
          {members.data?.map((m) => {
            const editable = managerId && m.user_id !== managerId && m.role !== 'owner';
            return (
              <div key={m.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t border-border py-3 text-sm first:border-t-0">
                <span className="min-w-0 max-w-full truncate">
                  {nameOf(m)}
                  {m.user_id === managerId && <span className="text-muted-foreground"> (you)</span>}
                </span>
                {editable ? (
                  <span className="flex min-w-0 max-w-full items-center gap-2">
                    {busy === m.id && !removing && <Loader2 aria-label="Saving" className="h-4 w-4 animate-spin text-muted-foreground" />}
                    <select
                      aria-label={`What ${nameOf(m)} may do`}
                      className={cn(selectClass, 'min-w-0')}
                      value={m.role}
                      disabled={!!busy}
                      onChange={(e) => run(m, () => setMemberRole(m, e.target.value))}
                    >
                      {['member', 'creator', 'admin'].map((r) => <option key={r} value={r}>{ROLES[r]}</option>)}
                    </select>
                    <Button variant="ghost" size="sm" aria-label={`Remove ${nameOf(m)}`} disabled={!!busy} onClick={() => { setError(null); setRemoving(m); }}>
                      Remove
                    </Button>
                  </span>
                ) : (
                  <span className="text-text-2">{ROLES[m.role] ?? m.role}</span>
                )}
              </div>
            );
          })}
        </WidgetCard>
      </Loaded>
      {removing && (
        <AlertDialog open onOpenChange={(o) => !o && !busy && setRemoving(null)}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle className="break-words">Remove {nameOf(removing)}?</AlertDialogTitle>
              <AlertDialogDescription>
                They lose access to this client in ThoughtOS. Their posts and writer card stay. While the invite link is on, anyone who has it can join again.
              </AlertDialogDescription>
            </AlertDialogHeader>
            {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
            <AlertDialogFooter>
              <AlertDialogCancel disabled={!!busy}>Cancel</AlertDialogCancel>
              <Button variant="destructive" disabled={!!busy} onClick={() => run(removing, () => removeMember(removing))}>
                {busy && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
                Remove access
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </div>
  );
}
