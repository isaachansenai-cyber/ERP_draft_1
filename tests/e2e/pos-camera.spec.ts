// Phone camera scanning at the POS (ADR 0052), on the built app with Chromium's
// fake camera playing a generated video of a printed item label.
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
function cameraShowing(code: string) {
  const file = join(tmpdir(), `erp-e2e-label-${code}.y4m`);
  writeFileSync(file, barcodeVideo(code));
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

test.describe('a dish label in front of the camera', () => {
  test.use(cameraShowing('FG-001'));

  test('an employee scans, confirms a quantity and accepts the order as usual', async ({ page }) => {
    await signIn(page, 'DEMO-LOC-PRO-EMP-1');
    await page.goto('./#/pos');
    await page.getByRole('button', { name: 'Scan with camera' }).click();
    const scanner = page.getByTestId('camera-scanner');
    await expect(scanner).toBeVisible();

    // The scan opens the confirm step; nothing is in the cart yet.
    const confirm = page.getByTestId('scan-confirm');
    await expect(confirm).toContainText('Brazilian Chicken Strogonoff', { timeout: 15_000 });
    await expect(confirm).toContainText('Scanned FG-001');
    await expect(confirm).toContainText(/available now/);
    await expect(page.getByLabel('quantity')).toHaveCount(0);
    await confirm.getByRole('button', { name: 'Increase quantity' }).click();
    await confirm.getByRole('button', { name: 'Add to order' }).click();

    // Back to the camera; the label still in view does not open another confirm step.
    await expect(confirm).toHaveCount(0);
    await expect(page.getByTestId('camera-scanner-status')).toContainText('Hold the item label');
    await page.waitForTimeout(2000);
    await expect(confirm).toHaveCount(0);

    await scanner.getByRole('button', { name: 'Close camera' }).click();
    await expect(scanner).toHaveCount(0);
    await expect(page.getByText('Added 2 × Brazilian Chicken Strogonoff.')).toBeVisible();
    await expect(page.getByLabel('quantity')).toHaveText('2');

    await page.getByLabel('Pickup name (optional)').fill('Camera test');
    await page.getByRole('button', { name: 'Accept order' }).click();
    const accepted = page.getByTestId('accepted-order');
    await expect(accepted).toContainText('accepted — pickup code PRO-');
    const pickup = (await accepted.textContent())!.match(/pickup code (PRO-\d{4})/)![1]!;
    const db = new pg.Client({ connectionString: stack.dbUrl });
    await db.connect();
    try {
      const { rows } = await db.query(
        `select l.item_id, l.quantity from public.orders o
           join public.order_lines l on l.order_id = o.order_id and l.revision = o.revision
          where o.pickup_code = $1 and o.location_id = 'LOC-PRO'`,
        [pickup],
      );
      expect(rows).toEqual([{ item_id: 'FG-001', quantity: 2 }]);
    } finally {
      await db.end();
    }
  });

  test('cancelling the confirm step adds nothing', async ({ page }) => {
    await signIn(page, 'DEMO-LOC-PRO-MAN-1');
    await page.goto('./#/pos');
    await page.getByRole('button', { name: 'Scan with camera' }).click();
    const confirm = page.getByTestId('scan-confirm');
    await expect(confirm).toBeVisible({ timeout: 15_000 });
    await page.keyboard.press('Escape'); // closes the confirm step only
    await expect(confirm).toHaveCount(0);
    await expect(page.getByTestId('camera-scanner')).toBeVisible();
    await page.keyboard.press('Escape'); // now closes the camera
    await expect(page.getByTestId('camera-scanner')).toHaveCount(0);
    await expect(page.getByLabel('quantity')).toHaveCount(0);
    await expect(page.getByLabel('Scan or type item code')).toBeFocused();
  });
});

test.describe('an ingredient label in front of the camera', () => {
  test.use(cameraShowing('ING-001'));

  test('is explained as not sellable and nothing is added', async ({ page }) => {
    await signIn(page, 'DEMO-LOC-PRO-EMP-1');
    await page.goto('./#/pos');
    await page.getByRole('button', { name: 'Scan with camera' }).click();
    const confirm = page.getByTestId('scan-confirm');
    await expect(confirm).toContainText('Ingredient — not sellable', { timeout: 15_000 });
    await expect(confirm.getByRole('alert')).toContainText('ING-001 is an ingredient label. Nothing was added.');
    await expect(confirm.getByLabel('Quantity')).toHaveCount(0);
    await confirm.getByRole('button', { name: 'Scan again' }).click();
    await expect(confirm).toHaveCount(0);
    await page.getByRole('button', { name: 'Close camera' }).click();
    await expect(page.getByLabel('quantity')).toHaveCount(0);
  });
});
