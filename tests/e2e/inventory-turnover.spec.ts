// Financial Dashboard → Inventory turnover (ADR 0054) on the demo: tiles, the
// per-location table and the weekly trend for the owner; own location only for a
// manager; the coverage explanation where there is no inventory data. The browser
// suite's database has the demo seed and its live stock but not the synthetic
// history (the history figures are tested through the API in
// tests/integration/demo/inventory-turnover.test.ts).
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';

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

test('the owner sees average inventory, turnover and days on hand, and why figures are missing', async ({ page }) => {
  await signIn(page, 'DEMO-OWNER');
  await page.goto('./#/dashboard/sales');
  await page.getByRole('link', { name: 'Inventory turnover' }).click();
  await expect(page).toHaveURL(/#\/dashboard\/inventory$/);

  // Default period: live stock from the demo opening stock onwards, every location covered.
  const tiles = page.getByTestId('turnover-tiles');
  await expect(tiles).toContainText('Average inventory (at cost)');
  await expect(tiles).toContainText(/\$[\d,]+\.\d\d/);
  await expect(tiles).toContainText(/\d+\.\d\d×/); // turnover for the period
  await expect(page.getByTestId('turnover-scope')).toContainText('operational + historical');
  for (const id of ['LOC-PRO', 'LOC-SFO', 'LOC-SLC']) await expect(page.getByTestId(`turnover-${id}`)).toBeVisible();

  // A longer period: the weekly trend appears, and the days before any stock record are explained.
  await page.getByLabel('From', { exact: true }).fill('2026-07-01');
  await expect(page.getByTestId('turnover-scope')).toContainText('2026-07-01 to');
  await expect(page.getByRole('img', { name: /Average inventory at cost by week/ })).toBeVisible();
  await expect(page.getByRole('img', { name: /Inventory turnover, annualised by week/ })).toBeVisible();
  await expect(page.getByTestId('inventory-turnover').getByRole('status')).toContainText(
    /Inventory data covers \d+ of the \d+ days/,
  );
  await expect(tiles).toContainText('—');

  // Operational only, one month without stock records: no figures, with the reason.
  await page.getByLabel('To', { exact: true }).fill('2026-07-31');
  await page.getByLabel('Data source').selectOption('operational');
  await expect(page.getByTestId('inventory-turnover').getByRole('status')).toContainText('no inventory data');

  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export CSV' }).click();
  expect((await download).suggestedFilename()).toBe('inventory-turnover-operational-2026-07-01-2026-07-31.csv');
});

test('a manager sees only their own location', async ({ page }) => {
  await signIn(page, 'DEMO-LOC-PRO-MAN-1');
  await page.goto('./#/dashboard/inventory');
  await expect(page.getByTestId('turnover-LOC-PRO')).toBeVisible();
  await expect(page.getByTestId('turnover-LOC-SLC')).toHaveCount(0);
  await expect(page.getByTestId('turnover-LOC-SFO')).toHaveCount(0);
});
