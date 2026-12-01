// Camera scanner and confirm step (ADR 0052) with a fake camera and decoder:
// one scan per label in view, nothing decoded while confirming, the camera always
// stops, failures explained, and nothing is added without a valid quantity.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CameraScanner, SCAN_GUIDANCE, scanDebugEnabled } from '../../src/components/CameraScanner';
import { parseQuantity, ScanConfirmSheet } from '../../src/components/ScanConfirmSheet';
import type { FrameDecoder } from '../../src/lib/scanner/frameDecoder';

function fakeCamera(torch = false) {
  const track = {
    stop: vi.fn(),
    getCapabilities: () => ({ torch }),
    applyConstraints: vi.fn(async () => undefined),
  } as unknown as MediaStreamTrack;
  const stream = { getTracks: () => [track], getVideoTracks: () => [track] } as unknown as MediaStream;
  return { track, stream };
}

/** A decoder that "sees" whatever label `view.code` says is in front of the camera. */
function fakeDecoder() {
  const view = { code: null as string | null, calls: 0 };
  const decoder: FrameDecoder = {
    engine: 'zxing',
    decode: async () => {
      view.calls++;
      return view.code;
    },
  };
  return { view, decoder };
}

beforeEach(() => {
  Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
  Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia: vi.fn() }, configurable: true });
  Object.defineProperty(HTMLMediaElement.prototype, 'readyState', { get: () => 4, configurable: true });
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function setup(props: Partial<Parameters<typeof CameraScanner>[0]> = {}, torch = false) {
  const camera = fakeCamera(torch);
  const { view, decoder } = fakeDecoder();
  const onDetected = vi.fn();
  const onClose = vi.fn();
  const utils = render(
    <CameraScanner
      title="Scan an item"
      onDetected={onDetected}
      onClose={onClose}
      getStream={async () => camera.stream}
      getDecoder={async () => decoder}
      {...props}
    />,
  );
  return { ...utils, camera, view, onDetected, onClose };
}

