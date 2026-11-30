import { FunctionsFetchError, FunctionsHttpError, FunctionsRelayError } from '@supabase/supabase-js';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useAuth } from '../auth/AuthContext';
import { supabase } from '../lib/supabase';
import { useOnlineStatus } from '../lib/useOnlineStatus';
import { Button, Notice } from './ui';

// "Ask the ERP" (ADR 0050, ADR 0051): a corner launcher on every screen for
// managers and the owner that opens a chat panel over the right third of the
// page (full width on narrow screens). Read-only questions are answered by
// Claude through the erp-assistant edge function. The conversation lives only
// in this browser tab (sessionStorage) and is never saved on the server.

export type ChatTurn = {
  role: 'user' | 'assistant';
  content: string;
  tools?: Array<{ name: string; ok: boolean }>;
};
type Reply = { answer: string; tools: Array<{ name: string; input: unknown; ok: boolean }> };

const TOOL_LABELS: Record<string, string> = {
  get_report_date_range: 'Report date range',
  get_sales_summary: 'Sales summary',
  get_stock_overview: 'Stock overview',
  list_stock_items: 'Stocked items',
  get_item_stock_history: 'Stock history',
  get_reorder_alerts: 'Reorder alerts',
  get_demand_forecast: 'Demand forecast',
  get_replenishment_plan: 'Replenishment plan',
  get_eoq_inputs: 'Reorder / EOQ settings',
  get_serve_view: 'What can we serve',
  simulate_menu_mix: 'Menu-mix preview',
  get_recipes: 'Recipes',
  get_pos_menu: 'Menu and prices',
  get_supplier_invoices: 'Supplier invoices',
  get_supplier_invoice: 'Supplier invoice detail',
  get_hours_report: 'Hours report',
  list_location_staff: 'Staff list',
  list_waste_reports: 'Waste reports',
  list_return_custody: 'Returned goods',
  list_supplier_change_requests: 'Supplier change requests',
  search_customers: 'Customer search',
  read_table: 'Records lookup',
};

const GREETING =
  'Hi! I can answer questions about your ERP data: sales, stock, purchasing, planning and staff hours. What would you like to know?';

const EXAMPLES = [
  'What were net sales at each location last month?',
  'Which ingredients are below their reorder point?',
  'How many portions of each dish can we make right now?',
  'Which supplier invoices are overdue?',
];

const ERROR_MESSAGES: Record<string, string> = {
  unauthorized: 'The assistant is for managers and the owner.',
  not_configured:
    'The assistant is not set up on this database yet: the owner must add the Claude API key to the Supabase project (see the README).',
  key_rejected:
    'Claude rejected the API key stored in Supabase. The owner must replace that Supabase secret with a valid key from the Claude Console (API keys page).',
  busy: 'The assistant is busy right now. Wait a moment and ask again.',
  upstream_error: 'Claude could not answer right now. Try again in a moment.',
  internal_error: 'The assistant hit an unexpected error. Try again.',
  'validation:messages': 'The conversation is too long or a message is too long. Start a new conversation.',
  unreachable: 'Could not reach the assistant. It may not be deployed on this database yet, or the connection dropped.',
};

export function assistantErrorMessage(code: string): string {
  return ERROR_MESSAGES[code] ?? 'The assistant could not answer. Try again.';
}

/** The last 39 turns or fewer, starting with a question (the server's limit is 40). */
export function recentTurns(chat: ChatTurn[]): ChatTurn[] {
  let turns = chat.slice(-39);
  while (turns.length > 0 && turns[0]!.role !== 'user') turns = turns.slice(1);
  return turns;
}

function readSession<T>(key: string, fallback: T): T {
  try {
    const raw = sessionStorage.getItem(key);
    return raw === null ? fallback : (JSON.parse(raw) as T);
  } catch {
    return fallback;
  }
}
function writeSession(key: string, value: unknown) {
  try {
    sessionStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage blocked or full: the chat still works for this page view.
  }
}

async function errorCode(error: unknown): Promise<string> {
  if (error instanceof FunctionsHttpError) {
    try {
      const body: unknown = await (error.context as Response).json();
      if (body && typeof body === 'object' && 'error' in body && typeof body.error === 'string') return body.error;
    } catch {
      // fall through
    }
    return 'internal_error';
  }
  if (error instanceof FunctionsFetchError || error instanceof FunctionsRelayError) return 'unreachable';
  return 'internal_error';
}

function SparkleIcon({ className = '' }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={className} fill="currentColor">
      <path d="M10 2.5l1.6 4.9a3 3 0 0 0 1.9 1.9l4.9 1.6-4.9 1.6a3 3 0 0 0-1.9 1.9L10 19.3l-1.6-4.9a3 3 0 0 0-1.9-1.9L1.6 10.9l4.9-1.6a3 3 0 0 0 1.9-1.9L10 2.5z" />
      <path d="M18.5 14l.8 2.2a1.5 1.5 0 0 0 .9.9l2.3.8-2.3.8a1.5 1.5 0 0 0-.9.9l-.8 2.3-.8-2.3a1.5 1.5 0 0 0-.9-.9l-2.3-.8 2.3-.8a1.5 1.5 0 0 0 .9-.9l.8-2.2z" />
    </svg>
  );
}

