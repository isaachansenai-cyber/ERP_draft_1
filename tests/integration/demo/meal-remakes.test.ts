// Meal remakes (0030): a bad meal is remade as a manager-approved $0 order with
// a quality-failure reason, never more than was sold, meals only. DEMO database.
// Uses FG-002 (no chicken): m2-demo-operations checks Provo's opening chicken exactly.
import { describe, expect, inject, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { localStack, rpc, signIn, withDb } from '../helpers/stack';

const stack = localStack();
const creds = inject('demoCredentials');
const as = (id: string) => signIn(stack, creds[id]!.email, creds[id]!.password);
const LOC = 'LOC-PRO';
const MGR = 'DEMO-LOC-PRO-MAN-1';
const EMP = 'DEMO-LOC-PRO-EMP-1';
const k = () => crypto.randomUUID();

async function q<T = Record<string, string>>(text: string, params: unknown[] = []): Promise<T[]> {
  return withDb(stack.dbUrl, async (db) => (await db.query(text, params)).rows as T[]);
}

interface OrderResult {
  order_id: string;
  order_number: string;
  pickup_code: string;
  status: string;
  version: number;
  total_cents: number;
  discount_cents: number;
  balance_due_cents: number;
  remake_of?: string;
}

async function okRpc<T = Record<string, unknown>>(c: SupabaseClient, name: string, args: Record<string, unknown>) {
  const r = await rpc(c, name, args);
  if (r.code || r.data?.ok === false)
    throw new Error(`${name}: ${r.code ?? JSON.stringify(r.data)} ${r.error?.details ?? ''}`);
  return r.data as T;
}

async function errCode(c: SupabaseClient, name: string, args: Record<string, unknown>) {
  const r = await rpc(c, name, args);
  return r.code ?? (r.data?.ok === false ? (r.data.error as string) : null);
}

/** Cook an accepted order through the kitchen and hand it over (paying any balance in cash). */
async function cookAndComplete(c: SupabaseClient, o: OrderResult) {
  const started = await okRpc<OrderResult>(c, 'start_order_preparation', {
    p_request_key: k(),
    p_order_id: o.order_id,
    p_expected_version: o.version,
  });
  const ready = await okRpc<OrderResult>(c, 'mark_order_ready', {
    p_request_key: k(),
    p_order_id: o.order_id,
    p_expected_version: started.version,
  });
  if (o.total_cents > 0) {
    await okRpc(c, 'record_tender', {
      p_request_key: k(),
      p_order_id: o.order_id,
      p_amount_cents: o.total_cents,
      p_method: 'cash',
    });
  }
  return okRpc<OrderResult>(c, 'complete_order_pickup', {
    p_request_key: k(),
    p_order_id: o.order_id,
    p_expected_version: ready.version,
  });
}

async function sellMeals(c: SupabaseClient, lines: Array<{ item_id: string; quantity: number }>) {
  const o = await okRpc<OrderResult>(c, 'accept_order', {
    p_request_key: k(),
    p_location_id: LOC,
    p_lines: lines,
    p_pickup_name: 'Remake test',
  });
  await cookAndComplete(c, o);
  const rows = await q<{ order_line_id: string; item_id: string }>(
    `select order_line_id, item_id from public.order_lines where order_id = $1 order by line_no`,
    [o.order_id],
  );
  return { order: o, line: (item: string) => rows.find((r) => r.item_id === item)!.order_line_id };
}

describe('meal remakes (0030)', () => {
  it('quality-failure reasons apply to refunds and remakes', async () => {
    const rows = await q<{ code: string }>(
      `select code from public.reason_codes where 'remake' = any (applies_to) and 'refund' = any (applies_to)
        order by code`,
    );
    expect(rows.map((r) => r.code)).toEqual([
      'FOREIGN_OBJECT',
      'OTHER',
      'UNDERCOOKED',
      'WRONG_ITEM',
      'WRONG_TEMPERATURE',
    ]);
  });

  it('remakes chosen meals as a $0 order for the kitchen, linked to the original, never more than was sold', async () => {
    const m = await as(MGR);
    const sale = await sellMeals(m, [{ item_id: 'FG-002', quantity: 2 }]);
    const remake = await okRpc<OrderResult>(m, 'remake_meals', {
      p_request_key: k(),
      p_order_id: sale.order.order_id,
      p_lines: [{ order_line_id: sale.line('FG-002'), quantity: 1 }],
      p_reason_code: 'UNDERCOOKED',
    });
    expect(remake.status).toBe('accepted');
    expect(remake.total_cents).toBe(0);
    expect(remake.remake_of).toBe(sale.order.order_number);
    expect(remake.pickup_code).not.toBe(sale.order.pickup_code);
    const [row] = await q(
      `select o.note, o.pickup_name, o.discount_percent::text pct, r.reason_code, r.original_order_id::text orig
         from public.orders o join public.meal_remakes r on r.remake_order_id = o.order_id
        where o.order_id = $1`,
      [remake.order_id],
    );
    expect(row!.note).toMatch(/^REMAKE of /);
    expect(row).toMatchObject({
      pickup_name: 'Remake test',
      pct: '100.00',
      reason_code: 'UNDERCOOKED',
      orig: sale.order.order_id,
    });

    const lookup = await okRpc<{ lines: Array<{ remade_quantity: number }> }>(m, 'get_order_for_return', {
      p_location_id: LOC,
      p_lookup: sale.order.order_number,
    });
    expect(lookup.lines[0]!.remade_quantity).toBe(1);

    expect(
      await errCode(m, 'remake_meals', {
        p_request_key: k(),
        p_order_id: sale.order.order_id,
        p_lines: [{ order_line_id: sale.line('FG-002'), quantity: 2 }],
        p_reason_code: 'WRONG_TEMPERATURE',
      }),
    ).toBe('validation:remake_exceeds_sold');

    // The $0 remake goes through the kitchen and is handed over with nothing to pay.
    const done = await cookAndComplete(m, remake);
    expect(done.status).toBe('completed');
    expect(done.balance_due_cents).toBe(0);
  });

  it('needs a manager PIN for an employee, a remake reason, and meals only', async () => {
    const m = await as(MGR);
    const e = await as(EMP);
    const sale = await sellMeals(m, [
      { item_id: 'FG-002', quantity: 1 },
      { item_id: 'RET-001', quantity: 1 },
    ]);
    const base = { p_order_id: sale.order.order_id, p_reason_code: 'FOREIGN_OBJECT' };
    expect(
      await errCode(e, 'remake_meals', {
        p_request_key: k(),
        ...base,
        p_lines: [{ order_line_id: sale.line('FG-002'), quantity: 1 }],
      }),
    ).toBe('approval_required');
    expect(
      await errCode(m, 'remake_meals', {
        p_request_key: k(),
        ...base,
        p_lines: [{ order_line_id: sale.line('RET-001'), quantity: 1 }],
      }),
    ).toBe('validation:only_meals_are_remade');
    expect(
      await errCode(m, 'remake_meals', {
        p_request_key: k(),
        ...base,
        p_reason_code: 'EXPIRED',
        p_lines: [{ order_line_id: sale.line('FG-002'), quantity: 1 }],
      }),
    ).toBe('validation:reason_code');
    expect(
      await errCode(m, 'remake_meals', {
        p_request_key: k(),
        ...base,
        p_reason_code: 'OTHER',
        p_lines: [{ order_line_id: sale.line('FG-002'), quantity: 1 }],
      }),
    ).toBe('validation:note_required');
  });
});
