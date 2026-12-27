import { useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ExternalLink, FileText, HeartHandshake, Linkedin, Loader2, PenLine } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { EmptyState, WidgetCard } from '@/components/dashboard/widgets';
import { cn } from '@/lib/utils';
import { signInToThoughtOS } from '@/integrations/thoughtos/signIn';
import { thoughtos } from '@/integrations/thoughtos/client';
import {
  useCanWrite, useDocuments, useMembers, usePostAds, usePosts, usePublishers, useTargetPosts, useTargets, useThoughtOSSession,
  type Publisher,
} from '@/hooks/usePostsSpace';
import { isOpenDraft, postDate, stageOf, type Post, type PostAds, type Stage } from '@/lib/postsSpace';
import { PeoplePanel, PersonAvatar } from './PeoplePanel';
import { DocumentList } from './DocumentsTab';
import { DraftEditor } from './DraftEditor';
import { WriteWithAI } from './WriteWithAI';

interface Props {
  tab: string;
  workspaceId: string;
  accessToken: string | null;
  accountId: string;
  currency?: string;
}
type Ads = ReturnType<typeof usePostAds>;

const int = (n: number | null | undefined) => (n ?? 0).toLocaleString('en-US');
const day = (iso: string) => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
const moneyIn = (currency = 'USD') => (n: number) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency, maximumFractionDigits: 0 }).format(n);
const plural = (n: number, w: string) => `${int(n)} ${w}${n === 1 ? '' : 's'}`;

/** ThoughtOS inside Buddy. Reads, writes, assigns and publishes; promoting a post to an ad comes later. */
export function PostsSpace(props: Props) {
  const session = useThoughtOSSession();
  const queryClient = useQueryClient();
  const signOut = async () => {
    await thoughtos.auth.signOut({ scope: 'local' }); // this browser only, not ThoughtOS itself
    queryClient.removeQueries({ queryKey: ['thoughtos'] });
  };
  if (session === undefined) return <Skeleton className="h-64 rounded-2xl" />;
  if (!session) return <Connect />;
  return (
    <>
      <Screen {...props} />
      <p className="mt-6 text-xs text-muted-foreground">
        Connected to ThoughtOS as {session.user.email}.{' '}
        <button type="button" className="underline underline-offset-2 hover:text-foreground" onClick={signOut}>
          Sign out of ThoughtOS
        </button>
      </p>
    </>
  );
}

function Screen(props: Props) {
  switch (props.tab) {
    case 'posts_results': return <Results {...props} />;
    case 'posts_documents': return <Documents {...props} />;
    case 'posts_engage': return <Engage {...props} />;
    case 'posts_team': return <Team {...props} />;
    default: return <Posts {...props} />;
  }
}

function Connect() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const connect = async () => {
    setBusy(true);
    setError(null);
    try {
      await signInToThoughtOS();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <WidgetCard title="Connect posts" className="max-w-lg">
      <p className="text-sm text-text-2">
        Posts, voices and writers live in ThoughtOS, so this space needs one more LinkedIn sign-in. Use the LinkedIn user you use there.
      </p>
      <Button className="mt-4" onClick={connect} disabled={busy}>
        {busy ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Linkedin className="mr-2 h-4 w-4" />}
        Continue with LinkedIn
      </Button>
      {busy && (
        <p className="mt-3 text-xs text-muted-foreground">
          Finish in the window that opened. If it ends on the ThoughtOS app, ThoughtOS does not accept this address yet: close it.
        </p>
      )}
      {error && <p role="alert" className="mt-3 text-sm text-destructive">{error}</p>}
    </WidgetCard>
  );
}

