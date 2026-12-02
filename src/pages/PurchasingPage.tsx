import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { NavLink, Navigate, useParams } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { SupplierDetailsForm, SupplierRequestsList } from '../components/SupplierRequests';
import { FormScanButton } from '../components/FormScanButton';
import { ReceiptCorrections } from '../components/ReceiptCorrections';
import {
  Badge,
  Button,
  Empty,
  Field,
  inputClass,
  Loading,
  MutationStatus,
  Notice,
  QueryError,
  ScrollRegion,
} from '../components/ui';
import { formatCents, formatDateTime, parseDollarsToCents } from '../lib/format';
import { priceFarFromPo } from '../lib/receiving';
import { callRpc } from '../lib/rpc';
import { supabase } from '../lib/supabase';
import { useRpcMutation } from '../lib/useRpcMutation';
import { qty } from './InventoryPage';

interface SupplierItem {
  supplier_item_id: string;
  supplier_id: string;
  item_id: string;
  is_primary: boolean;
  pack_description: string | null;
  pack_base_qty: string | null;
  pack_cost_cents: number | null;
  cost_basis: string | null;
  procurement_lead_days: number | null;
  lead_time_basis: string | null;
  lead_updated_at: string | null;
  items: { name: string; base_unit: string; requires_use_by: boolean } | null;
}

interface Supplier {
  supplier_id: string;
  name: string;
  version: number;
  phone: string | null;
  contact_email: string | null;
  address: string | null;
  contact_provenance: string | null;
  contact_updated_at: string | null;
  contact_verification: string;
  payment_terms_days: number | null;
  payment_terms_provenance: string | null;
  supplier_items: SupplierItem[];
}

interface PoLine {
  po_line_id: string;
  line_no: number;
  item_id: string;
  ordered_packs: string;
  received_packs: string;
  cancelled_packs: string;
  pack_base_qty: string;
  pack_cost_cents: number;
  items: { name: string; base_unit: string; requires_use_by: boolean } | null;
}

interface PurchaseOrder {
  po_id: string;
  po_number: string;
  supplier_id: string;
  status: string;
  version: number;
  expected_date: string | null;
  created_at: string;
  close_reason: string | null;
  suppliers: { name: string } | null;
  purchase_order_lines: PoLine[];
  receipts: Array<{ receipt_number: string; business_date: string }>;
}

/** Where a supplier's quoted lead time came from (demo quotes are set from the team's industry benchmarks). */
function quoteSource(basis: string | null): string {
  if (!basis) return 'demo quote';
  if (/owner-entered/i.test(basis)) return basis;
  return `demo quote, based on ${basis.toLowerCase()}`;
}

