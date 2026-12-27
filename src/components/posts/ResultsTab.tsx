import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ExternalLink, PenLine } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/dashboard/widgets';
import { cn } from '@/lib/utils';
import { usePostAds, usePosts, usePublishers } from '@/hooks/usePostsSpace';
import { postDate, standout, stageOf, titleOf, usualImpressions, type Post } from '@/lib/postsSpace';
import { PeoplePanel, PersonAvatar } from './PeoplePanel';
import { AdsChip, adsOf, Card, day, int, Loaded, moneyIn, monthDay, PageHead, plural, PostSheet, ReactionsSheet, shortDay, type SpaceProps } from './shared';


/** Every post as a bar in date order, the picked one in full below it. */
export function Results({ workspaceId, accessToken, accountId, currency }: SpaceProps) {
  const posts = usePosts(workspaceId);
  const ads = usePostAds(accessToken, accountId);
  const publishers = usePublishers(workspaceId);
  const [writer, setWriter] = useState<string | null>(null);
  const [pickedId, setPickedId] = useState<string | null>(null);
  const [detail, setDetail] = useState(false);
  const [everyone, setEveryone] = useState(false);

  const inOrder = useMemo(() => [...(posts.data ?? [])].sort((a, b) => postDate(a).localeCompare(postDate(b))), [posts.data]);
  const published = useMemo(() => inOrder.filter((p) => stageOf(p) === 'published'), [inOrder]);
  const scheduled = inOrder.filter((p) => stageOf(p) === 'scheduled');
  const usual = usualImpressions(published);
  const best = standout(published);
  const picked = published.find((p) => p.id === pickedId) ?? best.post;
  const avatar = (name: string) => publishers.data?.find((w) => w.name === name)?.avatar_url;
  const sum = (k: 'impressions' | 'reactions' | 'comments_count') => published.reduce((n, p) => n + (p[k] ?? 0), 0);

  const pickWriter = (name: string | null) => {
    setWriter(name);
    setPickedId(standout(name ? published.filter((p) => p.publisher_name === name) : published).post?.id ?? null);
  };

  const headline = best.post && best.times
    ? `${best.post.publisher_name}’s ${monthDay(postDate(best.post))} post got ${best.times >= 3 ? Math.round(best.times) : best.times.toFixed(1)} times the usual impressions`
    : `${plural(published.length, 'post')} published so far`;
  const totals = sum('impressions')
    ? `${plural(sum('impressions'), 'impression')} including ads, ${plural(sum('reactions'), 'reaction')} and ${plural(sum('comments_count'), 'comment')}`
    : 'LinkedIn has no numbers yet';

  return (
    <Loaded q={posts}>
      {!picked ? (
        <>
          <PageHead title="Nothing published yet" />
          <EmptyState icon={PenLine} title="No published posts yet" description="Results appear after the first post goes out." />
        </>
      ) : (
        <>
          <PageHead
            title={headline}
            subtitle={`${plural(published.length, 'post')} since ${day(postDate(published[0]))}. ${totals}.${scheduled.length ? ` ${scheduled.length} more scheduled.` : ''}`}
            action={<Button variant="outline" onClick={() => setEveryone(true)}>Everyone who engaged</Button>}
          />
          <Card className="px-5 pb-4 pt-5 sm:px-7">
            <div className="mb-5 flex flex-wrap items-center gap-1">
              {[null, ...new Set(published.map((p) => p.publisher_name))].map((name) => (
                <button
                  key={name ?? ''}
                  type="button"
                  aria-pressed={writer === name}
                  onClick={() => pickWriter(name)}
                  className={cn('flex min-h-9 items-center gap-2 rounded-lg px-3 text-sm', writer === name ? 'bg-muted font-medium' : 'text-text-2 hover:text-foreground')}
                >
                  {name && <PersonAvatar small key={avatar(name)} name={name} url={avatar(name)} />}
                  {name ?? 'Everyone'}
                </button>
              ))}
              <span className="ml-auto text-[13px] text-muted-foreground">
                Impressions per post, including ads{usual ? `. Dashed line: the usual post, ${int(usual)}` : ''}
              </span>
            </div>
            <Timeline
              published={published}
              scheduled={scheduled}
              usual={usual}
              writer={writer}
              pickedId={picked.id}
              onPick={setPickedId}
              avatar={avatar}
            />
          </Card>

          <section aria-label="The post you picked" className="mt-10 grid items-start gap-10 lg:grid-cols-2 lg:gap-12">
            <article className="min-w-0">
              <div className="flex items-center gap-3">
                <PersonAvatar key={picked.publisher_name} name={picked.publisher_name} url={avatar(picked.publisher_name)} />
                <div className="min-w-0 flex-1">
                  <p className="truncate font-medium">{picked.publisher_name}</p>
                  <p className="text-[13px] text-muted-foreground">{day(postDate(picked))}</p>
                </div>
                <AdsChip post={picked} ads={ads} />
              </div>
              <h3 dir="auto" className="mt-5 text-balance break-words font-display text-[26px] font-semibold leading-tight tracking-[-0.02em]">{titleOf(picked.content)}</h3>
              <p dir="auto" className="mt-3 line-clamp-[7] whitespace-pre-line break-words text-[15px] leading-relaxed text-text-2">
                {picked.content.split('\n').slice(picked.content.split('\n').findIndex((l) => l.trim()) + 1).join('\n').trim()}
              </p>
              <Facts post={picked} spend={adsOf(ads, picked)?.spend} money={moneyIn(currency)} />
              <div className="mt-5 flex flex-wrap gap-2">
                <Button variant="outline" onClick={() => setDetail(true)}>Full post and results</Button>
                {picked.linkedin_post_url && !picked.linkedin_deleted_at && (
                  <Button variant="ghost" asChild>
                    <a href={picked.linkedin_post_url} target="_blank" rel="noopener noreferrer">Open on LinkedIn <ExternalLink /></a>
                  </Button>
                )}
              </div>
            </article>
            <div className="min-w-0">
              <h3 className="mb-2 font-display text-lg font-semibold">Who engaged</h3>
              <div className="max-h-[520px] overflow-y-auto pl-2 pr-3">
                <PeoplePanel
                  key={picked.id}
                  workspaceId={workspaceId}
                  postIds={[picked.id]}
                  commentsInAnalytics={picked.comments_count ?? 0}
                  reactionsInAnalytics={picked.reactions ?? 0}
                />
              </div>
            </div>
          </section>
          <PostSheet post={detail ? picked : undefined} onClose={() => setDetail(false)} ads={ads} money={moneyIn(currency)} workspaceId={workspaceId} />
          <ReactionsSheet open={everyone} onClose={() => setEveryone(false)} title="Everyone who engaged" startWith={null} subtitle="Across all published posts" posts={published} workspaceId={workspaceId} />
        </>
      )}
    </Loaded>
  );
}

