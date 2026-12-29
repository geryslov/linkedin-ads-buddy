import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Loader2, PenLine } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { useToast } from '@/hooks/use-toast';
import { usePublishers } from '@/hooks/usePostsSpace';
import { LINKEDIN_LIMIT, saveDraft } from '@/integrations/thoughtos/write';
import { WriterSelect } from './DraftEditor';
import { PostEditor } from './PostEditor';

/** A post typed by hand for one writer. State lives here, so closing the panel keeps the text. */
export function WriteYourself({ workspaceId, suggested }: { workspaceId: string; suggested?: string }) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const { data: writers = [] } = usePublishers(workspaceId);
  const [open, setOpen] = useState(false);
  const [id, setId] = useState(() => crypto.randomUUID());
  const [writerId, setWriterId] = useState<string>();
  const [text, setText] = useState('');
  const [saving, setSaving] = useState(false);
  const [editing, setEditing] = useState(false);
  // A failed save may have been stored, so the text is frozen for the retry.
  const [attempted, setAttempted] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const writer = writers.find((w) => w.id === (writerId ?? suggested));
  const locked = saving || attempted;
  const over = text.length - LINKEDIN_LIMIT;

  const save = async () => {
    if (!writer) return;
    setSaving(true);
    setAttempted(true);
    setError(null);
    try {
      await saveDraft({ id, content: text.trim(), writer }, workspaceId);
      queryClient.invalidateQueries({ queryKey: ['thoughtos'] });
      toast({ title: 'Draft saved', description: `For ${writer.name}. You can publish it from Drafts.` });
      setId(crypto.randomUUID());
      setText('');
      setWriterId(undefined);
      setAttempted(false);
      setOpen(false);
    } catch (e) {
      setError(`The draft may not be saved. ${(e as Error).message}`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <Button type="button" variant="outline" onClick={() => setOpen(true)}>
        <PenLine /> {text.trim() ? 'Continue your post' : 'Write it yourself'}
      </Button>
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent className="flex w-full flex-col gap-0 overflow-y-auto sm:max-w-2xl">
          <SheetHeader className="text-left">
            <SheetTitle>Write it yourself</SheetTitle>
            <SheetDescription>Type or paste a post. Fix structure reorders and spaces it without changing what it says.</SheetDescription>
          </SheetHeader>
          <label className="mb-3 mt-5 flex items-center gap-2 text-sm">
            Writer
            <WriterSelect label="Writer" writers={writers} value={writer?.id} disabled={locked || editing} onChange={(w) => setWriterId(w.id)} />
          </label>
          {/* Keyed by draft, so the undo of the last post is gone once it is saved. */}
          <PostEditor key={id} value={text} onChange={setText} writer={writer} disabled={locked} onBusy={setEditing} />
          {error && <p role="alert" className="mt-3 text-sm text-destructive">{error}</p>}
          <div className="mt-4 flex flex-wrap items-center gap-3 border-t border-border pt-4">
            <Button onClick={save} disabled={!writer || !text.trim() || saving || editing}>
              {saving && <Loader2 className="animate-spin" />}
              {attempted && !saving ? 'Save again' : 'Save as draft'}
            </Button>
            <span className="text-xs text-muted-foreground">
              {!writer ? 'Pick a writer first.' : over > 0 ? `${over.toLocaleString('en-US')} characters over LinkedIn's limit.` : 'Nothing is published until you publish the draft.'}
            </span>
          </div>
        </SheetContent>
      </Sheet>
    </>
  );
}
