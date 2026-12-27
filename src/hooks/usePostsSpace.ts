import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { Session } from '@supabase/supabase-js';
import { supabase } from '@/integrations/supabase/client';
import { THOUGHTOS_SITE, thoughtos } from '@/integrations/thoughtos/client';
import { isPlatformAdmin } from '@/integrations/thoughtos/write';
import { adsByPost, type Comment, type Post, type Reactor, type Section } from '@/lib/postsSpace';

/** undefined while the stored session loads. */
export function useThoughtOSSession() {
  const [session, setSession] = useState<Session | null | undefined>(undefined);
  useEffect(() => {
    thoughtos.auth.getSession().then(({ data }) => setSession(data.session));
    const { data } = thoughtos.auth.onAuthStateChange((_event, s) => setSession(s));
    return () => data.subscription.unsubscribe();
  }, []);
  return session;
}

export interface Publisher {
  id: string;
  name: string;
  headline: string | null;
  role: string | null;
  linkedin_url: string | null;
  avatar_url: string | null;
  linkedin_connected: boolean | null;
  voice_profile: string | null;
  followers_count: number | null;
}
export interface Doc {
  id: string;
  title: string;
  status: string;
  content: string;
  updated_at: string;
  created_at: string;
  publisher_ids: string[];
}
export interface Member {
  id: string;
  user_id: string;
  email: string | null;
  role: string;
}
export interface Target {
  id: string;
  name: string;
  headline: string | null;
  avatar_url: string | null;
  linkedin_url: string;
}
export interface TargetPost {
  id: string;
  target_id: string;
  content: string | null;
  linkedin_post_url: string;
  published_at: string | null;
  is_liked: boolean;
  is_commented: boolean;
}

// Never select publisher tokens: the columns sit on the same row.
const COLUMNS = {
  posts:
    'id,content,status,publisher_name,created_at,updated_at,published_at,scheduled_at,schedule_status,schedule_error,linkedin_post_url,linkedin_post_urn,publish_method,linkedin_deleted_at,document_id,media_url,impressions,unique_impressions,reactions,comments_count,reshares,engagement_rate,analytics_fetched_at',
  publishers: 'id,name,headline,role,linkedin_url,avatar_url,linkedin_connected,voice_profile,followers_count',
  documents: 'id,title,status,content,updated_at,created_at,publisher_ids',
  workspace_members: 'id,user_id,email,role',
  engagement_targets: 'id,name,headline,avatar_url,linkedin_url',
  engagement_posts: 'id,target_id,content,linkedin_post_url,published_at,is_liked,is_commented',
} as const;

const ORDER: Partial<Record<keyof typeof COLUMNS, string>> = {
  posts: 'created_at',
  documents: 'updated_at',
  engagement_posts: 'published_at',
};

function useRows<T>(table: keyof typeof COLUMNS, workspaceId: string) {
  return useQuery({
    queryKey: ['thoughtos', table, workspaceId],
    queryFn: async () => {
      let q = thoughtos.from(table).select(COLUMNS[table]).eq('workspace_id', workspaceId);
      const order = ORDER[table];
      if (order) q = q.order(order, { ascending: false, nullsFirst: false });
      const { data, error } = await q.limit(500);
      if (error) throw error;
      return data as unknown as T[];
    },
  });
}

export const usePosts = (w: string) => useRows<Post>('posts', w);
export const usePublishers = (w: string) => useRows<Publisher>('publishers', w);
export const useDocuments = (w: string) => useRows<Doc>('documents', w);
export const useMembers = (w: string) => useRows<Member>('workspace_members', w);
export const useTargets = (w: string) => useRows<Target>('engagement_targets', w);
export const useTargetPosts = (w: string) => useRows<TargetPost>('engagement_posts', w);

/** The posts inside these documents, in order. */
export function useSections(workspaceId: string, documentIds: string[]) {
  return useQuery({
    queryKey: ['thoughtos', 'sections', workspaceId, documentIds],
    enabled: documentIds.length > 0,
    queryFn: async () => {
      const rows: Section[] = [];
      for (let i = 0; i < documentIds.length; i += 50) {
        const { data, error } = await thoughtos
          .from('document_sections')
          .select('id,document_id,section_number,content,publisher_id')
          .in('document_id', documentIds.slice(i, i + 50))
          .order('section_number')
          .limit(1000);
        if (error) throw error;
        rows.push(...(data as Section[]));
      }
      return rows;
    },
  });
}

/** Platform admins only: the rule in ThoughtOS's database for deleting a document. */
export function useIsAdmin() {
  const { data } = useQuery({ queryKey: ['thoughtos', 'is-admin'], queryFn: isPlatformAdmin });
  return !!data;
}

