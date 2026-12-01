// Camera scanning on manager forms (ADR 0052, session 4): receiving a delivery and
// a stock count, with Chromium's fake camera showing the ING-007 ingredient label.
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import pg from 'pg';
import { barcodeVideo } from '../../scripts/test/make-barcode-video.mjs';
import { localStack } from '../integration/helpers/stack';

const stack = localStack();

function credentials(employeeId: string) {
  const text = readFileSync(process.env.E2E_CREDENTIALS_PATH!, 'utf8');
  const line = text.split('\n').find((l) => l.startsWith(`| ${employeeId} |`));
  const m = line?.match(/\| (\S+@\S+) \| `([^`]+)` \|$/);
  if (!m) throw new Error(`no credentials for ${employeeId}`);
  return { email: m[1]!, password: m[2]! };
}

async function signIn(page: Page, employeeId: string) {
  const c = credentials(employeeId);
  await page.goto('./#/login');
  await page.getByLabel('Email').fill(c.email);
  await page.getByLabel('Password').fill(c.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Overview' })).toBeVisible();
}

/** A fake camera that shows one label. Written when this file loads, before the browser starts. */
function cameraShowing(code: string, neighbours: string[] = []) {
  const file = join(tmpdir(), `erp-e2e-label-${[code, ...neighbours].join('_')}.y4m`);
  // The target sits in the guide box; neighbouring labels of the other kind sit at the edges.
  writeFileSync(file, barcodeVideo(code, { neighbours }));
  return {
    launchOptions: {
      args: [
        '--use-fake-ui-for-media-stream',
        '--use-fake-device-for-media-stream',
        `--use-file-for-fake-video-capture=${file}`,
      ],
    },
    permissions: ['camera'],
  };
}

async function query<T = Record<string, string>>(text: string, params: unknown[] = []): Promise<T[]> {
  const db = new pg.Client({ connectionString: stack.dbUrl });
  await db.connect();
  try {
    return (await db.query(text, params)).rows as T[];
  } finally {
    await db.end();
  }
}

// Launch options apply per file: every test here sees ING-007 in the guide box, with
// FG-001 and ING-006 (not on the PO) beside it, which must never be read.
test.use(cameraShowing('ING-007', ['FG-001', 'ING-006']));

test('a manager receives a delivery by scanning the ingredient label', async ({ page }) => {
  await signIn(page, 'DEMO-LOC-PRO-MAN-1');
  const [si] = await query<{ supplier_id: string; pack: string }>(
    `select supplier_id, pack_base_qty::text pack from public.supplier_items where item_id = 'ING-007' and is_primary`,
  );
  const [before] = await query<{ q: string }>(
    `select coalesce(sum(on_hand), 0)::text q from public.stock_balances where location_id = 'LOC-PRO' and item_id = 'ING-007'`,
  );
  await page.goto('./#/purchasing/orders');
  await page.getByLabel('Supplier').selectOption(si!.supplier_id);
  await page.getByLabel('ING-007 packs').fill('4');
  await page.getByRole('button', { name: 'Create draft PO' }).click();
  await expect(page.getByText('Draft purchase order created.')).toBeVisible();
  await page.getByRole('button', { name: 'Submit (placed outside the app)' }).first().click();
  await page.getByRole('button', { name: 'Receive…' }).first().click();

  await page.getByRole('button', { name: 'Scan with camera' }).click();
  const confirm = page.getByTestId('scan-confirm');
  await expect(confirm).toContainText('Scanned ING-007', { timeout: 15_000 });
  await expect(confirm).toContainText(/\d+ packs still open/); // the first open ING-007 PO may be an earlier test's
  await expect(confirm).toContainText('Already entered: nothing');
  await confirm.getByLabel(/Packs that arrived/).fill('2');
  await confirm.getByRole('button', { name: 'Add' }).click();
  await expect(confirm).toHaveCount(0);
  await page.getByRole('button', { name: 'Close camera' }).click();

  const packs = page.getByLabel('ING-007 packs received');
  await expect(packs).toHaveValue('2');
  await expect(packs).toBeFocused();
  await page.getByRole('button', { name: 'Post receipt' }).click();
  // The receive form closes only after the receipt is posted. ("partially received" is
  // not enough: an earlier test can leave another ING-007 PO in that state.)
  await expect(packs).toHaveCount(0);
  await expect
    .poll(async () => {
      const [after] = await query<{ q: string }>(
        `select coalesce(sum(on_hand), 0)::text q from public.stock_balances where location_id = 'LOC-PRO' and item_id = 'ING-007'`,
      );
      return Number(after!.q) - Number(before!.q);
    })
    .toBeCloseTo(2 * Number(si!.pack), 6);
});

test('a manager counts stock by scanning; repeat scans add up on the chosen line', async ({ page }) => {
  await signIn(page, 'DEMO-LOC-PRO-MAN-1');
  await page.goto('./#/inventory/counts');
  await page.getByLabel('Items to count').fill('ING-007');
  await page.getByRole('button', { name: 'Start count (snapshot now)' }).click();
  await expect(page.getByText('Count started.')).toBeVisible();
  const firstLine = page.getByLabel(/Counted ING-007/).first();

  for (const [scan, total] of [
    ['1.25', '1.25'],
    ['0.5', '1.75'],
  ]) {
    await page.getByRole('button', { name: 'Scan with camera' }).click();
    const confirm = page.getByTestId('scan-confirm');
    await expect(confirm).toContainText('Scanned ING-007', { timeout: 15_000 });
    await expect(confirm).toContainText(/Snapshot/);
    await confirm.getByLabel(/Counted/).fill(scan!);
    await confirm.getByRole('button', { name: 'Add' }).click();
    await page.getByRole('button', { name: 'Close camera' }).click();
    await expect(firstLine).toHaveValue(total!);
  }
  await expect(page.getByText(/now 1\.75/)).toBeVisible();
  // Nothing was posted by scanning: the count is still a draft.
  await expect(page.getByRole('button', { name: /Post count/ })).toBeVisible();
});
