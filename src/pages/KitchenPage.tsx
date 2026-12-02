import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useAuth } from '../auth/AuthContext';
import { ApprovalFields, approvalArgs, emptyApproval, type Approval } from '../components/ApprovalFields';
import { Badge, Button, Empty, Field, inputClass, Loading, MutationStatus, Notice, QueryError } from '../components/ui';
import { formatCents, formatDateTime } from '../lib/format';
import { callRpc } from '../lib/rpc';
import { supabase } from '../lib/supabase';
import { useRpcMutation } from '../lib/useRpcMutation';
import { formatKitchenTime, kitchenSchedule } from '../lib/webOrders';
import { RecordTender, type OrderResult } from './PosPage';

interface KitchenOrder {
  order_id: string;
  order_number: string;
  pickup_code: string;
  status: 'accepted' | 'preparing' | 'ready';
  version: number;
  revision: number;
  pickup_name: string | null;
  note: string | null;
  has_kitchen_items: boolean;
  total_cents: number;
  gross_cents: number;
  discount_cents: number;
  net_cents: number;
  tax_cents: number;
  tender_mode: 'SIMULATED' | 'MANUAL_EXTERNAL';
  accepted_at: string;
  estimated_ready_at: string | null;
  channel: 'pos' | 'web';
  requested_pickup_at: string | null;
  order_lines: Array<{
    line_no: number;
    revision: number;
    quantity: number;
    item_id: string;
    items: {
      name: string;
      lead_time_note: string | null;
      prep_lead_days: number | null;
      prep_minutes: number | null;
    } | null;
  }>;
  tenders: Array<{ amount_cents: number }>;
}

const COLUMNS: Array<{ status: KitchenOrder['status']; title: string }> = [
  { status: 'accepted', title: 'Accepted' },
  { status: 'preparing', title: 'Preparing' },
  { status: 'ready', title: 'Ready for pickup' },
];

function useKitchenQueue(locationId: string | undefined) {
  return useQuery({
    queryKey: ['kitchen', locationId],
    enabled: Boolean(locationId),
    refetchInterval: 10_000,
    queryFn: async () => {
      const { data, error } = await supabase
        .from('orders')
        .select(
          'order_id, order_number, pickup_code, status, version, revision, pickup_name, note, has_kitchen_items, total_cents, gross_cents, discount_cents, net_cents, tax_cents, tender_mode, accepted_at, estimated_ready_at, channel, requested_pickup_at, order_lines(line_no, revision, quantity, item_id, items!order_lines_item_id_is_sellable_fkey(name, lead_time_note, prep_lead_days, prep_minutes)), tenders(amount_cents)',
        )
        .eq('location_id', locationId!)
        .in('status', ['accepted', 'preparing', 'ready'])
        .order('accepted_at');
      if (error) throw error;
      // Web orders queue by their pickup time; till orders by when they were taken.
      return (data as unknown as KitchenOrder[]).sort((a, b) =>
        (a.requested_pickup_at ?? a.accepted_at).localeCompare(b.requested_pickup_at ?? b.accepted_at),
      );
    },
  });
}

function currentLines(order: KitchenOrder) {
  return order.order_lines.filter((l) => l.revision === order.revision).sort((a, b) => a.line_no - b.line_no);
}

function scheduleOf(order: KitchenOrder) {
  return kitchenSchedule(
    order,
    currentLines(order).map((l) => ({
      quantity: l.quantity,
      prep_minutes: l.items?.prep_minutes ?? null,
      prep_lead_days: l.items?.prep_lead_days ?? null,
    })),
  );
}

function ageMinutes(iso: string): number {
  return Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60_000));
}

/** Reserved stock that expires before the order is due, or by tomorrow (ADR 0055). */
export interface ExpiryWarning {
  order_id: string;
  pickup_code: string;
  due_date: string;
  items: Array<{ item_id: string; name: string; use_by_date: string; quantity: string; base_unit: string }>;
}

