import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { useCanWrite, usePostAds, usePosts, usePublishers } from '@/hooks/usePostsSpace';
import { isOpenDraft, postDate, restOf, stageOf, titleOf, type Post } from '@/lib/postsSpace';
import { PersonAvatar } from './PeoplePanel';
import { AdsChip, adsOf, Card, day, int, Loaded, moneyIn, PageHead, plural, PostSheet, ReactionsSheet, shortDay, type Ads, type SpaceProps } from './shared';
import { WriteWithAI } from './WriteWithAI';

const FIRST = 8; // rows before "Show all"
const time = (iso: string) => new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });

/** Write, finish what is open, see what goes out and what went out. */
export function Posts({ workspaceId, accessToken, accountId, currency }: SpaceProps) {
  const posts = usePosts(workspaceId);
  const ads = usePostAds(accessToken, accountId);
  const publishers = usePublishers(workspaceId);
  const canWrite = useCanWrite(workspaceId);
  const [openId, setOpenId] = useState<string | null>(null);
  const [all, setAll] = useState({ drafts: false, published: false });
  const list = posts.data ?? [];
  const stage = (s: ReturnType<typeof stageOf>) => list.filter((p) => stageOf(p) === s);
  const drafts = stage('drafts').sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  const scheduled = stage('scheduled').sort((a, b) => postDate(a).localeCompare(postDate(b)));
  const published = stage('published').sort((a, b) => postDate(b).localeCompare(postDate(a)));
  const open = list.find((p) => p.id === openId);
  const avatar = (p: Post) => publishers.data?.find((w) => w.name === p.publisher_name)?.avatar_url;

  const parts = [drafts.length && plural(drafts.length, 'draft') + ' open', scheduled.length && plural(scheduled.length, 'post') + ' scheduled'].filter(Boolean);
  return (
    <Loaded q={posts}>
      <PageHead title={parts.join(', ') || 'No open drafts'} subtitle="Start something new, finish what is open, or see what went out." />
      <div className="space-y-10">
        {canWrite && <WriteWithAI workspaceId={workspaceId} />}

        <Block title="Drafts">
          {drafts.length === 0 && <p className="text-sm text-text-2">No drafts. New ones show up here.</p>}
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            {(all.drafts ? drafts : drafts.slice(0, FIRST)).map((p) => (
              <Card key={p.id} className="flex min-h-[230px] flex-col p-5">
                <h4 dir="auto" className="line-clamp-3 text-balance break-words font-display text-lg font-semibold leading-snug">{titleOf(p.content)}</h4>
                <p dir="auto" className="mt-2 line-clamp-2 break-words text-sm text-text-2">{restOf(p.content)}</p>
                <div className="mt-auto flex items-center gap-2.5 pt-4">
                  <PersonAvatar size="md" key={avatar(p)} name={p.publisher_name} url={avatar(p)} />
                  <div className="min-w-0 text-[13px] leading-snug">
                    <p className="truncate">{p.publisher_name || 'No writer yet'}</p>
                    <p className={p.schedule_status === 'failed' ? 'text-destructive' : 'text-muted-foreground'}>
                      {p.schedule_status === 'failed' ? 'Publishing failed' : `Edited ${shortDay(p.updated_at)}`}
                    </p>
                  </div>
                </div>
                <Button variant="outline" className="mt-4" aria-label={`${canWrite && isOpenDraft(p) ? 'Edit or publish' : 'Open'}: ${titleOf(p.content)}`} onClick={() => setOpenId(p.id)}>
                  {canWrite && isOpenDraft(p) ? 'Edit or publish' : 'Open'}
                </Button>
              </Card>
            ))}
          </div>
          {drafts.length > FIRST && !all.drafts && <Button variant="outline" className="mt-4" onClick={() => setAll({ ...all, drafts: true })}>Show all {drafts.length}</Button>}
        </Block>

        {scheduled.length > 0 && (
          <Block title="Going out next">
            <div className="grid gap-x-10 md:grid-cols-2">
              {scheduled.map((p) => (
                <button key={p.id} type="button" onClick={() => setOpenId(p.id)} className="group flex min-w-0 items-center gap-4 border-t border-border py-4 text-left">
                  <span className="w-[72px] shrink-0">
                    <span className="block font-display text-xl font-semibold leading-tight">{shortDay(postDate(p))}</span>
                    <span className="text-[13px] text-muted-foreground">{time(postDate(p))}</span>
                  </span>
                  <PersonAvatar name={p.publisher_name} url={avatar(p)} />
                  <span className="min-w-0">
                    <span dir="auto" className="block truncate font-medium group-hover:underline">{titleOf(p.content)}</span>
                    <span className="text-[13px] text-muted-foreground">{p.publisher_name}</span>
                  </span>
                </button>
              ))}
            </div>
          </Block>
        )}

        <Block title="Published">
          {published.length === 0 ? (
            <p className="text-sm text-text-2">Nothing published yet.</p>
          ) : (
            <PublishedTable
              posts={all.published ? published : published.slice(0, FIRST)}
              ads={ads}
              avatar={avatar}
              onOpen={setOpenId}
              workspaceId={workspaceId}
              currency={currency}
              max={Math.max(1, ...published.map((p) => p.impressions ?? 0))}
            />
          )}
          {published.length > FIRST && !all.published && <Button variant="outline" className="mt-4" onClick={() => setAll({ ...all, published: true })}>Show all {published.length}</Button>}
        </Block>
      </div>
      <PostSheet post={open} onClose={() => setOpenId(null)} ads={ads} money={moneyIn(currency)} workspaceId={workspaceId} />
    </Loaded>
  );
}

