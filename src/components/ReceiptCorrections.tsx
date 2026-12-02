import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { formatCents, formatDateTime, parseDollarsToCents } from '../lib/format';
import { RECEIPT_CORRECTION_REASONS } from '../lib/receiving';
import { callRpc } from '../lib/rpc';
import { useRpcMutation } from '../lib/useRpcMutation';
import { Button, Empty, Field, inputClass, Loading, MutationStatus, QueryError } from './ui';

// Correct a posted receipt line (ADR 0055): the original stays on record; a linked
// correction moves the lot's stock and value to the corrected packs and pack cost,
// and the average cost, the PO and invoice matching follow. Managers only.

interface Correction {
  corrected_at: string;
  corrected_by: string;
  from_base_quantity: string;
  to_base_quantity: string;
  from_unit_cost: string;
  to_unit_cost: string;
  already_issued_cost_difference_cents: number;
  reason_code: string;
  note: string;
}

export interface ReceiptLineView {
  receipt_line_id: string;
  receipt_number: string;
  business_date: string;
  item_id: string;
  item_name: string;
  base_unit: string;
  pack_base_qty: string | null;
  received_base_quantity: string;
  received_unit_cost: string;
  base_quantity: string;
  unit_cost: string;
  lot_remaining: string;
  lot_reserved: string;
  corrections: Correction[];
}

const trim = (v: string) => String(Number(v));
/** Packs and pack cost (cents) from a base quantity and a cost per base unit. */
export function asPacks(line: Pick<ReceiptLineView, 'pack_base_qty'>, baseQty: string, unitCost: string) {
  const pack = Number(line.pack_base_qty ?? 1) || 1;
  return { packs: Number(baseQty) / pack, packCostCents: Math.round(Number(unitCost) * pack * 100) };
}

export function ReceiptCorrections({ poId, onChange }: { poId: string; onChange: () => void }) {
  const lines = useQuery({
    queryKey: ['po-receipt-lines', poId],
    queryFn: () => callRpc<ReceiptLineView[]>('get_po_receipt_lines', { p_po_id: poId }),
  });
  if (lines.isPending) return <Loading label="Loading receipts…" />;
  if (lines.error) return <QueryError error={lines.error} onRetry={() => void lines.refetch()} />;
  if (lines.data.length === 0) return <Empty>Nothing has been received on this order yet.</Empty>;
  return (
    <div
      className="mt-2 flex flex-col gap-3 rounded-md border border-amber-600 bg-amber-50 p-3"
      data-testid="receipt-corrections"
    >
      <h3 className="font-semibold">Correct a receipt</h3>
      <p className="text-sm text-slate-800">
        Fix packs or pack cost keyed wrongly. The original receipt stays on record; stock still in the lot and the
        average cost move to the corrected figures. Cost already used in orders stays in past COGS and is shown on the
        correction.
      </p>
      {lines.data.map((l) => (
        <CorrectionForm
          key={l.receipt_line_id}
          line={l}
          onDone={() => {
            void lines.refetch();
            onChange();
          }}
        />
      ))}
    </div>
  );
}

function CorrectionForm({ line, onDone }: { line: ReceiptLineView; onDone: () => void }) {
  const now = asPacks(line, line.base_quantity, line.unit_cost);
  const [packs, setPacks] = useState('');
  const [cost, setCost] = useState('');
  const [reason, setReason] = useState<string>('RECEIVING_ERROR');
  const [note, setNote] = useState('');
  const m = useRpcMutation(
    'correct_receipt_line',
    `correct-receipt:${line.receipt_line_id}:${line.corrections.length}`,
    {
      onSuccess: () => {
        setPacks('');
        setCost('');
        setNote('');
        onDone();
      },
    },
  );
  const costCents = cost ? parseDollarsToCents(cost) : null;
  const packsValid = packs === '' || Number(packs) > 0;
  const changed = packs !== '' || cost !== '';
  const id = line.receipt_line_id;
  return (
    <form
      className="flex flex-col gap-2 border-t border-amber-300 pt-2"
      data-testid={`receipt-line-${line.item_id}`}
      onSubmit={(e) => {
        e.preventDefault();
        void m.submit({
          p_receipt_line_id: id,
          p_packs: packs === '' ? undefined : Number(packs),
          p_pack_cost_cents: costCents ?? undefined,
          p_reason_code: reason,
          p_note: note,
        });
      }}
    >
      <p className="text-sm">
        <span className="font-semibold">{line.item_name}</span> · {line.receipt_number} ({line.business_date}) · now{' '}
        {trim(String(now.packs))} packs at {formatCents(now.packCostCents)} · {trim(line.lot_remaining)}{' '}
        {line.base_unit} still in the lot{Number(line.lot_reserved) > 0 ? `, ${trim(line.lot_reserved)} reserved` : ''}
      </p>
      {line.corrections.length ? (
        <ul className="text-xs text-slate-700">
          {line.corrections.map((c) => {
            const from = asPacks(line, c.from_base_quantity, c.from_unit_cost);
            const to = asPacks(line, c.to_base_quantity, c.to_unit_cost);
            return (
              <li key={c.corrected_at}>
                Corrected {formatDateTime(c.corrected_at)} by {c.corrected_by}: {trim(String(from.packs))} packs at{' '}
                {formatCents(from.packCostCents)} → {trim(String(to.packs))} packs at {formatCents(to.packCostCents)} (
                {c.reason_code}: {c.note})
                {c.already_issued_cost_difference_cents !== 0
                  ? ` · ${formatCents(c.already_issued_cost_difference_cents)} on stock already used stays in past COGS`
                  : ''}
              </li>
            );
          })}
        </ul>
      ) : null}
      <div className="flex flex-wrap items-end gap-2">
        <Field label="Correct packs" htmlFor={`fix-packs-${id}`}>
          <input
            id={`fix-packs-${id}`}
            inputMode="decimal"
            placeholder={trim(String(now.packs))}
            className={`${inputClass} w-24`}
            value={packs}
            onChange={(e) => setPacks(e.target.value)}
          />
        </Field>
        <Field label="Correct pack cost $" htmlFor={`fix-cost-${id}`}>
          <input
            id={`fix-cost-${id}`}
            inputMode="decimal"
            placeholder={(now.packCostCents / 100).toFixed(2)}
            className={`${inputClass} w-28`}
            value={cost}
            onChange={(e) => setCost(e.target.value)}
          />
        </Field>
        <Field label="Reason" htmlFor={`fix-reason-${id}`}>
          <select
            id={`fix-reason-${id}`}
            className={inputClass}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          >
            {RECEIPT_CORRECTION_REASONS.map((r) => (
              <option key={r.code} value={r.code}>
                {r.label}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Note (what was wrong)" htmlFor={`fix-note-${id}`}>
          <input id={`fix-note-${id}`} className={inputClass} value={note} onChange={(e) => setNote(e.target.value)} />
        </Field>
        <Button
          type="submit"
          variant="secondary"
          disabled={
            !m.canPost || !changed || !packsValid || (cost !== '' && costCents === null) || note.trim().length < 3
          }
        >
          Correct receipt
        </Button>
      </div>
      <MutationStatus
        state={m.state}
        successText="Receipt corrected; stock, average cost and the purchase order were updated."
        onRetry={() => void m.retry()}
        onCheckAgain={() => void m.checkAgain()}
      />
    </form>
  );
}
