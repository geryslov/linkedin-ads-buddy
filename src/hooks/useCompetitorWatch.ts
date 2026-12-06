import { useCallback, useEffect, useRef, useState } from 'react';
import { supabase } from '@/integrations/supabase/client';

export interface WatchedAd {
  watch_id: number;
  ad_url: string;
  ad_id: number | null;
  format: string;
  first_impression_at: string | null;
  last_impression_at: string | null;
  impressions_from: number | null;
  impressions_to: number | null;
  locations: string[] | null;
  first_seen_at: string;
  is_new: boolean;
}

export interface Watch {
  id: number;
  advertiser_name: string;
  advertiser_url: string | null;
  created_at: string;
  last_checked_at: string | null;
  last_error: string | null;
  logoUrl: string | null;
  website: string | null;
  newCount: number;
  ads: WatchedAd[];
}

export interface AdvertiserCandidate {
  advertiserName: string;
  advertiserUrl: string;
  ads: number;
}

const STALE_MS = 20 * 60 * 60 * 1000;
// Each check reads up to 4 Ad Library pages; the library allows ~10 calls a
// minute for the whole app, so competitors are checked one at a time, spaced out.
const CHECK_SPACING_MS = 30_000;
// One check loop per account per browser tab, even if several components mount the hook.
const running = new Set<string>();
const CHANGED = 'competitor-watch-changed';

async function call<T>(action: string, accessToken: string, params: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.functions.invoke('linkedin-api', { body: { action, accessToken, params } });
  if (error) {
    let message = error.message;
    try {
      const body = await (error as { context?: Response }).context?.json();
      if (body?.error) message = body.error;
    } catch { /* keep the generic message */ }
    throw new Error(message);
  }
  if (data?.error) throw new Error(data.error);
  return data as T;
}

const isStale = (w: Watch) => !w.last_checked_at || Date.now() - Date.parse(w.last_checked_at) > STALE_MS;

/**
 * An account's watched competitors. With `autoCheck`, competitors not checked in
 * the last 20 hours are checked in the background (on visit, at most daily).
 */
export function useCompetitorWatch(accessToken: string | null, accountId: string | null, { autoCheck = false } = {}) {
  const [watches, setWatches] = useState<Watch[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState<number | null>(null);
  const alive = useRef(true);

  const load = useCallback(async () => {
    if (!accessToken || !accountId) return null;
    try {
      const d = await call<{ watches: Watch[] }>('get_competitor_watch', accessToken, { accountId });
      if (alive.current) { setWatches(d.watches); setError(null); }
      return d.watches;
    } catch (e) {
      if (alive.current) setError(e instanceof Error ? e.message : 'Could not load competitors');
      return null;
    }
  }, [accessToken, accountId]);

  const checkStale = useCallback(async (list: Watch[] | null, force = false) => {
    if (!accessToken || !accountId || !list || running.has(accountId)) return;
    const due = list.filter((w) => force || isStale(w));
    if (!due.length) return;
    running.add(accountId);
    try {
      for (let i = 0; i < due.length; i++) {
        if (i > 0) await new Promise((r) => setTimeout(r, CHECK_SPACING_MS));
        if (alive.current) setChecking(due[i].id);
        const r = await call<{ rateLimited?: boolean }>('check_competitor_watch', accessToken, { accountId, watchId: due[i].id, force }).catch(() => null);
        // Every mounted instance for this account (tab + background checker) reloads.
        window.dispatchEvent(new CustomEvent(CHANGED, { detail: accountId }));
        if (r?.rateLimited) break; // the next visit picks up the rest
      }
    } finally {
      running.delete(accountId);
      if (alive.current) setChecking(null);
    }
  }, [accessToken, accountId]);

  useEffect(() => {
    alive.current = true;
    setWatches(null);
    load().then((list) => autoCheck && checkStale(list));
    const onChange = (e: Event) => { if ((e as CustomEvent).detail === accountId) load(); };
    window.addEventListener(CHANGED, onChange);
    return () => { alive.current = false; window.removeEventListener(CHANGED, onChange); };
  }, [load, checkStale, autoCheck, accountId]);

  const add = useCallback(async (advertiser: string, advertiserUrl?: string, { check = true } = {}) => {
    if (!accessToken || !accountId) return { candidates: null as AdvertiserCandidate[] | null };
    const d = await call<{ needsPick?: boolean; candidates?: AdvertiserCandidate[]; watch?: Watch }>(
      'add_competitor_watch', accessToken, { accountId, advertiser, advertiserUrl },
    );
    if (d.needsPick) return { candidates: d.candidates ?? [] };
    const list = await load();
    // Baseline the new competitor right away (bulk adds baseline once, at the end).
    if (check && d.watch) checkStale(list?.filter((w) => w.id === d.watch!.id) ?? null);
    return { candidates: null };
  }, [accessToken, accountId, load, checkStale]);

  /** Check every competitor that has never been checked or is stale. */
  const checkPending = useCallback(async () => {
    checkStale(await load());
  }, [load, checkStale]);

  const remove = useCallback(async (watchId: number) => {
    if (!accessToken || !accountId) return;
    await call('remove_competitor_watch', accessToken, { accountId, watchId });
    await load();
  }, [accessToken, accountId, load]);

  const markSeen = useCallback(async (watchId?: number) => {
    if (!accessToken || !accountId) return;
    await call('mark_competitor_ads_seen', accessToken, { accountId, watchId });
    await load();
  }, [accessToken, accountId, load]);

  const checkNow = useCallback((watchId: number) => {
    checkStale(watches?.filter((w) => w.id === watchId) ?? null, true);
  }, [watches, checkStale]);

  return { watches, error, checking, add, remove, markSeen, checkNow, checkPending, reload: load };
}