/** The signed-in user's own role here, and whether they run all of ThoughtOS. */
function useMyRole(workspaceId: string) {
  return useQuery({
    queryKey: ['thoughtos', 'my-role', workspaceId],
    queryFn: async () => {
      const userId = (await thoughtos.auth.getSession()).data.session?.user.id;
      if (!userId) return null;
      const [member, roles] = await Promise.all([
        thoughtos.from('workspace_members').select('role').eq('workspace_id', workspaceId).eq('user_id', userId),
        thoughtos.from('user_roles').select('role').eq('user_id', userId),
      ]);
      if (member.error) throw member.error;
      return {
        userId,
        role: member.data[0]?.role as string | undefined,
        platformAdmin: !!roles.data?.some((r) => r.role === 'admin'),
      };
    },
  }).data;
}

/** Whether this user may write here: the rule in ThoughtOS's database, which leaves out workspace owners. */
export function useCanWrite(workspaceId: string) {
  const me = useMyRole(workspaceId);
  return !!me && (me.platformAdmin || ['admin', 'creator'].includes(me.role ?? ''));
}

/** The user's id if they may manage who has access (the rule in ThoughtOS's database), otherwise null. */
export function useManagerId(workspaceId: string) {
  const me = useMyRole(workspaceId);
  return me && (me.platformAdmin || ['admin', 'owner'].includes(me.role ?? '')) ? me.userId : null;
}

/** The workspace's invite link, or null while it is switched off in ThoughtOS. */
export function useInviteLink(workspaceId: string) {
  return useQuery({
    queryKey: ['thoughtos', 'invite', workspaceId],
    queryFn: async () => {
      const [workspace, invite] = await Promise.all([
        thoughtos.from('workspaces').select('invite_enabled').eq('id', workspaceId).single(),
        thoughtos.from('workspace_invites').select('token').eq('workspace_id', workspaceId).single(),
      ]);
      const error = workspace.error ?? invite.error;
      if (error) throw error;
      return workspace.data!.invite_enabled ? `${THOUGHTOS_SITE}/join/${invite.data!.token}` : null;
    },
  });
}

/** Everyone who reacted to or commented on these posts. */
export function useEngagers(workspaceId: string, postIds: string[]) {
  return useQuery({
    queryKey: ['thoughtos', 'engagers', workspaceId, postIds],
    enabled: postIds.length > 0,
    queryFn: async () => {
      // PostgREST returns at most 1,000 rows a call.
      const readAll = async <T,>(table: string, columns: string): Promise<T[]> => {
        const rows: T[] = [];
        for (let i = 0; i < postIds.length; i += 50) {
          for (let from = 0; ; from += 1000) {
            const { data, error } = await thoughtos
              .from(table)
              .select(columns)
              .in('post_id', postIds.slice(i, i + 50))
              .order('id')
              .range(from, from + 999);
            if (error) throw error;
            rows.push(...(data as unknown as T[]));
            if (data.length < 1000) break;
          }
        }
        return rows;
      };
      const [reactors, comments] = await Promise.all([
        readAll<Reactor>('post_reactors', 'post_id,actor_name,actor_headline,actor_profile_url,actor_avatar_url,reaction_type'),
        readAll<Comment>('post_comments', 'id,post_id,author_name,author_headline,author_profile_url,author_avatar_url,content,commented_at'),
      ]);
      return { reactors, comments };
    },
  });
}

/** Which posts run as ads in this account, from Buddy's own LinkedIn connection. */
export function usePostAds(accessToken: string | null, accountId: string) {
  return useQuery({
    queryKey: ['posts-space-ads', accountId],
    enabled: !!accessToken,
    staleTime: 30 * 60_000,
    retry: false, // reads every ad in the account, too slow to repeat on its own
    queryFn: async () => {
      const call = async (action: string, params: object) => {
        const { data, error } = await supabase.functions.invoke('linkedin-api', { body: { action, accessToken, params } });
        if (error) throw error;
        if (data?.error) throw new Error(data.error);
        return data;
      };
      const day = (d: Date) => d.toISOString().slice(0, 10);
      const end = new Date();
      const start = new Date(end.getTime() - 365 * 86400000);
      const [list, top] = await Promise.all([
        call('get_creatives', { accountId }),
        // Spend is a bonus: without it the ad counts still show.
        call('get_overview_top_ads', { accountId, dateRange: { start: day(start), end: day(end) }, limit: 12 }).catch(() => null),
      ]);
      // On a LinkedIn error the action still answers 200, with LinkedIn's error body.
      if (!Array.isArray(list?.elements) || list.serviceErrorCode || Number(list.status) >= 400) {
        throw new Error(list?.message || 'LinkedIn did not return the ads');
      }
      return adsByPost(list.elements, top?.ads ?? []);
    },
  });
}