/** Loading and error states, once. */
function Loaded({ q, children }: { q: { isLoading: boolean; error: unknown; refetch: () => unknown }; children: React.ReactNode }) {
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

const STAGES: { id: Stage; label: string }[] = [
  { id: 'drafts', label: 'Drafts' },
  { id: 'scheduled', label: 'Scheduled' },
  { id: 'published', label: 'Published' },
];

function Posts({ workspaceId, accessToken, accountId, currency }: Props) {
  const posts = usePosts(workspaceId);
  const ads = usePostAds(accessToken, accountId);
  const [stage, setStage] = useState<Stage>('published');
  const canWrite = useCanWrite(workspaceId);
  const all = posts.data ?? [];
  const shown = all.filter((p) => stageOf(p) === stage).sort((a, b) => postDate(b).localeCompare(postDate(a)));
  return (
    <Loaded q={posts}>
      {canWrite && <WriteWithAI workspaceId={workspaceId} onSaved={() => setStage('drafts')} />}
      <div className="mb-4 flex flex-wrap gap-1.5">
        {STAGES.map((s) => (
          <button
            key={s.id}
            type="button"
            aria-pressed={stage === s.id}
            onClick={() => setStage(s.id)}
            className={cn(
              'rounded-full border px-3 py-1 text-[13px]',
              stage === s.id ? 'border-primary/30 bg-primary/10 font-medium text-primary' : 'border-border bg-card text-text-2 hover:text-foreground',
            )}
          >
            {s.label} {all.filter((p) => stageOf(p) === s.id).length}
          </button>
        ))}
      </div>
      {shown.length ? (
        <PostTable posts={shown} ads={ads} workspaceId={workspaceId} currency={currency} />
      ) : (
        <EmptyState icon={PenLine} title={`No ${stage === 'drafts' ? 'drafts' : `${stage} posts`}`} description="Posts you write here or in ThoughtOS appear in this list." />
      )}
    </Loaded>
  );
}

function PostTable({ posts, ads, workspaceId, currency }: { posts: Post[]; ads: Ads; workspaceId: string; currency?: string }) {
  const [openId, setOpenId] = useState<string | null>(null);
  const publishers = usePublishers(workspaceId);
  const open = posts.find((p) => p.id === openId);
  const money = moneyIn(currency);
  const adsOf = (p: Post): PostAds | undefined => (p.linkedin_post_urn ? ads.data?.get(p.linkedin_post_urn) : undefined);
  const [reactionsOf, setReactionsOf] = useState<Post | null>(null);
  const avatar = (p: Post) => publishers.data?.find((x) => x.name === p.publisher_name)?.avatar_url;

  const adCell = (p: Post) => {
    if (stageOf(p) !== 'published') return p.schedule_status === 'failed' ? <span className="text-destructive">Schedule failed</span> : null;
    if (ads.isLoading) return <Loader2 aria-label="Checking ads" className="h-3.5 w-3.5 animate-spin text-muted-foreground" />;
    if (ads.error || !ads.data) return <span className="text-muted-foreground">Unknown</span>;
    const a = adsOf(p);
    return a
      ? <span className="rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary">In {plural(a.ads, 'ad')}</span>
      : <span className="text-muted-foreground">Not in ads</span>;
  };

  return (
    <>
      <WidgetCard noPadding>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[680px] text-sm">
            <thead>
              <tr className="text-left text-xs text-muted-foreground">
                <th className="px-5 py-2.5 font-medium">Post</th>
                <th className="px-3 py-2.5 text-right font-medium">Impressions</th>
                <th className="px-3 py-2.5 text-right font-medium">Reactions</th>
                <th className="px-3 py-2.5 text-right font-medium" title="From this account's top ads in the last 12 months, so it can be higher">Ad spend</th>
                <th className="px-5 py-2.5 font-medium">Ads</th>
              </tr>
            </thead>
            <tbody>
              {posts.map((p) => {
                const spend = adsOf(p)?.spend;
                return (
                  <tr key={p.id} className="border-t border-border hover:bg-muted/30">
                    <td className="max-w-0 px-5 py-3" style={{ width: '55%' }}>
                      <div className="flex items-center gap-3">
                        <PersonAvatar name={p.publisher_name} url={avatar(p)} />
                        <div className="min-w-0">
                          <button type="button" onClick={() => setOpenId(p.id)} className="block w-full truncate text-left font-medium hover:underline">
                            {p.content.split('\n')[0] || 'Untitled post'}
                          </button>
                          <span className="text-xs text-muted-foreground">
                            {p.publisher_name}, {stageOf(p) === 'scheduled' ? `goes out ${new Date(postDate(p)).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}` : day(postDate(p))}
                          </span>
                        </div>
                      </div>
                    </td>
                    <td className="px-3 py-3 text-right tabular-nums">{p.impressions ? int(p.impressions) : '–'}</td>
                    <td className="px-3 py-3 text-right tabular-nums">
                      {p.reactions ? (
                        <button
                          type="button"
                          aria-label={`See who reacted, ${plural(p.reactions, 'reaction')}`}
                          onClick={() => setReactionsOf(p)}
                          className="font-medium text-primary underline-offset-2 hover:underline"
                        >
                          {int(p.reactions)}
                        </button>
                      ) : '–'}
                    </td>
                    <td className="px-3 py-3 text-right tabular-nums">{spend ? `${money(spend)}+` : '–'}</td>
                    <td className="whitespace-nowrap px-5 py-3">{adCell(p)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </WidgetCard>
      {ads.error && (
        <p className="mt-2 text-xs text-muted-foreground">
          Could not check which posts run as ads.{' '}
          <button type="button" className="underline underline-offset-2" onClick={() => ads.refetch()}>Try again</button>
        </p>
      )}
      <ReactionsSheet
        open={!!reactionsOf}
        onClose={() => setReactionsOf(null)}
        subtitle={reactionsOf?.content.split('\n')[0] ?? ''}
        posts={reactionsOf ? [reactionsOf] : []}
        workspaceId={workspaceId}
      />
      <PostSheet post={open} onClose={() => setOpenId(null)} ads={open && adsOf(open)} money={money} workspaceId={workspaceId} />
    </>
  );
}

function ReactionsSheet({ open, onClose, subtitle, posts, workspaceId }: { open: boolean; onClose: () => void; subtitle: string; posts: Post[]; workspaceId: string }) {
  const sum = (k: 'reactions' | 'comments_count') => posts.reduce((n, p) => n + (p[k] ?? 0), 0);
  return (
    <Sheet open={open} onOpenChange={(o) => !o && onClose()}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-lg">
        <SheetHeader className="mb-4 text-left">
          <SheetTitle>Reactions</SheetTitle>
          <SheetDescription className="truncate">{subtitle}</SheetDescription>
        </SheetHeader>
        <PeoplePanel
          startWith="reactions"
          workspaceId={workspaceId}
          postIds={posts.map((p) => p.id)}
          commentsInAnalytics={sum('comments_count')}
          reactionsInAnalytics={sum('reactions')}
        />
      </SheetContent>
    </Sheet>
  );
}

function PostSheet({ post, onClose, ...detail }: { post?: Post; onClose: () => void; ads?: PostAds; money: (n: number) => string; workspaceId: string }) {
  return (
    <Sheet open={!!post} onOpenChange={(o) => !o && onClose()}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-lg">
        {post && <PostDetail post={post} {...detail} />}
      </SheetContent>
    </Sheet>
  );
}

function PostDetail({ post, ads, money, workspaceId }: { post: Post; ads?: PostAds; money: (n: number) => string; workspaceId: string }) {
  const canWrite = useCanWrite(workspaceId);
  const rows: [string, string][] = [
    ['Impressions, including ads', int(post.impressions)],
    ['People reached', int(post.unique_impressions)],
    ['Reactions', int(post.reactions)],
    ['Comments', int(post.comments_count)],
    ['Reposts', int(post.reshares)],
    ...(ads ? ([['Ads using this post', `${ads.ads}, ${ads.active} active`]] as [string, string][]) : []),
    ...(ads?.spend ? ([['Ad spend, at least', money(ads.spend)]] as [string, string][]) : []),
  ];
  return (
    <>
      <SheetHeader className="text-left">
        <SheetTitle>{post.publisher_name}</SheetTitle>
        <SheetDescription>{day(postDate(post))}</SheetDescription>
      </SheetHeader>
      {canWrite && isOpenDraft(post)
        ? <DraftEditor key={post.id} post={post} workspaceId={workspaceId} />
        : <p className="mt-4 whitespace-pre-line text-sm leading-relaxed">{post.content}</p>}
      {post.media_url && <img src={post.media_url} alt="" className="mt-3 max-h-64 rounded-lg border border-border" />}
      {post.linkedin_post_url && (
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

function Results({ workspaceId, accessToken, accountId, currency }: Props) {
  const posts = usePosts(workspaceId);
  const ads = usePostAds(accessToken, accountId);
  const publishers = usePublishers(workspaceId);
  const [reactionsOpen, setReactionsOpen] = useState(false);
  const published = useMemo(() => (posts.data ?? []).filter((p) => stageOf(p) === 'published'), [posts.data]);
  const sum = (k: 'impressions' | 'reactions' | 'comments_count') => published.reduce((n, p) => n + (p[k] ?? 0), 0);
  const writers = [...new Set(published.map((p) => p.publisher_name))]
    .map((name) => {
      const mine = published.filter((p) => p.publisher_name === name);
      return { name, posts: mine.length, impressions: mine.reduce((n, p) => n + (p.impressions ?? 0), 0) };
    })
    .sort((a, b) => b.impressions - a.impressions);
  const best = [...published].sort((a, b) => (b.impressions ?? 0) - (a.impressions ?? 0)).slice(0, 5);
  const kpis: [string, number][] = [
    ['Impressions, including ads', sum('impressions')],
    ['Posts published', published.length],
    ['Reactions', sum('reactions')],
    ['Comments', sum('comments_count')],
  ];
  return (
    <Loaded q={posts}>
      {published.length === 0 ? (
        <EmptyState icon={PenLine} title="No published posts yet" description="Results appear after the first post goes out." />
      ) : (
        <div className="space-y-6">
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            {kpis.map(([label, value], i) => {
              const opens = label === 'Reactions' && value > 0;
              const Tile = opens ? 'button' : 'div';
              return (
                <Tile
                  key={label}
                  {...(opens && { type: 'button' as const, onClick: () => setReactionsOpen(true) })}
                  className={cn('rounded-xl px-4 py-3 text-left', i === 0 ? 'ink-tile' : 'border border-border bg-card', opens && 'transition-colors hover:border-primary/40')}
                >
                  <p className={cn('text-[11px] font-medium', i === 0 ? 'text-white/70' : 'text-muted-foreground')}>{label}</p>
                  <p className={cn('font-display text-xl font-semibold tabular-nums', i === 0 && 'text-lime')}>
                    {int(value)}
                    {opens && <span className="ml-2 font-sans text-xs font-medium text-primary">See who</span>}
                  </p>
                </Tile>
              );
            })}
          </div>
          <div className="grid items-start gap-6 lg:grid-cols-2">
            <WidgetCard title="By writer">
              {writers.map((w) => (
                <div key={w.name} className="flex items-center gap-3 border-t border-border py-2.5 text-sm first:border-t-0">
                  <PersonAvatar name={w.name} url={publishers.data?.find((p) => p.name === w.name)?.avatar_url} />
                  <span className="min-w-0 flex-1 truncate font-medium">{w.name}</span>
                  <span className="tabular-nums text-text-2">{plural(w.posts, 'post')}, {int(w.impressions)} impressions</span>
                </div>
              ))}
            </WidgetCard>
            <WidgetCard title="People who engaged" subtitle="Across all published posts">
              <div className="max-h-96 overflow-y-auto px-2">
                <PeoplePanel workspaceId={workspaceId} postIds={published.map((p) => p.id)} commentsInAnalytics={sum('comments_count')} />
              </div>
            </WidgetCard>
          </div>
          <section>
            <h3 className="mb-3 font-display text-[17px] font-semibold">Most seen posts</h3>
            <PostTable posts={best} ads={ads} workspaceId={workspaceId} currency={currency} />
          </section>
          <ReactionsSheet open={reactionsOpen} onClose={() => setReactionsOpen(false)} subtitle="Across all published posts" posts={published} workspaceId={workspaceId} />
        </div>
      )}
    </Loaded>
  );
}

function TextSheet({ item, onClose }: { item: { title: string; subtitle: string; text: string } | null; onClose: () => void }) {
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

function Documents({ workspaceId, currency }: Props) {
  const docs = useDocuments(workspaceId);
  const posts = usePosts(workspaceId);
  const [postId, setPostId] = useState<string | null>(null);
  return (
    <Loaded q={docs}>
      <DocumentList docs={docs.data ?? []} workspaceId={workspaceId} onOpenPost={(p) => setPostId(p.id)} />
      <PostSheet post={posts.data?.find((p) => p.id === postId)} onClose={() => setPostId(null)} money={moneyIn(currency)} workspaceId={workspaceId} />
    </Loaded>
  );
}

function Engage({ workspaceId }: Props) {
  const targets = useTargets(workspaceId);
  const feed = useTargetPosts(workspaceId);
  return (
    <Loaded q={targets}>
      {targets.data?.length ? (
        <div className="grid items-start gap-6 lg:grid-cols-[1fr_320px]">
          <WidgetCard title="Their latest posts">
            {feed.error && <p className="text-sm text-destructive">Could not load their posts.</p>}
            {feed.data?.length === 0 && <p className="text-sm text-text-2">No posts found yet.</p>}
            {feed.data?.slice(0, 50).map((p) => (
              <div key={p.id} className="border-t border-border py-3 first:border-t-0">
                <p className="text-sm font-medium">{targets.data.find((t) => t.id === p.target_id)?.name}</p>
                <p className="line-clamp-3 whitespace-pre-line text-sm text-text-2">{p.content}</p>
                <p className="mt-1 text-xs text-muted-foreground">
                  {[p.published_at && day(p.published_at), p.is_liked && 'Liked', p.is_commented && 'Commented'].filter(Boolean).join(', ')}{' '}
                  <a href={p.linkedin_post_url} target="_blank" rel="noopener noreferrer" className="text-primary hover:underline">Open on LinkedIn</a>
                </p>
              </div>
            ))}
          </WidgetCard>
          <WidgetCard title="People you follow">
            {targets.data.map((t) => (
              <a key={t.id} href={t.linkedin_url} target="_blank" rel="noopener noreferrer" className="flex items-center gap-3 border-t border-border py-2.5 first:border-t-0">
                <PersonAvatar name={t.name} url={t.avatar_url} />
                <span className="min-w-0">
                  <span className="block truncate text-sm font-medium">{t.name}</span>
                  <span className="block truncate text-xs text-muted-foreground">{t.headline}</span>
                </span>
              </a>
            ))}
          </WidgetCard>
        </div>
      ) : (
        <EmptyState icon={HeartHandshake} title="No one is followed yet" description="Add people in ThoughtOS. Their new posts then appear here." />
      )}
    </Loaded>
  );
}

function Team({ workspaceId }: Props) {
  const publishers = usePublishers(workspaceId);
  const members = useMembers(workspaceId);
  const [voice, setVoice] = useState<Publisher | null>(null);
  return (
    <div className="grid items-start gap-6 lg:grid-cols-2">
      <Loaded q={publishers}>
        <WidgetCard title="Writers">
          {publishers.data?.length === 0 && <p className="text-sm text-text-2">No writers yet.</p>}
          {publishers.data?.map((p) => (
            <div key={p.id} className="flex items-center gap-3 border-t border-border py-3 first:border-t-0">
              <PersonAvatar name={p.name} url={p.avatar_url} />
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium">{p.name}</p>
                <p className="text-xs text-muted-foreground">
                  {p.linkedin_connected ? 'LinkedIn connected' : 'LinkedIn not connected'}. {p.voice_profile ? 'Voice ready.' : 'No voice yet.'}
                </p>
              </div>
              {p.voice_profile && <Button size="sm" variant="outline" onClick={() => setVoice(p)}>View voice</Button>}
            </div>
          ))}
        </WidgetCard>
      </Loaded>
      <Loaded q={members}>
        <WidgetCard title="Who has access" subtitle="Roles come from ThoughtOS">
          {members.data?.map((m) => (
            <div key={m.id} className="flex justify-between gap-3 border-t border-border py-3 text-sm first:border-t-0">
              <span className="min-w-0 truncate">{m.email ?? 'No email saved'}</span>
              <span className="capitalize text-text-2">{m.role}</span>
            </div>
          ))}
        </WidgetCard>
      </Loaded>
      <TextSheet item={voice && { title: voice.name, subtitle: 'Voice profile', text: voice.voice_profile ?? '' }} onClose={() => setVoice(null)} />
    </div>
  );
}
