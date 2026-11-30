import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';

// The confirm step after each camera scan (ADR 0052, CLAUDE.md D15): nothing is
// added until a person checks the item and the quantity. With `problem` set
// (unknown code, ingredient at the POS, ...) it only explains and offers to scan
// again. Quantities are returned as text; callers keep exact decimal handling.

export type QuantityRule = { integer: true; min: number } | { integer: false; maxDecimals: number };

/** Validates a typed quantity; returns the normalized text or null when invalid. */
export function parseQuantity(raw: string, rule: QuantityRule): string | null {
  const text = raw.trim();
  if (rule.integer) {
    if (!/^\d+$/.test(text)) return null;
    const n = Number(text);
    return Number.isSafeInteger(n) && n >= rule.min ? String(n) : null;
  }
  const match = new RegExp(`^(\\d+)(?:\\.(\\d{1,${rule.maxDecimals}}))?$`).exec(text);
  if (!match) return null;
  if (/^0*$/.test(match[1]!) && /^0*$/.test(match[2] ?? '')) return null; // must be more than zero
  return text.replace(/^0+(?=\d)/, '');
}

function step(raw: string, delta: number, rule: QuantityRule): string {
  const current = Number(raw);
  const base = Number.isFinite(current) ? current : 0;
  const next = Math.max(rule.integer ? rule.min : 0, Math.floor(base) + delta);
  return String(next);
}

export function ScanConfirmSheet({
  title,
  code,
  details,
  problem,
  quantityLabel = 'Quantity',
  unit,
  rule = { integer: true, min: 1 },
  initialQuantity = '1',
  confirmLabel = 'Add',
  onConfirm,
  onCancel,
}: {
  title: string;
  code: string;
  details?: ReactNode;
  problem?: string;
  quantityLabel?: string;
  unit?: string;
  rule?: QuantityRule;
  initialQuantity?: string;
  confirmLabel?: string;
  onConfirm: (quantity: string) => void;
  onCancel: () => void;
}) {
  const headingId = useId();
  const inputId = useId();
  const errorId = useId();
  const [quantity, setQuantity] = useState(initialQuantity);
  const [touched, setTouched] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const scanAgainRef = useRef<HTMLButtonElement>(null);
  const parsed = parseQuantity(quantity, rule);

  useEffect(() => {
    if (problem) scanAgainRef.current?.focus();
    else inputRef.current?.select();
  }, [problem]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onCancel]);

  function submit(e: FormEvent) {
    e.preventDefault();
    // This form is often inside a page form (receiving, counts): React bubbles
    // submit events up the component tree, which would post that page form.
    e.stopPropagation();
    setTouched(true);
    if (parsed !== null) onConfirm(parsed);
  }

  const button =
    'min-h-11 rounded-md px-4 py-2 text-base font-semibold focus-visible:outline focus-visible:outline-4 focus-visible:outline-offset-2 focus-visible:outline-amber-500';

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby={headingId}
      data-testid="scan-confirm"
      className="w-full max-w-md rounded-t-2xl bg-white p-4 text-slate-950 shadow-2xl sm:rounded-2xl"
    >
      <p className="font-mono text-xs text-slate-600">Scanned {code}</p>
      <h3 id={headingId} className="text-lg font-bold">
        {title}
      </h3>
      {problem ? (
        <>
          <p
            role="alert"
            className="mt-2 rounded-md border-l-4 border-amber-600 bg-amber-50 p-3 text-sm text-amber-950"
          >
            {problem} Nothing was added.
          </p>
          <div className="mt-4 flex justify-end">
            <button ref={scanAgainRef} type="button" onClick={onCancel} className={`${button} bg-slate-800 text-white`}>
              Scan again
            </button>
          </div>
        </>
      ) : (
        <form onSubmit={submit} noValidate>
          {details ? <div className="mt-2 text-sm text-slate-800">{details}</div> : null}
          <label htmlFor={inputId} className="mt-3 block text-sm font-semibold">
            {quantityLabel}
            {unit ? <span className="font-normal text-slate-600"> ({unit})</span> : null}
          </label>
          <div className="mt-1 flex items-center gap-2">
            {rule.integer ? (
              <button
                type="button"
                aria-label="Decrease quantity"
                onClick={() => setQuantity((q) => step(q, -1, rule))}
                className={`${button} w-11 border border-slate-400 px-0 text-xl`}
              >
                −
              </button>
            ) : null}
            <input
              ref={inputRef}
              id={inputId}
              inputMode={rule.integer ? 'numeric' : 'decimal'}
              autoComplete="off"
              value={quantity}
              aria-invalid={touched && parsed === null}
              aria-describedby={touched && parsed === null ? errorId : undefined}
              onChange={(e) => setQuantity(e.target.value)}
              className="min-h-11 w-28 rounded-md border border-slate-500 px-3 text-center text-lg focus-visible:outline focus-visible:outline-4 focus-visible:outline-amber-500"
            />
            {rule.integer ? (
              <button
                type="button"
                aria-label="Increase quantity"
                onClick={() => setQuantity((q) => step(q, 1, rule))}
                className={`${button} w-11 border border-slate-400 px-0 text-xl`}
              >
                +
              </button>
            ) : null}
          </div>
          {touched && parsed === null ? (
            <p id={errorId} className="mt-1 text-sm text-red-800">
              {rule.integer
                ? `Enter a whole number, ${rule.min} or more.`
                : `Enter a number above zero with at most ${rule.maxDecimals} decimals.`}
            </p>
          ) : null}
          <div className="mt-4 flex justify-end gap-2">
            <button type="button" onClick={onCancel} className={`${button} border border-slate-400 bg-white`}>
              Cancel
            </button>
            <button type="submit" className={`${button} bg-emerald-800 text-white hover:bg-emerald-900`}>
              {confirmLabel}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
