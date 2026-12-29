import { useLayoutEffect, useRef, useState } from 'react';
import { Globe2, HandHeart, Heart, Laugh, Lightbulb, MessageSquareText, PartyPopper, Repeat2, Send, ThumbsUp } from 'lucide-react';
import { useEngagers } from '@/hooks/usePostsSpace';
import { postDate, type Post } from '@/lib/postsSpace';
import { PersonAvatar } from './PeoplePanel';
import { day, int, plural } from './shared';

// LinkedIn's own colours and system font, on purpose: the card shows the post as readers see it.
const REACTIONS: Record<string, [React.ElementType, string]> = {
  like: [ThumbsUp, '#378fe9'],
  praise: [PartyPopper, '#6dae4f'],
  empathy: [Heart, '#df704d'],
  appreciation: [HandHeart, '#7a6bb7'],
  interest: [Lightbulb, '#d9912b'],
  entertainment: [Laugh, '#3a9fb0'],
};
const ACTIONS: [React.ElementType, string][] = [[ThumbsUp, 'Like'], [MessageSquareText, 'Comment'], [Repeat2, 'Repost'], [Send, 'Send']];

/** A published post drawn as it looks in the LinkedIn feed. Key it by post, so "see more" starts closed. */
export function LinkedInPost({ post, headline, avatarUrl, workspaceId }: {
  post: Post; headline?: string | null; avatarUrl?: string | null; workspaceId: string;
}) {
  const { data } = useEngagers(workspaceId, [post.id]); // the same query as the list beside it
  const [open, setOpen] = useState(false);
  const [long, setLong] = useState(false);
  const text = useRef<HTMLParagraphElement>(null);
  useLayoutEffect(() => {
    if (text.current) setLong(text.current.scrollHeight > text.current.clientHeight + 1);
  }, []);

  const counts: Record<string, number> = {};
  for (const r of data?.reactors ?? []) counts[r.reaction_type || 'like'] = (counts[r.reaction_type || 'like'] ?? 0) + 1;
  const top = Object.keys(counts).filter((t) => REACTIONS[t]).sort((a, b) => counts[b] - counts[a]).slice(0, 3);
  const reactions = post.reactions ?? 0;
  const right = [
    post.comments_count ? plural(post.comments_count, 'comment') : '',
    post.reshares ? plural(post.reshares, 'repost') : '',
  ].filter(Boolean).join(' · ');

  return (
    <div
      className="overflow-hidden rounded-lg border border-black/15 bg-white text-[14px] leading-5 text-black/90"
      style={{ fontFamily: '-apple-system, system-ui, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif' }}
    >
      <div className="flex items-start gap-2 px-4 pt-3">
        <PersonAvatar size="lg" name={post.publisher_name} url={avatarUrl} />
        <div className="min-w-0 flex-1">
          <p className="truncate font-semibold">{post.publisher_name}</p>
          {headline && <p className="truncate text-xs text-black/60">{headline}</p>}
          <p className="flex items-center gap-1 text-xs text-black/60">{day(postDate(post))} · <Globe2 aria-hidden className="h-3.5 w-3.5" /></p>
        </div>
      </div>

      <div className="px-4 py-3">
        <p ref={text} dir="auto" className={open ? 'whitespace-pre-line break-words' : 'line-clamp-5 whitespace-pre-line break-words'}>
          {post.content.trim().split(/(https?:\/\/\S+|#[\p{L}\p{N}_]+)/u).map((part, i) =>
            i % 2 ? <span key={i} className="font-semibold text-[#0a66c2]">{part}</span> : part)}
        </p>
        {long && (
          <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="mt-0.5 min-h-6 text-black/60 hover:text-[#0a66c2] hover:underline">
            {open ? 'see less' : 'see more'}
          </button>
        )}
      </div>

      {post.media_url && <img src={post.media_url} alt="" className="max-h-[480px] w-full border-t border-black/10 object-cover" />}

      {(reactions > 0 || right) && (
        <div className="mx-4 flex items-center justify-between gap-3 py-2 text-xs text-black/60">
          <span className="flex items-center">
            {reactions > 0 && (
              <>
                <span aria-hidden className="mr-1.5 flex -space-x-1">
                  {(top.length ? top : ['like']).map((t) => {
                    const [Icon, color] = REACTIONS[t];
                    return <span key={t} className="flex h-4 w-4 items-center justify-center rounded-full ring-1 ring-white" style={{ background: color }}><Icon className="h-2.5 w-2.5 text-white" strokeWidth={2.5} /></span>;
                  })}
                </span>
                {int(reactions)}<span className="sr-only"> reactions</span>
              </>
            )}
          </span>
          <span>{right}</span>
        </div>
      )}
      {/* For looks only: nothing here acts on LinkedIn. */}
      <div aria-hidden className="mx-4 flex justify-around border-t border-black/10 py-1 text-black/60">
        {ACTIONS.map(([Icon, label]) => (
          <span key={label} className="flex items-center gap-1 px-1 py-2.5 text-[13px] font-semibold"><Icon className="h-4 w-4" />{label}</span>
        ))}
      </div>
    </div>
  );
}
