// ERP assistant core (ADR 0050): read-only tool surface, access gate, request
// validation and the tool loop, with a fake Claude client and a fake database.
import type Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it } from 'vitest';
import {
  AssistantError,
  clip,
  MAX_RESULT_CHARS,
  MODEL,
  parseRequest,
  READABLE_TABLES,
  runAssistant,
  runTool,
  TOOLS,
  type MessagesClient,
  type QueryBuilder,
  type ReadClient,
} from '../../supabase/functions/erp-assistant/core';

const MANAGER_CTX = {
  employee: { employee_id: 'E1', display_name: 'Pat Manager' },
  is_owner: false,
  roles: [{ location_id: 'LOC-PRO', location_name: 'Provo', role: 'manager' }],
  data_mode: 'demo',
  business_date: '2026-11-30',
};

type Call = { kind: 'rpc' | 'from'; name: string; args?: unknown; ops?: unknown[] };

function fakeDb(ctx: unknown = MANAGER_CTX, rpcData: Record<string, unknown> = {}) {
  const calls: Call[] = [];
  const db: ReadClient = {
    rpc(fn, args) {
      calls.push({ kind: 'rpc', name: fn, args });
      if (fn === 'get_my_context') return Promise.resolve({ data: ctx, error: null });
      if (fn in rpcData) return Promise.resolve({ data: rpcData[fn], error: null });
      return Promise.resolve({ data: null, error: { message: 'unauthorized' } });
    },
    from(table) {
      const ops: unknown[] = [];
      calls.push({ kind: 'from', name: table, ops });
      const builder: QueryBuilder = {
        filter: (c, o, v) => (ops.push(['filter', c, o, v]), builder),
        in: (c, v) => (ops.push(['in', c, v]), builder),
        order: (c, o) => (ops.push(['order', c, o]), builder),
        limit: (n) => (ops.push(['limit', n]), builder),
        then: (resolve, reject) =>
          Promise.resolve({ data: [{ order_id: 'o1' }], error: null, count: 1 }).then(resolve, reject),
      };
      return { select: (cols) => (ops.push(['select', cols]), builder) };
    },
  };
  return { db, calls };
}

function message(content: Anthropic.ContentBlock[], stop: Anthropic.StopReason): Anthropic.Message {
  return {
    id: 'msg',
    type: 'message',
    role: 'assistant',
    model: MODEL,
    content,
    stop_reason: stop,
    stop_sequence: null,
    usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 50 },
  } as unknown as Anthropic.Message;
}
const text = (t: string) => ({ type: 'text', text: t, citations: null }) as Anthropic.TextBlock;
const toolUse = (id: string, name: string, input: unknown) =>
  ({ type: 'tool_use', id, name, input }) as Anthropic.ToolUseBlock;

function fakeClaude(responses: Anthropic.Message[]) {
  const requests: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const client: MessagesClient = {
    messages: {
      create: async (params) => {
        requests.push(structuredClone(params));
        const next = responses.shift();
        if (!next) throw new Error('no more fake responses');
        return next;
      },
    },
  };
  return { client, requests };
}

const ask = (q: string) => parseRequest({ messages: [{ role: 'user', content: q }], location_id: 'LOC-PRO' });