function useExpiryWarnings(locationId: string | undefined) {
  return useQuery({
    queryKey: ['expiry-warnings', locationId],
    enabled: Boolean(locationId),
    queryFn: () =>
      callRpc<{ today: string; orders: ExpiryWarning[] }>('get_expiry_warnings', { p_location_id: locationId! }),
    refetchInterval: 60_000,
  });
}

/** One sentence per order: what expires, when, and what to do. */
export function expiryMessage(w: ExpiryWarning, today: string): string {
  const parts = w.items.map(
    (i) =>
      `${i.name} (${Number(i.quantity)} ${i.base_unit}) expires ${i.use_by_date === today ? 'today' : i.use_by_date}`,
  );
  const due = w.due_date > today ? ` before this order is due on ${w.due_date}` : '';
  return `Reserved stock expiring${due}: ${parts.join('; ')}. Start it before then, or a manager may need to cancel it.`;
}

function OrderCard({
  order,
  locationId,
  isManager,
  expiry,
}: {
  order: KitchenOrder;
  locationId: string;
  isManager: boolean;
  expiry?: string;
}) {
  const queryClient = useQueryClient();
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['kitchen', locationId] });
    void queryClient.invalidateQueries({ queryKey: ['pos-menu'] });
  };
  const [eta, setEta] = useState('');
  const [cancelOpen, setCancelOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [note, setNote] = useState('');
  const [approval, setApproval] = useState<Approval>(emptyApproval);
  const [refundMethod, setRefundMethod] = useState('cash');
  const start = useRpcMutation('start_order_preparation', `start:${order.order_id}:${order.version}`, {
    onSuccess: refresh,
  });
  const ready = useRpcMutation('mark_order_ready', `ready:${order.order_id}:${order.version}`, { onSuccess: refresh });
  const complete = useRpcMutation('complete_order_pickup', `complete:${order.order_id}:${order.version}`, {
    onSuccess: refresh,
  });
  const cancel = useRpcMutation('cancel_order', `cancel:${order.order_id}:${order.version}`, { onSuccess: refresh });

  const lines = currentLines(order);
  const schedule = scheduleOf(order);
  const paid = order.tenders.reduce((s, t) => s + t.amount_cents, 0);
  const balance = order.total_cents - paid;
  const afterStart = order.status !== 'accepted';
  const needsApproval = (afterStart || paid > 0) && !isManager;
  const asResult: OrderResult = { ...order, paid_cents: paid, balance_due_cents: balance };

  return (
    <li
      className="flex flex-col gap-2 rounded-md border border-slate-400 bg-white p-3"
      data-testid={`kitchen-${order.pickup_code}`}
    >
      <div className="flex flex-wrap items-center gap-2">
        <p className="mr-auto text-lg font-bold">
          <span className="font-mono">{order.pickup_code}</span> {order.pickup_name ? `· ${order.pickup_name}` : ''}
        </p>
        {order.channel === 'web' ? <Badge tone="neutral">Web order</Badge> : null}
        {schedule.pickupAt ? null : (
          <Badge tone={ageMinutes(order.accepted_at) > 30 ? 'warn' : 'neutral'}>
            {ageMinutes(order.accepted_at)} min
          </Badge>
        )}
      </div>
      {schedule.pickupAt && schedule.startBy ? (
        <p className="text-sm" data-testid={`schedule-${order.pickup_code}`}>
          <span className="font-semibold">Pickup {formatKitchenTime(schedule.pickupAt)}</span> · start by{' '}
          {formatKitchenTime(schedule.startBy)}
          {schedule.prepAhead ? (
            <span className="block text-xs text-amber-800">Needs prep the day before (see dish notes).</span>
          ) : null}
        </p>
      ) : null}
      <ul className="text-sm">
        {lines.map((l) => (
          <li key={l.line_no}>
            <span className="font-semibold">{l.quantity} ×</span> {l.items?.name ?? l.item_id}
            {l.items?.prep_lead_days ? (
              <span className="block text-xs text-amber-800">Prep context: {l.items.lead_time_note}</span>
            ) : null}
          </li>
        ))}
      </ul>
      {expiry ? (
        <p
          role="alert"
          className="rounded-md border-l-4 border-amber-600 bg-amber-50 p-2 text-sm text-amber-950"
          data-testid={`expiry-${order.pickup_code}`}
        >
          {expiry}
        </p>
      ) : null}
      {order.note ? <p className="text-sm italic">Note: {order.note}</p> : null}
      {order.estimated_ready_at ? <p className="text-xs">ETA {formatDateTime(order.estimated_ready_at)}</p> : null}

      {order.status === 'accepted' && order.has_kitchen_items ? (
        <div className="flex flex-wrap items-end gap-2">
          <Field label="Estimated ready (optional)" htmlFor={`eta-${order.order_id}`}>
            <input
              id={`eta-${order.order_id}`}
              type="time"
              className={inputClass}
              value={eta}
              onChange={(e) => setEta(e.target.value)}
            />
          </Field>
          <Button
            disabled={!start.canPost}
            onClick={() => {
              let estimated: string | undefined;
              if (eta) {
                const [h, m] = eta.split(':').map(Number);
                const d = new Date();
                d.setHours(h ?? 0, m ?? 0, 0, 0);
                estimated = d.toISOString();
              }
              void start.submit({
                p_order_id: order.order_id,
                p_expected_version: order.version,
                p_estimated_ready_at: estimated,
              });
            }}
          >
            Start preparation
          </Button>
        </div>
      ) : null}
      {order.status === 'preparing' || (order.status === 'accepted' && !order.has_kitchen_items) ? (
        <Button
          disabled={!ready.canPost}
          onClick={() => void ready.submit({ p_order_id: order.order_id, p_expected_version: order.version })}
        >
          Mark ready
        </Button>
      ) : null}
      {order.status === 'ready' ? (
        <>
          {balance > 0 ? (
            <RecordTender order={asResult} onRecorded={refresh} />
          ) : (
            <Badge tone="good">Payment recorded in full</Badge>
          )}
          <Button
            disabled={!complete.canPost || balance > 0}
            onClick={() => void complete.submit({ p_order_id: order.order_id, p_expected_version: order.version })}
          >
            Complete pickup
          </Button>
        </>
      ) : null}
      {order.status !== 'ready' && balance > 0 && paid === 0 ? (
        <p className="text-xs">Balance due {formatCents(balance)}</p>
      ) : null}

      <MutationStatus
        state={start.state}
        successText="Preparation started; ingredients issued."
        onRetry={() => void start.retry()}
        onCheckAgain={() => void start.checkAgain()}
      />
      <MutationStatus
        state={ready.state}
        successText="Marked ready."
        onRetry={() => void ready.retry()}
        onCheckAgain={() => void ready.checkAgain()}
      />
      <MutationStatus
        state={complete.state}
        successText="Pickup completed."
        onRetry={() => void complete.retry()}
        onCheckAgain={() => void complete.checkAgain()}
      />

      {!cancelOpen ? (
        <Button variant="secondary" onClick={() => setCancelOpen(true)}>
          Cancel order…
        </Button>
      ) : (
        <form
          className="flex flex-col gap-2 rounded-md border border-red-700 p-2"
          onSubmit={(e) => {
            e.preventDefault();
            void cancel.submit({
              p_order_id: order.order_id,
              p_expected_version: order.version,
              p_reason_code: reason,
              p_note: note || undefined,
              p_refund_method: paid > 0 ? refundMethod : undefined,
              ...approvalArgs(approval, needsApproval),
            });
          }}
        >
          <p className="text-sm">
            {afterStart
              ? 'Cooking has started: issued ingredients are recorded as waste. Nothing returns to stock. Manager approval required.'
              : 'Not started: reserved ingredients are released.'}
            {paid > 0
              ? ` A payment of ${formatCents(paid)} was recorded: the refund is recorded with the cancellation (handled outside the app; manager approval required).`
              : ''}
          </p>
          {paid > 0 ? (
            <Field label="Refund paid back by" htmlFor={`cancel-refund-${order.order_id}`}>
              <select
                id={`cancel-refund-${order.order_id}`}
                className={inputClass}
                value={refundMethod}
                onChange={(e) => setRefundMethod(e.target.value)}
              >
                <option value="cash">Cash (handled outside the app)</option>
                <option value="card_external">Card terminal (external)</option>
                <option value="other_external">Other external method</option>
              </select>
            </Field>
          ) : null}
          <Field label="Reason" htmlFor={`cancel-reason-${order.order_id}`}>
            <select
              id={`cancel-reason-${order.order_id}`}
              className={inputClass}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            >
              <option value="">Choose…</option>
              {['CUSTOMER_COMPLAINT', 'WRONG_ITEM', 'PREP_ERROR', 'BURNT', 'OTHER'].map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Note" htmlFor={`cancel-note-${order.order_id}`}>
            <input
              id={`cancel-note-${order.order_id}`}
              className={inputClass}
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          </Field>
          {needsApproval ? (
            <ApprovalFields
              locationId={locationId}
              value={approval}
              onChange={setApproval}
              idPrefix={`cancel-${order.order_id}`}
            />
          ) : null}
          <div className="flex gap-2">
            <Button type="submit" variant="danger" disabled={!cancel.canPost || !reason}>
              Cancel order
            </Button>
            <Button variant="secondary" onClick={() => setCancelOpen(false)}>
              Keep order
            </Button>
          </div>
          <MutationStatus
            state={cancel.state}
            successText="Order cancelled."
            onRetry={() => void cancel.retry()}
            onCheckAgain={() => void cancel.checkAgain()}
          />
        </form>
      )}
    </li>
  );
}

export function KitchenPage() {
  const { selectedLocation } = useAuth();
  const locationId = selectedLocation?.location_id;
  const queue = useKitchenQueue(locationId);
  const expiry = useExpiryWarnings(locationId);
  if (!selectedLocation || !locationId) return <Notice tone="warning">Choose a location.</Notice>;
  const expiryByOrder = new Map(
    (expiry.data?.orders ?? []).map((w) => [w.order_id, expiryMessage(w, expiry.data!.today)] as const),
  );
  const isManager = selectedLocation.role !== 'employee';
  return (
    <section aria-labelledby="kitchen-heading" className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-3">
        <h1 id="kitchen-heading" className="mr-auto text-2xl font-bold">
          Kitchen &amp; pickup — {selectedLocation.location_name}
        </h1>
        <Button variant="secondary" onClick={() => void queue.refetch()}>
          Refresh
        </Button>
      </div>
      {isManager && queue.data ? (
        <NoShowSweep
          locationId={locationId}
          overdue={queue.data.filter(
            (o) =>
              o.channel === 'web' && o.requested_pickup_at !== null && o.requested_pickup_at < new Date().toISOString(),
          )}
        />
      ) : null}
      {queue.isPending ? (
        <Loading />
      ) : queue.error ? (
        <QueryError error={queue.error} onRetry={() => void queue.refetch()} />
      ) : (
        <div className="grid gap-4 lg:grid-cols-3">
          {COLUMNS.map((c) => {
            const orders = queue.data.filter((o) => o.status === c.status && !scheduleOf(o).laterDay);
            return (
              <div key={c.status} className="rounded-lg bg-slate-100 p-3">
                <h2 className="mb-2 text-lg font-semibold">
                  {c.title} ({orders.length})
                </h2>
                {orders.length === 0 ? (
                  <Empty>No orders.</Empty>
                ) : (
                  <ul className="flex flex-col gap-3">
                    {orders.map((o) => (
                      <OrderCard
                        key={`${o.order_id}:${o.version}`}
                        order={o}
                        locationId={locationId}
                        isManager={isManager}
                        expiry={expiryByOrder.get(o.order_id)}
                      />
                    ))}
                  </ul>
                )}
              </div>
            );
          })}
          <ScheduledLane
            orders={queue.data.filter((o) => scheduleOf(o).laterDay)}
            locationId={locationId}
            isManager={isManager}
            expiryByOrder={expiryByOrder}
          />
        </div>
      )}
    </section>
  );
}

/** Web orders for a later day: listed apart so today's queue stays clear (BUILD_PLAN §5.3). */
function ScheduledLane({
  orders,
  locationId,
  isManager,
  expiryByOrder,
}: {
  orders: KitchenOrder[];
  locationId: string;
  isManager: boolean;
  expiryByOrder: Map<string, string>;
}) {
  return (
    <div className="rounded-lg bg-slate-100 p-3 lg:col-span-3" data-testid="scheduled-lane">
      <h2 className="mb-2 text-lg font-semibold">Scheduled for later days ({orders.length})</h2>
      {orders.length === 0 ? (
        <Empty>No orders for later days.</Empty>
      ) : (
        <ul className="grid gap-3 md:grid-cols-2 lg:grid-cols-3">
          {orders.map((o) => (
            <OrderCard
              key={`${o.order_id}:${o.version}`}
              order={o}
              locationId={locationId}
              isManager={isManager}
              expiry={expiryByOrder.get(o.order_id)}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * End-of-day no-shows (owner decision; migration 0029): cancels this location's
 * website orders whose pickup time has passed. Started or ready orders are
 * recorded as waste; demo simulated payments get their simulated refund; a real
 * recorded payment is left for the counter and listed.
 */
function NoShowSweep({ locationId, overdue }: { locationId: string; overdue: KitchenOrder[] }) {
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const sweep = useRpcMutation<{ cancelled: string[]; skipped: Array<{ order_number: string; reason: string }> }>(
    'cancel_uncollected_web_orders',
    `no-show:${locationId}`,
    {
      onSuccess: () => {
        setConfirming(false);
        void queryClient.invalidateQueries({ queryKey: ['kitchen', locationId] });
      },
    },
  );
  const result = 'kind' in sweep.state && sweep.state.kind === 'success' ? sweep.state.result : null;
  if (overdue.length === 0 && !result) return null;
  return (
    <div className="flex flex-col gap-2 rounded-md border border-amber-700 bg-amber-50 p-3" data-testid="no-show-sweep">
      {overdue.length > 0 ? (
        <p className="font-semibold">
          {overdue.length} website {overdue.length === 1 ? 'order is' : 'orders are'} past the pickup time and not
          collected: {overdue.map((o) => o.pickup_code).join(', ')}.
        </p>
      ) : null}
      {overdue.length > 0 && !confirming ? (
        <div>
          <Button variant="secondary" onClick={() => setConfirming(true)}>
            Cancel uncollected website orders…
          </Button>
        </div>
      ) : null}
      {confirming ? (
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-sm">
            Not started: stock is released. Started or ready: the food is recorded as waste. Demo simulated payments are
            refunded (simulated). Orders with a real recorded payment are left for you to handle at the counter.
          </p>
          <Button
            variant="danger"
            disabled={!sweep.canPost}
            onClick={() => void sweep.submit({ p_location_id: locationId })}
          >
            Cancel {overdue.length} {overdue.length === 1 ? 'order' : 'orders'}
          </Button>
          <Button variant="secondary" onClick={() => setConfirming(false)}>
            Keep them
          </Button>
        </div>
      ) : null}
      <MutationStatus
        state={sweep.state}
        successText={
          result
            ? `Cancelled ${result.cancelled.length}${result.cancelled.length ? `: ${result.cancelled.join(', ')}` : ''}.` +
              (result.skipped.length
                ? ` Left for the counter: ${result.skipped.map((x) => x.order_number).join(', ')}.`
                : '')
            : 'Done.'
        }
        onRetry={() => void sweep.retry()}
        onCheckAgain={() => void sweep.checkAgain()}
      />
    </div>
  );
}
