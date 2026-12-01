// ERP assistant core (ADR 0050). Read-only questions about ERP data, answered by
// Claude Haiku with tools that call the ERP's own read functions AS THE SIGNED-IN
// USER, so row-level security and every server-side role check still apply.
//
// This module has no Deno- or Node-specific imports: the edge function
// (index.ts) and the Vitest suites both import it.
import type Anthropic from '@anthropic-ai/sdk';

export const MODEL = 'claude-haiku-5-5';
export const MAX_TOOL_ROUNDS = 10;
export const MAX_RESULT_CHARS = 60_000;
export const MAX_CHAT_MESSAGES = 40;
export const MAX_MESSAGE_CHARS = 4_000;
export const MAX_ANSWER_CHARS = 20_000;
export const READ_TABLE_MAX_LIMIT = 200;

// ---------------------------------------------------------------------------
// The slice of the Supabase client the assistant uses (tests pass fakes).
// ---------------------------------------------------------------------------
export interface DbError {
  message: string;
  code?: string;
}
export interface QueryResult {
  data: unknown[] | null;
  error: DbError | null;
  count: number | null;
}
export interface QueryBuilder extends PromiseLike<QueryResult> {
  filter(column: string, operator: string, value: unknown): QueryBuilder;
  in(column: string, values: readonly unknown[]): QueryBuilder;
  order(column: string, options: { ascending: boolean }): QueryBuilder;
  limit(count: number): QueryBuilder;
}
export interface ReadClient {
  rpc(fn: string, args?: Record<string, unknown>): PromiseLike<{ data: unknown; error: DbError | null }>;
  from(table: string): { select(columns: string, options: { count: 'exact' }): QueryBuilder };
}
/** The one Anthropic call the assistant makes (tests pass a fake). */
export interface MessagesClient {
  messages: {
    create(params: Anthropic.MessageCreateParamsNonStreaming): Promise<Anthropic.Message>;
  };
}

export class AssistantError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
  ) {
    super(code);
  }
}

// ---------------------------------------------------------------------------
// Tools. Every RPC listed here is a STABLE (read-only) database function, so
// Postgres itself refuses any write inside it; nothing that posts, edits or
// deletes is reachable from the assistant.
// ---------------------------------------------------------------------------
const SOURCE = {
  type: 'string',
  enum: ['combined', 'operational', 'historical'],
  description:
    "Data source. 'combined' (default in the demo) = operational orders plus the synthetic sales history " +
    "(2026-05-01..2026-10-31); 'operational' = orders recorded in the app; 'historical' = synthetic history only.",
} as const;
const LOCATION = {
  type: 'string',
  description: 'Location ID: LOC-PRO (Provo), LOC-SFO (Spanish Fork) or LOC-SLC (Salt Lake City).',
} as const;
const DATE = { type: 'string', description: 'Local business date, YYYY-MM-DD (America/Denver).' } as const;

type RpcTool = { name: string; description: string; properties: Record<string, unknown>; required: string[] };

