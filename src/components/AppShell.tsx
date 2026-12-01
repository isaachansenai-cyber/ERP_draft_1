import { Suspense, useEffect, useState } from 'react';
import { NavLink, Outlet, useLocation } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { navFor } from '../lib/nav';
import { EXPECTED_SCHEMA_VERSION, useSchemaStatus } from '../lib/schemaVersion';
import { useOnlineStatus } from '../lib/useOnlineStatus';
import { AssistantLauncher } from './AssistantPanel';
import { ErrorBoundary } from './ErrorBoundary';
import { Button, Loading } from './ui';

/** Warns when the app and its database are from different releases (ADR 0036). */
export function SchemaBanner() {
  const status = useSchemaStatus();
  if (!status.data || status.data.state === 'ok') return null;
  return (
    <div
      role="alert"
      data-testid="schema-banner"
      className="bg-red-800 px-4 py-2 text-center text-sm font-semibold text-white"
    >
      {status.data.state === 'database_behind'
        ? `Database out of date: this app needs database version ${EXPECTED_SCHEMA_VERSION}, but the connected database is at ${status.data.database ?? 'an earlier version (before 24)'}. Some screens will not load and nothing they show is saved. An operator must apply the latest migrations (demo: run "Demo project setup").`
        : 'A newer version of this app is available. Reload the page to update it.'}
    </div>
  );
}

export function OfflineBanner() {
  const online = useOnlineStatus();
  if (online) return null;
  return (
    <div role="alert" className="bg-red-700 px-4 py-2 text-center text-sm font-semibold text-white">
      No connection — nothing was saved. Posting is disabled until the connection returns.
    </div>
  );
}

export function AppShell() {
  const { context, selectedLocation, selectLocation, signOut } = useAuth();
  const roles = context?.roles ?? [];
  // Same rule as the managers-only screens: the assistant is for managers and the owner (ADR 0050).
  const showAssistant = Boolean(selectedLocation && selectedLocation.role !== 'employee');
  // Phones (below 640 px, ADR 0052): location, account and screen links fold into a Menu button.
  const [menuOpen, setMenuOpen] = useState(false);
  const { pathname } = useLocation();
  useEffect(() => setMenuOpen(false), [pathname]);
  useEffect(() => {
    if (!menuOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [menuOpen]);
  return (
    <div className="min-h-screen bg-slate-50 text-slate-950">
      <SchemaBanner />
      <OfflineBanner />
      <header className="border-b border-slate-300 bg-white">
        <div data-testid="title-bar" className="bg-slate-800 text-white">
          <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-3 px-4 py-3">
            <p className="mr-auto text-base font-bold sm:text-lg">
              {context?.company_name ?? 'Meats Around the World'}
            </p>
            <button
              type="button"
              aria-expanded={menuOpen}
              aria-controls="account-menu main-nav"
              onClick={() => setMenuOpen((o) => !o)}
              className="min-h-11 rounded-md border border-white/50 px-4 text-sm font-semibold hover:bg-slate-700 focus-visible:outline focus-visible:outline-4 focus-visible:outline-amber-500 sm:hidden"
            >
              {menuOpen ? 'Close menu' : 'Menu'}
            </button>
            <div
              id="account-menu"
              className={`${menuOpen ? 'flex' : 'hidden'} w-full flex-wrap items-center gap-3 sm:flex sm:w-auto`}
            >
              {roles.length > 0 ? (
                <div className="flex items-center gap-2">
                  <label htmlFor="location-select" className="text-sm font-semibold">
                    Location
                  </label>
                  <select
                    id="location-select"
                    className="min-h-11 rounded-md border border-slate-500 bg-white px-3 text-base text-slate-950 focus-visible:outline focus-visible:outline-4 focus-visible:outline-amber-500"
                    value={selectedLocation?.location_id ?? ''}
                    onChange={(e) => selectLocation(e.target.value)}
                  >
                    {roles.map((r) => (
                      <option key={r.location_id} value={r.location_id}>
                        {r.location_name}
                      </option>
                    ))}
                  </select>
                </div>
              ) : null}
              <p className="text-sm" data-testid="signed-in-as">
                <span className="font-semibold">{context?.employee?.display_name ?? 'Signed in'}</span>
                {selectedLocation ? (
                  <span className="ml-2 rounded bg-slate-200 px-2 py-0.5 text-xs font-bold uppercase text-slate-900">
                    {selectedLocation.role}
                  </span>
                ) : null}
              </p>
              <Button variant="secondary" onClick={() => void signOut()}>
                Sign out
              </Button>
            </div>
          </div>
        </div>
        <nav
          id="main-nav"
          aria-label="Main"
          className={`${menuOpen ? 'flex' : 'hidden'} mx-auto max-w-6xl flex-col px-4 py-1 sm:flex sm:flex-row sm:flex-wrap sm:gap-1 sm:py-0`}
        >
          {navFor(selectedLocation?.role).map((n) => (
            <NavLink
              key={n.to}
              to={n.to}
              end={n.end}
              className={({ isActive }) =>
                `inline-flex min-h-11 items-center border-l-4 px-3 sm:border-b-4 sm:border-l-0 text-sm font-semibold focus-visible:outline focus-visible:outline-4 focus-visible:outline-amber-500 ${isActive ? 'border-emerald-800 text-emerald-900' : 'border-transparent text-slate-700 hover:text-slate-950'}`
              }
            >
              {n.label}
            </NavLink>
          ))}
        </nav>
      </header>
      <main className="mx-auto max-w-6xl px-4 py-6">
        {/* A new boundary per screen: a failure on one screen does not follow you to the next. */}
        <ErrorBoundary key={pathname} pos={pathname.startsWith('/pos')}>
          <Suspense fallback={<Loading label="Loading screen…" />}>
            <Outlet />
          </Suspense>
        </ErrorBoundary>
      </main>
      {showAssistant ? <AssistantLauncher /> : null}
    </div>
  );
}