describe('tool surface is read-only', () => {
  it('offers only read functions and the read_table lookup', () => {
    for (const t of TOOLS) expect(t.name).toMatch(/^(get_|list_|search_|simulate_|read_table$)/);
    const names = TOOLS.map((t) => t.name);
    for (const posting of ['accept_order', 'post_receipt', 'record_refund', 'cancel_order', 'confirm_setup_gate']) {
      expect(names).not.toContain(posting);
    }
  });

  it('refuses unknown tools, unknown arguments and missing required arguments', async () => {
    const { db, calls } = fakeDb();
    expect((await runTool(db, 'accept_order', {})).isError).toBe(true);
    expect((await runTool(db, 'get_stock_overview', { p_location_id: 'LOC-PRO', p_hack: 1 })).isError).toBe(true);
    expect((await runTool(db, 'get_sales_summary', { p_from: '2026-11-01' })).isError).toBe(true);
    expect(calls.filter((c) => c.kind === 'rpc')).toHaveLength(0);
  });

  it('read_table selects only from allowed tables with validated filters and a row cap', async () => {
    const { db, calls } = fakeDb();
    const ok = await runTool(db, 'read_table', {
      table: 'orders',
      columns: 'order_id, status',
      filters: [
        { column: 'location_id', op: 'eq', value: 'LOC-PRO' },
        { column: 'status', op: 'in', value: ['completed', 'cancelled'] },
      ],
      order_by: 'accepted_at',
      ascending: false,
      limit: 20,
    });
    expect(ok.isError).toBe(false);
    expect(JSON.parse(ok.content)).toMatchObject({ table: 'orders', total_matching_rows: 1, returned_rows: 1 });
    expect(calls[0]!.ops).toEqual([
      ['select', 'order_id,status'],
      ['filter', 'location_id', 'eq', 'LOC-PRO'],
      ['in', 'status', ['completed', 'cancelled']],
      ['order', 'accepted_at', { ascending: false }],
      ['limit', 20],
    ]);
    for (const bad of [
      { table: 'audit_log' },
      { table: 'app_settings' },
      { table: 'orders', columns: 'order_id;drop table orders' },
      { table: 'orders', limit: 1000 },
      { table: 'orders', filters: [{ column: 'status', op: 'like', value: 'x' }] },
      { table: 'orders', filters: [{ column: 'status) or (1', op: 'eq', value: 'x' }] },
      { table: 'orders', order_by: 'accepted_at desc' },
    ]) {
      expect((await runTool(db, 'read_table', bad)).isError, JSON.stringify(bad)).toBe(true);
    }
    expect(READABLE_TABLES).not.toContain('audit_log');
  });

  it('long results are clipped with a visible note, never silently', () => {
    const out = clip('x'.repeat(MAX_RESULT_CHARS + 10));
    expect(out.length).toBeGreaterThan(MAX_RESULT_CHARS);
    expect(out).toMatch(/Result truncated/);
  });
});

describe('access and request validation', () => {
  it('employees are refused before Claude is called', async () => {
    const { db } = fakeDb({
      ...MANAGER_CTX,
      roles: [{ location_id: 'LOC-PRO', location_name: 'Provo', role: 'employee' }],
    });
    const { client, requests } = fakeClaude([]);
    await expect(runAssistant({ anthropic: client, db, request: ask('Sales?') })).rejects.toMatchObject({
      code: 'unauthorized',
      status: 403,
    });
    expect(requests).toHaveLength(0);
  });

  it('a session without an employee is refused', async () => {
    const { db } = fakeDb({ ...MANAGER_CTX, employee: null });
    const { client } = fakeClaude([]);
    await expect(runAssistant({ anthropic: client, db, request: ask('Sales?') })).rejects.toBeInstanceOf(
      AssistantError,
    );
  });

  it('validates the conversation shape and size', () => {
    expect(() => parseRequest({})).toThrow('validation:messages');
    expect(() => parseRequest({ messages: [] })).toThrow('validation:messages');
    expect(() => parseRequest({ messages: [{ role: 'assistant', content: 'hi' }] })).toThrow('validation:messages');
    expect(() => parseRequest({ messages: [{ role: 'system', content: 'hi' }] })).toThrow('validation:messages');
    expect(() => parseRequest({ messages: [{ role: 'user', content: 'x'.repeat(4001) }] })).toThrow();
    expect(parseRequest({ messages: [{ role: 'user', content: 'hi' }] }).messages).toHaveLength(1);
  });
});

