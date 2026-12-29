import { createClient } from '@supabase/supabase-js';

/**
 * ThoughtOS (repo social-scribe-safe) keeps its own Supabase project. The Posts space
 * reads it as the signed-in ThoughtOS user, so its row-level security decides what shows.
 */
export const THOUGHTOS_URL = 'https://vstuoqlvakfvrowpxsae.supabase.co';
/** Where people open ThoughtOS itself; invite links live here. */
export const THOUGHTOS_SITE = 'https://social-scribe-safe.lovable.app';
// The public anon key, the same one ThoughtOS ships in its own page.
const THOUGHTOS_ANON_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InZzdHVvcWx2YWtmdnJvd3B4c2FlIiwicm9sZSI6ImFub24iLCJpYXQiOjE3Njg4MjA2NjksImV4cCI6MjA4NDM5NjY2OX0.iRhYp6CBAld3KwqzpWMs5-CKTaAXcb9AFdwbmL15QWc';

const FUNCTIONS = ['create-document', 'rewrite-section', 'structure-post', 'linkedin-post'];
const INSERTS = ['documents', 'document_sections', 'post_edit_history'];
const POST_EDITS = ['content', 'publisher_name', 'publisher_role', 'linkedin_url'];
const SECTION_EDITS = ['content', 'publisher_id'];
/** Roles Buddy may give. Owner is left out: ThoughtOS's database does not let owners write. */
export const MEMBER_ROLES = ['member', 'creator', 'admin'];
const DRAFT_COLUMNS = [
  'id', 'content', 'status', 'scheduled_date', 'publisher_name', 'publisher_role', 'linkedin_url', 'created_by', 'document_id', 'workspace_id',
];

/**
 * Everything Buddy may ask of ThoughtOS: sign-in, table reads, the three AI writing calls,
 * publishing one post, changing or deleting one published post, saving new drafts, and changing a post's text or writer. Anything
 * else (scheduling, deleting a post's row, changing a status) is refused before it is sent. One
 * document can be deleted by its id, after its posts are detached from it. One person's role
 * can be changed, or their access removed, by the id of their membership.
 */
export function isAllowedRequest(url: string, method: string, body?: unknown): boolean {
  const path = new URL(url).pathname;
  const verb = method.toUpperCase();
  if (path.startsWith('/auth/v1/')) return true;
  const fn = path.match(/^\/functions\/v1\/([\w-]+)$/)?.[1];
  if (fn) return verb === 'POST' && FUNCTIONS.includes(fn);
  const table = path.match(/^\/rest\/v1\/(\w+)$/)?.[1];
  if (!table) return false;
  if (verb === 'GET' || verb === 'HEAD') return true;
  const oneRow = /^eq\.[\w-]+$/.test(new URL(url).searchParams.get('id') ?? '');
  if (verb === 'DELETE') return oneRow && (table === 'documents' || table === 'workspace_members');
  if (verb === 'POST' && INSERTS.includes(table)) return true;
  if (!['posts', 'document_sections', 'workspace_members'].includes(table)) return false;
  let rows: Record<string, unknown>[];
  try {
    rows = [JSON.parse(String(body))].flat();
  } catch {
    return false;
  }
  const only = (columns: string[]) => rows.every((r) => Object.keys(r).length > 0 && Object.keys(r).every((k) => columns.includes(k)));
  if (table === 'workspace_members') return verb === 'PATCH' && oneRow && only(['role']) && rows.every((r) => MEMBER_ROLES.includes(String(r.role)));
  if (verb === 'PATCH') return table === 'posts' ? only(POST_EDITS) || only(['document_id']) : only(SECTION_EDITS);
  return verb === 'POST' && only(DRAFT_COLUMNS) && rows.every((r) => r.status === 'draft');
}

const guardedFetch: typeof fetch = (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
  if (!isAllowedRequest(url, method, init?.body)) return Promise.reject(new Error('Buddy cannot do this in ThoughtOS yet'));
  return fetch(input, init);
};

export const thoughtos = createClient(THOUGHTOS_URL, THOUGHTOS_ANON_KEY, {
  global: { fetch: guardedFetch },
  auth: {
    // Its own key, so it never touches Buddy's session.
    storageKey: 'thoughtos-auth',
    persistSession: true,
    autoRefreshToken: true,
    detectSessionInUrl: false,
  },
});
