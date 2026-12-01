import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  CAMERA_PROBLEM_MESSAGES,
  cameraAvailability,
  cameraProblem,
  createRepeatGuard,
  openRearCamera,
  preferContinuousFocus,
  setTorch,
  stopStream,
  torchSupported,
  type CameraProblem,
} from '../lib/scanner/camera';
import { createFrameDecoder, type DecodeInfo, type FrameDecoder } from '../lib/scanner/frameDecoder';
import { createSteadyRead, guideRegionInFrame } from '../lib/scanner/region';

// Phone camera scanner for the Code 128 item labels (ADR 0052, CLAUDE.md D15).
// Full screen on phones, a large dialog on wider screens. Decoding runs on the
// device; no image is stored or sent. The camera stops when this closes, when
// the page is hidden (phone locked, app switched) or when the screen changes.
// While `paused` (the caller shows its confirm step in `children`), frames are
// not decoded but the camera stays open, so the next scan is instant.
// With `scandebug=1` in the address, a diagnostics overlay shows what the phone
// reports and what the decoder sees (ADR 0053).

/** How often a frame is decoded (ms). */
const SCAN_INTERVAL_MS = 150;

/** Diagnostics overlay (ADR 0053): add `scandebug=1` to the address, e.g. `#/pos?scandebug=1`. */
export function scanDebugEnabled(loc: Pick<Location, 'hash' | 'search'> = window.location): boolean {
  return /[?&]scandebug=1(?:&|$)/.test(loc.search) || /[?&]scandebug=1(?:&|$)/.test(loc.hash);
}

interface Diagnostics {
  engine: FrameDecoder['engine'];
  frames: number;
  reads: number;
  accepted: number;
  box: { width: number; height: number };
  last?: DecodeInfo;
  lastRead: string | null;
}

export const SCAN_GUIDANCE =
  'Hold one label inside the box, about 25–30 cm (10–12 in) away, and keep still for a moment.';

