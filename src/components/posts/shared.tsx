import { ExternalLink, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { WidgetCard } from '@/components/dashboard/widgets';
import { cn } from '@/lib/utils';
import { useCanWrite, type usePostAds } from '@/hooks/usePostsSpace';
import { isLivePost, isOpenDraft, postDate, stageOf, type Post, type PostAds } from '@/lib/postsSpace';
import { DraftEditor } from './DraftEditor';
import { LivePost } from './LivePost';
import { PeoplePanel } from './PeoplePanel';

export interface SpaceProps {
  tab: string;
  workspaceId: string;
  accessToken: string | null;
  accountId: string;
  currency?: string;
}
export type Ads = ReturnType<typeof usePostAds>;

export const int = (n: number | null | undefined) => (n ?? 0).toLocaleString('en-US');
export const day = (iso: string) => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
export const shortDay = (iso: string) => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
export const monthDay = (iso: string) => new Date(iso).toLocaleDateString('en-US', { month: 'long', day: 'numeric' });
export const moneyIn = (currency = 'USD') => (n: number) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency, maximumFractionDigits: 0 }).format(n);
export const plural = (n: number, w: string) => `${int(n)} ${w}${n === 1 ? '' : 's'}`;

/** The one sentence a screen opens with. */
export function PageHead({ title, subtitle, action }: { title: string; subtitle?: string; action?: React.ReactNode }) {
  return (
    <div className="mb-8 flex flex-wrap items-end justify-between gap-4">
      <div className="min-w-0">
        <h2 className="max-w-[26ch] text-balance font-display text-[28px] font-semibold leading-tight tracking-[-0.03em] sm:max-w-[34ch] sm:text-[34px]">{title}</h2>
        {subtitle && <p className="mt-2 max-w-[72ch] text-[15px] text-text-2">{subtitle}</p>}
      </div>
      {action}
    </div>
  );
}

export function Card({ className, children }: { className?: string; children: React.ReactNode }) {
  return <div className={cn('rounded-2xl border border-border bg-card', className)} style={{ boxShadow: 'var(--shadow-sm)' }}>{children}</div>;
}

export const adsOf = (ads: Ads, p: Post): PostAds | undefined => (p.linkedin_post_urn ? ads.data?.get(p.linkedin_post_urn) : undefined);

/** Whether a published post runs as an ad, with the slow check's waiting and failed states. */
export function AdsChip({ post, ads }: { post: Post; ads: Ads }) {
  if (post.linkedin_deleted_at) return <span className="whitespace-nowrap text-sm text-muted-foreground">Deleted from LinkedIn</span>;
  if (ads.isLoading) return <Loader2 aria-label="Checking ads" className="h-3.5 w-3.5 animate-spin text-muted-foreground" />;
  if (ads.error || !ads.data) return <span className="text-sm text-muted-foreground">Ads unknown</span>;
  const a = adsOf(ads, post);
  return a
    ? <span className="whitespace-nowrap rounded-lg bg-peach px-2.5 py-1 text-[13px] font-medium text-primary">In {plural(a.ads, 'ad')}</span>
    : <span className="whitespace-nowrap text-sm text-muted-foreground">Not in ads</span>;
}

/** Loading and error states, once. */
export function Loaded({ q, children }: { q: { isLoading: boolean; error: unknown; refetch: () => unknown }; children: React.ReactNode }) {
  if (q.isLoading) return <Skeleton className="h-64 rounded-2xl" />;
  if (q.error) {
    return (
      <WidgetCard title="ThoughtOS did not answer">
        <p className="text-sm text-text-2">{(q.error as Error).message}</p>
        <Button size="sm" variant="outline" className="mt-3" onClick={() => q.refetch()}>Try again</Button>
      </WidgetCard>
    );
  }
  return <>{children}</>;
}

export function ReactionsSheet({ open, onClose, title = 'Reactions', startWith = 'reactions', subtitle, posts, workspaceId }: {
  open: boolean; onClose: () => void; title?: string; startWith?: 'reactions' | null; subtitle: string; posts: Post[]; workspaceId: string;
}) {
  const sum = (k: 'reactions' | 'comments_count') => posts.reduce((n, p) => n + (p[k] ?? 0), 0);
  return (
    <Sheet open={open} onOpenChange={(o) => !o && onClose()}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-lg">
        <SheetHeader className="mb-4 text-left">
          <SheetTitle>{title}</SheetTitle>
          <SheetDescription className="truncate">{subtitle}</SheetDescription>
        </SheetHeader>
        <PeoplePanel
          startWith={startWith}
          workspaceId={workspaceId}
          postIds={posts.map((p) => p.id)}
          commentsInAnalytics={sum('comments_count')}
          reactionsInAnalytics={sum('reactions')}
        />
      </SheetContent>
    </Sheet>
  );
}

