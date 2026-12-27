import { useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { FileText, Loader2 } from 'lucide-react';
import {
  AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { EmptyState } from '@/components/dashboard/widgets';
import { cn } from '@/lib/utils';
import { useCanWrite, useIsAdmin, usePosts, usePublishers, useSections, type Doc, type Publisher } from '@/hooks/usePostsSpace';
import { assignDraft, deleteDocument, draftFromSection, splitDocument } from '@/integrations/thoughtos/write';
import { parsePosts } from '@/lib/aiPosts';
import { isOpenDraft, postOfSection, stageOf, titleOf, type Post, type Section } from '@/lib/postsSpace';
import { WriterSelect } from './DraftEditor';
import { PersonAvatar } from './PeoplePanel';
import { selectClass } from './PostEditor';
import { day, PageHead } from './shared';

const SORTS = {
  newest: { label: 'Newest first', compare: (a: Doc, b: Doc) => b.created_at.localeCompare(a.created_at) },
  oldest: { label: 'Oldest first', compare: (a: Doc, b: Doc) => a.created_at.localeCompare(b.created_at) },
  updated: { label: 'Recently updated', compare: (a: Doc, b: Doc) => b.updated_at.localeCompare(a.updated_at) },
};
const STATE = { drafts: 'Draft', scheduled: 'Scheduled', published: 'Published' };

const PAGE = {
  published: 'border-transparent bg-compare/50',
  drafts: 'border-input bg-card',
  none: 'border-dashed border-muted-foreground/60 bg-transparent',
};

/** One post of a document, as a page. */
function PageTile({ text, look, label, writer, onClick }: { text: string; look: keyof typeof PAGE; label: string; writer?: Publisher; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={`${label}: ${text}`}
      className={cn('flex h-[148px] w-[118px] shrink-0 flex-col justify-between rounded-lg border p-3 text-left outline-none transition-shadow hover:shadow-md focus-visible:ring-2 focus-visible:ring-ring', PAGE[look])}
    >
      <span dir="auto" className="line-clamp-5 break-words text-[13px] font-medium leading-[1.35]">{text}</span>
      {writer ? <PersonAvatar small key={writer.id} name={writer.name} url={writer.avatar_url} /> : <span aria-hidden className="h-5 w-5 rounded-full border border-dashed border-muted-foreground/60" />}
    </button>
  );
}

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

  if (!docs.length) {
    return (
      <>
        <PageHead title="Where posts come from" />
        <EmptyState icon={FileText} title="No documents yet" description="Transcripts and AI drafts from ThoughtOS appear here." />
      </>
    );
  }
  const ready = !loading && !sections.error;
  const states = all.map((s) => postOfSection(s, all, posts)).map((p) => p && stageOf(p));
  const out = states.filter((s) => s === 'published').length;
  const noDraft = states.filter((s) => !s).length;
  return (
    <>
      <PageHead
        title={ready && all.length ? `${out} of ${all.length} texts in your documents are out` : `${docs.length} document${docs.length === 1 ? '' : 's'}`}
        subtitle={ready && noDraft ? `${noDraft} ${noDraft === 1 ? 'has' : 'have'} no draft yet. Open one to assign it to a writer.` : 'Each document, split into the posts it became.'}
      />
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2 pb-5 text-[13px] text-muted-foreground">
        {([['Published', PAGE.published], ['Draft or scheduled', PAGE.drafts], ['No draft yet', PAGE.none]] as const).map(([label, cls]) => (
          <span key={label} className="flex items-center gap-2"><span aria-hidden className={cn('h-4 w-3 rounded-[3px] border', cls)} />{label}</span>
        ))}
        <label className="ml-auto flex items-center gap-2 text-sm text-foreground">
          Sort by
          <select className={selectClass} value={sort} onChange={(e) => setSort(e.target.value as keyof typeof SORTS)}>
            {Object.entries(SORTS).map(([id, s]) => <option key={id} value={id}>{s.label}</option>)}
          </select>
        </label>
      </div>
      {[...docs].sort(SORTS[sort].compare).map((d) => {
        const mine = inside(d);
        const people = assigned(d);
        return (
          <article key={d.id} className="flex flex-wrap gap-x-10 gap-y-4 border-t border-border py-6">
            <div className="flex min-w-0 flex-[1_1_230px] flex-col">
              <h3 dir="auto" className="line-clamp-3 break-words font-display text-lg font-semibold leading-snug">{d.title}</h3>
              <p className="mt-1 text-[13px] text-muted-foreground">
                {sort === 'updated' ? `Updated ${day(d.updated_at)}` : `Added ${day(d.created_at)}`}, <span className="lowercase">{d.status.replace(/_/g, ' ')}</span>
              </p>
              {ready && (
                <p className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
                  <span>{mine.length ? `${mine.length} post${mine.length === 1 ? '' : 's'}` : 'Not split into posts'}</span>
                  {people.length === 0 && <span className="text-muted-foreground">Not assigned</span>}
                  {people.map((w) => (
                    <span key={w.id} className="inline-flex items-center gap-1.5 text-text-2">
                      <PersonAvatar small name={w.name} url={w.avatar_url} /> {w.name}
                    </span>
                  ))}
                </p>
              )}
              <div className="mt-auto flex gap-1 pt-4">
                <Button size="sm" variant="outline" aria-label={`Open ${d.title}`} onClick={() => setOpenId(d.id)}>Open</Button>
                {isAdmin && (
                  <Button size="sm" variant="ghost" aria-label={`Delete ${d.title}`} disabled={!ready} onClick={() => setDeleting(d)} className="text-muted-foreground hover:text-destructive">
                    Delete
                  </Button>
                )}
              </div>
            </div>
            <div className="min-w-0 flex-[3_1_520px] overflow-x-auto p-0.5">
              <div className="flex gap-2.5">
                {!ready ? (
                  loading && <Skeleton className="h-[148px] w-[118px] rounded-lg" />
                ) : mine.length ? (
                  mine.map((s) => {
                    const post = postOfSection(s, all, posts);
                    const writer = writerOf(s);
                    const stage = post && stageOf(post);
                    return (
                      <PageTile
                        key={s.id}
                        text={titleOf(post?.content ?? s.content)}
                        look={!stage ? 'none' : stage === 'published' ? 'published' : 'drafts'}
                        label={`Post ${s.section_number}, ${stage ? STATE[stage] : 'No draft yet'}`}
                        writer={writer}
                        onClick={() => (post ? onOpenPost(post) : setOpenId(d.id))}
                      />
                    );
                  })
                ) : (
                  <PageTile text={titleOf(d.content)} look="none" label="Not split into posts" onClick={() => setOpenId(d.id)} />
                )}
              </div>
            </div>
          </article>
        );
      })}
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
