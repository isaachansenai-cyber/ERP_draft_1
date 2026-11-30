// Camera access for scanning (ADR 0052). Pure helpers so the component stays small
// and every failure maps to a message staff can act on.

export type CameraProblem = 'insecure' | 'unsupported' | 'denied' | 'no_camera' | 'in_use' | 'unknown';

export const CAMERA_PROBLEM_MESSAGES: Record<CameraProblem, string> = {
  insecure: 'The camera only works when the ERP is opened over a secure (https) address.',
  unsupported: 'This browser cannot use the camera. Type the item code instead.',
  denied:
    'Camera access was blocked. Allow the camera for this site in the browser settings, or type the item code instead.',
  no_camera: 'No camera was found on this device. Type the item code instead.',
  in_use: 'The camera is being used by another app. Close it and try again, or type the item code instead.',
  unknown: 'The camera could not be started. Try again, or type the item code instead.',
};

/** Whether this page can ask for the camera at all. */
export function cameraAvailability(win: Pick<Window, 'isSecureContext' | 'navigator'> = window): 'ok' | CameraProblem {
  if (!win.isSecureContext) return 'insecure';
  if (typeof win.navigator.mediaDevices?.getUserMedia !== 'function') return 'unsupported';
  return 'ok';
}

/** Maps a getUserMedia failure to a problem kind. */
export function cameraProblem(error: unknown): CameraProblem {
  const name =
    error instanceof Error || (typeof error === 'object' && error !== null) ? (error as { name?: string }).name : '';
  switch (name) {
    case 'NotAllowedError':
    case 'PermissionDeniedError':
    case 'SecurityError':
      return 'denied';
    case 'NotFoundError':
    case 'DevicesNotFoundError':
    case 'OverconstrainedError':
      return 'no_camera';
    case 'NotReadableError':
    case 'TrackStartError':
    case 'AbortError':
      return 'in_use';
    default:
      return 'unknown';
  }
}

/** Opens the rear camera (front or any camera as a fallback), video only. */
export function openRearCamera(nav: Navigator = navigator): Promise<MediaStream> {
  return nav.mediaDevices.getUserMedia({
    audio: false,
    // Full HD so a label held about 20 cm away still has enough pixels per bar
    // once only the guide-box area is read.
    video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
  });
}

/** Asks for continuous autofocus where the camera supports it (many Android phones); ignored elsewhere. */
export async function preferContinuousFocus(track: MediaStreamTrack | undefined): Promise<void> {
  const caps = track?.getCapabilities?.() as (MediaTrackCapabilities & { focusMode?: string[] }) | undefined;
  if (!track || !caps?.focusMode?.includes('continuous')) return;
  try {
    await track.applyConstraints({ advanced: [{ focusMode: 'continuous' } as MediaTrackConstraintSet] });
  } catch {
    // Focus stays as the browser chose.
  }
}

export function stopStream(stream: MediaStream | null | undefined): void {
  stream?.getTracks().forEach((t) => t.stop());
}

type TorchCapabilities = MediaTrackCapabilities & { torch?: boolean };

export function torchSupported(track: MediaStreamTrack | undefined): boolean {
  const caps = track?.getCapabilities?.() as TorchCapabilities | undefined;
  return Boolean(caps?.torch);
}

export async function setTorch(track: MediaStreamTrack, on: boolean): Promise<void> {
  await track.applyConstraints({ advanced: [{ torch: on } as MediaTrackConstraintSet] });
}

/**
 * Ignores the same code while it stays in view, so one label held under the
 * camera produces one scan. `hold()` restarts the window (used when scanning
 * resumes after a confirm step, while the same label is probably still in view).
 */
export function createRepeatGuard(windowMs = 1500, now: () => number = () => Date.now()) {
  let last: { code: string; at: number } | null = null;
  return {
    accept(code: string): boolean {
      const t = now();
      if (last && last.code === code && t - last.at < windowMs) {
        last.at = t;
        return false;
      }
      last = { code, at: t };
      return true;
    },
    hold(): void {
      if (last) last.at = now();
    },
  };
}
