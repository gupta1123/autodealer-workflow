'use client';
import { useEffect, type ReactNode } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { canAccess } from '@autodealer/shared/lib/access';
import { firstAccessiblePage, pagePermissions } from '@autodealer/shared/lib/access-routes';
import { useAccess } from './AccessProvider';

export function AccessBoundary({ children }: { children: ReactNode }) {
  const { snapshot, loading, error, refresh, enforcementRequired } = useAccess();
  const pathname = usePathname();
  const router = useRouter();
  const landingPage = snapshot ? firstAccessiblePage(permission => canAccess(snapshot, permission)) : null;
  useEffect(() => {
    if (enforcementRequired && !loading && pathname === '/' && landingPage && landingPage !== '/') router.replace(landingPage);
  }, [enforcementRequired, loading, pathname, landingPage, router]);
  // Sharing is deliberately gated in SQL until legacy resource enforcement is complete.
  if (snapshot?.member.must_change_password) return <p role="status" className="p-8">Please change your temporary password to continue.</p>;
  const enforcing = enforcementRequired;
  if (!enforcing) return children;
  if (loading) return <p role="status" className="p-8">Checking access…</p>;
  if (!snapshot) return (
    <section className="p-8">
      <p role="alert" className="text-sm text-slate-700">{error || 'Select an organization to continue.'}</p>
      <button
        type="button"
        onClick={() => void refresh()}
        className="mt-3 inline-flex items-center rounded-md border border-slate-300 bg-white px-3.5 py-1.5 text-sm font-medium text-slate-900 shadow-xs hover:bg-slate-50"
      >
        Check again
      </button>
    </section>
  );
  if (pathname === '/' && landingPage && landingPage !== '/') return <p role="status" className="p-8">Opening your workspace…</p>;
  const required = pagePermissions(pathname);
  if (required.length && !required.some(permission => canAccess(snapshot, permission))) return <section className="p-8"><h1 className="text-xl font-semibold">You don’t have access to this area</h1><p className="mt-2">Ask your administrator to review your role and module access.</p></section>;
  // Changing scope remounts page state, preventing an old response from repopulating it.
  return <div key={`${snapshot.member.user_id}:${snapshot.organizationId}:${snapshot.revision}`} className="contents">{children}</div>;
}
