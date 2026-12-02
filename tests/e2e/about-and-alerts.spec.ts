// "How this ERP was built" (managers and the owner, last tab after Settings) and the
// Overview's count-difference card (ADR 0055).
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

test('a manager opens "How this ERP was built" from the last tab and sees the count-difference card', async ({
  page,
}) => {
  await signIn(page, 'DEMO-LOC-PRO-MAN-1');
  await expect(page.getByTestId('count-variance-alerts')).toContainText('Count differences to look into');

  const nav = page.getByRole('navigation', { name: 'Main' });
  const labels = await nav.getByRole('link').allTextContents();
  expect(labels.at(-1)).toBe('How this ERP was built');
  expect(labels.at(-2)).toBe('Settings & setup');
  await nav.getByRole('link', { name: 'How this ERP was built' }).click();
  await expect(page).toHaveURL(/#\/about$/);
  await expect(page.getByRole('heading', { name: 'How this ERP was built' })).toBeVisible();
  await expect(page.getByTestId('about-snapshot')).toContainText('2026-12-02');
  await expect(page.getByTestId('about-Supabase')).toBeVisible();
  await expect(page.getByTestId('about-GitHub')).toBeVisible();
});

test('employees have no such tab and cannot open it by address', async ({ page }) => {
  await signIn(page, 'DEMO-LOC-PRO-EMP-1');
  await expect(page.getByRole('link', { name: 'How this ERP was built' })).toHaveCount(0);
  await expect(page.getByTestId('count-variance-alerts')).toHaveCount(0);
  await page.goto('./#/about');
  await expect(page.getByText('This screen is for managers and the owner.')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'How this ERP was built' })).toHaveCount(0);
});