export const RPC_TOOLS: readonly RpcTool[] = [
  {
    name: 'get_report_date_range',
    description: 'First and last business dates that have sales data (including the synthetic history), and today.',
    properties: {},
    required: [],
  },
  {
    name: 'get_sales_summary',
    description:
      'Sales and accounting totals per location for a date range (max 366 days): completed orders, gross/net sales, ' +
      'discounts, refunds, tax, recorded payments, COGS, gross margin, waste, inventory value, supplier payables, ' +
      'fulfilment time, cancellations. Money is in cents. Managers get only net sales and order counts for ' +
      'locations they do not manage. Use this for any sales or revenue total instead of adding up rows.',
    properties: {
      p_from: DATE,
      p_to: DATE,
      p_location_ids: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional location IDs; all if omitted.',
      },
      p_source: SOURCE,
    },
    required: ['p_from', 'p_to'],
  },
  {
    name: 'get_inventory_turnover',
    description:
      'Inventory turnover for a date range (max 366 days): average inventory value at cost (mean of end-of-day ' +
      'stock value), COGS, turnover for the period and annualised, and days on hand, per location, for all ' +
      'locations in scope together, and per week. Money is in cents. Turnover and days on hand are null when ' +
      'part of the period has no inventory data (days_with_inventory < days). Owner: any location; managers: ' +
      'their own locations only. Use this for any inventory turnover, average inventory or days-on-hand question.',
    properties: {
      p_from: DATE,
      p_to: DATE,
      p_location_ids: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional location IDs; all the caller may see if omitted.',
      },
      p_source: SOURCE,
    },
    required: ['p_from', 'p_to'],
  },
  {
    name: 'get_stock_overview',
    description:
      'Current stock per item at a location: on hand, reserved, available, quarantined, value, reorder point.',
    properties: { p_location_id: LOCATION },
    required: ['p_location_id'],
  },
  {
    name: 'list_stock_items',
    description: 'Items stocked at a location (IDs, names, units, categories). Use to find an item ID by name.',
    properties: { p_location_id: LOCATION },
    required: ['p_location_id'],
  },
  {
    name: 'get_item_stock_history',
    description: 'Daily on-hand history of one item at a location (inventory usage, receipts, waste over time).',
    properties: {
      p_location_id: LOCATION,
      p_item_id: { type: 'string', description: 'Item ID, e.g. ING-001.' },
      p_days: { type: 'integer', description: 'Number of past days (default 30).' },
    },
    required: ['p_location_id', 'p_item_id'],
  },
  {
    name: 'get_reorder_alerts',
    description: 'Items below their reorder point at the locations the user manages.',
    properties: {},
    required: [],
  },
  {
    name: 'get_demand_forecast',
    description: 'Per-dish demand forecast for the next days at a location, with method and observations.',
    properties: {
      p_location_id: LOCATION,
      p_as_of: { ...DATE, description: 'Forecast start date (default today).' },
      p_days: { type: 'integer', description: '1-28 days (default 14).' },
      p_source: SOURCE,
    },
    required: ['p_location_id'],
  },
  {
    name: 'get_replenishment_plan',
    description:
      'Ingredient projection for the next days at a location: requirements from the forecast, open purchase orders, ' +
      'projected stock, shortages and proposed order dates.',
    properties: {
      p_location_id: LOCATION,
      p_days: { type: 'integer', description: '1-28 days (default 14).' },
      p_source: SOURCE,
    },
    required: ['p_location_id'],
  },
  {
    name: 'get_eoq_inputs',
    description: 'Annual demand estimate, reorder settings and economic order quantity (EOQ) for one ingredient.',
    properties: { p_location_id: LOCATION, p_item_id: { type: 'string' }, p_source: SOURCE },
    required: ['p_location_id', 'p_item_id'],
  },
  {
    name: 'get_serve_view',
    description:
      'How many portions of each dish the location can make from available stock, the bottleneck ingredient, ' +
      'and the next expected delivery. Each dish is an independent potential; they do not add up.',
    properties: { p_location_id: LOCATION },
    required: ['p_location_id'],
  },
  {
    name: 'simulate_menu_mix',
    description:
      'Preview (nothing is saved) whether a planned mix of dishes can be made together from current stock, ' +
      'with combined ingredient shortages.',
    properties: {
      p_location_id: LOCATION,
      p_mix: {
        type: 'array',
        description: 'Dishes and servings, e.g. [{"item_id":"FG-001","servings":10}].',
        items: {
          type: 'object',
          properties: { item_id: { type: 'string' }, servings: { type: 'integer' } },
          required: ['item_id', 'servings'],
        },
      },
    },
    required: ['p_location_id', 'p_mix'],
  },
  {
    name: 'get_recipes',
    description: 'Dishes with their active recipe versions and ingredient quantities per serving.',
    properties: {},
    required: [],
  },
  {
    name: 'get_pos_menu',
    description: 'Sellable items at a location with current prices (cents) and availability.',
    properties: { p_location_id: LOCATION },
    required: ['p_location_id'],
  },
  {
    name: 'get_supplier_invoices',
    description: 'Supplier invoices with totals, paid and credited amounts, due dates and status (money in cents).',
    properties: {
      p_location_ids: { type: 'array', items: { type: 'string' } },
      p_status: { type: 'string', description: 'Optional status filter, e.g. open, partially_paid, paid.' },
    },
    required: [],
  },
  {
    name: 'get_supplier_invoice',
    description: 'One supplier invoice with its lines, receipt matches, payments and credits.',
    properties: { p_invoice_id: { type: 'string', description: 'Invoice UUID from get_supplier_invoices.' } },
    required: ['p_invoice_id'],
  },
  {
    name: 'get_hours_report',
    description: 'Hours worked per staff member per local business date at a location, with open-entry exceptions.',
    properties: { p_location_id: LOCATION, p_from: DATE, p_to: DATE },
    required: ['p_location_id', 'p_from', 'p_to'],
  },
  {
    name: 'list_location_staff',
    description: 'Staff members and roles at a location.',
    properties: { p_location_id: LOCATION },
    required: ['p_location_id'],
  },
  {
    name: 'list_waste_reports',
    description: 'Waste reports at a location with items, reasons, cost and status.',
    properties: {
      p_location_id: LOCATION,
      p_status: { type: 'string', description: 'Optional: submitted, posted, rejected.' },
    },
    required: ['p_location_id'],
  },
  {
    name: 'list_return_custody',
    description: 'Customer-returned retail goods held in quarantine custody at a location.',
    properties: { p_location_id: LOCATION },
    required: ['p_location_id'],
  },
  {
    name: 'list_supplier_change_requests',
    description: 'Requests from managers to change supplier details, with status.',
    properties: { p_status: { type: 'string', description: 'Optional: pending, approved, rejected.' } },
    required: [],
  },
  {
    name: 'search_customers',
    description: 'Find customers by name, phone or email fragment.',
    properties: { p_location_id: LOCATION, p_query: { type: 'string' } },
    required: ['p_location_id', 'p_query'],
  },
];

