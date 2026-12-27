import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { HeartHandshake, Linkedin, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { EmptyState, WidgetCard } from '@/components/dashboard/widgets';
import { signInToThoughtOS } from '@/integrations/thoughtos/signIn';
import { thoughtos } from '@/integrations/thoughtos/client';
import { useDocuments, usePosts, useTargetPosts, useTargets, useThoughtOSSession } from '@/hooks/usePostsSpace';
import { DocumentList } from './DocumentsTab';
import { PersonAvatar } from './PeoplePanel';
import { Posts } from './PostsTab';
import { Results } from './ResultsTab';
import { day, Loaded, moneyIn, PageHead, PostSheet, type SpaceProps } from './shared';
import { Writers } from './WritersTab';

/** ThoughtOS inside Buddy. Reads, writes, assigns and publishes; promoting a post to an ad comes later. */
export function PostsSpace(props: SpaceProps) {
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

function Screen(props: SpaceProps) {
  switch (props.tab) {
    case 'posts_results': return <Results {...props} />;
    case 'posts_documents': return <Documents {...props} />;
    case 'posts_engage': return <Engage {...props} />;
    case 'posts_team': return <Writers {...props} />;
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

function Documents({ workspaceId, currency }: SpaceProps) {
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

function Engage({ workspaceId }: SpaceProps) {
  const targets = useTargets(workspaceId);
  const feed = useTargetPosts(workspaceId);
  return (
    <Loaded q={targets}>
      <PageHead
        title={targets.data?.length ? `New from the ${targets.data.length === 1 ? 'person' : `${targets.data.length} people`} you follow` : 'Follow the people your writers talk to'}
      />
      {targets.data?.length ? (
        <div className="grid items-start gap-6 lg:grid-cols-[1fr_320px]">
          <WidgetCard title="Their latest posts">
            {feed.error && <p className="text-sm text-destructive">Could not load their posts.</p>}
            {feed.data?.length === 0 && <p className="text-sm text-text-2">No posts found yet.</p>}
            {feed.data?.slice(0, 50).map((p) => (
              <div key={p.id} className="border-t border-border py-3 first:border-t-0">
                <p className="text-sm font-medium">{targets.data.find((t) => t.id === p.target_id)?.name}</p>
                <p dir="auto" className="line-clamp-3 whitespace-pre-line break-words text-sm text-text-2">{p.content}</p>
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
