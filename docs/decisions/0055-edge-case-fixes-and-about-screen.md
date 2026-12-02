# ADR 0055: Fixes for the three riskiest edge cases, and "How this ERP was built"

**Status:** accepted (2026-12-02, operator direction; options chosen by the operator)

- **1. Unrecorded usage ("ghost stock"): count variance alerts.**
  - `get_count_variance_alerts` lists posted stock-count lines from the last 14 days where the counted quantity differs from the expected (system) quantity by more than 10%, or anything counted where none was expected, with the difference in units, % and $.
  - Shown on the Overview to managers (own locations) and the owner as "Count differences to look into". Employees: none.
  - The operator chose alerts only; there is no daily spot-count routine.
- **2a. Receipt keyed with the wrong cost: price check at receiving.**
  - A pack cost more than 50% above or below the purchase order's pack cost needs an explicit acknowledgement (`p_acknowledge_price_check`), like an over-receipt, and is recorded in the audit log.
  - Receiving is already manager-only, so the acknowledgement is the manager's own (no second PIN). Over-receipt keeps its existing acknowledgement.
- **2b. Receipt correction.**
  - `correct_receipt_line` (manager of the location; reason and note required; idempotent) corrects a posted line's packs and/or pack cost.
  - The original receipt line is never edited. A `receipt_corrections` row (append-only) links the change.
  - Two ledger movements on the lot re-enter the remaining stock at the corrected cost and reverse it at the old cost.
  - The weighted average absorbs the same value change, and the PO's received packs and status follow.
  - Invoice matching and matchable receipt lines use the corrected figures.
  - Limits:
    - only stock still in the lot and not reserved can be taken back (otherwise: use a stock count);
    - the cost difference on stock already used stays in past COGS and is recorded on the correction (`already_issued_cost_difference_cents`).
- **3. Reserved lot expiring before cooking: prevent and warn.**
  - An order's due date is its requested pickup day (website), else today.
  - Reservation (FEFO, unchanged otherwise) now uses only lots still good on the due date, and the availability check counts only those. `insufficient_stock` then says "still good on <date>".
  - The website menu's availability still counts today's eligible stock, so a later-day order can be refused at placement with that message.
  - `get_expiry_warnings` (kitchen staff and managers) lists accepted orders holding stock that expires before the order is due, or today or tomorrow; the kitchen card shows the warning.
- **"How this ERP was built".**
  - A screen for managers and the owner, last tab after Settings (`#/about`). It describes Claude Code (Anthropic) building the system, the Ask the ERP assistant (Claude API via a Supabase Edge Function), and the services: Supabase (database, Auth, API, Edge Function, logs), GitHub (code, pull requests, CI checks and their logs, Pages, the demo setup workflow) and Vercel (website).
  - A fixed snapshot dated 2026-12-02 (operator decision: no live data).
- **Where.** Migration `0034_edge_case_fixes.sql` (schema version 34); Overview, Purchasing (receive form, "Correct a receipt…"), Kitchen; `src/pages/AboutPage.tsx`.
- **Tests.**
  - `supabase/tests/016_edge_case_fixes.test.sql`;
  - `tests/integration/demo/edge-case-fixes.test.ts`;
  - `tests/unit/edge-case-fixes.test.tsx`;
  - `tests/e2e/about-and-alerts.spec.ts`.
