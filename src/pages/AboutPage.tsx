// How this ERP was built: the AI and the services behind it (ADR 0055). A fixed
// snapshot written on 2026-12-02; nothing here is read from the database.
// Managers and the owner only.

const SNAPSHOT_DATE = '2026-12-02';

const FACTS: Array<[string, string]> = [
  ['Work started', '2026-11-12'],
  ['Pull requests merged', 'about 30'],
  ['Database migrations', '34'],
  ['Database tables', '83 (80 public, 3 private)'],
  ['Database functions the app calls', 'about 125'],
  ['Automated test files', 'about 90 (database, API, unit and browser tests)'],
  ['Decision records', 'about 55'],
];

interface Service {
  name: string;
  role: string;
  uses: string[];
}

const SERVICES: Service[] = [
  {
    name: 'Supabase',
    role: 'Database, logins and the server side',
    uses: [
      'Postgres database: every record (orders, stock, purchasing, staff time, history), with row-level security on every table.',
      'Auth: staff sign-in; passwords are stored hashed and the app gets a signed token.',
      'API: the screens call database functions through Supabase’s automatic API; they never write tables directly.',
      'Edge Function: the server half of Ask the ERP, holding the Claude API key as a secret.',
      'Logs: database and API request logs, used when investigating problems.',
    ],
  },
  {
    name: 'GitHub',
    role: 'Code, history, checks and hosting',
    uses: [
      'Repository: all code, database migrations, tests and documents, with the full history of every change.',
      'Pull requests: every change was proposed as a pull request and merged after review.',
      'CI checks (GitHub Actions) on every pull request: typecheck, lint, formatting, unit tests, build and a secret scan; then a disposable Supabase database for database lint, database tests, API tests and browser tests.',
      'Logs: each check run keeps its log, which is where failures were diagnosed.',
      'GitHub Pages hosts this staff app; the “Demo project setup” workflow applies migrations and loads the demo data.',
    ],
  },
  {
    name: 'Vercel',
    role: 'Public pickup website',
    uses: ['Hosts the customer website and builds a preview of it for each pull request.'],
  },
];

const TOOLS: Array<[string, string]> = [
  ['React, TypeScript, Vite', 'the screens and the build'],
  ['Tailwind CSS', 'styling'],
  ['TanStack Query, supabase-js', 'loading data and calling the database'],
  ['decimal.js', 'exact money and quantity display'],
  ['jsbarcode, @zxing/library', 'printing labels and reading them with a phone camera'],
  ['pgTAP, Vitest, Playwright', 'database, API, unit and browser tests'],
];

export function AboutPage() {
  return (
    <section aria-labelledby="about-heading" className="flex max-w-4xl flex-col gap-5">
      <div>
        <h1 id="about-heading" className="text-2xl font-bold">
          How this ERP was built
        </h1>
        <p className="text-sm text-slate-700" data-testid="about-snapshot">
          A snapshot as of {SNAPSHOT_DATE}. It is not updated automatically.
        </p>
      </div>

      <section aria-labelledby="about-ai" className="rounded-lg border border-slate-300 bg-white p-4">
        <h2 id="about-ai" className="text-lg font-semibold">
          AI used
        </h2>
        <div className="mt-2 flex flex-col gap-3 text-sm text-slate-800">
          <div>
            <h3 className="font-semibold">Claude Code (Anthropic): built the system</h3>
            <p>
              An AI coding agent that wrote nearly all of this ERP from the team’s instructions: the screens, the
              database tables and functions, the data imports, the automated tests and the documentation. It worked from
              a written product specification, a rules file (CLAUDE.md) and an acceptance checklist, delivered every
              change as a pull request, and fixed failing checks. People decided what to build, reviewed the changes and
              merged them.
            </p>
          </div>
          <div>
            <h3 className="font-semibold">Claude API (Anthropic): Ask the ERP</h3>
            <p>
              The assistant in the corner of the screen sends questions to a fast Claude model through a Supabase Edge
              Function. It can only read, with the signed-in person’s own permissions, and is available to managers and
              the owner.
            </p>
          </div>
          <div>
            <h3 className="font-semibold">No AI in the numbers</h3>
            <p>
              Prices, stock, costs, forecasts, reorder quantities and every report are calculated by plain database
              formulas. AI was used to write that code, not to make those decisions.
            </p>
          </div>
        </div>
      </section>

      <section aria-labelledby="about-services" className="flex flex-col gap-3">
        <h2 id="about-services" className="text-lg font-semibold">
          Services and where things live
        </h2>
        <div className="grid gap-3 md:grid-cols-3">
          {SERVICES.map((s) => (
            <article
              key={s.name}
              className="rounded-lg border border-slate-300 bg-white p-4"
              data-testid={`about-${s.name}`}
            >
              <h3 className="font-semibold">{s.name}</h3>
              <p className="text-xs font-semibold uppercase tracking-wide text-slate-600">{s.role}</p>
              <ul className="mt-2 flex list-disc flex-col gap-1 pl-5 text-sm text-slate-800">
                {s.uses.map((u) => (
                  <li key={u}>{u}</li>
                ))}
              </ul>
            </article>
          ))}
        </div>
      </section>

      <div className="grid gap-3 md:grid-cols-2">
        <section aria-labelledby="about-tools" className="rounded-lg border border-slate-300 bg-white p-4">
          <h2 id="about-tools" className="text-lg font-semibold">
            Main building blocks
          </h2>
          <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
            {TOOLS.map(([k, v]) => (
              <div key={k} className="contents">
                <dt className="font-semibold">{k}</dt>
                <dd className="text-slate-700">{v}</dd>
              </div>
            ))}
          </dl>
        </section>
        <section aria-labelledby="about-facts" className="rounded-lg border border-slate-300 bg-white p-4">
          <h2 id="about-facts" className="text-lg font-semibold">
            At a glance ({SNAPSHOT_DATE})
          </h2>
          <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
            {FACTS.map(([k, v]) => (
              <div key={k} className="contents">
                <dt className="font-semibold">{k}</dt>
                <dd className="text-slate-700">{v}</dd>
              </div>
            ))}
          </dl>
        </section>
      </div>
    </section>
  );
}
