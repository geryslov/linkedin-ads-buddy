import { useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { FileText, Loader2, Trash2 } from 'lucide-react';
import {
  AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { EmptyState, WidgetCard } from '@/components/dashboard/widgets';
import { useCanWrite, useIsAdmin, usePosts, usePublishers, useSections, type Doc, type Publisher } from '@/hooks/usePostsSpace';
import { assignDraft, deleteDocument, draftFromSection, splitDocument } from '@/integrations/thoughtos/write';
import { parsePosts } from '@/lib/aiPosts';
import { isOpenDraft, postOfSection, stageOf, type Post, type Section } from '@/lib/postsSpace';
import { WriterSelect } from './DraftEditor';
import { PersonAvatar } from './PeoplePanel';
import { selectClass } from './PostEditor';

const day = (iso: string) => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
const SORTS = {
  newest: { label: 'Newest first', compare: (a: Doc, b: Doc) => b.created_at.localeCompare(a.created_at) },
  oldest: { label: 'Oldest first', compare: (a: Doc, b: Doc) => a.created_at.localeCompare(b.created_at) },
  updated: { label: 'Recently updated', compare: (a: Doc, b: Doc) => b.updated_at.localeCompare(a.updated_at) },
};
const STATE = { drafts: 'Draft', scheduled: 'Scheduled', published: 'Published' };

/** Documents with who each post inside them is assigned to. */
export function DocumentList({ docs, workspaceId, onOpenPost }: { docs: Doc[]; workspaceId: string; onOpenPost: (p: Post) => void }) {
  const { data: writers = [] } = usePublishers(workspaceId);
  const { data: posts = [], isLoading: postsLoading } = usePosts(workspaceId);
  const sections = useSections(workspaceId, docs.map((d) => d.id));
  const [openId, setOpenId] = useState<string | null>(null);
  const [sort, setSort] = useState<keyof typeof SORTS>('newest');
  const [deleting, setDeleting] = useState<Doc | null>(null);
  const isAdmin = useIsAdmin();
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
    return [...new Set(found.filter((w): w is Publisher => !!w))];
  };
  const inside = (d: Doc) => all.filter((s) => s.document_id === d.id);

  if (!docs.length) return <EmptyState icon={FileText} title="No documents yet" description="Transcripts and AI drafts from ThoughtOS appear here." />;
  return (
    <>
      <label className="mb-3 flex items-center gap-2 text-sm">
        Sort by
        <select className={selectClass} value={sort} onChange={(e) => setSort(e.target.value as keyof typeof SORTS)}>
          {Object.entries(SORTS).map(([id, s]) => <option key={id} value={id}>{s.label}</option>)}
        </select>
      </label>
      <WidgetCard>
        {[...docs].sort(SORTS[sort].compare).map((d) => {
          const count = inside(d).length;
          const people = assigned(d);
          return (
            <div key={d.id} className="flex items-center gap-2 border-t border-border first:border-t-0">
              <button type="button" onClick={() => setOpenId(d.id)} className="group flex min-w-0 flex-1 items-center gap-3 py-3 text-left">
                <FileText className="h-4 w-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium group-hover:underline">{d.title}</span>
                  <span className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                    <span>{sort === 'updated' ? `Updated ${day(d.updated_at)}` : day(d.created_at)}</span>
                    {!loading && !sections.error && (
                      <>
                        <span className="font-medium text-foreground">
                          {count ? `${count} post${count === 1 ? '' : 's'}` : 'Not split into posts'}
                        </span>
                        {people.length === 0 && <span>Not assigned</span>}
                        {people.map((w) => (
                          <span key={w.id} className="inline-flex items-center gap-1.5">
                            <PersonAvatar small name={w.name} url={w.avatar_url} /> {w.name}
                          </span>
                        ))}
                      </>
                    )}
                  </span>
                </span>
                <span className="hidden rounded-full bg-muted px-2 py-0.5 text-xs capitalize sm:inline">{d.status.replace(/_/g, ' ')}</span>
              </button>
              {isAdmin && (
                <Button
                  size="icon"
                  variant="ghost"
                  aria-label={`Delete ${d.title}`}
                  disabled={loading || !!sections.error}
                  onClick={() => setDeleting(d)}
                  className="h-8 w-8 shrink-0 text-muted-foreground hover:text-destructive"
                >
                  <Trash2 className="h-4 w-4" />
                </Button>
              )}
            </div>
          );
        })}
      </WidgetCard>
      {deleting && (
        <DeleteDialog
          doc={deleting}
          textsLost={inside(deleting).filter((s) => !postOfSection(s, all, posts)).length}
          postsKept={posts.filter((p) => p.document_id === deleting.id).length}
          onClose={() => setDeleting(null)}
        />
      )}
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

function DeleteDialog({ doc, textsLost, postsKept, onClose }: { doc: Doc; textsLost: number; postsKept: number; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      await deleteDocument(doc.id);
      onClose();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
    await queryClient.invalidateQueries({ queryKey: ['thoughtos'] });
  };
  return (
    <AlertDialog open onOpenChange={(o) => !o && !busy && onClose()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle className="break-words">Delete "{doc.title}"?</AlertDialogTitle>
          <AlertDialogDescription>
            This deletes the document from ThoughtOS for everyone, and it cannot be undone.
            {textsLost > 0 && ` ${textsLost} post text${textsLost === 1 ? ' in it has' : 's in it have'} no draft and will be lost.`}
            {postsKept > 0 && ` The ${postsKept === 1 ? 'post' : `${postsKept} posts`} made from it will stay in Posts.`}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
          <Button variant="destructive" onClick={remove} disabled={busy}>
            {busy && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
            Delete document
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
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
                {writer && <PersonAvatar small key={writer.id} name={writer.name} url={writer.avatar_url} />}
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
