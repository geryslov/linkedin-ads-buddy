import { useMemo, useState } from 'react';
import { Download, ExternalLink, MessageCircle, ThumbsUp, Users } from 'lucide-react';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';
import { useEngagers } from '@/hooks/usePostsSpace';
import { mergePeople, peopleCsv } from '@/lib/postsSpace';

const REACTION_EMOJI: Record<string, string> = {
  like: '👍', celebrate: '👏', praise: '👏', support: '💚', empathy: '❤️',
  love: '❤️', insightful: '💡', interest: '💡', curious: '🤔', appreciation: '💚', entertainment: '😄',
};

export function PersonAvatar({ name, url, small, size: px }: { name: string; url?: string | null; small?: boolean; size?: 'md' | 'lg' }) {
  const size = small ? 'h-5 w-5 text-[8px]' : px === 'lg' ? 'h-12 w-12 text-sm' : px === 'md' ? 'h-7 w-7 text-[10px]' : 'h-9 w-9 text-[11px]';
  const [failed, setFailed] = useState(false); // LinkedIn photo links expire
  if (url && !failed) return <img src={url} alt="" onError={() => setFailed(true)} className={cn(size, 'shrink-0 rounded-full object-cover')} />;
  const initials = name.split(' ').map((w) => w[0]).slice(0, 2).join('').toUpperCase();
  return (
    <span aria-hidden className={cn(size, 'flex shrink-0 items-center justify-center rounded-full bg-muted font-semibold')}>
      {initials || '?'}
    </span>
  );
}

/**
 * The people who reacted or commented, laid out as in ThoughtOS, with its CSV export. LinkedIn
 * restricts what member activity may be used for: don't feed it to ads, audiences or leads.
 */