/** Tables the user may already read through row-level security. */
export const READABLE_TABLES = [
  'cogs_reversals',
  'customers',
  'exchanges',
  'forecast_overrides',
  'historical_inventory_daily',
  'historical_sales_lines',
  'historical_sales_orders',
  'inventory_movements',
  'item_valuation',
  'items',
  'location_closures',
  'location_item_prices',
  'location_item_settings',
  'location_opening_hours',
  'location_tax_rates',
  'locations',
  'lots',
  'meal_remake_lines',
  'meal_remakes',
  'opening_count_lines',
  'opening_counts',
  'order_cancellation_waste',
  'order_issue_costs',
  'order_line_requirements',
  'order_lines',
  'order_state_events',
  'orders',
  'purchase_order_lines',
  'purchase_orders',
  'reason_codes',
  'receipt_lines',
  'receipts',
  'recipe_components',
  'recipe_versions',
  'refund_lines',
  'refunds',
  'reservation_allocations',
  'return_custody',
  'return_lines',
  'return_policy',
  'returns',
  'shifts',
  'stock_balances',
  'stock_count_lines',
  'stock_counts',
  'supplier_credits',
  'supplier_invoice_lines',
  'supplier_invoices',
  'supplier_items',
  'supplier_payments',
  'suppliers',
  'tenders',
  'time_entries',
  'transfer_lines',
  'transfers',
  'waste_report_lines',
  'waste_reports',
] as const;

const FILTER_OPS = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'ilike', 'in', 'is'] as const;
const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;

const READ_TABLE_TOOL: Anthropic.Tool = {
  name: 'read_table',
  description:
    'Look up individual records (orders, purchase orders, receipts, suppliers, lots, movements, tenders, refunds, ' +
    'time entries, ...) when no summary tool fits. Returns at most 200 rows plus the total number of matching ' +
    'rows. Do not add up many rows for totals: use get_sales_summary or another summary tool for totals. ' +
    'Money columns ending in _cents are cents.',
  input_schema: {
    type: 'object',
    properties: {
      table: { type: 'string', enum: [...READABLE_TABLES] },
      columns: { type: 'string', description: "Comma-separated column names, or '*' (default)." },
      filters: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            column: { type: 'string' },
            op: { type: 'string', enum: [...FILTER_OPS] },
            value: { description: "Value; an array for 'in'; null/true/false for 'is'; use % wildcards with 'ilike'." },
          },
          required: ['column', 'op', 'value'],
        },
      },
      order_by: { type: 'string' },
      ascending: { type: 'boolean' },
      limit: { type: 'integer', description: `1-${READ_TABLE_MAX_LIMIT} (default 50).` },
    },
    required: ['table'],
  },
};

