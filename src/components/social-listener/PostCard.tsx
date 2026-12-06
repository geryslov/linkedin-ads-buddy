import { useState } from 'react';
import { ExternalLink, MessageSquare, Repeat2, ThumbsUp, PartyPopper, HandHeart, Heart, Lightbulb, Laugh, Image, Video, FileText, Link2, ChevronDown, ChevronUp, Users } from 'lucide-react';
import { formatDistanceToNow, parseISO } from 'date-fns';
import { Badge } from '@/components/ui/badge';
import { ScrollArea } from '@/components/ui/scroll-area';
import type { SocialPost } from '@/types/socialListener';

/* LinkedIn's reaction types as line icons (Like, Celebrate, Support, Love, Insightful, Funny) */
const REACTION_ICONS: Record<string, React.ElementType> = {
  LIKE: ThumbsUp,
  PRAISE: PartyPopper,
  APPRECIATION: HandHeart,
  EMPATHY: Heart,
  INTEREST: Lightbulb,
  ENTERTAINMENT: Laugh,
};

function ReactionIcon({ type, className = 'h-3 w-3' }: { type: string; className?: string }) {
  const Icon = REACTION_ICONS[type] ?? ThumbsUp;
  return <Icon className={className} strokeWidth={1.75} />;
}

const MEDIA_ICONS: Record<string, React.ElementType> = {
  image: Image,
  video: Video,
  document: FileText,
  link: Link2,
};

interface PostCardProps {
  post: SocialPost;
  compact?: boolean;
}

export function PostCard({ post, compact }: PostCardProps) {
  const MediaIcon = post.mediaType ? MEDIA_ICONS[post.mediaType] : null;
  const [showReactors, setShowReactors] = useState(false);
  const reactors = post.reactors ?? [];

  return (
    <div className="p-3 rounded-lg border border-border bg-card hover:border-border transition-colors group">
      {/* Header */}
      <div className="flex items-start justify-between gap-2 mb-2">
        <div className="flex items-center gap-2 min-w-0">
          {post.author.avatarUrl ? (
            <img
              src={post.author.avatarUrl}
              alt={post.author.name}
              className="w-7 h-7 rounded-full object-cover shrink-0"
            />
          ) : (
            <div className="w-7 h-7 rounded-full bg-secondary flex items-center justify-center text-[10px] font-semibold text-text-2 shrink-0">
              {post.author.name.charAt(0).toUpperCase()}
            </div>
          )}
          <div className="min-w-0">
            <p className="text-xs font-semibold text-foreground truncate">
              {post.author.name}
            </p>
            <p className="text-[10px] text-muted-foreground ">
              {formatDistanceToNow(parseISO(post.postedAt), { addSuffix: true })}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {post.isRepost && (
            <Badge variant="outline" className="text-[9px] px-1.5 py-0 h-4">Repost</Badge>
          )}
          {post.isQuotePost && (
            <Badge variant="outline" className="text-[9px] px-1.5 py-0 h-4">Quote</Badge>
          )}
          {MediaIcon && (
            <span className="text-muted-foreground">
              <MediaIcon className="w-3.5 h-3.5" />
            </span>
          )}
          <a
            href={post.url}
            target="_blank"
            rel="noopener noreferrer"
            className="text-muted-foreground hover:text-primary transition-colors cursor-pointer"
            aria-label="Open post"
          >
            <ExternalLink className="w-3.5 h-3.5" />
          </a>
        </div>
      </div>

      {/* Text */}
      {post.text && (
        <p className={`text-xs text-text-2 leading-relaxed ${compact ? 'line-clamp-2' : 'line-clamp-4'}`}>
          {post.text}
        </p>
      )}

      {/* Engagement */}
      <div className="flex items-center gap-3 mt-2 pt-2 border-t border-border ">
        <span className="flex items-center gap-1 text-[11px] text-muted-foreground ">
          <ThumbsUp className="w-3 h-3" />
          {post.totalReactions.toLocaleString()}
        </span>
        <span className="flex items-center gap-1 text-[11px] text-muted-foreground ">
          <MessageSquare className="w-3 h-3" />
          {post.comments.toLocaleString()}
        </span>
        <span className="flex items-center gap-1 text-[11px] text-muted-foreground ">
          <Repeat2 className="w-3 h-3" />
          {post.reposts.toLocaleString()}
        </span>

        {/* Reaction breakdown */}
        {!compact && Object.keys(post.reactionBreakdown).length > 0 && (
          <div className="flex items-center gap-0.5 ml-auto">
            {Object.entries(post.reactionBreakdown)
              .filter(([, v]) => (v ?? 0) > 0)
              .sort(([, a], [, b]) => (b ?? 0) - (a ?? 0))
              .slice(0, 4)
              .map(([k, v]) => (
                <span
                  key={k}
                  className="inline-flex items-center gap-0.5 text-[11px] text-muted-foreground tabular-nums"
                  title={`${k}: ${v}`}
                >
                  <ReactionIcon type={k} /> {(v ?? 0) > 99 ? '99+' : v}
                </span>
              ))}
          </div>
        )}

        {/* Reactor profiles toggle */}
        {reactors.length > 0 && (
          <button
            onClick={() => setShowReactors(!showReactors)}
            className="ml-auto flex items-center gap-1 text-[10px] text-primary hover:text-primary transition-colors"
          >
            <Users className="w-3 h-3" />
            {reactors.length} reactor{reactors.length !== 1 ? 's' : ''}
            {showReactors ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
          </button>
        )}
      </div>

      {/* Reactor profiles panel */}
      {showReactors && reactors.length > 0 && (
        <div className="mt-2 pt-2 border-t border-border ">
          <p className="text-[11px] font-medium text-muted-foreground mb-2">
            People who reacted
          </p>
          <ScrollArea className={reactors.length > 6 ? 'h-48' : ''}>
            <div className="space-y-1.5">
              {reactors.map((reactor) => (
                <div
                  key={reactor.id + reactor.reactionType}
                  className="flex items-center gap-2 px-2 py-1.5 rounded-md bg-secondary/60 hover:bg-secondary transition-colors"
                >
                  {reactor.pictureUrl ? (
                    <img
                      src={reactor.pictureUrl}
                      alt={reactor.name}
                      className="w-6 h-6 rounded-full object-cover shrink-0"
                    />
                  ) : (
                    <div className="w-6 h-6 rounded-full bg-secondary flex items-center justify-center text-[9px] font-semibold text-text-2 shrink-0">
                      {reactor.name.charAt(0).toUpperCase()}
                    </div>
                  )}
                  <div className="flex-1 min-w-0">
                    {reactor.linkedinUrl ? (
                      <a
                        href={reactor.linkedinUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-[11px] font-medium text-text-2 hover:text-primary truncate block"
                      >
                        {reactor.name}
                      </a>
                    ) : (
                      <p className="text-[11px] font-medium text-text-2 truncate">
                        {reactor.name}
                      </p>
                    )}
                    {reactor.position && (
                      <p className="text-[10px] text-muted-foreground truncate">
                        {reactor.position}
                      </p>
                    )}
                  </div>
                  <span className="shrink-0 text-muted-foreground" title={reactor.reactionType}>
                    <ReactionIcon type={reactor.reactionType} className="h-3.5 w-3.5" />
                  </span>
                </div>
              ))}
            </div>
          </ScrollArea>
        </div>
      )}
    </div>
  );
}
