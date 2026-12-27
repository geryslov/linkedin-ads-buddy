import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { WidgetCard } from '@/components/dashboard/widgets';
import { cn } from '@/lib/utils';
import { useMembers, usePosts, usePublishers, type Publisher } from '@/hooks/usePostsSpace';
import { postDate, postsByMonth, standout, stageOf, titleOf, voiceIntro, type Post } from '@/lib/postsSpace';
import { PersonAvatar } from './PeoplePanel';
import { Card, day, int, Loaded, PageHead, plural, TextSheet, type SpaceProps } from './shared';

const MONTHS = 10;
const RECENT_DAYS = 30;

/** Each writer's rhythm, best post and voice, and who can see the space. */
export function Writers({ workspaceId }: SpaceProps) {
  const publishers = usePublishers(workspaceId);
  const posts = usePosts(workspaceId);
  const members = useMembers(workspaceId);
  const [voice, setVoice] = useState<Publisher | null>(null);
  const writers = publishers.data ?? [];
  const published = (posts.data ?? []).filter((p) => stageOf(p) === 'published');
  const by = (w: Publisher) => published.filter((p) => p.publisher_name === w.name);
  const since = new Date(Date.now() - RECENT_DAYS * 86400000).toISOString();
  const active = writers.filter((w) => by(w).some((p) => postDate(p) >= since)).length;
  const max = Math.max(1, ...writers.flatMap((w) => postsByMonth(by(w), MONTHS).map((m) => m.impressions)));

  return (
    <Loaded q={publishers}>
      <Loaded q={posts}>
        <PageHead
          title={!writers.length ? 'No writers yet' : active === 0 ? `No one has published in the last ${RECENT_DAYS} days` : `${active} of ${plural(writers.length, 'writer')} published in the last ${RECENT_DAYS} days`}
          subtitle={writers.length ? 'How often each one posts, the post that did best, and how they sound.' : 'Add writers in ThoughtOS.'}
        />
        <div className="grid gap-5 md:grid-cols-2 xl:grid-cols-3">
          {[...writers].sort((a, b) => by(b).length - by(a).length).map((w) => (
            <WriterCard key={w.id} writer={w} posts={by(w)} max={max} onVoice={() => setVoice(w)} />
          ))}
        </div>
      </Loaded>
      <div className="mt-10 max-w-xl">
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
      </div>
      <TextSheet item={voice && { title: voice.name, subtitle: 'Voice profile', text: voice.voice_profile ?? '' }} onClose={() => setVoice(null)} />
    </Loaded>
  );
}

function WriterCard({ writer: w, posts, max, onVoice }: { writer: Publisher; posts: Post[]; max: number; onVoice: () => void }) {
  const months = postsByMonth(posts, MONTHS);
  const top = Math.max(...months.map((m) => m.impressions));
  const best = standout(posts).post;
  return (
    <Card className="flex min-w-0 flex-col gap-5 p-6">
      <div className="flex items-center gap-3.5">
        <PersonAvatar size="lg" name={w.name} url={w.avatar_url} />
        <div className="min-w-0">
          <h3 className="truncate font-display text-lg font-semibold">{w.name}</h3>
          <p className="line-clamp-1 text-[13px] text-muted-foreground">{w.headline || plural(posts.length, 'post')}</p>
        </div>
      </div>
      <div>
        <div className="flex h-[92px]" role="img" aria-label={`Posts and impressions by month: ${months.filter((m) => m.posts).map((m) => `${m.month.toLocaleDateString('en-US', { month: 'long' })} ${plural(m.posts, 'post')}, ${int(m.impressions)} impressions`).join('; ') || 'none'}`}>
          {months.map((m) => (
            <span key={m.month.toISOString()} title={`${m.month.toLocaleDateString('en-US', { month: 'long', year: 'numeric' })}: ${plural(m.posts, 'post')}, ${plural(m.impressions, 'impression')}`} className="flex flex-1 flex-col items-center justify-end gap-1.5 text-[11px] text-muted-foreground">
              <span
                className={cn('w-3.5 rounded-t-[3px]', !m.posts ? 'bg-muted' : m.impressions && m.impressions === top ? 'bg-brand' : 'bg-compare')}
                style={{ height: m.posts ? Math.max(6, (m.impressions / max) * 68) : 2 }}
              />
              {m.month.toLocaleDateString('en-US', { month: 'narrow' })}
            </span>
          ))}
        </div>
        <p className="mt-2 text-[13px] text-muted-foreground">
          {posts.length ? `${plural(posts.length, 'post')} so far. Bars: impressions by month.` : 'No published posts yet.'}
        </p>
      </div>
      {best && (
        <div>
          <p className="text-[13px] text-muted-foreground">{best.impressions ? `Best post, ${plural(best.impressions, 'impression')}` : `Latest post, ${day(postDate(best))}`}</p>
          <p dir="auto" className="line-clamp-2 break-words font-medium">{titleOf(best.content)}</p>
        </div>
      )}
      <div>
        <p className="text-[13px] text-muted-foreground">Voice</p>
        <p dir="auto" className="line-clamp-3 break-words text-sm text-text-2">{w.voice_profile ? voiceIntro(w.voice_profile) || 'Ready.' : 'No voice yet. Add one in ThoughtOS.'}</p>
      </div>
      <div className="mt-auto flex flex-wrap items-center justify-between gap-2">
        {w.voice_profile ? <Button variant="outline" size="sm" aria-label={`Read the full voice of ${w.name}`} onClick={onVoice}>Read the full voice</Button> : <span />}
        <span className={cn('text-[13px]', w.linkedin_connected ? 'text-muted-foreground' : 'font-medium text-primary')}>{w.linkedin_connected ? 'LinkedIn connected' : 'LinkedIn not connected'}</span>
      </div>
    </Card>
  );
}