export const TOOLS: Anthropic.Tool[] = [
  ...RPC_TOOLS.map((t): Anthropic.Tool => ({
    name: t.name,
    description: t.description,
    input_schema: { type: 'object', properties: t.properties, required: t.required },
  })),
  READ_TABLE_TOOL,
];

const RPC_BY_NAME = new Map(RPC_TOOLS.map((t) => [t.name, t]));

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Validates the model's arguments for an RPC tool: only declared keys, required ones present. */
export function rpcArgs(name: string, input: unknown): Record<string, unknown> {
  const tool = RPC_BY_NAME.get(name);
  if (!tool) throw new AssistantError('unknown_tool', 400);
  if (!isRecord(input)) throw new AssistantError('validation:input', 400);
  for (const key of Object.keys(input)) {
    if (!(key in tool.properties)) throw new AssistantError(`validation:unknown_argument:${key}`, 400);
  }
  for (const key of tool.required) {
    if (input[key] === undefined || input[key] === null) throw new AssistantError(`validation:missing:${key}`, 400);
  }
  return input;
}

export async function readTable(db: ReadClient, input: unknown) {
  if (!isRecord(input)) throw new AssistantError('validation:input', 400);
  const table = input.table;
  if (typeof table !== 'string' || !(READABLE_TABLES as readonly string[]).includes(table)) {
    throw new AssistantError('validation:table', 400);
  }
  const columns = input.columns === undefined ? '*' : input.columns;
  if (
    typeof columns !== 'string' ||
    (columns.trim() !== '*' && !columns.split(',').every((c) => IDENTIFIER.test(c.trim())))
  ) {
    throw new AssistantError('validation:columns', 400);
  }
  const limit = input.limit === undefined ? 50 : input.limit;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > READ_TABLE_MAX_LIMIT) {
    throw new AssistantError('validation:limit', 400);
  }
  let query = db.from(table).select(columns.replace(/\s+/g, ''), { count: 'exact' });
  const filters = input.filters === undefined ? [] : input.filters;
  if (!Array.isArray(filters) || filters.length > 10) throw new AssistantError('validation:filters', 400);
  for (const f of filters) {
    if (!isRecord(f) || typeof f.column !== 'string' || !IDENTIFIER.test(f.column)) {
      throw new AssistantError('validation:filter_column', 400);
    }
    const op = f.op;
    if (typeof op !== 'string' || !(FILTER_OPS as readonly string[]).includes(op)) {
      throw new AssistantError('validation:filter_op', 400);
    }
    if (op === 'in') {
      if (!Array.isArray(f.value) || f.value.length === 0 || f.value.length > 100) {
        throw new AssistantError('validation:filter_value', 400);
      }
      query = query.in(f.column, f.value);
    } else if (op === 'is') {
      if (f.value !== null && f.value !== true && f.value !== false)
        throw new AssistantError('validation:filter_value', 400);
      query = query.filter(f.column, 'is', f.value);
    } else {
      if (!['string', 'number', 'boolean'].includes(typeof f.value))
        throw new AssistantError('validation:filter_value', 400);
      query = query.filter(f.column, op, f.value);
    }
  }
  if (input.order_by !== undefined) {
    if (typeof input.order_by !== 'string' || !IDENTIFIER.test(input.order_by)) {
      throw new AssistantError('validation:order_by', 400);
    }
    query = query.order(input.order_by, { ascending: input.ascending !== false });
  }
  const { data, error, count } = await query.limit(limit);
  if (error) return { error: error.message };
  return { table, total_matching_rows: count, returned_rows: data?.length ?? 0, rows: data ?? [] };
}

/** Runs one tool call as the signed-in user. Errors go back to the model as tool errors. */
export async function runTool(
  db: ReadClient,
  name: string,
  input: unknown,
): Promise<{ content: string; isError: boolean }> {
  try {
    let result: unknown;
    if (name === 'read_table') {
      result = await readTable(db, input);
    } else {
      const { data, error } = await db.rpc(name, rpcArgs(name, input));
      if (error) return { content: `Error: ${error.message}`, isError: true };
      result = data;
    }
    if (isRecord(result) && typeof result.error === 'string') {
      return { content: `Error: ${result.error}`, isError: true };
    }
    return { content: clip(JSON.stringify(result ?? null)), isError: false };
  } catch (e) {
    return { content: `Error: ${e instanceof Error ? e.message : String(e)}`, isError: true };
  }
}

