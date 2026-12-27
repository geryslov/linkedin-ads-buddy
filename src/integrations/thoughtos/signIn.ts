import { THOUGHTOS_URL, thoughtos } from './client';

/**
 * Must be on ThoughtOS's list of allowed redirect URLs. It is a static page, not an app
 * route: Buddy's own Supabase client reads tokens out of the URL, fails on a ThoughtOS
 * token, and would sign the user out of Buddy.
 */
export const CALLBACK_PATH = '/thoughtos-callback.html';
export const CALLBACK_CHANNEL = 'thoughtos-sign-in';

export function friendlySignInError(raw: string): string {
  if (raw === 'NO_ACCOUNT') return 'This LinkedIn user has no ThoughtOS account yet. Ask for an invite.';
  if (/cancel/i.test(raw)) return 'LinkedIn sign-in was cancelled.';
  return raw;
}

/** Opens ThoughtOS's LinkedIn sign-in in a popup. Resolves once the session is stored. */
export function signInToThoughtOS(): Promise<void> {
  const returnUrl = `${window.location.origin}${CALLBACK_PATH}`;
  const popup = window.open(
    `${THOUGHTOS_URL}/functions/v1/linkedin-auth/start-sso?return_url=${encodeURIComponent(returnUrl)}`,
    'thoughtos-sign-in',
    'width=600,height=700,popup=1',
  );
  if (!popup) return Promise.reject(new Error('Allow popups for this site, then try again.'));

  return new Promise((resolve, reject) => {
    const channel = new BroadcastChannel(CALLBACK_CHANNEL);
    let received = false;
    const finish = (error?: Error) => {
      clearInterval(timer);
      channel.close();
      if (error) reject(error);
      else resolve();
    };
    channel.onmessage = async ({ data }) => {
      if (received) return;
      received = true;
      if (!data?.access_token || !data?.refresh_token) {
        return finish(new Error(friendlySignInError(data?.error || 'Sign-in did not finish. Try again.')));
      }
      const { error } = await thoughtos.auth.setSession({
        access_token: data.access_token,
        refresh_token: data.refresh_token,
      });
      finish(error ? new Error(error.message) : undefined);
    };
    const timer = setInterval(() => {
      if (received) return;
      // ThoughtOS reports its own errors on <origin>/auth?sso_error=…
      try {
        const err = new URLSearchParams(popup.location.search).get('sso_error');
        if (err) {
          popup.close();
          return finish(new Error(friendlySignInError(err)));
        }
      } catch {
        /* still on LinkedIn or ThoughtOS */
      }
      if (popup.closed) {
        // The callback page posts its message right before it closes.
        received = true;
        setTimeout(() => thoughtos.auth.getSession().then(({ data }) =>
          finish(data.session ? undefined : new Error('The sign-in window was closed before it finished.'))), 300);
      }
    }, 500);
  });
}
