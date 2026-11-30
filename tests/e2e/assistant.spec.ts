// "Ask the ERP" (ADR 0050) on the built app. The edge function is mocked at the
// network layer (no Claude API key in CI); the server side is covered by
// tests/unit/erp-assistant.test.ts and tests/integration/demo/erp-assistant.test.ts.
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

test('a manager opens the assistant from the corner on any screen and asks a question', async ({ page }) => {
  const bodies: unknown[] = [];
  await page.route('**/functions/v1/erp-assistant', async (route) => {
    bodies.push(route.request().postDataJSON());
    await route.fulfill({
      json: {
        answer: 'Provo net sales in October were $51,234.00.',
        tools: [{ name: 'get_sales_summary', input: {}, ok: true }],
        stop: 'answered',
        usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 },
      },
    });
  });
  await signIn(page, 'DEMO-LOC-PRO-MAN-1');
  // The launcher and its greeting are on every screen; no navigation tab.
  await expect(page.getByRole('link', { name: 'Ask the ERP' })).toHaveCount(0);
  await expect(page.getByTestId('assistant-greeting')).toBeVisible();
  await page.goto('./#/inventory');
  const launcher = page.getByRole('button', { name: 'Ask the ERP' });
  await launcher.click();
  const panel = page.getByTestId('assistant-panel');
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId('assistant-disclaimer')).toContainText('can make mistakes');
  // Right third of a wide screen.
  const box = (await panel.boundingBox())!;
  const width = page.viewportSize()!.width;
  expect(box.x + box.width).toBeCloseTo(width, 0);
  expect(box.width).toBeLessThan(width / 2);

  await panel.getByLabel('Your question').fill('What were net sales in October?');
  await panel.getByRole('button', { name: 'Send question' }).click();
  await expect(panel.getByTestId('assistant-turn-assistant')).toContainText('$51,234.00');
  await expect(panel.getByTestId('assistant-turn-assistant')).toContainText('Looked at: Sales summary');
  expect(bodies[0]).toEqual({
    messages: [{ role: 'user', content: 'What were net sales in October?' }],
    location_id: 'LOC-PRO',
  });

  // It stays open, with the conversation, when moving to another screen.
  await page.getByRole('link', { name: 'Planning' }).click();
  await expect(panel.getByTestId('assistant-turn-user')).toContainText('net sales in October');

  // Esc closes it and returns focus to the launcher; the greeting stays dismissed.
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect(launcher).toBeFocused();
  await expect(page.getByTestId('assistant-greeting')).toHaveCount(0);

  // The conversation survives a reload in the same tab, and can be cleared.
  await page.reload();
  await page.getByRole('button', { name: 'Ask the ERP' }).click();
  await expect(panel.getByTestId('assistant-turn-user')).toContainText('net sales in October');
  await panel.getByRole('button', { name: 'New conversation' }).click();
  await expect(panel.getByTestId('assistant-turn-user')).toHaveCount(0);
});

test('on a tablet the panel covers the full width', async ({ page }) => {
  await page.setViewportSize({ width: 820, height: 1180 });
  await signIn(page, 'DEMO-OWNER');
  await page.getByRole('button', { name: 'Ask the ERP' }).click();
  const box = (await page.getByTestId('assistant-panel').boundingBox())!;
  expect(box.x).toBe(0);
  expect(box.width).toBe(820);
  await page.getByRole('button', { name: 'Close the assistant' }).click();
  await expect(page.getByTestId('assistant-panel')).toHaveCount(0);
});

test('assistant errors are explained and the question is kept for a retry', async ({ page }) => {
  await page.route('**/functions/v1/erp-assistant', (route) =>
    route.fulfill({ status: 503, json: { error: 'not_configured' } }),
  );
  await signIn(page, 'DEMO-OWNER');
  await page.getByRole('button', { name: 'Ask the ERP' }).click();
  const panel = page.getByTestId('assistant-panel');
  await panel.getByLabel('Your question').fill('Which ingredients are low?');
  await panel.getByRole('button', { name: 'Send question' }).click();
  await expect(panel.getByText('The assistant is not set up on this database yet')).toBeVisible();
  await expect(panel.getByLabel('Your question')).toHaveValue('Which ingredients are low?');
});

test('employees have no assistant', async ({ page }) => {
  await signIn(page, 'DEMO-LOC-PRO-EMP-1');
  await expect(page.getByRole('button', { name: 'Ask the ERP' })).toHaveCount(0);
  await expect(page.getByTestId('assistant-greeting')).toHaveCount(0);
});