export function clip(text: string): string {
  if (text.length <= MAX_RESULT_CHARS) return text;
  return (
    text.slice(0, MAX_RESULT_CHARS) +
    `\n[Result truncated: ${MAX_RESULT_CHARS} of ${text.length} characters shown. Narrow the query to see the rest.]`
  );
}

// ---------------------------------------------------------------------------
// Request validation and access
// ---------------------------------------------------------------------------
export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}
export interface AssistantRequest {
  messages: ChatMessage[];
  location_id?: string;
}

export function parseRequest(body: unknown): AssistantRequest {
  if (!isRecord(body) || !Array.isArray(body.messages)) throw new AssistantError('validation:messages', 400);
  const messages = body.messages;
  if (messages.length < 1 || messages.length > MAX_CHAT_MESSAGES) throw new AssistantError('validation:messages', 400);
  const parsed: ChatMessage[] = messages.map((m) => {
    if (
      !isRecord(m) ||
      (m.role !== 'user' && m.role !== 'assistant') ||
      typeof m.content !== 'string' ||
      m.content.trim() === '' ||
      m.content.length > (m.role === 'user' ? MAX_MESSAGE_CHARS : MAX_ANSWER_CHARS)
    ) {
      throw new AssistantError('validation:messages', 400);
    }
    return { role: m.role, content: m.content };
  });
  if (parsed[0]!.role !== 'user' || parsed[parsed.length - 1]!.role !== 'user') {
    throw new AssistantError('validation:messages', 400);
  }
  const location = body.location_id;
  if (location !== undefined && location !== null && typeof location !== 'string') {
    throw new AssistantError('validation:location_id', 400);
  }
  return { messages: parsed, location_id: typeof location === 'string' ? location : undefined };
}

export interface MyContext {
  employee: { employee_id: string; display_name: string } | null;
  is_owner: boolean;
  roles: Array<{ location_id: string; location_name: string; role: string }>;
  data_mode: string;
  business_date: string;
  company_name?: string;
}

/** Managers and the owner only (CLAUDE.md §6: employees get no reports). */
export async function requireManagerOrOwner(db: ReadClient): Promise<MyContext> {
  const { data, error } = await db.rpc('get_my_context', {});
  if (error || !isRecord(data)) throw new AssistantError('unauthorized', 401);
  const ctx = data as unknown as MyContext;
  if (!ctx.employee) throw new AssistantError('unauthorized', 401);
  if (!ctx.is_owner && !ctx.roles.some((r) => r.role === 'manager')) throw new AssistantError('unauthorized', 403);
  return ctx;
}

// ---------------------------------------------------------------------------
// Prompt
// ---------------------------------------------------------------------------
export const SYSTEM_PROMPT = `You are the read-only assistant inside the Meats Around the World ERP, an internal system for a restaurant company with three locations: Provo (LOC-PRO), Spanish Fork (LOC-SFO) and Salt Lake City (LOC-SLC). You answer questions from managers and the owner about the company's ERP data: sales, orders, inventory and stock usage, recipes, purchasing, suppliers and invoices, waste, returns and refunds, planning (forecasts, replenishment, reorder points, EOQ) and staff hours.

How to answer:
- Get facts only from the tools. Never guess or invent numbers, names or dates. If the tools do not return what is needed, say so and suggest which screen of the ERP shows it.
- Prefer summary tools (get_sales_summary, get_stock_overview, get_serve_view, get_replenishment_plan, ...) over reading raw rows. Use read_table only to look up individual records, and never total large numbers of rows yourself.
- Tools run with the user's own permissions. If a tool returns "unauthorized" or fewer fields for a location, tell the user they do not have access to that detail; do not try to work around it.
- Money values from the tools are in cents: show them as US dollars (for example 1599 -> $15.99). Quantities are in each item's base unit (g, ml, each, serving): say the unit.
- Dates are local business dates in America/Denver. When the user says "last month", "this week" and so on, work out the dates from today's business date given below and state the range you used.
- In the demo, sales tools default to "combined" data: orders recorded in the app plus a synthetic sales history (May 1 - October 31, 2026). Say which source an answer uses when it matters. The synthetic history covers sales and a daily stock history used for inventory turnover (get_inventory_turnover); it has no individual stock movements or staff records.
- You cannot change anything: you cannot place or cancel orders, post receipts, edit records, issue refunds or send messages. If asked to, explain that you are read-only and name the ERP screen where a person can do it.
- Only answer questions about this ERP and its data. Politely decline anything else.
- Be concise: a direct answer first, then a short list or small table if helpful. Use plain text; simple "- " bullet lists are fine. End with one line naming the source and date range you used.`;