describe('CameraScanner', () => {
  it('reports a label once while it stays in view', async () => {
    const { view, onDetected } = setup();
    await waitFor(() => expect(screen.getByTestId('camera-scanner-status').textContent).toMatch(/inside the box/));
    expect(screen.getByTestId('camera-privacy').textContent).toMatch(/Nothing is recorded, stored or sent/);
    view.code = 'FG-001';
    await waitFor(() => expect(onDetected).toHaveBeenCalledWith('FG-001'));
    const callsBefore = view.calls;
    await waitFor(() => expect(view.calls).toBeGreaterThan(callsBefore + 3)); // keeps looking...
    expect(onDetected).toHaveBeenCalledTimes(1); // ...but the same label is not reported again
    view.code = 'RET-002';
    await waitFor(() => expect(onDetected).toHaveBeenCalledWith('RET-002'));
  });

  it('never reports a code that is not read the same on consecutive frames', async () => {
    const { view, onDetected } = setup();
    await waitFor(() => expect(screen.getByTestId('camera-scanner-status').textContent).toMatch(/inside the box/));
    // The camera flips between two neighbouring labels (phone moving across the label sheet).
    const flip = { n: 0 };
    Object.defineProperty(view, 'code', { get: () => (flip.n++ % 2 === 0 ? 'FG-001' : 'ING-006'), configurable: true });
    const before = view.calls;
    await waitFor(() => expect(view.calls).toBeGreaterThan(before + 5));
    expect(onDetected).not.toHaveBeenCalled();
  });

  it('does not decode while the confirm step is open, and does not re-report the same label after it', async () => {
    const { view, onDetected, rerender, camera, onClose } = setup();
    view.code = 'FG-002';
    await waitFor(() => expect(onDetected).toHaveBeenCalledTimes(1));
    const props = {
      title: 'Scan an item',
      onDetected,
      onClose,
      getStream: async () => camera.stream,
      getDecoder: async () => fakeDecoder().decoder,
    };
    rerender(<CameraScanner {...props} paused />);
    const paused = view.calls;
    await new Promise((r) => setTimeout(r, 400));
    expect(view.calls).toBe(paused); // no decoding while confirming
    expect(screen.getByTestId('camera-scanner-status').textContent).toMatch(/Confirm the item/);
    rerender(<CameraScanner {...props} paused={false} />);
    await waitFor(() => expect(view.calls).toBeGreaterThan(paused + 2));
    expect(onDetected).toHaveBeenCalledTimes(1); // FG-002 still in view: held back
    expect(camera.track.stop).not.toHaveBeenCalled(); // the camera stayed open throughout
  });

  it('always stops the camera: on close, Esc, unmount and when the page is hidden', async () => {
    const { camera, onClose, unmount } = setup();
    await waitFor(() => expect(screen.getByTestId('camera-scanner-status').textContent).toMatch(/inside the box/));
    fireEvent.click(screen.getByRole('button', { name: 'Close camera' }));
    fireEvent.keyDown(window, { key: 'Escape' });
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    expect(onClose).toHaveBeenCalledTimes(3);
    unmount();
    expect(camera.track.stop).toHaveBeenCalled();
  });

  it('a camera opened after the scanner closed is stopped straight away', async () => {
    const camera = fakeCamera();
    let resolve!: (s: MediaStream) => void;
    const { unmount } = render(
      <CameraScanner
        title="Scan"
        onDetected={vi.fn()}
        onClose={vi.fn()}
        getStream={() => new Promise((r) => (resolve = r))}
        getDecoder={async () => fakeDecoder().decoder}
      />,
    );
    unmount();
    await act(async () => resolve(camera.stream));
    expect(camera.track.stop).toHaveBeenCalled();
  });

  it('explains a blocked camera and an insecure page instead of showing a blank screen', async () => {
    setup({
      getStream: async () => {
        throw Object.assign(new Error('denied'), { name: 'NotAllowedError' });
      },
    });
    await waitFor(() =>
      expect(screen.getByTestId('camera-scanner-status').textContent).toMatch(/Camera access was blocked/),
    );
    cleanup();
    Object.defineProperty(window, 'isSecureContext', { value: false, configurable: true });
    setup();
    expect(screen.getByTestId('camera-scanner-status').textContent).toMatch(/secure \(https\) address/);
  });

  it('offers the light only when the camera has one', async () => {
    const { camera } = setup({}, true);
    const light = await screen.findByRole('button', { name: 'Light on' });
    fireEvent.click(light);
    await waitFor(() => expect(camera.track.applyConstraints).toHaveBeenCalledWith({ advanced: [{ torch: true }] }));
    const lightOff = await screen.findByRole('button', { name: 'Light off' });
    expect(lightOff.getAttribute('aria-pressed')).toBe('true');
    cleanup();
    setup({}, false);
    await waitFor(() => expect(screen.getByTestId('camera-scanner-status').textContent).toMatch(/inside the box/));
    expect(screen.queryByRole('button', { name: /Light/ })).toBeNull();
  });
});

describe('scanner diagnostics (ADR 0053)', () => {
  afterEach(() => {
    window.location.hash = '';
  });

  it('is off unless scandebug=1 is in the address', () => {
    expect(scanDebugEnabled({ hash: '#/pos', search: '' })).toBe(false);
    expect(scanDebugEnabled({ hash: '#/pos?scandebug=1', search: '' })).toBe(true);
    expect(scanDebugEnabled({ hash: '#/pos?a=b&scandebug=1', search: '' })).toBe(true);
    expect(scanDebugEnabled({ hash: '', search: '?scandebug=1' })).toBe(true);
    expect(scanDebugEnabled({ hash: '#/pos?scandebug=10', search: '' })).toBe(false);
  });

  it('shows the guidance and no diagnostics normally', async () => {
    setup();
    await waitFor(() => expect(screen.getByTestId('camera-scanner-status').textContent).toBe(SCAN_GUIDANCE));
    expect(SCAN_GUIDANCE).toMatch(/25–30 cm/);
    expect(screen.queryByTestId('scan-diagnostics')).toBeNull();
  });

  it('with scandebug=1 shows what the phone reports and what the decoder read', async () => {
    window.location.hash = '#/pos?scandebug=1';
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null); // no canvas in jsdom
    const camera = fakeCamera();
    const { view, decoder } = fakeDecoder();
    decoder.last = {
      path: 'centre',
      ms: 42,
      frameWidth: 1080,
      frameHeight: 1920,
      region: { x: 1, y: 2, width: 300, height: 100 },
      raw: 'FG-004',
    };
    const onDetected = vi.fn();
    render(
      <CameraScanner
        title="Scan"
        onDetected={onDetected}
        onClose={vi.fn()}
        getStream={async () => camera.stream}
        getDecoder={async () => decoder}
      />,
    );
    view.code = 'FG-004';
    await waitFor(() => expect(onDetected).toHaveBeenCalledWith('FG-004'));
    const diag = screen.getByTestId('scan-diagnostics');
    await waitFor(() => expect(diag.textContent).toMatch(/scans 1/));
    expect(diag.textContent).toContain('engine zxing');
    expect(diag.textContent).toContain('frame 1080×1920');
    expect(diag.textContent).toContain('box area 1,2 300×100');
    expect(diag.textContent).toContain('last centre 42 ms raw FG-004');
    expect(diag.textContent).toContain('last read FG-004');
  });
});