export function PeoplePanel({ workspaceId, postIds, commentsInAnalytics, reactionsInAnalytics, startWith = null }: {
  workspaceId: string;
  postIds: string[];
  commentsInAnalytics: number;
  /** When given, says how many reactions have no name yet. */
  reactionsInAnalytics?: number;
  startWith?: 'reactions' | null;
}) {
  const { data, isLoading, error } = useEngagers(workspaceId, postIds);
  const [view, setView] = useState<'profiles' | 'comments'>('profiles');
  const [filter, setFilter] = useState<string | null>(startWith);

  const people = useMemo(() => mergePeople(data?.reactors ?? [], data?.comments ?? []), [data]);
  const types = useMemo(() => {
    const n: Record<string, number> = {};
    for (const r of data?.reactors ?? []) n[r.reaction_type || 'like'] = (n[r.reaction_type || 'like'] || 0) + 1;
    return Object.entries(n).sort((a, b) => b[1] - a[1]);
  }, [data]);

  if (error) return <p className="py-6 text-sm text-destructive">Could not load the people. {(error as Error).message}</p>;
  if (isLoading) return <div className="space-y-2 pt-4">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-12" />)}</div>;

  const reactors = data?.reactors ?? [];
  const comments = data?.comments ?? [];
  const unnamed = (reactionsInAnalytics ?? 0) - reactors.length;
  const commentCount = Math.max(comments.length, commentsInAnalytics);
  const shown = people.filter((p) =>
    !filter ? true : filter === 'reactions' ? p.reactions > 0 : filter === 'comments' ? p.comments > 0 : p.types[filter] > 0);

  const download = () => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(['\uFEFF' + peopleCsv(shown)], { type: 'text/csv;charset=utf-8' })); // BOM for Excel
    a.download = `engagers-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  const tab = (id: typeof view, Icon: typeof Users, label: string) => (
    <button
      type="button"
      aria-pressed={view === id}
      onClick={() => setView(id)}
      className={cn(
        '-mb-px flex flex-1 items-center justify-center gap-1.5 border-b-2 px-3 py-2.5 text-xs font-medium',
        view === id ? 'border-brand text-primary' : 'border-transparent text-muted-foreground hover:text-foreground',
      )}
    >
      <Icon className="h-3.5 w-3.5" /> {label}
    </button>
  );
  const chip = (id: string | null, body: React.ReactNode, label: string) => (
    <button
      key={label}
      type="button"
      aria-label={label}
      aria-pressed={filter === id}
      onClick={() => setFilter(filter === id ? null : id)}
      className={cn(
        'inline-flex items-center gap-1 rounded-full border px-2 py-1 text-[11px] font-medium',
        filter === id ? 'border-primary/30 bg-primary/10 text-primary' : 'border-border bg-muted/50 text-muted-foreground hover:text-foreground',
      )}
    >
      {body}
    </button>
  );
  const badge = 'inline-flex items-center gap-0.5 rounded-full bg-primary/10 px-1.5 py-0.5 text-xs font-semibold text-primary tabular-nums';

  return (
    <div>
      {unnamed > 0 && (
        <p className="mb-2 text-xs text-muted-foreground">
          LinkedIn counts {reactionsInAnalytics} reactions. ThoughtOS has names for {reactors.length} of them.
        </p>
      )}
      <div className="mb-3 flex border-b border-border">
        {tab('profiles', Users, `Profiles (${people.length})`)}
        {tab('comments', MessageCircle, `Comments (${commentCount})`)}
      </div>
      {view === 'profiles' ? (
        people.length === 0 ? (
          <p className="py-8 text-center text-sm text-muted-foreground">No engagement data available</p>
        ) : (
          <>
            <div className="mb-2 flex flex-wrap gap-1.5">
              {chip(null, `All (${people.length})`, 'All people')}
              {reactors.length > 0 && chip('reactions', <><ThumbsUp className="h-3 w-3" />{reactors.length}</>, 'People who reacted')}
              {comments.length > 0 && chip('comments', <><MessageCircle className="h-3 w-3" />{comments.length}</>, 'People who commented')}
              {types.map(([t, n]) => chip(t, <><span>{REACTION_EMOJI[t] ?? '👍'}</span>{n}</>, `Reaction: ${t}`))}
              <button
                type="button"
                onClick={download}
                disabled={!shown.length}
                className="ml-auto inline-flex items-center gap-1 rounded-full border border-border bg-card px-2.5 py-1 text-[11px] font-medium hover:bg-muted"
              >
                <Download className="h-3 w-3" /> Export CSV
              </button>
            </div>
            <ul className="-mx-2">
              {shown.map((p) => {
                const body = (
                  <>
                    <PersonAvatar name={p.name} url={p.avatarUrl} />
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1.5">
                        <span className="truncate text-sm font-medium group-hover:text-primary">{p.name}</span>
                        {p.profileUrl && <ExternalLink className="h-3 w-3 shrink-0 text-muted-foreground opacity-0 group-hover:opacity-100" />}
                      </span>
                      {p.headline && <span className="block truncate text-[11px] leading-tight text-muted-foreground">{p.headline}</span>}
                    </span>
                    {p.reactions > 0 && <span className={badge}><ThumbsUp className="h-2.5 w-2.5" />{p.reactions}</span>}
                    {p.comments > 0 && <span className={badge}><MessageCircle className="h-2.5 w-2.5" />{p.comments}</span>}
                  </>
                );
                const cls = 'group flex items-center gap-3 rounded-lg p-2 hover:bg-primary/5';
                return (
                  <li key={p.profileUrl ?? p.name}>
                    {p.profileUrl
                      ? <a href={p.profileUrl} target="_blank" rel="noopener noreferrer" className={cls}>{body}</a>
                      : <div className={cls}>{body}</div>}
                  </li>
                );
              })}
            </ul>
          </>
        )
      ) : comments.length === 0 ? (
        <p className="py-8 text-center text-sm text-muted-foreground">
          {commentCount > 0
            ? `${commentCount} comment${commentCount === 1 ? '' : 's'} found in analytics, but text wasn’t imported yet.`
            : 'No comments data available'}
        </p>
      ) : (
        <ul className="space-y-2">
          {comments.map((c) => (
            <li key={c.id} className="flex gap-2.5 rounded-lg border border-border bg-muted/30 p-3">
              <PersonAvatar name={c.author_name || 'LinkedIn Member'} url={c.author_avatar_url} />
              <div className="min-w-0">
                <p className="text-xs font-semibold">{c.author_name || 'LinkedIn Member'}</p>
                <p className="whitespace-pre-line text-sm">{c.content}</p>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