export function contextBlock(ctx: MyContext, selectedLocationId: string | undefined): string {
  const roles = ctx.is_owner
    ? 'owner (all locations)'
    : ctx.roles.map((r) => `${r.role} at ${r.location_name} (${r.location_id})`).join('; ');
  const selected = ctx.roles.find((r) => r.location_id === selectedLocationId);
  return [
    `Today's business date: ${ctx.business_date} (America/Denver).`,
    `Signed-in user: ${ctx.employee?.display_name ?? 'unknown'}, ${roles}.`,
    selected ? `Location currently selected in the app: ${selected.location_name} (${selected.location_id}).` : '',
    `Data mode: ${ctx.data_mode}.`,
  ]
    .filter(Boolean)
    .join('\n');
}

// ---------------------------------------------------------------------------
// The tool loop
// ---------------------------------------------------------------------------
export interface ToolCallRecord {
  name: string;
  input: unknown;
  ok: boolean;
}
export interface AssistantReply {
  answer: string;
  tools: ToolCallRecord[];
  stop: 'answered' | 'refused' | 'truncated' | 'step_limit';
  usage: { input_tokens: number; output_tokens: number; cache_read_input_tokens: number };
}

export async function runAssistant(opts: {
  anthropic: MessagesClient;
  db: ReadClient;
  request: AssistantRequest;
}): Promise<AssistantReply> {
  const { anthropic, db, request } = opts;
  const ctx = await requireManagerOrOwner(db);
  const messages: Anthropic.MessageParam[] = request.messages.map((m) => ({ role: m.role, content: m.content }));
  const tools: ToolCallRecord[] = [];
  const usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0 };

  for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
    const response = await anthropic.messages.create({
      model: MODEL,
      max_tokens: 16000,
      output_config: { effort: 'medium' },
      // Tools and the fixed instructions come first and are cached; the per-user
      // context block sits after the breakpoint so it never invalidates the cache.
      cache_control: { type: 'ephemeral' },
      system: [
        { type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } },
        { type: 'text', text: contextBlock(ctx, request.location_id) },
      ],
      tools: TOOLS,
      messages,
    });
    usage.input_tokens += response.usage.input_tokens;
    usage.output_tokens += response.usage.output_tokens;
    usage.cache_read_input_tokens += response.usage.cache_read_input_tokens ?? 0;
    const text = response.content
      .filter((b): b is Anthropic.TextBlock => b.type === 'text')
      .map((b) => b.text)
      .join('\n')
      .trim();

    if (response.stop_reason === 'refusal') {
      return { answer: 'I can’t help with that request.', tools, stop: 'refused', usage };
    }
    if (response.stop_reason === 'max_tokens') {
      return {
        answer: `${text}\n\n[The answer was cut off. Try a narrower question.]`.trim(),
        tools,
        stop: 'truncated',
        usage,
      };
    }
    if (response.stop_reason === 'pause_turn') {
      messages.push({ role: 'assistant', content: response.content });
      continue;
    }
    if (response.stop_reason !== 'tool_use') {
      return { answer: text || 'I could not find an answer in the ERP data.', tools, stop: 'answered', usage };
    }

    // Keep the full assistant turn (thinking blocks included) and answer every tool call in one message.
    messages.push({ role: 'assistant', content: response.content });
    const calls = response.content.filter((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use');
    const results = await Promise.all(calls.map((c) => runTool(db, c.name, c.input)));
    calls.forEach((c, i) => tools.push({ name: c.name, input: c.input, ok: !results[i]!.isError }));
    messages.push({
      role: 'user',
      content: calls.map((c, i): Anthropic.ToolResultBlockParam => ({
        type: 'tool_result',
        tool_use_id: c.id,
        content: results[i]!.content,
        is_error: results[i]!.isError,
      })),
    });
  }
  return {
    answer: 'I could not finish looking this up within the step limit. Try a narrower question.',
    tools,
    stop: 'step_limit',
    usage,
  };
}
