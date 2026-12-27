import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { useToast } from '@/hooks/use-toast';
import { usePublishers, type Publisher } from '@/hooks/usePostsSpace';
import { assignDraft, LINKEDIN_LIMIT, publishDraft, PublishUnclear, updateDraft } from '@/integrations/thoughtos/write';
import type { Post } from '@/lib/postsSpace';
import { PersonAvatar } from './PeoplePanel';
import { PostEditor, selectClass } from './PostEditor';

export function WriterSelect({ writers, value, onChange, disabled, label }: {
  writers: Publisher[];
  value: string | undefined;
  onChange: (writer: Publisher) => void;
  disabled?: boolean;
  label: string;
}) {
  return (
    <select
      aria-label={label}
      className={selectClass}
      value={value ?? ''}
      disabled={disabled}
      onChange={(e) => {
        const writer = writers.find((w) => w.id === e.target.value);
        if (writer) onChange(writer);
      }}
    >
      {!value && <option value="" disabled>Not assigned</option>}
      {writers.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
    </select>
  );
}

/** Edit, reassign or publish one draft. */
export function DraftEditor({ post, workspaceId }: { post: Post; workspaceId: string }) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const { data: writers = [] } = usePublishers(workspaceId);
  // The version being edited. A background refresh must not move it, or another person's change gets overwritten.
  const [base, setBase] = useState(post);
  const [text, setText] = useState(post.content);
  const [busy, setBusy] = useState<'saving' | 'assigning' | 'publishing' | null>(null);
  const [rewriting, setRewriting] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [unclear, setUnclear] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Posts store the writer's name, not an id.
  const named = writers.filter((w) => w.name === base.publisher_name);
  const writer = named.length === 1 ? named[0] : undefined;
  const changed = text !== base.content;
  const isVideo = /\.(mp4|mov)$/i.test(base.media_url ?? '');
  const blocked =
    !writer ? 'Assign the post to a writer first.'
    : !writer.linkedin_connected ? `${writer.name} has not connected LinkedIn in ThoughtOS.`
    : text.length > LINKEDIN_LIMIT ? `${(text.length - LINKEDIN_LIMIT).toLocaleString('en-US')} characters over LinkedIn's limit.`
    : isVideo ? 'Posts with a video cannot be published from here.'
    : changed ? 'Save your changes before you publish.'
    : null;

  const run = async (kind: NonNullable<typeof busy>, action: () => Promise<void>) => {
    setBusy(kind);
    setError(null);
    try {
      await action();
      await queryClient.invalidateQueries({ queryKey: ['thoughtos'] });
    } catch (e) {
      if (e instanceof PublishUnclear) setUnclear(true);
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const publish = () =>
    run('publishing', async () => {
      if (!writer) return;
      const url = await publishDraft(base, writer);
      setUnclear(true); // it is live now, so this editor must not offer to publish again
      toast({ title: `Published to ${writer.name}'s LinkedIn`, description: url ?? undefined });
    });

  const off = busy !== null || unclear;
  return (
    <div className="mt-4">
      <label className="mb-3 flex items-center gap-2 text-sm">
        Assigned to
        {writer && <PersonAvatar small key={writer.id} name={writer.name} url={writer.avatar_url} />}
        <WriterSelect
          label="Assigned to"
          writers={writers}
          value={writer?.id}
          disabled={off || rewriting}
          onChange={(w) => run('assigning', async () => setBase(await assignDraft(base, w)))}
        />
        {busy === 'assigning' && <Loader2 aria-label="Assigning" className="h-3.5 w-3.5 animate-spin" />}
      </label>
      <PostEditor value={text} onChange={setText} writer={writer} disabled={off} onBusy={setRewriting} />
      {error && <p role="alert" className="mt-3 text-sm text-destructive">{error}</p>}
      <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-border pt-4">
        <Button variant={changed ? 'default' : 'outline'} onClick={() => run('saving', async () => setBase(await updateDraft(base, text)))} disabled={!changed || !text.trim() || off || rewriting}>
          {busy === 'saving' && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
          Save changes
        </Button>
        <Button variant={changed ? 'outline' : 'default'} onClick={() => setConfirming(true)} disabled={!!blocked || off || rewriting}>
          {busy === 'publishing' && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
          {busy === 'publishing' ? 'Publishing' : 'Publish to LinkedIn'}
        </Button>
        {blocked && !off && <span className="text-xs text-muted-foreground">{blocked}</span>}
      </div>

      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Publish as {writer?.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              This goes live on {writer?.name}'s own LinkedIn profile now, visible to everyone. Buddy cannot take it back.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <p dir="auto" className="max-h-60 overflow-y-auto whitespace-pre-line rounded-lg border border-border p-3 text-sm">{base.content}</p>
          {base.media_url && <p className="text-xs text-muted-foreground">With the attached image.</p>}
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={publish}>Publish now</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