describe('ScanConfirmSheet', () => {
  it('validates quantities as text', () => {
    const whole = { integer: true as const, min: 1 };
    expect(parseQuantity('3', whole)).toBe('3');
    expect(parseQuantity(' 12 ', whole)).toBe('12');
    for (const bad of ['0', '-1', '1.5', 'two', '', '1e3']) expect(parseQuantity(bad, whole), bad).toBeNull();
    const decimal = { integer: false as const, maxDecimals: 3 };
    expect(parseQuantity('2.5', decimal)).toBe('2.5');
    expect(parseQuantity('0.125', decimal)).toBe('0.125');
    expect(parseQuantity('007', decimal)).toBe('7');
    for (const bad of ['0', '0.000', '1.2345', '-2', 'x']) expect(parseQuantity(bad, decimal), bad).toBeNull();
  });

  it('adds only after a valid quantity is confirmed', () => {
    const onConfirm = vi.fn();
    render(<ScanConfirmSheet title="Bulgogi Bowl" code="FG-001" onConfirm={onConfirm} onCancel={vi.fn()} />);
    const qty = screen.getByLabelText('Quantity');
    fireEvent.click(screen.getByRole('button', { name: 'Increase quantity' }));
    fireEvent.click(screen.getByRole('button', { name: 'Increase quantity' }));
    expect((qty as HTMLInputElement).value).toBe('3');
    fireEvent.click(screen.getByRole('button', { name: 'Decrease quantity' }));
    fireEvent.click(screen.getByRole('button', { name: 'Decrease quantity' }));
    fireEvent.click(screen.getByRole('button', { name: 'Decrease quantity' }));
    expect((qty as HTMLInputElement).value).toBe('1'); // never below the minimum
    fireEvent.change(qty, { target: { value: '0' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(onConfirm).not.toHaveBeenCalled();
    expect(screen.getByText('Enter a whole number, 1 or more.')).toBeTruthy();
    expect(qty.getAttribute('aria-invalid')).toBe('true');
    fireEvent.change(qty, { target: { value: '4' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(onConfirm).toHaveBeenCalledWith('4');
  });

  it('confirming never submits the page form it sits in (receiving, counts)', () => {
    const pageSubmit = vi.fn((e: { preventDefault: () => void }) => e.preventDefault());
    const onConfirm = vi.fn();
    render(
      <form onSubmit={pageSubmit}>
        <ScanConfirmSheet title="Carrots" code="ING-007" onConfirm={onConfirm} onCancel={vi.fn()} />
      </form>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(onConfirm).toHaveBeenCalledWith('1');
    expect(pageSubmit).not.toHaveBeenCalled();
  });

  it('explains a code it cannot use and offers to scan again; Esc cancels', () => {
    const onCancel = vi.fn();
    render(
      <ScanConfirmSheet
        title="Ingredient — not sellable"
        code="ING-001"
        problem="Ingredients cannot be sold at the POS."
        onConfirm={vi.fn()}
        onCancel={onCancel}
      />,
    );
    expect(screen.getByRole('alert').textContent).toContain(
      'Ingredients cannot be sold at the POS. Nothing was added.',
    );
    expect(screen.queryByLabelText('Quantity')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Scan again' }));
    fireEvent.click(screen.getByRole('button', { name: 'Scan again' }));
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onCancel).toHaveBeenCalledTimes(2);
  });
});
