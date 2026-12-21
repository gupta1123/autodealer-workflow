'use client';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import type { AccessSnapshot } from '@autodealer/shared/lib/access';
import { apiFetch } from '@/lib/api-client';
import { consumeAccessEvents } from '@/lib/access-live';

type State = {
  snapshot: AccessSnapshot | null; loading: boolean; error: string | null;
  enforcementRequired: boolean;
  organizations: Array<{ id: string; name: string }>;
  refresh: () => Promise<void>; selectOrganization: (id: string) => void;
};
const Context = createContext<State>({ snapshot: null, loading: true, error: null, enforcementRequired: false, organizations: [], refresh: async () => {}, selectOrganization: () => {} });

function sameOrganizations(
  prev: State['organizations'],
  next: State['organizations'],
) {
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i++) {
    if (prev[i].id !== next[i].id || prev[i].name !== next[i].name) return false;
  }
  return true;
}

function AccessPasswordRedirectGuard({ passwordRequired }: { passwordRequired: boolean }) {
  const pathname = usePathname();
  const router = useRouter();
  useEffect(() => {
    if (passwordRequired && pathname !== '/account/change-password' && !pathname.startsWith('/auth/')) {
      router.replace('/account/change-password');
    }
  }, [passwordRequired, pathname, router]);
  return null;
}

const FOCUS_REFRESH_THROTTLE_MS = 10_000;
const ACCESS_FETCH_TIMEOUT_MS = 15_000;
const INITIAL_RETRY_DELAYS_MS = [1_500, 3_000, 5_000];
const ERROR_RECOVERY_RETRY_MS = 10_000;