export function CameraScanner({
  title,
  paused = false,
  onDetected,
  onClose,
  children,
  getStream = openRearCamera,
  getDecoder = createFrameDecoder,
}: {
  title: string;
  paused?: boolean;
  onDetected: (code: string) => void;
  onClose: () => void;
  children?: ReactNode;
  /** Injected in tests. */
  getStream?: () => Promise<MediaStream>;
  getDecoder?: () => Promise<FrameDecoder>;
}) {
  const headingId = useId();
  const videoRef = useRef<HTMLVideoElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const [status, setStatus] = useState<'starting' | 'scanning' | CameraProblem>('starting');
  const [track, setTrack] = useState<MediaStreamTrack | null>(null);
  const [torchOn, setTorchOn] = useState(false);
  // Latest props for the scanning loop without restarting the camera.
  const latest = useRef({ paused, onDetected, onClose });
  latest.current = { paused, onDetected, onClose };
  const guard = useRef(createRepeatGuard());
  // Only codes read the same on consecutive frames count (a glimpse of a neighbouring label does not).
  const steady = useRef(createSteadyRead());
  const guideRef = useRef<HTMLDivElement>(null);
  // Diagnostics: what the phone reports and what the decoder sees (shown on screen only).
  const [debug] = useState(() => scanDebugEnabled());
  const [diag, setDiag] = useState<Diagnostics | null>(null);
  const previewRef = useRef<HTMLCanvasElement>(null);

  // Start the camera once; stop it on unmount.
  useEffect(() => {
    let cancelled = false;
    let stream: MediaStream | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const video = videoRef.current;
    const availability = cameraAvailability();
    if (availability !== 'ok') {
      setStatus(availability);
      return;
    }
    (async () => {
      try {
        stream = await getStream();
        if (cancelled) return stopStream(stream);
        if (!video) return;
        video.srcObject = stream;
        await video.play().catch(() => undefined); // muted + playsInline: allowed without a gesture
        setTrack(stream.getVideoTracks()[0] ?? null);
        void preferContinuousFocus(stream.getVideoTracks()[0]);
        const decoder = await getDecoder();
        if (cancelled) return;
        setStatus('scanning');
        const counts = { frames: 0, reads: 0, accepted: 0, lastRead: null as string | null };
        const tick = async () => {
          if (cancelled) return;
          if (!latest.current.paused && video.readyState >= 2) {
            try {
              const guide = guideRef.current;
              // Read only the guide-box area of the frame (plus a small margin).
              const region =
                guide && video.getBoundingClientRect
                  ? (guideRegionInFrame(
                      video.getBoundingClientRect(),
                      guide.getBoundingClientRect(),
                      video.videoWidth,
                      video.videoHeight,
                    ) ?? undefined)
                  : undefined;
              const read = await decoder.decode(video, region);
              const code = cancelled || latest.current.paused ? null : steady.current.read(read);
              const accepted = !cancelled && code !== null && !latest.current.paused && guard.current.accept(code);
              if (accepted) {
                navigator.vibrate?.(60);
                latest.current.onDetected(code);
              }
              if (debug && !cancelled) {
                counts.frames += 1;
                if (read) {
                  counts.reads += 1;
                  counts.lastRead = read;
                }
                if (accepted) counts.accepted += 1;
                const box = video.getBoundingClientRect();
                setDiag({
                  engine: decoder.engine,
                  ...counts,
                  box: { width: Math.round(box.width), height: Math.round(box.height) },
                  last: decoder.last,
                });
                // Small on-screen preview of the area read; never kept or sent.
                const preview = previewRef.current;
                const area = region ?? { x: 0, y: 0, width: video.videoWidth, height: video.videoHeight };
                const pctx = preview?.getContext('2d');
                if (preview && pctx && area.width && area.height) {
                  preview.width = 240;
                  preview.height = Math.max(1, Math.round((240 * area.height) / area.width));
                  pctx.drawImage(video, area.x, area.y, area.width, area.height, 0, 0, preview.width, preview.height);
                }
              }
            } catch {
              // A frame that cannot be read is simply skipped.
            }
          }
          timer = setTimeout(() => void tick(), SCAN_INTERVAL_MS);
        };
        void tick();
      } catch (error) {
        if (!cancelled) setStatus(cameraProblem(error));
      }
    })();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      stopStream(stream);
      if (video) video.srcObject = null;
    };
    // The camera is opened once per scanner; injected functions never change in practice.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Coming back from the confirm step: a label still in view must not scan again at once.
  useEffect(() => {
    if (!paused) {
      guard.current.hold();
      steady.current.reset();
    }
  }, [paused]);

  // Phone locked, tab switched or page left: close (which stops the camera).
  useEffect(() => {
    const onHidden = () => {
      if (document.visibilityState === 'hidden') latest.current.onClose();
    };
    const onPageHide = () => latest.current.onClose();
    document.addEventListener('visibilitychange', onHidden);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      document.removeEventListener('visibilitychange', onHidden);
      window.removeEventListener('pagehide', onPageHide);
    };
  }, []);

  // Esc closes the scanner (the confirm step handles its own Esc while open).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !latest.current.paused) latest.current.onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    closeRef.current?.focus();
  }, []);

  const problem = status !== 'starting' && status !== 'scanning' ? status : null;

  // Rendered at the end of <body>, outside any page form or stacking context.
  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby={headingId}
      data-print="hide"
      data-testid="camera-scanner"
      className="fixed inset-0 z-50 flex flex-col bg-slate-950 text-white sm:inset-8 sm:rounded-xl sm:shadow-2xl"
    >
      <div className="flex items-center gap-2 px-4 py-3">
        <h2 id={headingId} className="mr-auto text-lg font-bold">
          {title}
        </h2>
        {track && torchSupported(track) ? (
          <button
            type="button"
            aria-pressed={torchOn}
            onClick={() => {
              const next = !torchOn;
              void setTorch(track, next)
                .then(() => setTorchOn(next))
                .catch(() => undefined);
            }}
            className="min-h-11 rounded-md border border-white/40 px-3 text-sm font-semibold hover:bg-white/10 focus-visible:outline focus-visible:outline-4 focus-visible:outline-amber-400"
          >
            {torchOn ? 'Light off' : 'Light on'}
          </button>
        ) : null}
        <button
          ref={closeRef}
          type="button"
          onClick={onClose}
          className="min-h-11 rounded-md border border-white/40 px-4 text-sm font-semibold hover:bg-white/10 focus-visible:outline focus-visible:outline-4 focus-visible:outline-amber-400"
        >
          Close camera
        </button>
      </div>
      <p className="px-4 pb-2 text-xs text-slate-300" data-testid="camera-privacy">
        The picture is read on this device only. Nothing is recorded, stored or sent.
      </p>

      <div className="relative flex-1 overflow-hidden">
        <video
          ref={videoRef}
          muted
          playsInline
          aria-hidden="true"
          className={`h-full w-full object-cover ${problem ? 'hidden' : ''}`}
        />
        {!problem ? (
          // Guide box: what is inside it is read first (ADR 0052, 0053). Sized for one label held 25-30 cm away.
          <div
            aria-hidden="true"
            ref={guideRef}
            data-testid="camera-guide"
            className="pointer-events-none absolute left-1/2 top-1/2 h-32 w-3/5 max-w-md -translate-x-1/2 -translate-y-1/2 rounded-lg border-4 border-amber-400/90 shadow-[0_0_0_9999px_rgba(2,6,23,0.45)]"
          />
        ) : null}
        <p
          role="status"
          data-testid="camera-scanner-status"
          className="absolute inset-x-4 bottom-4 rounded-md bg-slate-950/80 p-3 text-center text-sm"
        >
          {problem
            ? CAMERA_PROBLEM_MESSAGES[problem]
            : status === 'starting'
              ? 'Starting the camera…'
              : paused
                ? 'Scanned. Confirm the item to continue.'
                : SCAN_GUIDANCE}
        </p>
        {debug && !problem ? (
          <div
            data-testid="scan-diagnostics"
            className="absolute left-2 top-2 max-w-[calc(100%-1rem)] rounded-md bg-black/80 p-2 font-mono text-[11px] leading-snug text-lime-200"
          >
            <p>engine {diag?.engine ?? '…'}</p>
            <p>
              frame {diag?.last ? `${diag.last.frameWidth}×${diag.last.frameHeight}` : '…'} · shown{' '}
              {diag ? `${diag.box.width}×${diag.box.height}` : '…'}
            </p>
            <p>
              box area{' '}
              {diag?.last?.region
                ? `${diag.last.region.x},${diag.last.region.y} ${diag.last.region.width}×${diag.last.region.height}`
                : 'whole picture'}
            </p>
            <p>
              frames {diag?.frames ?? 0} · reads {diag?.reads ?? 0} · scans {diag?.accepted ?? 0}
            </p>
            <p>
              last {diag?.last ? `${diag.last.path} ${Math.round(diag.last.ms)} ms raw ${diag.last.raw ?? '—'}` : '…'}
            </p>
            <p>last read {diag?.lastRead ?? '—'}</p>
            <canvas ref={previewRef} aria-hidden="true" className="mt-1 w-40 border border-lime-300/60" />
          </div>
        ) : null}
        {children ? (
          <div className="absolute inset-0 flex items-end justify-center sm:items-center">{children}</div>
        ) : null}
      </div>
    </div>,
    document.body,
  );
}
