import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Loader2, Trash2, WandSparkles } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';
import { createPosts, saveBatch, type Batch } from '@/integrations/thoughtos/write';
import type { DraftPost } from '@/lib/aiPosts';
import { usePublishers } from '@/hooks/usePostsSpace';
import { PersonAvatar } from './PeoplePanel';
import { PostEditor, selectClass } from './PostEditor';
import { WriteYourself } from './WriteYourself';

const LENGTHS: [string, string][] = [
  ['super_short', 'Under 100 words'],
  ['short', '100 to 200 words'],
  ['medium', '200 to 400 words'],
  ['long', '400 to 700 words'],
];
const COUNTS: [string, string][] = [['single', '1 post'], ['2-4', '2 to 4 posts'], ['4-6', '4 to 6 posts']];

/** The ask bar and its panel. State lives here, so closing the panel keeps unsaved posts. */
export function WriteWithAI({ workspaceId }: { workspaceId: string }) {
  const queryClient = useQueryClient();
  const { data: publishers = [] } = usePublishers(workspaceId);
  const [open, setOpen] = useState(false);
  const [topic, setTopic] = useState('');
  const [picked, setPicked] = useState<string[] | null>(null);
  const [length, setLength] = useState('medium');
  const [count, setCount] = useState('single');
  const [guidance, setGuidance] = useState('');
  const [websites, setWebsites] = useState('');
  const [batch, setBatch] = useState<Batch | null>(null);
  const [busy, setBusy] = useState<'writing' | 'saving' | null>(null);
  const [rewriting, setRewriting] = useState(0);
  // After a first save attempt part of it may be stored, so the text is frozen for the retry.
  const [attempted, setAttempted] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const writerIds = picked ?? (publishers.length === 1 ? [publishers[0].id] : []);
  const writers = publishers.filter((p) => writerIds.includes(p.id));

  const write = async () => {
    setBusy('writing');
    setError(null);
    try {
      const urls = websites.split(/\s+/).filter(Boolean);
      setBatch(await createPosts({ topic: topic.trim(), guidance: guidance.trim(), websites: urls, length, count, writers }));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const reset = () => {
    setBatch(null);
    setAttempted(false);
    setError(null);
  };
  const save = async () => {
    if (!batch) return;
    setBusy('saving');
    setAttempted(true);
    setError(null);
    try {
      await saveBatch(batch, workspaceId, publishers);
      queryClient.invalidateQueries({ queryKey: ['thoughtos'] });
      reset();
      setTopic('');
      setGuidance('');
      setWebsites('');
      setOpen(false);
    } catch (e) {
      setError(`Not everything was saved. ${(e as Error).message}`);
    } finally {
      setBusy(null);
    }
  };
  const setPosts = (change: (posts: DraftPost[]) => DraftPost[]) => setBatch((b) => b && { ...b, posts: change(b.posts) });
  const editPost = (id: string, change: Partial<DraftPost>) => setPosts((ps) => ps.map((p) => (p.id === id ? { ...p, ...change } : p)));

  const locked = busy !== null || attempted;
  const barLabel = busy === 'writing' ? 'Writing' : batch ? `Review ${batch.posts.length} unsaved` : 'Write with AI';

  const writerPicker = (
    <div className="flex min-w-0 flex-wrap gap-1.5">
      {publishers.map((p) => {
        const on = writerIds.includes(p.id);
        return (
          <button
            key={p.id}
            type="button"
            aria-pressed={on}
            disabled={!!batch || !!busy}
            onClick={() => setPicked(on ? writerIds.filter((id) => id !== p.id) : [...writerIds, p.id])}
            className={cn(
              'flex min-h-9 max-w-full items-center gap-2 rounded-lg border py-1 pl-2 pr-3 text-[13px] disabled:opacity-60',
              on ? 'border-ink bg-card font-medium' : 'border-border bg-card text-text-2 hover:text-foreground',
            )}
          >
            <PersonAvatar small name={p.name} url={p.avatar_url} />
            <span className="truncate">{p.name}{!p.voice_profile && ' (no voice yet)'}</span>
          </button>
        );
      })}
    </div>
  );

  return (
    <>
      <form
        className="rounded-2xl border border-border bg-card p-5 sm:px-7 sm:py-6"
        style={{ boxShadow: 'var(--shadow-sm)' }}
        onSubmit={(e) => { e.preventDefault(); setOpen(true); }}
      >
        <label htmlFor="ai-ask" className="text-[13px] text-muted-foreground">Start with a thought. It gets written in their voice.</label>
        <textarea
          id="ai-ask"
          dir="auto"
          rows={2}
          value={topic}
          onChange={(e) => setTopic(e.target.value)}
          disabled={!!batch || !!busy}
          placeholder="What should the next post be about?"
          className="mt-2 block w-full resize-none rounded-md bg-transparent font-display text-xl font-semibold leading-snug tracking-[-0.02em] outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-4 disabled:opacity-60"
        />
        <div className="mt-4 flex flex-wrap items-end justify-between gap-3">
          {writerPicker}
          <div className="flex flex-wrap gap-2">
            <WriteYourself workspaceId={workspaceId} suggested={writerIds.length === 1 ? writerIds[0] : undefined} />
            <Button type="submit" className="shrink-0">
              {busy === 'writing' ? <Loader2 className="animate-spin" /> : <WandSparkles />}
              {barLabel}
            </Button>
          </div>
        </div>
      </form>

      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent className="flex w-full flex-col gap-0 overflow-y-auto sm:max-w-2xl">
          <SheetHeader className="text-left">
            <SheetTitle>{batch ? batch.title : 'Write with AI'}</SheetTitle>
            <SheetDescription>
              {batch ? 'Edit the posts, then save them as drafts. Nothing is saved or published yet.' : 'ThoughtOS writes in the voice of the writer you pick.'}
            </SheetDescription>
          </SheetHeader>

          {!batch ? (
            <form className="mt-5 space-y-5" onSubmit={(e) => { e.preventDefault(); write(); }}>
              <div className="space-y-1.5">
                <Label htmlFor="ai-topic">Topic</Label>
                <Textarea id="ai-topic" dir="auto" rows={2} value={topic} onChange={(e) => setTopic(e.target.value)} disabled={!!busy} />
              </div>
              <fieldset disabled={!!busy}>
                <legend className="mb-1.5 text-sm font-medium">Writers</legend>
                {writerPicker}
              </fieldset>
              <div className="flex flex-wrap gap-5">
                <div className="space-y-1.5">
                  <Label htmlFor="ai-count" className="block">How many</Label>
                  <select id="ai-count" className={selectClass} value={count} onChange={(e) => setCount(e.target.value)} disabled={!!busy}>
                    {/* The AI answer is capped; 4 to 6 long posts would be cut off. */}
                    {COUNTS.filter(([id]) => length !== 'long' || id !== '4-6').map(([id, l]) => <option key={id} value={id}>{l}</option>)}
                  </select>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="ai-length" className="block">Length of each</Label>
                  <select
                    id="ai-length"
                    className={selectClass}
                    value={length}
                    onChange={(e) => {
                      setLength(e.target.value);
                      if (e.target.value === 'long' && count === '4-6') setCount('2-4');
                    }}
                    disabled={!!busy}
                  >
                    {LENGTHS.map(([id, l]) => <option key={id} value={id}>{l}</option>)}
                  </select>
                </div>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="ai-guidance">Guidance (optional)</Label>
                <Textarea id="ai-guidance" dir="auto" rows={2} value={guidance} onChange={(e) => setGuidance(e.target.value)} disabled={!!busy} placeholder="Angle, audience, what to avoid" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="ai-sites">Source pages (optional)</Label>
                <Textarea id="ai-sites" rows={2} value={websites} onChange={(e) => setWebsites(e.target.value)} disabled={!!busy} placeholder="One link per line" />
              </div>
              {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
              <div className="flex items-center gap-3">
                <Button type="submit" disabled={!!busy || !topic.trim() || !writers.length}>
                  {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                  {busy ? 'Writing' : 'Write'}
                </Button>
                <p className="text-xs text-muted-foreground">
                  {busy ? 'This can take a minute or two. Stay on the Posts page.' : !writers.length ? 'Pick at least one writer.' : ''}
                </p>
              </div>
            </form>
          ) : (
            <div className="mt-5 space-y-6">
              {batch.posts.map((p, i) => (
                <section key={p.id} aria-label={`Post ${i + 1}`} className="border-t border-border pt-4 first:border-t-0 first:pt-0">
                  <div className="mb-2 flex items-center gap-2">
                    <h3 className="font-display text-base font-semibold">Post {i + 1}</h3>
                    <select aria-label={`Writer of post ${i + 1}`} className={selectClass} value={p.writerId} onChange={(e) => editPost(p.id, { writerId: e.target.value })} disabled={locked}>
                      {publishers.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
                    </select>
                    {batch.posts.length > 1 && (
                      <Button size="icon" variant="ghost" className="ml-auto h-8 w-8" aria-label={`Remove post ${i + 1}`} disabled={locked || rewriting > 0} onClick={() => setPosts((ps) => ps.filter((x) => x.id !== p.id))}>
                        <Trash2 className="h-4 w-4" />
                      </Button>
                    )}
                  </div>
                  <PostEditor
                    value={p.content}
                    onChange={(content) => editPost(p.id, { content })}
                    writer={publishers.find((w) => w.id === p.writerId)}
                    disabled={locked}
                    onBusy={(b) => setRewriting((n) => n + (b ? 1 : -1))}
                  />
                </section>
              ))}
              {batch.appendix && (
                <details className="text-sm">
                  <summary className="cursor-pointer font-medium">Sources the AI listed</summary>
                  <p className="mt-2 whitespace-pre-line break-words text-text-2">{batch.appendix}</p>
                </details>
              )}
              <p className="text-xs text-muted-foreground">Check every number and source before you use a post.</p>
              {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
              <div className="flex gap-2">
                <Button onClick={save} disabled={!!busy || rewriting > 0 || batch.posts.some((p) => !p.content.trim())}>
                  {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                  {attempted && !busy ? 'Save again' : batch.posts.length === 1 ? 'Save as draft' : `Save ${batch.posts.length} drafts`}
                </Button>
                <Button variant="ghost" onClick={reset} disabled={!!busy || rewriting > 0}>Discard</Button>
              </div>
            </div>
          )}
        </SheetContent>
      </Sheet>
    </>
  );
}