export function AccessProvider({ children }: { children: ReactNode }) {
  const [snapshot, setSnapshot] = useState<AccessSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [enforcementRequired,setEnforcementRequired]=useState(process.env.NEXT_PUBLIC_TEAM_ACCESS_ENFORCEMENT==='true');
  const [organizations, setOrganizations] = useState<State['organizations']>([]);
  const running = useRef(false), generation = useRef(0), revision = useRef(''), available = useRef(false), live = useRef(false);
  const lastFetchedAt = useRef(0);
  const initialRetryCount = useRef(0);
  const waiting = useRef<Array<()=>void>>([]);
  const mounted = useRef(true);
  const currentRevision = useRef(0);
  const retry = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const invalidate = useCallback(() => {
    window.dispatchEvent(new CustomEvent('kalika-access-invalidated'));
    window.dispatchEvent(new CustomEvent('kalika:tally-status-invalidated'));
  }, []);
  const runRefresh = useCallback(async (options?: { forceNew?: boolean }) => {
    const forceNew = options?.forceNew === true;
    if (forceNew) initialRetryCount.current = 0;
    if (running.current) {
      // Only explicit mutations (org switch, auth change, direct refresh() calls)
      // need to supersede an in-flight read; background focus/timer polls coalesce.
      if (forceNew) generation.current++;
      return new Promise<void>(resolve=>waiting.current.push(resolve));
    }
    running.current = true; const version = generation.current;
    clearTimeout(retry.current);
    let deferLoadingClear = false;
    // A transient timeout, network glitch, or 5xx server restart keeps any
    // already-verified access on screen and retries automatically. On initial
    // load (no snapshot yet), retry several times with short backoff before
    // surfacing an error — and keep auto-recovering in the background afterward.
    const scheduleTransientRetry = () => {
      if (revision.current) {
        retry.current = setTimeout(() => { if (mounted.current && document.visibilityState === 'visible') void runRefresh(); }, 5000);
        return true;
      }
      const attempt = initialRetryCount.current;
      if (attempt < INITIAL_RETRY_DELAYS_MS.length) {
        initialRetryCount.current = attempt + 1;
        deferLoadingClear = true;
        retry.current = setTimeout(() => { if (mounted.current) void runRefresh(); }, INITIAL_RETRY_DELAYS_MS[attempt]);
        return true;
      }
      retry.current = setTimeout(() => { if (mounted.current && document.visibilityState === 'visible') void runRefresh(); }, ERROR_RECOVERY_RETRY_MS);
      return false;
    };
    try {
      const response = await apiFetch('/api/access/me', { cache: 'no-store', signal: AbortSignal.timeout(ACCESS_FETCH_TIMEOUT_MS) });
      if (!response.ok && ![401, 403, 404].includes(response.status)) {
        if (version !== generation.current) return;
        if (scheduleTransientRetry()) return;
        available.current = response.status !== 503;
        invalidate();
        setSnapshot(null);
        setOrganizations(prev => prev.length ? [] : prev);
        setError('Could not verify access. Try again.');
        return;
      }
      const data = await response.json().catch(() => null);
      if (version !== generation.current) return;
      if (!data || typeof data !== 'object') {
        if (scheduleTransientRetry()) return;
        invalidate(); setSnapshot(null); setError('Could not verify access. Try again.');
        return;
      }
      lastFetchedAt.current = Date.now();
      initialRetryCount.current = 0;
      if(data.sharingEnabled||data.enforcementRequired)setEnforcementRequired(true);
      if (!response.ok) {
        available.current = response.status !== 503;
        if (revision.current) invalidate();
        revision.current = ''; currentRevision.current = 0;
        setSnapshot(null);
        setOrganizations(prev => prev.length ? [] : prev);
        setError(data.error || data.reason || 'Team access is unavailable.'); return;
      }
      available.current = true;
      const nextOrgs: State['organizations'] = data.organizations || [];
      setOrganizations(prev => sameOrganizations(prev, nextOrgs) ? prev : nextOrgs);
      setError(null);
      if (data.selectionRequired) { if (revision.current) invalidate(); revision.current = ''; setSnapshot(null); return; }
      const key = data.member.user_id + ':' + data.organizationId + ':' + data.revision;
      const unchanged = revision.current === key;
      if (revision.current && !unchanged) invalidate();
      revision.current = key; currentRevision.current = data.revision;
      setSnapshot(previous => previous && unchanged ? previous : data);
    } catch {
      if (version === generation.current && !scheduleTransientRetry()) { invalidate(); setSnapshot(null); setError('Could not verify access. Try again.'); }
    } finally {
      running.current = false;
      if (version === generation.current || !mounted.current) {
        if (mounted.current && !deferLoadingClear) setLoading(false);
        for(const resolve of waiting.current.splice(0))resolve();
      } else void runRefresh();
    }
  }, [invalidate]);
  const refresh = useCallback(() => { setLoading(true); setError(null); return runRefresh({ forceNew: true }); }, [runRefresh]);
  useEffect(() => {
    mounted.current=true;
    void runRefresh();
    const onFocus = () => {
      if (document.visibilityState !== 'visible') return;
      if (revision.current && Date.now() - lastFetchedAt.current < FOCUS_REFRESH_THROTTLE_MS) return;
      void runRefresh();
    };
    const onOnline = () => {
      if (document.visibilityState !== 'visible') return;
      if (!revision.current) initialRetryCount.current = 0;
      void runRefresh();
    };
    const onAccessChanged = () => { if (document.visibilityState === 'visible') void runRefresh({ forceNew: true }); };
    const authChanged = () => { generation.current++; revision.current = ''; lastFetchedAt.current = 0; initialRetryCount.current = 0; setSnapshot(null); setLoading(true); invalidate(); void runRefresh({ forceNew: true }); };
    window.addEventListener('focus', onFocus); window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onFocus);
    window.addEventListener('kalika-access-changed', onAccessChanged);
    window.addEventListener('kalika-auth-changed', authChanged);
    const timer = setInterval(() => {
      if (available.current && !live.current && document.visibilityState === 'visible') void runRefresh();
    }, 30000);
    return () => {
      mounted.current=false;
      generation.current++; clearInterval(timer); clearTimeout(retry.current);
      window.removeEventListener('focus', onFocus); window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onFocus);
      window.removeEventListener('kalika-access-changed', onAccessChanged);
      window.removeEventListener('kalika-auth-changed', authChanged);
    };
  }, [runRefresh, invalidate]);
  const org = snapshot?.organizationId, user = snapshot?.member.user_id, passwordRequired = Boolean(snapshot?.member.must_change_password);
  useEffect(() => {
    if (!org || !user || passwordRequired) return;
    const controller = new AbortController(); let reconnect: ReturnType<typeof setTimeout> | undefined;
    const connect = async () => {
      // The server ends each stream after ~25 s (proxies cut long requests)
      // with a "reconnect" event: reconnect at once. Any other end is a
      // failure: re-check access and retry after a pause.
      let rotated = false;
      try {
        const response = await apiFetch('/api/access/events', { signal: controller.signal, headers: { 'X-Kalika-Organization': org } });
        await consumeAccessEvents(response, (type, data) => {
          if (controller.signal.aborted) return;
          if (type === 'transport') live.current = data.online === true;
          if (type === 'reconnect') rotated = true;
          if (type === 'access_revoked' || (type === 'access_changed' && Number(data.revision) > currentRevision.current)) void runRefresh({ forceNew: true });
        });
      } catch { /* durable snapshot fallback remains active */ }
      finally {
        if (!controller.signal.aborted) {
          if (rotated) void connect();
          else {
            live.current = false;
            reconnect = setTimeout(() => {
              if (document.visibilityState === 'visible') void runRefresh();
              void connect();
            }, 15000);
          }
        }
      }
    };
    void connect();
    return () => { controller.abort(); if (reconnect) clearTimeout(reconnect); live.current = false; };
  }, [org, user, passwordRequired, runRefresh]);
  const selectOrganization = useCallback((id: string) => {
    if (!organizations.some(o => o.id === id)) return;
    generation.current++; lastFetchedAt.current = 0; initialRetryCount.current = 0; sessionStorage.setItem('kalika-access-organization', id);
    setSnapshot(null); setLoading(true); invalidate(); void runRefresh({ forceNew: true });
  }, [organizations, runRefresh, invalidate]);
  const contextValue = useMemo<State>(
    () => ({ snapshot, loading, error, enforcementRequired, organizations, refresh, selectOrganization }),
    [snapshot, loading, error, enforcementRequired, organizations, refresh, selectOrganization],
  );
  return (
    <Context.Provider value={contextValue}>
      {passwordRequired ? <AccessPasswordRedirectGuard passwordRequired={passwordRequired} /> : null}
      {children}
    </Context.Provider>
  );
}
export const useAccess = () => useContext(Context);
