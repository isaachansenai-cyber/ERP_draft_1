import { useId, useRef, useState } from 'react';
import { addQuantity, formScanOutcome, isEnteredNumber, type FormScanContext, type ScanLine } from '../lib/formScan';
import { CameraScanner } from './CameraScanner';
import { ScanConfirmSheet } from './ScanConfirmSheet';
import { Button } from './ui';

// "Scan with camera" for manager forms (ADR 0052, session 4): receiving a delivery
// and stock counts. Each scan opens a confirm step that adds the quantity to the
// matching form line (the user picks the line when an item has several lots or
// conditions). It only fills the form; posting still goes through the RPC.
// Target inputs carry data-scan-key so focus returns to the last line filled.

export function FormScanButton({
  title,
  context,
  lines,
  unitFor,
  onApply,
}: {
  title: string;
  context: FormScanContext;
  lines: ScanLine[];
  unitFor: (line: ScanLine) => string;
  onApply: (key: string, value: string) => void;
}) {
  const groupName = useId();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState<{ code: string; seq: number } | null>(null);
  const [chosenKey, setChosenKey] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const lastKey = useRef<string | null>(null);

  function next() {
    setPending(null);
    setChosenKey(null);
  }

  function close() {
    setOpen(false);
    next();
    const key = lastKey.current;
    if (key) {
      const el = Array.from(document.querySelectorAll<HTMLElement>('[data-scan-key]')).find(
        (e) => e.dataset.scanKey === key,
      );
      el?.focus();
    }
  }

  function confirmStep() {
    if (!pending) return null;
    const key = `${pending.code}-${pending.seq}`;
    const outcome = formScanOutcome(pending.code, lines, context);
    if (outcome.kind === 'problem') {
      return (
        <ScanConfirmSheet
          key={key}
          code={pending.code}
          title={outcome.title}
          problem={outcome.message}
          onConfirm={next}
          onCancel={next}
        />
      );
    }
    const line = outcome.lines.find((l) => l.key === chosenKey) ?? outcome.lines[0]!;
    const unit = unitFor(line);
    if (!isEnteredNumber(line.current)) {
      return (
        <ScanConfirmSheet
          key={key}
          code={pending.code}
          title={outcome.itemName}
          problem={`The ${line.label} field holds "${line.current}", which is not a number. Fix it on the form first.`}
          onConfirm={next}
          onCancel={next}
        />
      );
    }
    return (
      <ScanConfirmSheet
        key={key}
        code={pending.code}
        title={outcome.itemName}
        quantityLabel={context === 'receiving' ? 'Packs that arrived' : 'Counted'}
        unit={unit}
        rule={{ integer: false, maxDecimals: 3 }}
        confirmLabel="Add"
        details={
          <>
            {outcome.lines.length > 1 ? (
              <fieldset className="mb-2">
                <legend className="text-sm font-semibold">Which line?</legend>
                {outcome.lines.map((l) => (
                  <label key={l.key} className="flex min-h-11 items-center gap-2">
                    <input
                      type="radio"
                      name={groupName}
                      className="h-5 w-5"
                      checked={l.key === line.key}
                      onChange={() => setChosenKey(l.key)}
                    />
                    <span>
                      {l.label}
                      {l.current ? ` (entered: ${l.current})` : ''}
                    </span>
                  </label>
                ))}
              </fieldset>
            ) : (
              <p className="font-semibold">{line.label}</p>
            )}
            {line.detail ? <p>{line.detail}</p> : null}
            <p>
              Already entered: {line.current.trim() === '' ? 'nothing' : `${line.current} ${unit}`}. The scanned
              quantity is added to it.
            </p>
          </>
        }
        onConfirm={(quantity) => {
          const value = addQuantity(line.current, quantity);
          onApply(line.key, value);
          lastKey.current = line.key;
          setMessage(`${outcome.itemName} (${line.label}): now ${value} ${unit}.`);
          next();
        }}
        onCancel={next}
      />
    );
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button variant="secondary" onClick={() => setOpen(true)}>
        Scan with camera
      </Button>
      {message ? (
        <p role="status" className="text-sm font-semibold">
          {message}
        </p>
      ) : null}
      {open ? (
        <CameraScanner
          title={title}
          paused={pending !== null}
          onDetected={(code) => setPending((p) => ({ code, seq: (p?.seq ?? 0) + 1 }))}
          onClose={close}
        >
          {confirmStep()}
        </CameraScanner>
      ) : null}
    </div>
  );
}
