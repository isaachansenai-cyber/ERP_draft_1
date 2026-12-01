// The owner's POS at Provo (2026-12-01 report: "not showing up when we click into it").
// A discount typed with a % sign (or any non-number) used to make the price estimate
// throw. The text is kept in the browser's unsent draft for that location, so the
// POS failed on every visit and reload, and the failure followed to the next screen.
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

test('the owner at Provo: a discount typed as "10%" is explained, never breaks the POS', async ({ page }) => {
  await signIn(page, 'DEMO-OWNER');
  await page.locator('#location-select').selectOption('LOC-PRO');
  await page.goto('./#/pos');
  await expect(page.getByRole('heading', { name: /Staff POS — Provo/ })).toBeVisible();
  await page.getByRole('button', { name: /Brazilian Chicken Strogonoff/ }).click();

  const discount = page.getByLabel('Discount %');
  await discount.fill('10%');
  await expect(page.getByText('Enter a number from 0 to 100, like 10 or 12.5 (no % sign).')).toBeVisible();
  await expect(discount).toHaveAttribute('aria-invalid', 'true');
  await expect(page.getByRole('button', { name: 'Accept order' })).toBeDisabled();
  await expect(page.getByText('This screen could not be displayed.')).toHaveCount(0);

  // The draft (with "10%") is kept: reloading and coming back still shows the POS.
  await page.reload();
  await expect(page.getByRole('heading', { name: /Staff POS — Provo/ })).toBeVisible();
  await expect(page.getByLabel('Discount %')).toHaveValue('10%');
  await page.goto('./#/kitchen');
  await page.goto('./#/pos');
  await expect(page.getByRole('heading', { name: /Staff POS — Provo/ })).toBeVisible();

  // Fixing the value makes the order acceptable again.
  await page.getByLabel('Discount %').fill('10');
  await expect(page.getByText(/no % sign/)).toHaveCount(0);
  await page.getByLabel('Discount reason').fill('Owner test');
  await expect(page.getByRole('button', { name: 'Accept order' })).toBeEnabled();
});
