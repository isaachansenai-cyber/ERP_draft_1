// ERP assistant (ADR 0050) against the local demo database: the tools run with
// the signed-in user's own session, so row-level security and role checks decide
// what the assistant can read. Claude itself is faked (no API key in CI).
import type Anthropic from '@anthropic-ai/sdk';
import { describe, expect, inject, it } from 'vitest';
import {
  MODEL,
  parseRequest,
  runAssistant,
  runTool,
  type MessagesClient,
  type ReadClient,
} from '../../../supabase/functions/erp-assistant/core';
import { localStack, signIn } from '../helpers/stack';

const stack = localStack();
const creds = inject('demoCredentials');
const as = async (id: string) => (await signIn(stack, creds[id]!.email, creds[id]!.password)) as unknown as ReadClient;
const ask = (q: string) => parseRequest({ messages: [{ role: 'user', content: q }] });

function scripted(steps: Array<Anthropic.ContentBlock[]>): MessagesClient {
  return {
    messages: {
      create: async () => {
        const content = steps.shift() ?? [];
        const usesTool = content.some((b) => b.type === 'tool_use');
        return {
          id: 'm',
          type: 'message',
          role: 'assistant',
          model: MODEL,
          content,
          stop_reason: usesTool ? 'tool_use' : 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        } as unknown as Anthropic.Message;
      },
    },
  };
}

describe('ERP assistant on the demo database', () => {
  it('refuses employees', async () => {
    const e = await as('DEMO-LOC-PRO-EMP-1');
    await expect(runAssistant({ anthropic: scripted([]), db: e, request: ask('Sales?') })).rejects.toMatchObject({
      code: 'unauthorized',
    });
  });

  it('a manager sees full figures for their location and only summary totals elsewhere', async () => {
    const m = await as('DEMO-LOC-PRO-MAN-1');
    const range = { p_from: '2026-05-01', p_to: '2026-10-31', p_source: 'historical' };
    const r = await runTool(m, 'get_sales_summary', range);
    expect(r.isError).toBe(false);
    const rows = JSON.parse(r.content).locations as Array<Record<string, unknown>>;
    const pro = rows.find((x) => x.location_id === 'LOC-PRO')!;
    const slc = rows.find((x) => x.location_id === 'LOC-SLC')!;
    expect(pro.cogs_cents).toBeTypeOf('number');
    expect(Object.keys(slc).sort()).toEqual(
      ['access', 'completed_orders', 'location_id', 'location_name', 'net_sales_cents'].sort(),
    );
    // Another location's stock is refused by the server.
    expect((await runTool(m, 'get_stock_overview', { p_location_id: 'LOC-SLC' })).isError).toBe(true);
  });

  it('read_table returns only rows row-level security allows', async () => {
    const m = await as('DEMO-LOC-PRO-MAN-1');
    const r = await runTool(m, 'read_table', { table: 'lots', columns: 'location_id', limit: 200 });
    expect(r.isError).toBe(false);
    const out = JSON.parse(r.content);
    expect(out.returned_rows).toBeGreaterThan(0);
    expect(new Set(out.rows.map((x: { location_id: string }) => x.location_id))).toEqual(new Set(['LOC-PRO']));
  });

  it('runs a full question with a scripted Claude and returns its answer', async () => {
    const owner = await as('DEMO-OWNER');
    const reply = await runAssistant({
      anthropic: scripted([
        [{ type: 'tool_use', id: 't1', name: 'get_report_date_range', input: {} } as Anthropic.ToolUseBlock],
        [{ type: 'text', text: 'Sales data starts on 2026-05-01.', citations: null } as Anthropic.TextBlock],
      ]),
      db: owner,
      request: ask('When does the sales data start?'),
    });
    expect(reply.answer).toBe('Sales data starts on 2026-05-01.');
    expect(reply.tools).toEqual([{ name: 'get_report_date_range', input: {}, ok: true }]);
  });
});