/** Shown to managers and the owner only (CLAUDE.md §6); mounted once in the app shell. */
export function AssistantLauncher() {
  const { context, selectedLocation } = useAuth();
  const online = useOnlineStatus();
  const employeeId = context?.employee?.employee_id ?? 'unknown';
  const chatKey = `erp-assistant-chat:${employeeId}`;
  const greetingKey = `erp-assistant-greeting-dismissed:${employeeId}`;
  const [open, setOpen] = useState(false);
  const [greetingDismissed, setGreetingDismissed] = useState(() => readSession(greetingKey, false));
  const [chat, setChat] = useState<ChatTurn[]>(() => {
    const saved = readSession<unknown>(chatKey, []);
    return Array.isArray(saved) ? (saved as ChatTurn[]) : [];
  });
  const [draft, setDraft] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const launcherRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    writeSession(chatKey, chat);
  }, [chatKey, chat]);
  useEffect(() => {
    writeSession(greetingKey, greetingDismissed);
  }, [greetingKey, greetingDismissed]);
  useEffect(() => {
    if (open) endRef.current?.scrollIntoView?.({ block: 'end' });
  }, [open, chat, pending]);
  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);
  useEffect(() => {
    if (!open) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') close();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  function openPanel() {
    setOpen(true);
    setGreetingDismissed(true);
  }
  function close() {
    setOpen(false);
    // Return focus to the launcher once it is rendered again.
    setTimeout(() => launcherRef.current?.focus(), 0);
  }

  async function send(question: string) {
    const text = question.trim();
    if (!text || pending || !online) return;
    const previous = chat;
    const next: ChatTurn[] = [...chat, { role: 'user', content: text }];
    setChat(next);
    setDraft('');
    setError(null);
    setPending(true);
    try {
      const { data, error: fnError } = await supabase.functions.invoke<Reply>('erp-assistant', {
        body: {
          messages: recentTurns(next).map((t) => ({ role: t.role, content: t.content })),
          location_id: selectedLocation?.location_id,
        },
      });
      if (fnError || !data) throw fnError ?? new Error('empty reply');
      setChat([
        ...next,
        { role: 'assistant', content: data.answer, tools: data.tools.map((t) => ({ name: t.name, ok: t.ok })) },
      ]);
    } catch (e) {
      setError(assistantErrorMessage(await errorCode(e)));
      // Keep the question in the box for a retry; drop it from the transcript.
      setChat(previous);
      setDraft(text);
    } finally {
      setPending(false);
    }
  }

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    void send(draft);
  }

  if (!open) {
    return (
      <>
        {/* In-flow space at the end of the page, as tall as the corner launcher (and its greeting),
            so whatever the launcher covers can always be scrolled clear of it. */}
        <div
          aria-hidden="true"
          data-print="hide"
          data-testid="assistant-spacer"
          className={greetingDismissed ? 'h-20' : 'h-64'}
        />
        <div
          data-print="hide"
          data-assistant-launcher
          className="fixed bottom-4 right-4 z-40 flex max-w-[calc(100vw-2rem)] flex-col items-end gap-3"
        >
          {!greetingDismissed ? (
            <div
              data-testid="assistant-greeting"
              className="relative w-72 max-w-full rounded-2xl border border-slate-300 bg-white p-4 pr-10 text-sm text-slate-900 shadow-lg"
            >
              <button
                type="button"
                onClick={openPanel}
                className="text-left focus-visible:outline focus-visible:outline-4 focus-visible:outline-amber-500"
              >
                {GREETING}
              </button>
              <button
                type="button"
                aria-label="Dismiss the assistant greeting"
                onClick={() => setGreetingDismissed(true)}
                className="absolute right-1 top-1 inline-flex h-11 w-11 items-center justify-center rounded-full text-lg text-slate-600 hover:bg-slate-100 focus-visible:outline focus-visible:outline-4 focus-visible:outline-amber-500"
              >
                ×
              </button>
            </div>
          ) : null}
          <button
            ref={launcherRef}
            type="button"
            onClick={openPanel}
            aria-expanded={false}
            aria-controls="assistant-panel"
            className="inline-flex min-h-12 items-center gap-2 rounded-full bg-slate-800 px-5 py-3 text-base font-semibold text-white shadow-lg hover:bg-slate-700 focus-visible:outline focus-visible:outline-4 focus-visible:outline-offset-2 focus-visible:outline-amber-500"
          >
            <SparkleIcon className="h-5 w-5 text-amber-300" />
            Ask the ERP
          </button>
        </div>
      </>
    );
  }

  return (
    <aside
      id="assistant-panel"
      aria-label="Ask the ERP"
      data-print="hide"
      data-testid="assistant-panel"
      className="fixed inset-y-0 right-0 z-40 flex w-full flex-col border-l border-slate-300 bg-white shadow-2xl lg:w-1/3 lg:min-w-[24rem]"
    >
      <div className="flex items-center gap-2 bg-slate-800 px-4 py-3 text-white">
        <SparkleIcon className="h-5 w-5 text-amber-300" />
        <h2 className="mr-auto text-lg font-bold">Ask the ERP</h2>
        {chat.length > 0 ? (
          <button
            type="button"
            disabled={pending}
            onClick={() => {
              setChat([]);
              setError(null);
            }}
            className="min-h-11 rounded-md px-3 text-sm font-semibold text-white hover:bg-slate-700 focus-visible:outline focus-visible:outline-4 focus-visible:outline-amber-500 disabled:opacity-50"
          >
            New conversation
          </button>
        ) : null}
        <button
          type="button"
          aria-label="Close the assistant"
          onClick={close}
          className="inline-flex h-11 w-11 items-center justify-center rounded-md text-2xl leading-none hover:bg-slate-700 focus-visible:outline focus-visible:outline-4 focus-visible:outline-amber-500"
        >
          ×
        </button>
      </div>

      <div
        className="flex flex-1 flex-col gap-3 overflow-y-auto bg-slate-50 p-4"
        aria-live="polite"
        data-testid="assistant-transcript"
        tabIndex={0}
      >
        <div className="max-w-[90%] self-start rounded-2xl rounded-bl-sm border border-slate-300 bg-white p-3 text-sm">
          {GREETING}
        </div>
        {chat.length === 0 ? (
          <div className="flex flex-col items-start gap-2">
            {EXAMPLES.map((q) => (
              <button
                key={q}
                type="button"
                disabled={pending || !online}
                onClick={() => void send(q)}
                className="min-h-11 rounded-full border border-slate-400 bg-white px-4 py-2 text-left text-sm font-semibold text-slate-900 hover:bg-slate-100 focus-visible:outline focus-visible:outline-4 focus-visible:outline-amber-500 disabled:text-slate-400"
              >
                {q}
              </button>
            ))}
          </div>
        ) : null}
        {chat.map((turn, i) => (
          <div
            key={i}
            data-testid={`assistant-turn-${turn.role}`}
            className={`max-w-[90%] rounded-2xl p-3 text-sm ${
              turn.role === 'user'
                ? 'self-end rounded-br-sm bg-slate-800 text-white'
                : 'self-start rounded-bl-sm border border-slate-300 bg-white text-slate-950'
            }`}
          >
            <span className="sr-only">{turn.role === 'user' ? 'You: ' : 'Assistant: '}</span>
            <p className="whitespace-pre-wrap">{turn.content}</p>
            {turn.tools && turn.tools.length > 0 ? (
              <p className="mt-2 text-xs text-slate-600">
                Looked at:{' '}
                {[
                  ...new Set(turn.tools.map((t) => (TOOL_LABELS[t.name] ?? t.name) + (t.ok ? '' : ' (not available)'))),
                ].join(', ')}
              </p>
            ) : null}
          </div>
        ))}
        {pending ? (
          <p className="self-start text-sm text-slate-700" role="status">
            Looking that up…
          </p>
        ) : null}
        {error ? (
          <Notice tone="error" title="No answer">
            {error}
          </Notice>
        ) : null}
        {!online ? (
          <Notice tone="warning" title="Offline">
            No connection. Questions can be sent when the connection returns.
          </Notice>
        ) : null}
        <div ref={endRef} />
      </div>

      <form className="border-t border-slate-300 bg-white p-3" onSubmit={onSubmit}>
        <label htmlFor="assistant-input" className="sr-only">
          Your question
        </label>
        <div className="flex items-end gap-2 rounded-2xl border border-slate-500 bg-white py-1 pl-4 pr-1 focus-within:outline focus-within:outline-4 focus-within:outline-amber-500">
          <textarea
            id="assistant-input"
            ref={inputRef}
            rows={2}
            maxLength={4000}
            placeholder="Ask the ERP a question"
            className="min-h-11 flex-1 resize-none bg-transparent py-2 text-base text-slate-950 outline-none placeholder:text-slate-500"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void send(draft);
              }
            }}
          />
          <Button
            type="submit"
            aria-label="Send question"
            disabled={pending || !online || draft.trim() === ''}
            className="!h-11 !w-11 !rounded-full !p-0 text-xl"
          >
            →
          </Button>
        </div>
        <p className="mt-2 text-center text-xs text-slate-600" data-testid="assistant-disclaimer">
          The assistant is an AI (Claude) and can make mistakes: check the Financial Dashboard and other reports for
          exact figures. It can only read data you are allowed to see, and this conversation is kept only in this
          browser tab.
        </p>
      </form>
    </aside>
  );
}
