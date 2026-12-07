import { useCallback, useEffect, useState } from 'react';
import { supabase } from '@/integrations/supabase/client';

/** Tabs built on full-access-only edge actions (budgets, MoltSets): never part of custom access. */
export const FULL_ACCESS_ONLY_TABS = ['budget_pacing', 'prospect_finder', 'account_health'];

/** Tabs on the shared account budgets: Pipelight team members ("pipelighter") and admins only. */
export const PIPELIGHTER_TABS = ['budget_pacing'];

export interface MemberAccess {
  status: 'active' | 'blocked';
  /** null = every tab */
  allowedViews: string[] | null;
  /** Per-user features ticked on the Admin page: 'connect_claude', 'google_ads', 'pipelighter' */
  features: string[];
  isAdmin: boolean;
}

/**
 * Which tabs the signed-in LinkedIn user may see (member_access table, resolved
 * by the edge function from the token). Tabs are hidden here; blocking and the
 * Google Ads gate are enforced server-side.
 */
export function useMemberAccess(accessToken: string | null) {
  const [access, setAccess] = useState<MemberAccess | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    setAccess(null);
    setFailed(false);
    if (!accessToken) return;
    let cancelled = false;
    supabase.functions
      .invoke('linkedin-api', { body: { action: 'get_my_access', accessToken } })
      .then(({ data, error }) => {
        if (cancelled) return;
        if (error || !data) {
          // Fail closed: showing every tab to a client on a network error is worse than a retry.
          console.error('[access] get_my_access failed:', error);
          setFailed(true);
          return;
        }
        setAccess({
          status: data.status === 'blocked' ? 'blocked' : 'active',
          allowedViews: Array.isArray(data.allowedViews) ? data.allowedViews : null,
          features: Array.isArray(data.features) ? data.features : [],
          isAdmin: !!data.isAdmin,
        });
      });
    return () => {
      cancelled = true;
    };
  }, [accessToken, attempt]);

  const canView = useCallback(
    (tab: string) =>
      !!access &&
      (PIPELIGHTER_TABS.includes(tab)
        ? access.isAdmin || access.features.includes('pipelighter')
        : !access.allowedViews || (access.allowedViews.includes(tab) && !FULL_ACCESS_ONLY_TABS.includes(tab))),
    [access],
  );

  return {
    access,
    failed,
    retry: () => setAttempt((n) => n + 1),
    isLoading: !!accessToken && access === null && !failed,
    fullAccess: !!access && !access.allowedViews,
    hasFeature: (feature: string) => !!access?.features.includes(feature),
    canView,
  };
}