describe('tool loop', () => {
  it('runs the requested read, feeds the result back and returns the answer', async () => {
    const summary = { source: 'combined', locations: [{ location_id: 'LOC-PRO', net_sales_cents: 123456 }] };
    const { db, calls } = fakeDb(MANAGER_CTX, { get_sales_summary: summary });
    const { client, requests } = fakeClaude([
      message(
        [toolUse('t1', 'get_sales_summary', { p_from: '2026-10-01', p_to: '2026-10-31', p_source: 'combined' })],
        'tool_use',
      ),
      message([text('Provo net sales in October were $1,234.56.')], 'end_turn'),
    ]);
    const reply = await runAssistant({ anthropic: client, db, request: ask('October sales at Provo?') });

    expect(reply.answer).toBe('Provo net sales in October were $1,234.56.');
    expect(reply.stop).toBe('answered');
    expect(reply.tools).toEqual([
      {
        name: 'get_sales_summary',
        input: { p_from: '2026-10-01', p_to: '2026-10-31', p_source: 'combined' },
        ok: true,
      },
    ]);
    expect(calls.find((c) => c.name === 'get_sales_summary')?.args).toEqual({
      p_from: '2026-10-01',
      p_to: '2026-10-31',
      p_source: 'combined',
    });
    // Second request carries the assistant turn and the tool result.
    const second = requests[1]!.messages;
    expect(second).toHaveLength(3);
    const result = (second[2]!.content as Anthropic.ToolResultBlockParam[])[0]!;
    expect(result).toMatchObject({ type: 'tool_result', tool_use_id: 't1', is_error: false });
    expect(JSON.parse(result.content as string)).toEqual(summary);
    expect(reply.usage).toEqual({ input_tokens: 200, output_tokens: 40, cache_read_input_tokens: 100 });
  });

  it('uses Haiku with cached instructions and the user context after the cache breakpoint', async () => {
    const { db } = fakeDb();
    const { client, requests } = fakeClaude([message([text('Hi.')], 'end_turn')]);
    await runAssistant({ anthropic: client, db, request: ask('Hello') });
    const req = requests[0]!;
    expect(req.model).toBe('claude-haiku-5-5');
    const system = req.system as Anthropic.TextBlockParam[];
    expect(system[0]!.cache_control).toEqual({ type: 'ephemeral' });
    expect(system[0]!.text).not.toMatch(/2026-11-30|Pat Manager/);
    expect(system[1]!.cache_control).toBeUndefined();
    expect(system[1]!.text).toMatch(/2026-11-30/);
    expect(system[1]!.text).toMatch(/manager at Provo/);
    expect(system[1]!.text).toMatch(/selected in the app: Provo/);
  });

  it('a failed read goes back to Claude as a tool error, not a crash', async () => {
    const { db } = fakeDb();
    const { client, requests } = fakeClaude([
      message([toolUse('t1', 'get_stock_overview', { p_location_id: 'LOC-SLC' })], 'tool_use'),
      message([text('You do not have access to Salt Lake City stock.')], 'end_turn'),
    ]);
    const reply = await runAssistant({ anthropic: client, db, request: ask('SLC stock?') });
    expect(reply.tools[0]!.ok).toBe(false);
    const result = (requests[1]!.messages[2]!.content as Anthropic.ToolResultBlockParam[])[0]!;
    expect(result.is_error).toBe(true);
    expect(result.content).toMatch(/unauthorized/);
  });

  it('parallel tool calls are answered together in one message', async () => {
    const { db } = fakeDb(MANAGER_CTX, { get_serve_view: { dishes: [] }, get_reorder_alerts: { items: [] } });
    const { client, requests } = fakeClaude([
      message(
        [toolUse('a', 'get_serve_view', { p_location_id: 'LOC-PRO' }), toolUse('b', 'get_reorder_alerts', {})],
        'tool_use',
      ),
      message([text('Done.')], 'end_turn'),
    ]);
    await runAssistant({ anthropic: client, db, request: ask('Status?') });
    const results = requests[1]!.messages[2]!.content as Anthropic.ToolResultBlockParam[];
    expect(results.map((r) => r.tool_use_id)).toEqual(['a', 'b']);
  });

  it('handles refusals, truncation and the step limit', async () => {
    const { db } = fakeDb(MANAGER_CTX, { get_recipes: [] });
    const refused = await runAssistant({
      anthropic: fakeClaude([message([], 'refusal')]).client,
      db,
      request: ask('x'),
    });
    expect(refused.stop).toBe('refused');
    const cut = await runAssistant({
      anthropic: fakeClaude([message([text('Partial')], 'max_tokens')]).client,
      db,
      request: ask('x'),
    });
    expect(cut.stop).toBe('truncated');
    expect(cut.answer).toMatch(/cut off/);
    const loop = Array.from({ length: 11 }, (_, i) => message([toolUse(`t${i}`, 'get_recipes', {})], 'tool_use'));
    const limited = await runAssistant({ anthropic: fakeClaude(loop).client, db, request: ask('x') });
    expect(limited.stop).toBe('step_limit');
  });
});
