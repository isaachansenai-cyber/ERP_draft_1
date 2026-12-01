// A screen that fails to render shows a recovery message instead of a blank page;
// on the POS it can also discard the unsent order that may be causing the failure.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ErrorBoundary } from '../../src/components/ErrorBoundary';
import { newDraft, saveDraft } from '../../src/lib/draft';

function Broken(): never {
  throw new Error('render failed');
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('ErrorBoundary', () => {
  it('shows what happened; on the POS also offers to discard the unsent order', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const reload = vi.fn();
    Object.defineProperty(window, 'location', { value: { ...window.location, reload }, configurable: true });
    saveDraft('LOC-PRO', newDraft());
    render(
      <ErrorBoundary pos>
        <Broken />
      </ErrorBoundary>,
    );
    expect(screen.getByRole('alert').textContent).toContain('This screen could not be displayed.');
    fireEvent.click(screen.getByRole('button', { name: 'Discard the unsent order and reload' }));
    expect(window.localStorage.getItem('pos-draft:LOC-PRO')).toBeNull();
    expect(reload).toHaveBeenCalled();
  });

  it('elsewhere only offers to reload', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    render(
      <ErrorBoundary>
        <Broken />
      </ErrorBoundary>,
    );
    expect(screen.getByRole('button', { name: 'Reload' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Discard/ })).toBeNull();
  });
});