export function PostSheet({ post, onClose, ...detail }: { post?: Post; onClose: () => void; ads?: Ads; money: (n: number) => string; workspaceId: string }) {
  return (
    <Sheet open={!!post} onOpenChange={(o) => !o && onClose()}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-lg">
        {post && <PostDetail post={post} {...detail} />}
      </SheetContent>
    </Sheet>
  );
}

function PostDetail({ post, ads: allAds, money, workspaceId }: { post: Post; ads?: Ads; money: (n: number) => string; workspaceId: string }) {
  const canWrite = useCanWrite(workspaceId);
  const ads = allAds && adsOf(allAds, post);
  const rows: [string, string][] = [
    ['Impressions, including ads', int(post.impressions)],
    ['People reached', int(post.unique_impressions)],
    ['Reactions', int(post.reactions)],
    ['Comments', int(post.comments_count)],
    ['Reposts', int(post.reshares)],
    ...(ads ? ([['Ads using this post', `${ads.ads}, ${ads.active} active`]] as [string, string][]) : []),
    ...(ads && ads.spend !== null ? ([['Paid impressions', int(ads.impressions)], ['Ad spend', money(ads.spend)]] as [string, string][]) : []),
  ];
  return (
    <>
      <SheetHeader className="text-left">
        <SheetTitle>{post.publisher_name}</SheetTitle>
        <SheetDescription>{day(postDate(post))}</SheetDescription>
      </SheetHeader>
      {canWrite && isOpenDraft(post)
        ? <DraftEditor key={post.id} post={post} workspaceId={workspaceId} />
        : canWrite && isLivePost(post)
        ? <LivePost key={post.id} post={post} workspaceId={workspaceId} ads={ads} adsKnown={!!allAds?.data} />
        : <p dir="auto" className="mt-4 whitespace-pre-line text-sm leading-relaxed">{post.content}</p>}
      {post.media_url && <img src={post.media_url} alt="" className="mt-3 max-h-64 rounded-lg border border-border" />}
      {post.linkedin_deleted_at && <p className="mt-3 text-sm text-text-2">Deleted from LinkedIn on {day(post.linkedin_deleted_at)}. The results are from before that.</p>}
      {post.linkedin_post_url && !post.linkedin_deleted_at && (
        <a href={post.linkedin_post_url} target="_blank" rel="noopener noreferrer" className="mt-3 inline-flex items-center gap-1 text-sm font-medium text-primary hover:underline">
          Open on LinkedIn <ExternalLink className="h-3.5 w-3.5" />
        </a>
      )}
      {post.schedule_status === 'failed' && <p className="mt-3 text-sm text-destructive">Publishing failed. {post.schedule_error}</p>}
      {stageOf(post) === 'published' && (
        <>
          <h3 className="mb-2 mt-6 font-display text-base font-semibold">Results</h3>
          <dl>
            {rows.map(([k, v]) => (
              <div key={k} className="flex justify-between border-t border-border py-1.5 text-sm">
                <dt className="text-text-2">{k}</dt>
                <dd className="font-medium tabular-nums">{v}</dd>
              </div>
            ))}
          </dl>
          {post.analytics_fetched_at && <p className="mt-1 text-xs text-muted-foreground">Updated {day(post.analytics_fetched_at)}</p>}
          <h3 className="mb-1 mt-6 font-display text-base font-semibold">People who engaged</h3>
          <PeoplePanel workspaceId={workspaceId} postIds={[post.id]} commentsInAnalytics={post.comments_count ?? 0} />
        </>
      )}
    </>
  );
}

export function TextSheet({ item, onClose }: { item: { title: string; subtitle: string; text: string } | null; onClose: () => void }) {
  return (
    <Sheet open={!!item} onOpenChange={(o) => !o && onClose()}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-xl">
        <SheetHeader className="text-left">
          <SheetTitle>{item?.title}</SheetTitle>
          <SheetDescription>{item?.subtitle}</SheetDescription>
        </SheetHeader>
        <p className="mt-4 whitespace-pre-line text-sm leading-relaxed">{item?.text}</p>
      </SheetContent>
    </Sheet>
  );
}
