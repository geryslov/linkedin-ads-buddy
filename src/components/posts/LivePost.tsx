import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button, buttonVariants } from '@/components/ui/button';
import { useToast } from '@/hooks/use-toast';
import { usePublishers } from '@/hooks/usePostsSpace';
import { deleteLivePost, editLivePost, LINKEDIN_LIMIT } from '@/integrations/thoughtos/write';
import type { Post, PostAds } from '@/lib/postsSpace';
import { PostEditor } from './PostEditor';

/** A post that is live on LinkedIn: its text, with edit and delete. */
export function LivePost({ post, workspaceId, ads, adsKnown }: { post: Post; workspaceId: string; ads?: PostAds; adsKnown: boolean }) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const writer = usePublishers(workspaceId).data?.find((w) => w.name === post.publisher_name);
  // The version being edited, or null. A background refresh must not move it.
  const [base, setBase] = useState<Post | null>(null);
  const [text, setText] = useState('');
  const [confirming, setConfirming] = useState<'edit' | 'delete' | null>(null);
  const [busy, setBusy] = useState<'edit' | 'delete' | null>(null);
  const [rewriting, setRewriting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const over = text.trim().length - LINKEDIN_LIMIT;
  const run = async (kind: 'edit' | 'delete') => {
    setBusy(kind);
    setError(null);
    try {
      if (kind === 'delete') await deleteLivePost(post);
      else await editLivePost(base!, text.trim());
      await queryClient.invalidateQueries({ queryKey: ['thoughtos'] });
      setBase(null);
      toast({ title: kind === 'delete' ? 'Deleted from LinkedIn' : 'Updated on LinkedIn' });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const adCount = ads ? `${ads.ads} ${ads.ads === 1 ? 'ad' : 'ads'}, ${ads.active} active` : '';

  return (
    <div className="mt-4">
      {base
        ? <PostEditor value={text} onChange={setText} writer={writer} disabled={!!busy} onBusy={setRewriting} />
        : <p dir="auto" className="whitespace-pre-line text-sm leading-relaxed">{post.content}</p>}
      {error && <p role="alert" className="mt-3 text-sm text-destructive">{error}</p>}
      <div className="mt-4 flex flex-wrap items-center gap-2">
        {base ? (
          <>
            <Button onClick={() => setConfirming('edit')} disabled={!text.trim() || text.trim() === base.content.trim() || over > 0 || !!busy || rewriting}>
              {busy === 'edit' && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
              {busy === 'edit' ? 'Updating' : 'Update on LinkedIn'}
            </Button>
            <Button variant="ghost" onClick={() => { setBase(null); setError(null); }} disabled={!!busy || rewriting}>Cancel</Button>
            {over > 0 && <span className="text-xs text-muted-foreground">{over.toLocaleString('en-US')} characters over LinkedIn's limit.</span>}
          </>
        ) : writer?.linkedin_connected ? (
          <>
            <Button variant="outline" onClick={() => { setBase(post); setText(post.content); setError(null); }} disabled={!!busy}>Edit text</Button>
            <Button variant="ghost" className="text-destructive hover:text-destructive" onClick={() => setConfirming('delete')} disabled={!!busy}>
              {busy === 'delete' && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
              {busy === 'delete' ? 'Deleting' : 'Delete from LinkedIn'}
            </Button>
          </>
        ) : writer && (
          <span className="text-xs text-muted-foreground">To edit or delete this post, {writer.name} needs to connect LinkedIn in ThoughtOS.</span>
        )}
      </div>

      {confirming && (
        <AlertDialog open onOpenChange={(o) => !o && setConfirming(null)}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>{confirming === 'delete' ? `Delete this post from ${post.publisher_name}'s LinkedIn?` : `Update ${post.publisher_name}'s live post?`}</AlertDialogTitle>
              <AlertDialogDescription>
                {confirming === 'delete'
                  ? 'The post, its reactions and its comments disappear from LinkedIn for good. ThoughtOS keeps the text and the results so far.'
                  : 'The new text replaces the one on LinkedIn now, including any change made there. LinkedIn marks the post as edited.'}
              </AlertDialogDescription>
            </AlertDialogHeader>
            {(ads || !adsKnown) && (
              <p className="rounded-lg bg-peach px-3 py-2 text-sm">
                {!ads ? 'Buddy could not check whether this post runs as an ad.'
                  : confirming === 'delete' ? `This post is used in ${adCount}. Deleting it may stop them.`
                  : `This post is used in ${adCount}. Their text may change too.`}
              </p>
            )}
            <p dir="auto" className="max-h-60 overflow-y-auto whitespace-pre-line rounded-lg border border-border p-3 text-sm">{confirming === 'delete' ? post.content : text.trim()}</p>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction className={confirming === 'delete' ? buttonVariants({ variant: 'destructive' }) : undefined} onClick={() => run(confirming)}>
                {confirming === 'delete' ? 'Delete for good' : 'Update now'}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </div>
  );
}
