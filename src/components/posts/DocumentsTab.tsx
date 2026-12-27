import { useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { FileText, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { EmptyState, WidgetCard } from '@/components/dashboard/widgets';
import { useCanWrite, usePosts, usePublishers, useSections, type Doc, type Publisher } from '@/hooks/usePostsSpace';
import { assignDraft, draftFromSection, splitDocument } from '@/integrations/thoughtos/write';
import { parsePosts } from '@/lib/aiPosts';
import { isOpenDraft, postOfSection, stageOf, type Post, type Section } from '@/lib/postsSpace';
import { WriterSelect } from './DraftEditor';

const day = (iso: string) => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
const STATE = { drafts: 'Draft', scheduled: 'Scheduled', published: 'Published' };

/** Documents with who each post inside them is assigned to. */
export function DocumentList({ docs, workspaceId, onOpenPost }: { docs: Doc[]; workspaceId: string; onOpenPost: (p: Post) => void }) {
  const { data: writers = [] } = usePublishers(workspaceId);
  const { data: posts = [], isLoading: postsLoading } = usePosts(workspaceId);
  const sections = useSections(workspaceId, docs.map((d) => d.id));
  const [openId, setOpenId] = useState<string | null>(null);
  const open = docs.find((d) => d.id === openId);
  const all = useMemo(() => sections.data ?? [], [sections.data]);
  const loading = sections.isLoading || postsLoading;

  const writerOf = (s: Section): Publisher | undefined => {
    // The post is what gets published, so its writer wins over the section's.
    const post = postOfSection(s, all, posts);
    return (post && writers.find((w) => w.name === post.publisher_name)) ?? writers.find((w) => w.id === s.publisher_id);
  };
  const assigned = (d: Doc) => {
    const mine = all.filter((s) => s.document_id === d.id);
    const found = mine.length ? mine.map(writerOf) : writers.filter((w) => d.publisher_ids.includes(w.id));
    return [...new Set(found.filter(Boolean).map((w) => w!.name))].join(', ');
  };

  if (!docs.length) return <EmptyState icon={FileText} title="No documents yet" description="Transcripts and AI drafts from ThoughtOS appear here." />;
  return (
    <>
      <WidgetCard>
        {docs.map((d) => (
          <button key={d.id} type="button" onClick={() => setOpenId(d.id)} className="group flex w-full items-center gap-3 border-t border-border py-3 text-left first:border-t-0">
            <FileText className="h-4 w-4 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium group-hover:underline">{d.title}</span>
              <span className="text-xs text-muted-foreground">
                {loading ? 'Checking who it is assigned to' : assigned(d) ? `Assigned to ${assigned(d)}` : 'Not assigned'}, updated {day(d.updated_at)}
              </span>
            </span>
            <span className="rounded-full bg-muted px-2 py-0.5 text-xs capitalize">{d.status.replace(/_/g, ' ')}</span>
          </button>
        ))}
      </WidgetCard>
      {sections.error && <p role="alert" className="mt-2 text-sm text-destructive">Could not load who each document is assigned to.</p>}
      <Sheet open={!!open} onOpenChange={(o) => !o && setOpenId(null)}>
        <SheetContent className="w-full overflow-y-auto sm:max-w-xl">
          {open && (
            <>
              <SheetHeader className="text-left">
                <SheetTitle>{open.title}</SheetTitle>
                <SheetDescription>Updated {day(open.updated_at)}</SheetDescription>
              </SheetHeader>
              {!loading && !sections.error ? (
                <DocumentPosts
                  key={open.id}
                  doc={open}
                  sections={all.filter((s) => s.document_id === open.id)}
                  posts={posts}
                  writers={writers}
                  writerOf={writerOf}
                  workspaceId={workspaceId}
                  onOpenPost={onOpenPost}
                />
              ) : (
                <p className="mt-4 whitespace-pre-line text-sm leading-relaxed">{open.content}</p>
              )}
            </>
          )}
        </SheetContent>
      </Sheet>
    </>
  );
}

function DocumentPosts({ doc, sections, posts, writers, writerOf, workspaceId, onOpenPost }: {
  doc: Doc;
  sections: Section[];
  posts: Post[];
  writers: Publisher[];
  writerOf: (s: Section) => Publisher | undefined;
  workspaceId: string;
  onOpenPost: (p: Post) => void;
}) {
  const queryClient = useQueryClient();
  const canWrite = useCanWrite(workspaceId);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [splitWriter, setSplitWriter] = useState<Publisher | undefined>(() => (writers.length === 1 ? writers[0] : undefined));
  // Kept for as long as the document is open, so trying again reuses the same ids.
  const [split] = useState(() => (sections.length || !writers.length ? [] : parsePosts(doc.content, writers).posts));

  const run = async (id: string, action: () => Promise<unknown>) => {
    setBusy(id);
    setError(null);
    try {
      await action();
    } catch (e) {
      setError((e as Error).message);
    }
    // After a failure too: part of it may be saved.
    await queryClient.invalidateQueries({ queryKey: ['thoughtos'] });
    setBusy(null);
  };
  const alert = error && <p role="alert" className="mt-3 text-sm text-destructive">{error}</p>;

  if (!sections.length) {
    return (
      <>
        {canWrite && split.length > 0 && (
          <div className="mt-4 rounded-lg border border-border p-3">
            <p className="text-sm">
              {split.length === 1 ? 'This document is not a post yet.' : `This document holds ${split.length} posts that are not drafts yet.`}
            </p>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <WriterSelect label="Assign to" writers={writers} value={splitWriter?.id} onChange={setSplitWriter} disabled={!!busy} />
              <Button size="sm" disabled={!splitWriter || !!busy} onClick={() => splitWriter && run('split', () => splitDocument(doc.id, split, splitWriter, workspaceId))}>
                {busy && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
                {split.length === 1 ? 'Assign as a draft' : `Assign as ${split.length} drafts`}
              </Button>
            </div>
          </div>
        )}
        {alert}
        <p className="mt-4 whitespace-pre-line text-sm leading-relaxed">{doc.content}</p>
      </>
    );
  }

  return (
    <div className="mt-4">
      {alert}
      {sections.map((s) => {
        const post = postOfSection(s, sections, posts);
        const writer = writerOf(s);
        const editable = canWrite && (!post || isOpenDraft(post));
        return (
          <section key={s.id} aria-label={`Post ${s.section_number}`} className="border-t border-border py-4 first:border-t-0">
            <div className="mb-2 flex flex-wrap items-center gap-2">
              <h3 className="font-display text-base font-semibold">Post {s.section_number}</h3>
              <span className="rounded-full bg-muted px-2 py-0.5 text-xs">{post ? STATE[stageOf(post)] : 'No draft yet'}</span>
              <span className="ml-auto flex items-center gap-2 text-sm">
                {busy === s.id && <Loader2 aria-label="Assigning" className="h-3.5 w-3.5 animate-spin" />}
                {editable ? (
                  <WriterSelect
                    label={`Post ${s.section_number} assigned to`}
                    writers={writers}
                    value={writer?.id}
                    disabled={!!busy}
                    onChange={(w) => run(s.id, () => (post ? assignDraft(post, w) : draftFromSection(s, w, workspaceId)))}
                  />
                ) : (
                  writer?.name ?? 'Not assigned'
                )}
              </span>
            </div>
            <p dir="auto" className="whitespace-pre-line text-sm leading-relaxed">{post?.content ?? s.content}</p>
            <div className="mt-2">
              {post ? (
                <Button size="sm" variant="outline" onClick={() => onOpenPost(post)}>
                  {isOpenDraft(post) && canWrite ? 'Edit or publish' : 'Open post'}
                </Button>
              ) : (
                canWrite && writer && (
                  <Button size="sm" variant="outline" disabled={!!busy} onClick={() => run(s.id, () => draftFromSection(s, writer, workspaceId))}>
                    Make a draft for {writer.name}
                  </Button>
                )
              )}
            </div>
          </section>
        );
      })}
    </div>
  );
}
