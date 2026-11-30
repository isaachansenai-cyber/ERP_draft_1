import { FunctionsFetchError, FunctionsHttpError, FunctionsRelayError } from '@supabase/supabase-js';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useAuth } from '../auth/AuthContext';
import { Button, Field, Notice, inputClass } from '../components/ui';
import { supabase } from '../lib/supabase';
import { useOnlineStatus } from '../lib/useOnlineStatus';

// "Ask the ERP" (ADR 0050): read-only questions answered by Claude through the
// erp-assistant edge function. The conversation lives only in this browser tab
// (sessionStorage) and is never saved on the server.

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
  busy: 'The assistant is busy right now. Wait a moment and ask again.',
  upstream_error: 'Claude could not answer right now. Try again in a moment.',
  internal_error: 'The assistant hit an unexpected error. Try again.',
  'validation:messages': 'The conversation is too long or a message is too long. Start a new conversation.',
};

export function assistantErrorMessage(code: string): string {
  return ERROR_MESSAGES[code] ?? 'The assistant could not answer. Try again.';
}

function storageKey(employeeId: string | undefined) {
  return `erp-assistant-chat:${employeeId ?? 'unknown'}`;
}
function loadChat(key: string): ChatTurn[] {
  try {
    const raw = sessionStorage.getItem(key);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? (parsed as ChatTurn[]) : [];
  } catch {
    return [];
  }
}
function saveChat(key: string, chat: ChatTurn[]) {
  try {
    sessionStorage.setItem(key, JSON.stringify(chat));
  } catch {
    // Storage blocked or full: the chat still works for this page view.
  }
}

/** The last 39 turns or fewer, starting with a question (the server's limit is 40). */
export function recentTurns(chat: ChatTurn[]): ChatTurn[] {
  let turns = chat.slice(-39);
  while (turns.length > 0 && turns[0]!.role !== 'user') turns = turns.slice(1);
  return turns;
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

export function AssistantPage() {
  const { context, selectedLocation } = useAuth();
  const online = useOnlineStatus();
  const key = storageKey(context?.employee?.employee_id);
  const [chat, setChat] = useState<ChatTurn[]>(() => loadChat(key));
  const [draft, setDraft] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    saveChat(key, chat);
  }, [key, chat]);
  useEffect(() => {
    endRef.current?.scrollIntoView?.({ block: 'end' });
  }, [chat, pending]);

  async function send(question: string) {
    const text = question.trim();
    if (!text || pending || !online) return;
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
      const code = await errorCode(e);
      setError(
        code === 'unreachable'
          ? 'Could not reach the assistant. It may not be deployed on this database yet, or the connection dropped.'
          : assistantErrorMessage(code),
      );
      // Leave the question in the box so it can be retried; drop it from the transcript.
      setChat(chat);
      setDraft(text);
    } finally {
      setPending(false);
    }
  }

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    void send(draft);
  }

  return (
    <section aria-labelledby="assistant-heading" className="flex flex-col gap-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 id="assistant-heading" className="text-2xl font-bold">
            Ask the ERP
          </h1>
          <p className="text-sm text-slate-700">
            Ask about sales, stock, purchasing, planning or staff hours. The assistant only reads data you are allowed
            to see and cannot change anything.
          </p>
        </div>
        {chat.length > 0 ? (
          <Button
            variant="secondary"
            disabled={pending}
            onClick={() => {
              setChat([]);
              setError(null);
            }}
          >
            New conversation
          </Button>
        ) : null}
      </div>

      <p className="text-xs text-slate-600" data-testid="assistant-disclaimer">
        AI answers (Claude) can be wrong. Check the Financial Dashboard and other reports for exact figures. This
        conversation is kept only in this browser tab.
      </p>

      <div className="flex flex-col gap-3" aria-live="polite" data-testid="assistant-transcript">
        {chat.length === 0 ? (
          <div className="flex flex-col gap-2">
            <p className="text-sm font-semibold">Try asking:</p>
            <div className="flex flex-wrap gap-2">
              {EXAMPLES.map((q) => (
                <Button key={q} variant="secondary" disabled={pending || !online} onClick={() => void send(q)}>
                  {q}
                </Button>
              ))}
            </div>
          </div>
        ) : null}
        {chat.map((turn, i) => (
          <div
            key={i}
            data-testid={`assistant-turn-${turn.role}`}
            className={`max-w-3xl rounded-lg border p-3 text-sm ${
              turn.role === 'user' ? 'self-end border-slate-300 bg-slate-100' : 'self-start border-slate-300 bg-white'
            }`}
          >
            <p className="mb-1 text-xs font-semibold uppercase text-slate-600">
              {turn.role === 'user' ? 'You' : 'Assistant'}
            </p>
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
          <p className="text-sm text-slate-700" role="status">
            Looking that up…
          </p>
        ) : null}
        <div ref={endRef} />
      </div>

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

      <form className="flex flex-wrap items-end gap-3" onSubmit={onSubmit}>
        <div className="min-w-0 flex-1">
          <Field label="Your question" htmlFor="assistant-input">
            <textarea
              id="assistant-input"
              rows={2}
              maxLength={4000}
              className={`${inputClass} w-full`}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void send(draft);
                }
              }}
            />
          </Field>
        </div>
        <Button type="submit" disabled={pending || !online || draft.trim() === ''}>
          {pending ? 'Asking…' : 'Ask'}
        </Button>
      </form>
    </section>
  );
}
