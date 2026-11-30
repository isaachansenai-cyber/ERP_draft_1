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

test('a manager asks a question and sees the answer with the data it used', async ({ page }) => {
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
  await page.getByRole('link', { name: 'Ask the ERP' }).click();
  await expect(page.getByTestId('assistant-disclaimer')).toContainText('can be wrong');
  await page.getByLabel('Your question').fill('What were net sales in October?');
  await page.getByRole('button', { name: 'Ask', exact: true }).click();
  await expect(page.getByTestId('assistant-turn-assistant')).toContainText('$51,234.00');
  await expect(page.getByTestId('assistant-turn-assistant')).toContainText('Looked at: Sales summary');
  expect(bodies[0]).toEqual({
    messages: [{ role: 'user', content: 'What were net sales in October?' }],
    location_id: 'LOC-PRO',
  });
  // The conversation survives a reload in the same tab, and can be cleared.
  await page.reload();
  await expect(page.getByTestId('assistant-turn-user')).toContainText('net sales in October');
  await page.getByRole('button', { name: 'New conversation' }).click();
  await expect(page.getByTestId('assistant-turn-user')).toHaveCount(0);
});

test('assistant errors are explained and the question is kept for a retry', async ({ page }) => {
  await page.route('**/functions/v1/erp-assistant', (route) =>
    route.fulfill({ status: 503, json: { error: 'not_configured' } }),
  );
  await signIn(page, 'DEMO-OWNER');
  await page.goto('./#/assistant');
  await page.getByLabel('Your question').fill('Which ingredients are low?');
  await page.getByRole('button', { name: 'Ask', exact: true }).click();
  await expect(page.getByText('The assistant is not set up on this database yet')).toBeVisible();
  await expect(page.getByLabel('Your question')).toHaveValue('Which ingredients are low?');
});

test('employees have no assistant', async ({ page }) => {
  await signIn(page, 'DEMO-LOC-PRO-EMP-1');
  await expect(page.getByRole('link', { name: 'Ask the ERP' })).toHaveCount(0);
  await page.goto('./#/assistant');
  await expect(page.getByText('This screen is for managers and the owner.')).toBeVisible();
});
