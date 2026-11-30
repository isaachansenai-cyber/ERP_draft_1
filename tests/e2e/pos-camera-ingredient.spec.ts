// Phone camera scanning at the POS (ADR 0052): an ingredient label is explained,
// never added. Chromium's fake camera plays a generated video of the label.
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { barcodeVideo } from '../../scripts/test/make-barcode-video.mjs';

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

// Chromium's fake camera shows the ING-001 label in the guide box, with dish labels
// beside it that must never be read, for every test in this file
// (launch options apply per file, ADR 0052).
test.use(cameraShowing('ING-001', ['FG-001', 'FG-002']));

test('is explained as not sellable and nothing is added', async ({ page }) => {
  await signIn(page, 'DEMO-LOC-PRO-EMP-1');
  await page.goto('./#/pos');
  await page.getByRole('button', { name: 'Scan with camera' }).click();
  const confirm = page.getByTestId('scan-confirm');
  await expect(confirm).toContainText('Ingredient — not sellable', { timeout: 15_000 });
  const alert = confirm.getByRole('alert');
  await expect(alert).toContainText('ING-001 is an ingredient label.');
  await expect(alert).toContainText('Nothing was added.');
  await expect(confirm.getByLabel('Quantity')).toHaveCount(0);
  await confirm.getByRole('button', { name: 'Scan again' }).click();
  await expect(confirm).toHaveCount(0);
  await page.getByRole('button', { name: 'Close camera' }).click();
  await expect(page.getByTestId('pos-cart').getByLabel('quantity', { exact: true })).toHaveCount(0);
});