function Block({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section>
      <h3 className="mb-4 font-display text-lg font-semibold">{title}</h3>
      {children}
    </section>
  );
}

function PublishedTable({ posts, ads, avatar, onOpen, workspaceId, currency, max }: {
  posts: Post[];
  ads: Ads;
  avatar: (p: Post) => string | null | undefined;
  onOpen: (id: string) => void;
  workspaceId: string;
  currency?: string;
  max: number;
}) {
  const [reactionsOf, setReactionsOf] = useState<Post | null>(null);
  const money = moneyIn(currency);
  return (
    <>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[700px] table-fixed text-sm">
          <thead>
            <tr className="border-b border-input text-left align-bottom text-[13px] text-muted-foreground">
              <th className="w-[31%] pb-2.5 pr-4 font-medium">Post</th>
              <th className="w-[20%] pb-2.5 pr-4 font-medium">Impressions, including ads</th>
              <th className="w-[11%] pb-2.5 pr-4 font-medium">Reactions</th>
              <th className="w-[14%] pb-2.5 pr-4 font-medium">Ads</th>
              <th className="w-[11%] pb-2.5 pr-4 font-medium">Ad spend</th>
              <th className="w-[13%] pb-2.5 font-medium">Paid impressions</th>
            </tr>
          </thead>
          <tbody>
            {posts.map((p) => {
              const paid = adsOf(ads, p);
              return (
                <tr key={p.id} className="border-b border-border last:border-b-0">
                  <td className="py-3.5 pr-4">
                    <div className="flex items-center gap-3">
                      <PersonAvatar key={avatar(p)} name={p.publisher_name} url={avatar(p)} />
                      <div className="min-w-0">
                        <button type="button" dir="auto" onClick={() => onOpen(p.id)} className="block max-w-full truncate text-left font-medium hover:underline">{titleOf(p.content)}</button>
                        <span className="text-[13px] text-muted-foreground">{p.publisher_name}, {day(postDate(p))}</span>
                      </div>
                    </div>
                  </td>
                  <td className="py-3.5 pr-4">
                    {p.impressions ? (
                      <div className="flex items-center gap-2.5">
                        <span className={cn('h-2 rounded-[2px]', p.impressions === max ? 'bg-brand' : 'bg-compare')} style={{ width: `${Math.max(1, (p.impressions / max) * 65)}%` }} />
                        <span className="tabular-nums">{int(p.impressions)}</span>
                      </div>
                    ) : '–'}
                  </td>
                  <td className="py-3.5 pr-4 tabular-nums">
                    {p.reactions ? (
                      <button type="button" aria-label={`See who reacted, ${plural(p.reactions, 'reaction')}`} onClick={() => setReactionsOf(p)} className="min-h-9 min-w-9 text-left font-medium text-primary underline-offset-2 hover:underline">
                        {int(p.reactions)}
                      </button>
                    ) : '–'}
                  </td>
                  <td className="py-3.5 pr-4"><AdsChip post={p} ads={ads} /></td>
                  <td className="py-3.5 pr-4 tabular-nums">{ads.isLoading ? '' : paid && paid.spend !== null ? money(paid.spend) : '–'}</td>
                  <td className="py-3.5 tabular-nums">{ads.isLoading ? '' : paid && paid.impressions !== null ? int(paid.impressions) : '–'}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {ads.error && (
        <p className="mt-2 text-xs text-muted-foreground">
          Could not check which posts run as ads.{' '}
          <button type="button" className="underline underline-offset-2" onClick={() => ads.refetch()}>Try again</button>
        </p>
      )}
      <ReactionsSheet
        open={!!reactionsOf}
        onClose={() => setReactionsOf(null)}
        subtitle={reactionsOf ? titleOf(reactionsOf.content) : ''}
        posts={reactionsOf ? [reactionsOf] : []}
        workspaceId={workspaceId}
      />
    </>
  );
}