function Facts({ post, spend, money }: { post: Post; spend?: number | null; money: (n: number) => string }) {
  if (!post.impressions) return <p className="mt-4 text-sm text-muted-foreground">LinkedIn has no numbers for this post yet.</p>;
  return (
    <p className="mt-4 text-sm tabular-nums text-text-2">
      <span className="font-medium text-foreground">{plural(post.impressions, 'impression')}</span> including ads, {plural(post.reactions ?? 0, 'reaction')}, {plural(post.comments_count ?? 0, 'comment')}
      {spend ? `, at least ${money(spend)} in ad spend` : ''}.
    </p>
  );
}

function Timeline({ published, scheduled, usual, writer, pickedId, onPick, avatar }: {
  published: Post[];
  scheduled: Post[];
  usual: number | null;
  writer: string | null;
  pickedId: string;
  onPick: (id: string) => void;
  avatar: (name: string) => string | null | undefined;
}) {
  const max = Math.max(0, ...published.map((p) => p.impressions ?? 0));
  const tallest = max ? 220 : 20; // px
  const scroller = useRef<HTMLDivElement>(null);
  // Keep the picked bar in sight when the history is wider than the card.
  useLayoutEffect(() => {
    const box = scroller.current;
    const bar = box?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (!box || !bar) return;
    const offset = bar.getBoundingClientRect().left - box.getBoundingClientRect().left;
    if (offset < 0 || offset + bar.offsetWidth > box.clientWidth) box.scrollLeft += offset - (box.clientWidth - bar.offsetWidth) / 2;
  }, [pickedId]);
  const column = 'flex min-w-[60px] max-w-[180px] flex-1 flex-col items-center';
  return (
    <div ref={scroller} className="overflow-x-auto">
      <div className="flex min-w-full" style={{ width: 'max-content' }}>
        <div className="relative flex flex-1">
          {usual && <div aria-hidden className="pointer-events-none absolute inset-x-0 border-t border-dashed border-muted-foreground/50" style={{ bottom: 32 + (usual / max) * tallest }} />}
          {published.map((p) => {
            const on = p.id === pickedId;
            return (
              <button
                key={p.id}
                type="button"
                aria-pressed={on}
                aria-label={`${p.publisher_name}, ${day(postDate(p))}, ${p.impressions ? plural(p.impressions, 'impression') : 'no numbers yet'}: ${titleOf(p.content)}`}
                title={titleOf(p.content)}
                onClick={() => onPick(p.id)}
                className={cn(column, 'group justify-end rounded-lg pt-1 outline-none transition-opacity focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring', writer && writer !== p.publisher_name && 'opacity-30')}
                style={{ minHeight: tallest + 92 }}
              >
                <span className={cn('relative bg-card px-1 text-[13px] leading-5 tabular-nums', on && 'font-semibold')}>{p.impressions ? int(p.impressions) : '–'}</span>
                <span className="relative my-1.5"><PersonAvatar size="md" name={p.publisher_name} url={avatar(p.publisher_name)} /></span>
                <span
                  className={cn('relative w-8 rounded-t-[5px] transition-colors', on ? 'bg-brand' : 'bg-compare group-hover:bg-muted-foreground/60')}
                  style={{ height: Math.max(3, ((p.impressions ?? 0) / (max || 1)) * tallest) }}
                />
                <span className={cn('flex h-8 w-full items-end justify-center whitespace-nowrap border-t border-border text-xs', on ? 'font-medium' : 'text-muted-foreground')}>{shortDay(postDate(p))}</span>
              </button>
            );
          })}
        </div>
        {scheduled.length > 0 && (
          <div className="ml-3 flex rounded-lg bg-muted/50" aria-label="Scheduled">
            {scheduled.map((p, i) => (
              <div key={p.id} title={titleOf(p.content)} className={cn(column, 'min-w-[72px] justify-end', writer && writer !== p.publisher_name && 'opacity-30')}>
                {i === 0 && <span className="mb-auto w-full px-3 pt-2 text-[13px] text-muted-foreground">Next</span>}
                <PersonAvatar size="md" name={p.publisher_name} url={avatar(p.publisher_name)} />
                <span className="flex h-8 items-end text-xs text-muted-foreground">{shortDay(postDate(p))}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
