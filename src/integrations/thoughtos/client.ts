import { createClient } from '@supabase/supabase-js';

/**
 * ThoughtOS (repo social-scribe-safe) keeps its own Supabase project. The Posts space
 * reads it as the signed-in ThoughtOS user, so its row-level security decides what shows.
 */
export const THOUGHTOS_URL = 'https://vstuoqlvakfvrowpxsae.supabase.co';
// The public anon key, the same one ThoughtOS ships in its own page.
const THOUGHTOS_ANON_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InZzdHVvcWx2YWtmdnJvd3B4c2FlIiwicm9sZSI6ImFub24iLCJpYXQiOjE3Njg4MjA2NjksImV4cCI6MjA4NDM5NjY2OX0.iRhYp6CBAld3KwqzpWMs5-CKTaAXcb9AFdwbmL15QWc';

/** The trial is read only: anything but sign-in and table reads is refused before it is sent. */
export function isReadOnlyRequest(url: string, method: string): boolean {
  const path = new URL(url).pathname;
  if (path.startsWith('/auth/v1/')) return true;
  return path.startsWith('/rest/v1/') && !path.startsWith('/rest/v1/rpc/') && ['GET', 'HEAD'].includes(method.toUpperCase());
}

const readOnlyFetch: typeof fetch = (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
  if (!isReadOnlyRequest(url, method)) return Promise.reject(new Error('The Posts space is read only for now'));
  return fetch(input, init);
};

export const thoughtos = createClient(THOUGHTOS_URL, THOUGHTOS_ANON_KEY, {
  global: { fetch: readOnlyFetch },
  auth: {
    // Its own key, so it never touches Buddy's session.
    storageKey: 'thoughtos-auth',
    persistSession: true,
    autoRefreshToken: true,
    detectSessionInUrl: false,
  },
});
