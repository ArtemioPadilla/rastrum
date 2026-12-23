/**
 * In-app audio recording for Observe's "Record audio" button. Ported from
 * the classic observation form: MediaRecorder with a 30 s cap and the MIME
 * fallback chain that iOS Safari needs (it records only audio/mp4). The
 * DropZone loads this module on the first tap, so the page carries none of
 * it until then.
 */

export const AUDIO_MAX_SECS = 30;

/** In order of preference; iOS Safari supports only audio/mp4. */
export const AUDIO_MIME_PREFERENCE: ReadonlyArray<string> = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/ogg;codecs=opus',
  'audio/mp4',
];

/** The first supported type, or '' to let the browser choose. */
export function pickAudioMime(isTypeSupported: (mime: string) => boolean): string {
  for (const m of AUDIO_MIME_PREFERENCE) {
    try { if (isTypeSupported(m)) return m; } catch { /* treat as unsupported */ }
  }
  return '';
}

/**
 * The type a recording is saved with. Some browsers report an empty
 * `recorder.mimeType` and produce a typeless Blob; without a type the
 * upload would be classified as a photo.
 */
export function recordingType(recorderMime: string, requested: string): string {
  const t = (recorderMime || requested || 'audio/webm').trim();
  return t.startsWith('audio/') ? t : 'audio/webm';
}

/** recording-<timestamp>.<ext>, the extension matching the type. */
export function recordingFileName(type: string, at: Date): string {
  const ext = type.includes('mp4') ? 'm4a' : type.includes('ogg') ? 'ogg' : 'webm';
  return `recording-${at.toISOString().replace(/[:.]/g, '-')}.${ext}`;
}

export function audioRecordingSupported(): boolean {
  return typeof navigator !== 'undefined'
    && typeof navigator.mediaDevices?.getUserMedia === 'function'
    && typeof MediaRecorder !== 'undefined';
}

export interface Recording {
  /** Ends the recording early; `done` then resolves with the file. */
  stop(): void;
  /** The finished recording, or null when nothing was captured. */
  done: Promise<File | null>;
}

/**
 * Starts recording from the microphone. Rejects when access is refused or
 * the recorder cannot start; the microphone is released either way. Stops
 * by itself after `maxSecs`. `onTick` gets the elapsed seconds.
 */
export async function startAudioRecording(
  opts: { maxSecs?: number; onTick?: (secs: number) => void } = {},
): Promise<Recording> {
  const maxSecs = opts.maxSecs ?? AUDIO_MAX_SECS;
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  const requested = pickAudioMime((m) => MediaRecorder.isTypeSupported(m));
  let recorder: MediaRecorder;
  try {
    try {
      recorder = requested ? new MediaRecorder(stream, { mimeType: requested }) : new MediaRecorder(stream);
    } catch {
      recorder = new MediaRecorder(stream);
    }
  } catch (err) {
    stream.getTracks().forEach((t) => t.stop());
    throw err;
  }
  const chunks: Blob[] = [];

  function stop(): void {
    if (recorder.state !== 'inactive') {
      try { recorder.stop(); } catch { /* already stopped */ }
    }
  }

  let tick: ReturnType<typeof setInterval> | undefined;
  let cutoff: ReturnType<typeof setTimeout> | undefined;
  const done = new Promise<File | null>((resolve) => {
    recorder.addEventListener('dataavailable', (e) => { if (e.data && e.data.size > 0) chunks.push(e.data); });
    recorder.addEventListener('stop', () => {
      clearInterval(tick);
      clearTimeout(cutoff);
      stream.getTracks().forEach((t) => t.stop());
      if (!chunks.length) return resolve(null);
      const type = recordingType(recorder.mimeType, requested);
      resolve(new File(chunks, recordingFileName(type, new Date()), { type }));
    });
  });

  try {
    recorder.start(1000);
  } catch (err) {
    stream.getTracks().forEach((t) => t.stop());
    throw err;
  }
  const startedAt = Date.now();
  tick = setInterval(() => opts.onTick?.((Date.now() - startedAt) / 1000), 200);
  cutoff = setTimeout(() => stop(), maxSecs * 1000);
  opts.onTick?.(0);
  return { stop, done };
}