const DAY_MS = 86_400_000;
function addDays(isoDate: string, days: number): string {
  return new Date(Date.parse(`${isoDate}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}
function daysBetween(fromIso: string, toIso: string): number {
  return Math.round((Date.parse(`${toIso}T00:00:00Z`) - Date.parse(`${fromIso}T00:00:00Z`)) / DAY_MS);
}

/** Rubric wording for PO status: Order sent → Received → Closed. */
function poStatusLabel(po: PurchaseOrder, closed = false): string {
  switch (po.status) {
    case 'draft':
      return 'Draft';
    case 'submitted':
      return 'Order sent';
    case 'partially_received':
      return 'Partially received';
    case 'received':
      if (closed) return 'Closed (invoice paid)';
      return po.close_reason ? 'Closed (rest not coming)' : 'Received';
    case 'cancelled':
      return 'Cancelled';
    default:
      return po.status.replace('_', ' ');
  }
}

/** Actual receipt date vs the expected date: on time, early or late. */
function ReceiptTiming({ po }: { po: PurchaseOrder }) {
  const dates = [...new Set(po.receipts.map((r) => r.business_date))].sort();
  if (dates.length === 0) return null;
  return (
    <ul className="mt-1 flex flex-col text-xs" data-testid={`po-timing-${po.po_number}`}>
      {dates.map((d) => {
        if (!po.expected_date) return <li key={d}>Received {d} · no expected date to compare</li>;
        const diff = daysBetween(po.expected_date, d);
        return (
          <li key={d}>
            Received {d} · expected {po.expected_date} ·{' '}
            {diff === 0 ? (
              <span className="font-semibold text-green-800">on time</span>
            ) : diff < 0 ? (
              <span className="font-semibold text-green-800">
                {-diff} day{diff === -1 ? '' : 's'} early
              </span>
            ) : (
              <span className="font-semibold text-red-800">
                {diff} day{diff === 1 ? '' : 's'} late
              </span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function useSuppliers() {
  return useQuery({
    queryKey: ['suppliers'],
    queryFn: async () => {
      const { data, error } = await supabase
        .from('suppliers')
        .select(
          'supplier_id, name, version, phone, contact_email, address, contact_provenance, contact_updated_at, contact_verification, payment_terms_days, payment_terms_provenance, supplier_items(supplier_item_id, supplier_id, item_id, is_primary, pack_description, pack_base_qty, pack_cost_cents, cost_basis, procurement_lead_days, lead_time_basis, lead_updated_at, items!supplier_items_item_id_is_purchasable_fkey(name, base_unit, requires_use_by))',
        )
        .order('supplier_id');
      if (error) throw error;
      return data as unknown as Supplier[];
    },
  });
}

function provenanceBadge(p: string | null) {
  if (!p) return <Badge tone="bad">Not entered</Badge>;
  if (p.startsWith('synthetic')) return <Badge tone="warn">Synthetic demo</Badge>;
  return <Badge tone="good">Operator entered</Badge>;
}

function CreatePurchaseOrder({
  locationId,
  suppliers,
  onCreated,
}: {
  locationId: string;
  suppliers: Supplier[];
  onCreated: () => void;
}) {
  const { context } = useAuth();
  const [supplierId, setSupplierId] = useState('');
  // null = use the date calculated from lead time; a string = the user typed their own date.
  const [expectedInput, setExpected] = useState<string | null>(null);
  const [packs, setPacks] = useState<Record<string, string>>({});
  const m = useRpcMutation('create_purchase_order', `create-po:${locationId}`, {
    onSuccess: () => {
      setPacks({});
      setExpected(null);
      onCreated();
    },
  });
  const supplier = suppliers.find((s) => s.supplier_id === supplierId);
  const orderable = (supplier?.supplier_items ?? []).filter((si) => si.pack_base_qty !== null);
  const lines = Object.entries(packs)
    .filter(([, v]) => Number(v) > 0)
    .map(([id, v]) => ({ supplier_item_id: id, packs: v }));
  // Expected receipt date = today + the longest supplier lead time among the items being ordered.
  const leadDays = orderable
    .filter((si) => Number(packs[si.supplier_item_id] ?? 0) > 0 && si.procurement_lead_days !== null)
    .reduce<number | null>((max, si) => Math.max(max ?? 0, si.procurement_lead_days ?? 0), null);
  const today = context?.business_date ?? '';
  const calculated = today && leadDays !== null ? addDays(today, leadDays) : '';
  const expected = expectedInput ?? calculated;
  return (
    <form
      className="flex flex-col gap-3 rounded-lg border border-slate-300 bg-white p-4"
      onSubmit={(e) => {
        e.preventDefault();
        void m.submit({
          p_location_id: locationId,
          p_supplier_id: supplierId,
          // The RPC parameter has no default: send an explicit null (an omitted key would not match).
          p_expected_date: expected || (null as unknown as string),
          p_lines: lines,
        });
      }}
    >
      <h2 className="text-lg font-semibold">New purchase order</h2>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Supplier" htmlFor="po-supplier">
          <select
            id="po-supplier"
            className={inputClass}
            value={supplierId}
            onChange={(e) => {
              setSupplierId(e.target.value);
              setPacks({});
              setExpected(null);
            }}
          >
            <option value="">Choose…</option>
            {suppliers.map((s) => (
              <option key={s.supplier_id} value={s.supplier_id}>
                {s.supplier_id} {s.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Expected delivery date" htmlFor="po-expected">
          <input
            id="po-expected"
            type="date"
            className={inputClass}
            value={expected}
            onChange={(e) => setExpected(e.target.value)}
          />
          <p className="text-xs text-slate-700" data-testid="po-expected-basis">
            {expectedInput !== null && expectedInput !== calculated ? (
              <>
                Entered by hand.{' '}
                {calculated ? (
                  <button type="button" className="underline" onClick={() => setExpected(null)}>
                    Use calculated date ({calculated})
                  </button>
                ) : null}
              </>
            ) : leadDays !== null ? (
              `Calculated: today + ${leadDays} day${leadDays === 1 ? '' : 's'} (longest supplier lead time on this order).`
            ) : (
              'Fills in from the supplier lead time once you enter packs.'
            )}
          </p>
        </Field>
      </div>
      {supplier && orderable.length === 0 ? (
        <Notice tone="warning">
          No items from this supplier have a pack size yet. The owner sets packs under Suppliers &amp; packs.
        </Notice>
      ) : null}
      {orderable.length ? (
        <table className="w-full border-collapse text-sm">
          <thead>
            <tr className="border-b border-slate-400 text-left">
              <th className="p-1">Item</th>
              <th className="p-1">Pack</th>
              <th className="p-1">Pack cost</th>
              <th className="p-1">Quoted lead time</th>
              <th className="p-1">Packs to order</th>
            </tr>
          </thead>
          <tbody>
            {orderable.map((si) => (
              <tr key={si.supplier_item_id} className="border-b border-slate-200">
                <td className="p-1">
                  <span className="font-mono">{si.item_id}</span> {si.items?.name}
                </td>
                <td className="p-1">
                  {si.pack_description} ({qty(si.pack_base_qty)} {si.items?.base_unit})
                </td>
                <td className="p-1">{formatCents(si.pack_cost_cents)}</td>
                <td className="p-1">
                  {si.procurement_lead_days ?? '—'} d{' '}
                  <span className="text-xs">({quoteSource(si.lead_time_basis)})</span>
                </td>
                <td className="p-1">
                  <input
                    aria-label={`${si.item_id} packs`}
                    inputMode="decimal"
                    className={`${inputClass} w-24`}
                    value={packs[si.supplier_item_id] ?? ''}
                    onChange={(e) => setPacks((p) => ({ ...p, [si.supplier_item_id]: e.target.value }))}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      <Button type="submit" disabled={!m.canPost || !supplierId || lines.length === 0}>
        Create draft PO
      </Button>
      <MutationStatus
        state={m.state}
        successText="Draft purchase order created."
        onRetry={() => void m.retry()}
        onCheckAgain={() => void m.checkAgain()}
      />
    </form>
  );
}

function ReceiveForm({ po, onDone }: { po: PurchaseOrder; onDone: () => void }) {
  // All lines are shown: an over-receipt is allowed with an explicit acknowledgement.
  const open = po.purchase_order_lines;
  const [slip, setSlip] = useState('');
  const [ack, setAck] = useState(false);
  const [priceAck, setPriceAck] = useState(false);
  const [rows, setRows] = useState<Record<string, { packs: string; lot: string; useBy: string; packCost: string }>>({});
  const m = useRpcMutation('receive_purchase_order', `receive:${po.po_id}:${po.version}`, { onSuccess: onDone });
  const set = (id: string, patch: Partial<{ packs: string; lot: string; useBy: string; packCost: string }>) =>
    setRows((r) => ({ ...r, [id]: { packs: '', lot: '', useBy: '', packCost: '', ...r[id], ...patch } }));
  const lines = Object.entries(rows)
    .filter(([, r]) => Number(r.packs) > 0)
    .map(([id, r]) => ({
      po_line_id: id,
      packs: r.packs,
      supplier_lot: r.lot || undefined,
      use_by_date: r.useBy || undefined,
      pack_cost_cents: r.packCost ? (parseDollarsToCents(r.packCost) ?? undefined) : undefined,
    }));
  const over = open.some(
    (l) => Number(rows[l.po_line_id]?.packs ?? 0) + Number(l.received_packs) > Number(l.ordered_packs),
  );
  // Price check (ADR 0055): a pack cost far from the PO's is usually a typo.
  const priceOff = open.filter((l) => {
    const r = rows[l.po_line_id];
    if (!r || !(Number(r.packs) > 0) || !r.packCost) return false;
    return priceFarFromPo(parseDollarsToCents(r.packCost), l.pack_cost_cents);
  });
  return (
    <form
      className="mt-2 flex flex-col gap-2 rounded-md border border-emerald-700 bg-emerald-50 p-3"
      onSubmit={(e) => {
        e.preventDefault();
        void m.submit({
          p_po_id: po.po_id,
          p_expected_version: po.version,
          p_packing_slip_ref: slip || (null as unknown as string),
          p_lines: lines,
          p_acknowledge_over_receipt: ack,
          p_acknowledge_price_check: priceAck,
        });
      }}
    >
      <h3 className="font-semibold">Receive delivery</h3>
      <p className="text-sm text-slate-700">Enter only what actually arrived.</p>
      <FormScanButton
        title="Scan delivered items"
        context="receiving"
        lines={open.map((l) => ({
          key: l.po_line_id,
          itemId: l.item_id,
          itemName: l.items?.name ?? l.item_id,
          label: `${qty(l.pack_base_qty)} ${l.items?.base_unit ?? ''} packs`,
          detail: `${qty(String(Number(l.ordered_packs) - Number(l.received_packs)))} packs still open.${
            l.items?.requires_use_by ? ' Use-by date required: enter it on the form.' : ''
          }`,
          current: rows[l.po_line_id]?.packs ?? '',
        }))}
        unitFor={() => 'packs'}
        onApply={(key, value) => set(key, { packs: value })}
      />
      <Field label="Packing slip / reference" htmlFor={`slip-${po.po_id}`}>
        <input id={`slip-${po.po_id}`} className={inputClass} value={slip} onChange={(e) => setSlip(e.target.value)} />
      </Field>
      <table className="w-full border-collapse text-sm">
        <thead>
          <tr className="border-b border-slate-400 text-left">
            <th className="p-1">Item</th>
            <th className="p-1">Open packs</th>
            <th className="p-1">Packs received</th>
            <th className="p-1">Supplier lot</th>
            <th className="p-1">Use-by</th>
            <th className="p-1">Actual pack cost $</th>
          </tr>
        </thead>
        <tbody>
          {open.map((l) => (
            <tr key={l.po_line_id} className="border-b border-slate-200">
              <td className="p-1">
                {l.items?.name}
                {l.items?.requires_use_by ? (
                  <>
                    {' '}
                    <Badge tone="warn">use-by</Badge>
                  </>
                ) : null}
              </td>
              <td className="p-1">{qty(String(Number(l.ordered_packs) - Number(l.received_packs)))}</td>
              <td className="p-1">
                <input
                  aria-label={`${l.item_id} packs received`}
                  data-scan-key={l.po_line_id}
                  inputMode="decimal"
                  className={`${inputClass} w-20`}
                  value={rows[l.po_line_id]?.packs ?? ''}
                  onChange={(e) => set(l.po_line_id, { packs: e.target.value })}
                />
              </td>
              <td className="p-1">
                <input
                  aria-label={`${l.item_id} supplier lot`}
                  className={`${inputClass} w-28`}
                  value={rows[l.po_line_id]?.lot ?? ''}
                  onChange={(e) => set(l.po_line_id, { lot: e.target.value })}
                />
              </td>
              <td className="p-1">
                <input
                  aria-label={`${l.item_id} use-by`}
                  type="date"
                  className={inputClass}
                  value={rows[l.po_line_id]?.useBy ?? ''}
                  onChange={(e) => set(l.po_line_id, { useBy: e.target.value })}
                />
              </td>
              <td className="p-1">
                <input
                  aria-label={`${l.item_id} actual pack cost`}
                  inputMode="decimal"
                  placeholder={(l.pack_cost_cents / 100).toFixed(2)}
                  className={`${inputClass} w-24`}
                  value={rows[l.po_line_id]?.packCost ?? ''}
                  onChange={(e) => set(l.po_line_id, { packCost: e.target.value })}
                />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {over ? (
        <label className="flex min-h-11 items-center gap-2 text-sm font-semibold">
          <input type="checkbox" className="h-6 w-6" checked={ack} onChange={(e) => setAck(e.target.checked)} />I
          acknowledge this is more than was ordered (recorded in the audit log)
        </label>
      ) : null}
      {priceOff.length ? (
        <div className="rounded-md border-l-4 border-amber-600 bg-amber-50 p-2 text-sm" role="alert">
          <p className="font-semibold">Check these prices: more than 50% away from the purchase order.</p>
          <ul className="list-disc pl-5">
            {priceOff.map((l) => (
              <li key={l.po_line_id}>
                {l.items?.name}: entered {formatCents(parseDollarsToCents(rows[l.po_line_id]!.packCost) ?? 0)} per pack,
                ordered at {formatCents(l.pack_cost_cents)}
              </li>
            ))}
          </ul>
          <label className="mt-1 flex min-h-11 items-center gap-2 font-semibold">
            <input
              type="checkbox"
              className="h-6 w-6"
              checked={priceAck}
              onChange={(e) => setPriceAck(e.target.checked)}
            />
            The invoice really shows this price (recorded in the audit log)
          </label>
        </div>
      ) : null}
      <Button
        type="submit"
        disabled={!m.canPost || lines.length === 0 || (over && !ack) || (priceOff.length > 0 && !priceAck)}
      >
        Post receipt
      </Button>
      <MutationStatus
        state={m.state}
        successText="Receipt posted; stock and average cost updated."
        onRetry={() => void m.retry()}
        onCheckAgain={() => void m.checkAgain()}
      />
    </form>
  );
}

function PoCard({ po, onChange, closed = false }: { po: PurchaseOrder; onChange: () => void; closed?: boolean }) {
  const [receiving, setReceiving] = useState(false);
  const [correcting, setCorrecting] = useState(false);
  const [reason, setReason] = useState('');
  const submit = useRpcMutation('submit_purchase_order', `submit-po:${po.po_id}:${po.version}`, {
    onSuccess: onChange,
  });
  const cancel = useRpcMutation('cancel_purchase_order_balance', `cancel-po:${po.po_id}:${po.version}`, {
    onSuccess: onChange,
  });
  const openForReceipt = po.status === 'submitted' || po.status === 'partially_received';
  return (
    <li className="rounded-md border border-slate-400 bg-white p-3">
      <div className="flex flex-wrap items-center gap-2">
        <p className="mr-auto font-semibold">
          {po.po_number} · {po.suppliers?.name}
        </p>
        <Badge tone={po.status === 'received' ? 'good' : po.status === 'cancelled' ? 'bad' : 'neutral'}>
          {poStatusLabel(po, closed)}
        </Badge>
      </div>
      <p className="text-xs text-slate-600">
        Created {formatDateTime(po.created_at)}
        {po.expected_date ? ` · expected ${po.expected_date}` : ''}
      </p>
      <ReceiptTiming po={po} />
      <table className="mt-2 w-full border-collapse text-sm">
        <thead>
          <tr className="border-b border-slate-300 text-left">
            <th className="p-1">Item</th>
            <th className="p-1">Ordered</th>
            <th className="p-1">Received</th>
            <th className="p-1">Cancelled</th>
            <th className="p-1">Pack</th>
          </tr>
        </thead>
        <tbody>
          {po.purchase_order_lines
            .sort((a, b) => a.line_no - b.line_no)
            .map((l) => (
              <tr key={l.po_line_id} className="border-b border-slate-100">
                <td className="p-1">{l.items?.name}</td>
                <td className="p-1">{qty(l.ordered_packs)}</td>
                <td className="p-1">{qty(l.received_packs)}</td>
                <td className="p-1">{qty(l.cancelled_packs)}</td>
                <td className="p-1">
                  {qty(l.pack_base_qty)} {l.items?.base_unit} @ {formatCents(l.pack_cost_cents)}
                </td>
              </tr>
            ))}
        </tbody>
      </table>
      <div className="mt-2 flex flex-wrap gap-2">
        {po.status === 'draft' ? (
          <Button
            disabled={!submit.canPost}
            onClick={() => void submit.submit({ p_po_id: po.po_id, p_expected_version: po.version })}
          >
            Submit (placed outside the app)
          </Button>
        ) : null}
        {openForReceipt ? (
          <Button variant="secondary" onClick={() => setReceiving((r) => !r)}>
            {receiving ? 'Close receiving' : 'Receive…'}
          </Button>
        ) : null}
        {po.receipts.length > 0 ? (
          <Button variant="secondary" onClick={() => setCorrecting((c) => !c)}>
            {correcting ? 'Close corrections' : 'Correct a receipt…'}
          </Button>
        ) : null}
      </div>
      {correcting ? <ReceiptCorrections poId={po.po_id} onChange={onChange} /> : null}
      <MutationStatus
        state={submit.state}
        successText="Purchase order submitted."
        onRetry={() => void submit.retry()}
        onCheckAgain={() => void submit.checkAgain()}
      />
      {receiving && openForReceipt ? (
        <ReceiveForm
          po={po}
          onDone={() => {
            setReceiving(false);
            onChange();
          }}
        />
      ) : null}
      {['draft', 'submitted', 'partially_received'].includes(po.status) ? (
        <form
          className="mt-2 flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void cancel.submit({ p_po_id: po.po_id, p_expected_version: po.version, p_reason: reason });
          }}
        >
          <Field
            label={po.status === 'draft' ? 'Cancel draft — reason' : 'Close unreceived balance — reason'}
            htmlFor={`po-cancel-${po.po_id}`}
          >
            <input
              id={`po-cancel-${po.po_id}`}
              className={inputClass}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            />
          </Field>
          <Button type="submit" variant="danger" disabled={!cancel.canPost || reason.trim().length < 3}>
            Cancel balance
          </Button>
          <div className="w-full">
            <MutationStatus
              state={cancel.state}
              successText="Open balance cancelled."
              onRetry={() => void cancel.retry()}
              onCheckAgain={() => void cancel.checkAgain()}
            />
          </div>
        </form>
      ) : null}
    </li>
  );
}

function PurchaseOrders({ locationId }: { locationId: string }) {
  const queryClient = useQueryClient();
  const suppliers = useSuppliers();
  const pos = useQuery({
    queryKey: ['purchase-orders', locationId],
    queryFn: async () => {
      const { data, error } = await supabase
        .from('purchase_orders')
        .select(
          'po_id, po_number, supplier_id, status, version, expected_date, created_at, close_reason, suppliers(name), receipts(receipt_number, business_date), purchase_order_lines(po_line_id, line_no, item_id, ordered_packs, received_packs, cancelled_packs, pack_base_qty, pack_cost_cents, items!purchase_order_lines_item_id_fkey(name, base_unit, requires_use_by))',
        )
        .eq('location_id', locationId)
        .order('created_at', { ascending: false })
        .limit(50);
      if (error) throw error;
      return data as unknown as PurchaseOrder[];
    },
  });
  // Received POs whose every received line is on a paid supplier invoice show as "Closed".
  const closed = useQuery({
    queryKey: ['purchase-orders', locationId, 'closed'],
    queryFn: () => callRpc<{ po_ids: string[] }>('get_closed_purchase_orders', { p_location_id: locationId }),
  });
  const closedIds = new Set(closed.data?.po_ids ?? []);
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['purchase-orders', locationId] });
    void queryClient.invalidateQueries({ queryKey: ['stock', locationId] });
    void queryClient.invalidateQueries({ queryKey: ['pos-menu'] });
  };
  return (
    <div className="flex flex-col gap-4">
      {suppliers.data ? (
        <CreatePurchaseOrder locationId={locationId} suppliers={suppliers.data} onCreated={refresh} />
      ) : suppliers.error ? (
        <QueryError error={suppliers.error} />
      ) : (
        <Loading />
      )}
      <h2 className="text-lg font-semibold">Purchase orders</h2>
      {pos.isPending ? (
        <Loading />
      ) : pos.error ? (
        <QueryError error={pos.error} onRetry={() => void pos.refetch()} />
      ) : pos.data.length === 0 ? (
        <Empty>No purchase orders yet.</Empty>
      ) : (
        <ul className="flex flex-col gap-3">
          {pos.data.map((po) => (
            <PoCard key={`${po.po_id}:${po.version}`} po={po} onChange={refresh} closed={closedIds.has(po.po_id)} />
          ))}
        </ul>
      )}
    </div>
  );
}

function SupplierTerms({ supplier, canEdit }: { supplier: Supplier; canEdit: boolean }) {
  const queryClient = useQueryClient();
  const [days, setDays] = useState(supplier.payment_terms_days?.toString() ?? '');
  const m = useRpcMutation('set_supplier_terms', `terms:${supplier.supplier_id}`, {
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['suppliers'] }),
  });
  return (
    <form
      className="flex flex-wrap items-end gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        void m.submit({ p_supplier_id: supplier.supplier_id, p_payment_terms_days: Number(days) });
      }}
    >
      <p className="text-sm">
        Payment terms: {supplier.payment_terms_days ?? '—'} days {provenanceBadge(supplier.payment_terms_provenance)}
      </p>
      {canEdit ? (
        <>
          <Field label="Terms (days)" htmlFor={`terms-${supplier.supplier_id}`}>
            <input
              id={`terms-${supplier.supplier_id}`}
              inputMode="numeric"
              className={`${inputClass} w-24`}
              value={days}
              onChange={(e) => setDays(e.target.value)}
            />
          </Field>
          <Button type="submit" variant="secondary" disabled={!m.canPost || !/^\d{1,3}$/.test(days)}>
            Save terms
          </Button>
        </>
      ) : null}
      <div className="w-full">
        <MutationStatus
          state={m.state}
          successText="Terms saved."
          onRetry={() => void m.retry()}
          onCheckAgain={() => void m.checkAgain()}
        />
      </div>
    </form>
  );
}

function PackEditor({ si, canEdit }: { si: SupplierItem; canEdit: boolean }) {
  const queryClient = useQueryClient();
  const [desc, setDesc] = useState(si.pack_description ?? '');
  const [baseQty, setBaseQty] = useState(si.pack_base_qty ? qty(si.pack_base_qty) : '');
  const [cost, setCost] = useState(si.pack_cost_cents != null ? (si.pack_cost_cents / 100).toFixed(2) : '');
  const [basis, setBasis] = useState(si.cost_basis === 'quoted' ? 'quoted' : 'estimated');
  const m = useRpcMutation('set_supplier_item_pack', `pack:${si.supplier_item_id}`, {
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['suppliers'] }),
  });
  const cents = parseDollarsToCents(cost);
  return (
    <li className="border-b border-slate-200 py-2 text-sm">
      <p>
        <span className="font-mono">{si.item_id}</span> {si.items?.name} ·{' '}
        {si.pack_base_qty
          ? `${si.pack_description} = ${qty(si.pack_base_qty)} ${si.items?.base_unit} @ ${formatCents(si.pack_cost_cents)}`
          : 'No pack yet'}{' '}
        {si.cost_basis ? (
          si.cost_basis.startsWith('synthetic') ? (
            <Badge tone="warn">Synthetic demo</Badge>
          ) : (
            <Badge tone="good">{si.cost_basis}</Badge>
          )
        ) : (
          <Badge tone="bad">Not entered</Badge>
        )}{' '}
        <span className="text-xs">
          Quoted lead time {si.procurement_lead_days ?? '—'} d{' '}
          {si.lead_updated_at ? (
            <Badge tone="good">Owner-entered {formatDateTime(si.lead_updated_at)}</Badge>
          ) : (
            <>({quoteSource(si.lead_time_basis)})</>
          )}
        </span>
      </p>
      {canEdit ? (
        <form
          className="mt-1 flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (cents !== null)
              void m.submit({
                p_supplier_item_id: si.supplier_item_id,
                p_pack_description: desc,
                p_pack_base_qty: Number(baseQty),
                p_pack_cost_cents: cents,
                p_cost_basis: basis,
              });
          }}
        >
          <Field label="Pack description" htmlFor={`pack-desc-${si.supplier_item_id}`}>
            <input
              id={`pack-desc-${si.supplier_item_id}`}
              className={`${inputClass} w-40`}
              value={desc}
              onChange={(e) => setDesc(e.target.value)}
            />
          </Field>
          <Field label={`Pack size (${si.items?.base_unit})`} htmlFor={`pack-qty-${si.supplier_item_id}`}>
            <input
              id={`pack-qty-${si.supplier_item_id}`}
              inputMode="decimal"
              className={`${inputClass} w-28`}
              value={baseQty}
              onChange={(e) => setBaseQty(e.target.value)}
            />
          </Field>
          <Field label="Pack cost $" htmlFor={`pack-cost-${si.supplier_item_id}`}>
            <input
              id={`pack-cost-${si.supplier_item_id}`}
              inputMode="decimal"
              className={`${inputClass} w-24`}
              value={cost}
              onChange={(e) => setCost(e.target.value)}
            />
          </Field>
          <Field label="Cost basis" htmlFor={`pack-basis-${si.supplier_item_id}`}>
            <select
              id={`pack-basis-${si.supplier_item_id}`}
              className={inputClass}
              value={basis}
              onChange={(e) => setBasis(e.target.value)}
            >
              <option value="quoted">Quoted</option>
              <option value="estimated">Estimated</option>
            </select>
          </Field>
          <Button
            type="submit"
            variant="secondary"
            disabled={!m.canPost || !desc.trim() || !(Number(baseQty) > 0) || cents === null}
          >
            Save pack
          </Button>
          <div className="w-full">
            <MutationStatus
              state={m.state}
              successText="Pack saved."
              onRetry={() => void m.retry()}
              onCheckAgain={() => void m.checkAgain()}
            />
          </div>
        </form>
      ) : null}
    </li>
  );
}

function SupplierContact({ s, canEdit, locationId }: { s: Supplier; canEdit: boolean; locationId: string }) {
  const [open, setOpen] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);
  return (
    <div className="flex flex-col gap-1">
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-700">
        <span>
          Phone {s.phone ?? 'not supplied'} · Email {s.contact_email ?? 'not supplied'} · Address{' '}
          {s.address ?? 'not supplied'}
        </span>
        {s.contact_updated_at ? (
          <Badge tone="good">Owner-entered {formatDateTime(s.contact_updated_at)}</Badge>
        ) : (
          <Badge tone="warn">Source list, unverified</Badge>
        )}
        <span>{s.contact_verification}</span>
      </p>
      {open ? (
        <SupplierDetailsForm
          supplier={s}
          mode={canEdit ? 'edit' : 'request'}
          locationId={locationId}
          onDone={(message) => {
            setSaved(message);
            setOpen(false);
          }}
          onCancel={() => setOpen(false)}
        />
      ) : (
        <div className="flex flex-col gap-2">
          {saved ? <Notice tone="success">{saved}</Notice> : null}
          <Button
            variant="secondary"
            className="self-start"
            onClick={() => {
              setSaved(null);
              setOpen(true);
            }}
          >
            {canEdit ? `Edit ${s.supplier_id} details` : `Request change to ${s.supplier_id}`}
          </Button>
        </div>
      )}
    </div>
  );
}

function SuppliersPanel({ canEdit, locationId }: { canEdit: boolean; locationId: string }) {
  const suppliers = useSuppliers();
  if (suppliers.isPending) return <Loading />;
  if (suppliers.error) return <QueryError error={suppliers.error} onRetry={() => void suppliers.refetch()} />;
  return (
    <div className="flex flex-col gap-3">
      <Notice tone="info">
        Supplier contacts come from the source list and are <strong>not independently verified</strong>. Missing phone
        numbers stay blank.{' '}
        {canEdit
          ? 'Edit contacts, lead times, terms and packs here.'
          : 'Only the owner edits suppliers. Use “Request change” to send the owner new details a supplier gave you.'}
      </Notice>
      <section aria-labelledby="supplier-requests-heading" className="flex flex-col gap-2">
        <h2 id="supplier-requests-heading" className="text-lg font-semibold">
          {canEdit ? 'Change requests waiting for you' : 'Your change requests'}
        </h2>
        <SupplierRequestsList status={canEdit ? 'pending' : undefined} compact={!canEdit} />
      </section>
      {canEdit ? <AddSupplierForm /> : null}
      <ul className="flex flex-col gap-3">
        {suppliers.data.map((s) => (
          <li key={s.supplier_id} className="rounded-md border border-slate-300 bg-white p-3">
            <p className="font-semibold">
              {s.supplier_id} {s.name}
            </p>
            <SupplierContact s={s} canEdit={canEdit} locationId={locationId} />
            <SupplierTerms supplier={s} canEdit={canEdit} />
            <ul>
              {s.supplier_items.map((si) => (
                <PackEditor key={si.supplier_item_id} si={si} canEdit={canEdit} />
              ))}
            </ul>
            {canEdit ? <AddSupplierItemForm supplier={s} /> : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Owner: add a new supplier with contact info and payment terms (e.g. 30 = Net 30). */
function AddSupplierForm() {
  const queryClient = useQueryClient();
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [address, setAddress] = useState('');
  const [terms, setTerms] = useState('30');
  const [buys, setBuys] = useState('');
  const m = useRpcMutation<{ supplier_id: string }>('create_supplier', 'create-supplier', {
    onSuccess: () => {
      setName('');
      setPhone('');
      setEmail('');
      setAddress('');
      setTerms('30');
      setBuys('');
      void queryClient.invalidateQueries({ queryKey: ['suppliers'] });
      void queryClient.invalidateQueries({ queryKey: ['supplier-scorecard'] });
    },
  });
  const termsOk = /^\d{1,3}$/.test(terms.trim()) || terms.trim() === '';
  return (
    <details className="rounded-md border border-slate-300 bg-white p-3" data-testid="add-supplier">
      <summary className="min-h-11 cursor-pointer py-2 font-semibold">Add a new supplier</summary>
      <form
        className="mt-2 flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          void m.submit({
            p_name: name,
            p_phone: phone || undefined,
            p_contact_email: email || undefined,
            p_address: address || undefined,
            p_payment_terms_days: terms.trim() === '' ? undefined : Number(terms),
            p_what_we_buy: buys || undefined,
          });
        }}
      >
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Supplier name" htmlFor="new-sup-name">
            <input id="new-sup-name" className={inputClass} value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label="Phone" htmlFor="new-sup-phone">
            <input
              id="new-sup-phone"
              className={inputClass}
              inputMode="tel"
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
            />
          </Field>
          <Field label="Contact e-mail" htmlFor="new-sup-email">
            <input
              id="new-sup-email"
              type="email"
              className={inputClass}
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </Field>
          <Field label="Address" htmlFor="new-sup-address">
            <input
              id="new-sup-address"
              className={inputClass}
              value={address}
              onChange={(e) => setAddress(e.target.value)}
            />
          </Field>
          <Field label="Payment terms (days; 30 = Net 30)" htmlFor="new-sup-terms">
            <input
              id="new-sup-terms"
              inputMode="numeric"
              className={inputClass}
              value={terms}
              onChange={(e) => setTerms(e.target.value)}
            />
          </Field>
          <Field label="What we buy from them" htmlFor="new-sup-buys">
            <input id="new-sup-buys" className={inputClass} value={buys} onChange={(e) => setBuys(e.target.value)} />
          </Field>
        </div>
        <p className="text-xs text-slate-700">
          After adding the supplier, add the items they sell (pack, cost and quoted lead time) on their card below.
        </p>
        <Button type="submit" disabled={!m.canPost || name.trim().length < 2 || !termsOk}>
          Add supplier
        </Button>
        <MutationStatus
          state={m.state}
          successText="Supplier added."
          onRetry={() => void m.retry()}
          onCheckAgain={() => void m.checkAgain()}
        />
      </form>
    </details>
  );
}

interface PurchasableItem {
  item_id: string;
  name: string;
  base_unit: string;
}

/** Owner: record an item this supplier sells, with its pack, pack cost and quoted lead time. */
function AddSupplierItemForm({ supplier }: { supplier: Supplier }) {
  const queryClient = useQueryClient();
  const [itemId, setItemId] = useState('');
  const [packDesc, setPackDesc] = useState('');
  const [packQty, setPackQty] = useState('');
  const [packCost, setPackCost] = useState('');
  const [lead, setLead] = useState('');
  const items = useQuery({
    queryKey: ['purchasable-items'],
    queryFn: async () => {
      const { data, error } = await supabase
        .from('items')
        .select('item_id, name, base_unit')
        .neq('item_type', 'finished_dish')
        .order('item_id');
      if (error) throw error;
      return data as PurchasableItem[];
    },
  });
  const m = useRpcMutation('add_supplier_item', `add-supplier-item:${supplier.supplier_id}`, {
    onSuccess: () => {
      setItemId('');
      setPackDesc('');
      setPackQty('');
      setPackCost('');
      setLead('');
      void queryClient.invalidateQueries({ queryKey: ['suppliers'] });
    },
  });
  const already = new Set(supplier.supplier_items.map((si) => si.item_id));
  const choices = (items.data ?? []).filter((i) => !already.has(i.item_id));
  const unit = choices.find((i) => i.item_id === itemId)?.base_unit ?? 'base units';
  const cents = parseDollarsToCents(packCost);
  const valid = itemId !== '' && Number(packQty) > 0 && cents !== null && /^\d{1,3}$/.test(lead.trim());
  const id = supplier.supplier_id;
  return (
    <details className="mt-2" data-testid={`add-item-${id}`}>
      <summary className="min-h-11 cursor-pointer py-2 text-sm font-semibold">Add an item this supplier sells</summary>
      <form
        className="flex flex-col gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void m.submit({
            p_supplier_id: id,
            p_item_id: itemId,
            p_pack_description: packDesc,
            p_pack_base_qty: Number(packQty),
            p_pack_cost_cents: cents ?? 0,
            p_lead_days: Number(lead),
          });
        }}
      >
        <div className="grid gap-2 sm:grid-cols-2">
          <Field label="Item" htmlFor={`add-item-${id}-item`}>
            <select
              id={`add-item-${id}-item`}
              className={inputClass}
              value={itemId}
              onChange={(e) => setItemId(e.target.value)}
            >
              <option value="">Choose…</option>
              {choices.map((i) => (
                <option key={i.item_id} value={i.item_id}>
                  {i.item_id} {i.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Pack description" htmlFor={`add-item-${id}-desc`}>
            <input
              id={`add-item-${id}-desc`}
              className={inputClass}
              placeholder="Case of 4 x 2.5 kg"
              value={packDesc}
              onChange={(e) => setPackDesc(e.target.value)}
            />
          </Field>
          <Field label={`Pack size (${unit})`} htmlFor={`add-item-${id}-qty`}>
            <input
              id={`add-item-${id}-qty`}
              inputMode="decimal"
              className={inputClass}
              value={packQty}
              onChange={(e) => setPackQty(e.target.value)}
            />
          </Field>
          <Field label="Pack cost ($)" htmlFor={`add-item-${id}-cost`}>
            <input
              id={`add-item-${id}-cost`}
              inputMode="decimal"
              className={inputClass}
              value={packCost}
              onChange={(e) => setPackCost(e.target.value)}
            />
          </Field>
          <Field label="Quoted lead time (days)" htmlFor={`add-item-${id}-lead`}>
            <input
              id={`add-item-${id}-lead`}
              inputMode="numeric"
              className={inputClass}
              value={lead}
              onChange={(e) => setLead(e.target.value)}
            />
          </Field>
        </div>
        <Button type="submit" variant="secondary" disabled={!m.canPost || !valid}>
          Add item
        </Button>
        <MutationStatus
          state={m.state}
          successText="Item added to this supplier."
          onRetry={() => void m.retry()}
          onCheckAgain={() => void m.checkAgain()}
        />
      </form>
    </details>
  );
}

interface ScorecardRow {
  supplier_id: string;
  name: string;
  payment_terms_days: number | null;
  orders: number;
  on_time_pct: string | null;
  avg_actual_lead_days: string | null;
  avg_quoted_lead_days: string | null;
  fill_rate_pct: string | null;
  lead_accuracy_pct: string | null;
  last_received: string | null;
  owed_cents: number;
  overdue_cents: number;
  open_invoices: number;
  next_due_date: string | null;
  oldest_due_date: string | null;
  score: string | null;
  rating: 'keep' | 'watch' | 'replace' | 'not_enough_history';
}

interface Scorecard {
  as_of: string;
  sources: string;
  suppliers: ScorecardRow[];
}

const RATING: Record<ScorecardRow['rating'], { label: string; tone: 'good' | 'warn' | 'bad' | 'neutral' }> = {
  keep: { label: 'Keep', tone: 'good' },
  watch: { label: 'Watch', tone: 'warn' },
  replace: { label: 'Replace', tone: 'bad' },
  not_enough_history: { label: 'Not enough orders yet', tone: 'neutral' },
};

const pct = (v: string | null) => (v === null ? '—' : `${Number(v).toFixed(1)}%`);
const days = (v: string | null) => (v === null ? '—' : `${Number(v).toFixed(1)} d`);

/** One screen with every supplier's measures and an overall Keep / Watch / Replace rating. */
function SupplierScorecard() {
  const card = useQuery({
    queryKey: ['supplier-scorecard'],
    queryFn: () => callRpc<Scorecard>('get_supplier_scorecard', {}),
  });
  if (card.isPending) return <Loading label="Scoring suppliers…" />;
  if (card.error) return <QueryError error={card.error} onRetry={() => void card.refetch()} />;
  const rows = [...card.data.suppliers].sort(
    (a, b) => Number(b.score ?? -1) - Number(a.score ?? -1) || a.supplier_id.localeCompare(b.supplier_id),
  );
  const count = (r: ScorecardRow['rating']) => rows.filter((x) => x.rating === r).length;
  return (
    <div className="flex flex-col gap-3" data-testid="supplier-scorecard">
      <Notice tone="info" title="How the score works">
        Score = 40% on-time delivery + 40% fill rate + 20% lead-time accuracy. <strong>Keep</strong> 90 or more,{' '}
        <strong>Watch</strong> 75–89, <strong>Replace</strong> under 75 (at least 3 finished orders). On time = received
        on or before the expected date (order date + quoted lead time). Lead-time accuracy = 100 minus 10 points per day
        late on average. Amounts owed are shown for payment tracking but are not scored: they measure us, not the
        supplier.
      </Notice>
      <p className="text-xs text-slate-700">
        As of {card.data.as_of} · computed from {card.data.sources} · {count('keep')} keep · {count('watch')} watch ·{' '}
        {count('replace')} replace
      </p>
      <ScrollRegion label="Supplier scorecard">
        <table className="w-full border-collapse text-sm">
          <thead>
            <tr className="border-b border-slate-400 text-left">
              <th scope="col" className="p-2">
                Supplier
              </th>
              <th scope="col" className="p-2">
                Orders
              </th>
              <th scope="col" className="p-2">
                On-time delivery
              </th>
              <th scope="col" className="p-2">
                Lead time: actual vs quoted
              </th>
              <th scope="col" className="p-2">
                Fill rate
              </th>
              <th scope="col" className="p-2">
                Owed · due dates
              </th>
              <th scope="col" className="p-2">
                Score
              </th>
              <th scope="col" className="p-2">
                Rating
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.supplier_id} className="border-b border-slate-200" data-testid={`score-${r.supplier_id}`}>
                <th scope="row" className="p-2 text-left">
                  <span className="font-semibold">{r.name}</span>
                  <span className="block text-xs font-normal text-slate-700">
                    {r.supplier_id} · {r.payment_terms_days === null ? 'terms not set' : `Net ${r.payment_terms_days}`}
                  </span>
                </th>
                <td className="p-2">{r.orders}</td>
                <td className="p-2">{pct(r.on_time_pct)}</td>
                <td className="p-2">
                  {days(r.avg_actual_lead_days)} vs {days(r.avg_quoted_lead_days)}
                  {r.lead_accuracy_pct !== null ? (
                    <span className="block text-xs text-slate-700">accuracy {pct(r.lead_accuracy_pct)}</span>
                  ) : null}
                </td>
                <td className="p-2">{pct(r.fill_rate_pct)}</td>
                <td className="p-2">
                  {r.owed_cents > 0 ? (
                    <>
                      {formatCents(r.owed_cents)}{' '}
                      <span className="text-xs text-slate-700">
                        ({r.open_invoices} open
                        {r.next_due_date ? ` · next due ${r.next_due_date}` : ''})
                      </span>
                      {r.overdue_cents > 0 ? (
                        <span className="block text-xs font-semibold text-red-800">
                          {formatCents(r.overdue_cents)} overdue (oldest due {r.oldest_due_date})
                        </span>
                      ) : null}
                    </>
                  ) : (
                    'Nothing owed'
                  )}
                </td>
                <td className="p-2 font-semibold">{r.score === null ? '—' : Number(r.score).toFixed(1)}</td>
                <td className="p-2">
                  <Badge tone={RATING[r.rating].tone}>{RATING[r.rating].label}</Badge>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </ScrollRegion>
    </div>
  );
}

export function PurchasingPage() {
  const { context, selectedLocation } = useAuth();
  const { tab } = useParams();
  if (!selectedLocation) return <Notice tone="warning">Choose a location.</Notice>;
  if (selectedLocation.role === 'employee')
    return (
      <Notice tone="warning" title="Not permitted">
        Purchasing and supplier costs are available to managers and the owner.
      </Notice>
    );
  if (tab !== 'orders' && tab !== 'suppliers' && tab !== 'scorecard')
    return <Navigate to="/purchasing/orders" replace />;
  return (
    <section aria-labelledby="purchasing-heading" className="flex flex-col gap-4">
      <h1 id="purchasing-heading" className="text-2xl font-bold">
        Purchasing — {selectedLocation.location_name}
      </h1>
      <nav aria-label="Purchasing sections" className="flex flex-wrap gap-2">
        {[
          { id: 'orders', label: 'Purchase orders & receiving' },
          { id: 'suppliers', label: 'Suppliers & packs' },
          { id: 'scorecard', label: 'Supplier scorecard' },
        ].map((t) => (
          <NavLink
            key={t.id}
            to={`/purchasing/${t.id}`}
            className={({ isActive }) =>
              `inline-flex min-h-11 items-center rounded-md border px-3 text-sm font-semibold ${isActive ? 'border-emerald-800 bg-emerald-800 text-white' : 'border-slate-400 bg-white'}`
            }
          >
            {t.label}
          </NavLink>
        ))}
      </nav>
      {tab === 'orders' ? (
        <PurchaseOrders locationId={selectedLocation.location_id} />
      ) : tab === 'scorecard' ? (
        <SupplierScorecard />
      ) : (
        <SuppliersPanel canEdit={Boolean(context?.is_owner)} locationId={selectedLocation.location_id} />
      )}
    </section>
  );
}
