// Camera scanning on a phone held upright (ADR 0053): a 390 × 844 screen, a
// portrait camera and a label printed the old way (about 4 bar widths of margin,
// then the border line) with other labels above and below it. Before ADR 0053
// phones read nothing from these labels; the tests ran a landscape camera and
// clean labels only, so they could not catch it.
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { phoneVideoOfOldLabel } from '../../scripts/test/make-barcode-video.mjs';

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

// Written when this file loads, before the browser starts (launch options apply per file).
const video = join(tmpdir(), 'erp-e2e-phone-old-label-FG-001.y4m');
writeFileSync(video, phoneVideoOfOldLabel('FG-001', ['ING-006', 'FG-003']));

test.use({
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  permissions: ['camera'],
  launchOptions: {
    args: [
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      `--use-file-for-fake-video-capture=${video}`,
    ],
  },
});

test('a phone held upright reads an old-style printed label, never its neighbours', async ({ page }) => {
  await signIn(page, 'DEMO-LOC-PRO-EMP-1');
  await page.goto('./#/pos');
  await page.getByRole('button', { name: 'Scan with camera' }).click();
  await expect(page.getByTestId('camera-scanner-status')).toContainText('25–30 cm');
  await expect(page.getByTestId('scan-diagnostics')).toHaveCount(0); // diagnostics are opt-in

  const confirm = page.getByTestId('scan-confirm');
  await expect(confirm).toContainText('Scanned FG-001', { timeout: 15_000 });
  await expect(confirm).toContainText('Brazilian Chicken Strogonoff');
  await confirm.getByRole('button', { name: 'Add to order' }).click();
  await expect(confirm).toHaveCount(0);
  await page.getByRole('button', { name: 'Close camera' }).click();
  await expect(page.getByTestId('pos-bottom-bar')).toContainText('1 item');
});

test('with scandebug=1 the diagnostics show the picture size, the area read and the read', async ({ page }) => {
  await signIn(page, 'DEMO-LOC-PRO-EMP-1');
  await page.goto('./#/pos?scandebug=1');
  await page.getByRole('button', { name: 'Scan with camera' }).click();
  const diag = page.getByTestId('scan-diagnostics');
  await expect(diag).toBeVisible();
  await expect(page.getByTestId('scan-confirm')).toContainText('Scanned FG-001', { timeout: 15_000 });
  await expect(diag).toContainText(/frame \d+×\d+ · shown \d+×\d+/);
  await expect(diag).toContainText(/box area \d+,\d+ \d+×\d+/);
  await expect(diag).toContainText('last read FG-001');
  await expect(diag).toContainText(/scans 1/);
});
