// The POS order flow on a phone (ADR 0052, session 3): a compact header with a
// Menu button, a bottom bar with the cart total, the cart as a full-screen
// sheet, then accept and record the payment, one-handed at 390 × 844.
import { readFileSync } from 'node:fs';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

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

/** Sideways scrolling, controls under 44 px and serious accessibility problems on the current screen. */
async function phoneProblems(page: Page) {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  const axe = r.violations
    .filter((v) => v.impact === 'serious' || v.impact === 'critical')
    .map((v) => `${v.id}: ${v.nodes[0]?.target.join(' ')}`);
  const layout = await page.evaluate(() => {
    const out: string[] = [];
    const overflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
    if (overflow > 0) out.push(`page scrolls sideways by ${overflow}px`);
    document
      .querySelectorAll('button, input:not([type=checkbox]):not([type=radio]), select, a, summary')
      .forEach((el) => {
        const b = (el as HTMLElement).getBoundingClientRect();
        if (b.width === 0 || b.height === 0) return;
        if (el.tagName === 'A' && (el as HTMLElement).closest('p, li, td')) return;
        if (b.height < 44 || b.width < 44)
          out.push(
            `${el.tagName.toLowerCase()} "${(el.textContent ?? '').trim().slice(0, 30)}" ${Math.round(b.width)}×${Math.round(b.height)}`,
          );
      });
    return out;
  });
  return [...axe, ...layout];
}

test('an employee takes and pays for an order on a phone', async ({ page }) => {
  await signIn(page, 'DEMO-LOC-SFO-EMP-1');

  // Compact header: the screen links open from Menu and close after choosing one.
  const nav = page.getByRole('navigation', { name: 'Main' });
  await expect(nav).toBeHidden();
  await page.getByRole('button', { name: 'Menu' }).click();
  await expect(nav).toBeVisible();
  await expect(page.getByTestId('signed-in-as')).toContainText('employee');
  await nav.getByRole('link', { name: 'POS' }).click();
  await expect(nav).toBeHidden();
  await expect(page.getByRole('heading', { name: /Staff POS/ })).toBeVisible();

  const bar = page.getByTestId('pos-bottom-bar');
  await expect(bar).toContainText('Cart is empty');
  expect(await phoneProblems(page)).toEqual([]);

  await page.getByRole('button', { name: /Brazilian Chicken Strogonoff/ }).click();
  await page.getByRole('button', { name: /Brazilian Chicken Strogonoff/ }).click();
  await page.getByRole('button', { name: /Korean Fried Chicken with Rice/ }).click();
  await expect(bar).toContainText('3 items');
  const estimate = (await bar.textContent())!.match(/\$[\d,]+\.\d\d/)![0];

  await bar.getByRole('button', { name: 'View order' }).click();
  const cart = page.getByTestId('pos-cart');
  await expect(cart).toBeVisible();
  await expect(bar).toHaveCount(0);
  await expect(cart).toContainText(estimate);
  expect(await phoneProblems(page)).toEqual([]);
  // Back to the menu and in again keeps the cart.
  await cart.getByRole('button', { name: '← Back to menu' }).click();
  await expect(cart).toBeHidden();
  await bar.getByRole('button', { name: 'View order' }).click();
  await cart.getByLabel('Pickup name (optional)').fill('Phone test');
  await cart.getByRole('button', { name: 'Accept order' }).click();

  const accepted = page.getByTestId('accepted-order');
  await expect(accepted).toContainText('accepted — pickup code SFO-');
  await expect(cart).toBeHidden();
  await expect(accepted).toBeInViewport();
  await page.getByRole('button', { name: 'Record payment' }).click();
  await expect(page.getByText('Balance due $0.00 — payment recorded')).toBeVisible();
  expect(await phoneProblems(page)).toEqual([]);
});

test('an employee discount asks for manager approval inside the phone cart', async ({ page }) => {
  await signIn(page, 'DEMO-LOC-SFO-EMP-1');
  await page.goto('./#/pos');
  await page.getByRole('button', { name: /Korean Fried Chicken with Rice/ }).click();
  await page.getByTestId('pos-bottom-bar').getByRole('button', { name: 'View order' }).click();
  const cart = page.getByTestId('pos-cart');
  await cart.getByLabel('Discount %').fill('10');
  await cart.getByLabel('Discount reason').fill('Regular customer');
  await expect(cart.getByText('Manager approval', { exact: true })).toBeVisible();
  await expect(cart.getByLabel('Manager PIN')).toBeVisible();
  expect(await phoneProblems(page)).toEqual([]);
});

test('for a manager the assistant button sits above the bottom bar', async ({ page }) => {
  await signIn(page, 'DEMO-LOC-SFO-MAN-1');
  await page.goto('./#/pos');
  const bar = (await page.getByTestId('pos-bottom-bar').boundingBox())!;
  const launcher = (await page.getByRole('button', { name: 'Ask the ERP' }).boundingBox())!;
  expect(launcher.y + launcher.height).toBeLessThanOrEqual(bar.y);
});
