# ADR 0048: Title bar band, no data-mode banner, "Financial Dashboard"

**Status:** accepted (2026-11-30, operator direction)

- The full-width data-mode banner ("DEMO — synthetic data" / "PILOT — real data") is removed from the staff app header and the sign-in page. This supersedes the banner rule in CLAUDE.md §8 (the CLAUDE.md text is left for the operator to update). `app_settings.data_mode` still drives every server-side behavior (tender type, gates, importers); only the banner is gone. Report screens keep their data-source label.
- The top row of the header (company name, location, signed-in user and role, sign out) now sits on a neutral dark slate band (`bg-slate-800`, white text) that matches the app's slate palette. The main navigation stays on white below it.
- The "Dashboard" navigation tab and page heading are renamed "Financial Dashboard". The route (`#/dashboard`) is unchanged.
- The public pickup website (`/site`) is unaffected.
