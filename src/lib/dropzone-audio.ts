/**
 * DropZone's "Record audio" button (#dz-audio-btn): the first tap starts
 * recording, the next one (or the 30 s cap) stops it and sends the file as
 * `rastrum:files-dropped`, the path a dropped file takes. Loaded on the
 * first tap.
 */
import { AUDIO_MAX_SECS, startAudioRecording, type Recording } from './audio-recorder';

let current: Recording | null = null;
let starting = false;

/** Refused by the person or the page's permissions, as opposed to no microphone or a broken recorder. */
export function isRefusal(err: unknown): boolean {
  const name = (err as { name?: unknown } | null)?.name;
  return name === 'NotAllowedError' || name === 'SecurityError';
}

export async function toggleAudioRecording(fallback: () => void): Promise<void> {
  const btn = document.getElementById('dz-audio-btn');
  const status = document.getElementById('dz-audio-status');
  if (!btn) return;
  if (current) {
    current.stop();
    return;
  }
  if (starting) return;
  const label = btn.querySelector<HTMLElement>('[data-dz-audio-label]');
  const idle = label?.textContent ?? '';
  const show = (text: string): void => {
    if (!status) return;
    status.textContent = text;
    status.classList.toggle('hidden', !text);
  };

  starting = true;
  let rec: Recording;
  try {
    rec = await startAudioRecording({ onTick: (s) => show(`${s.toFixed(1)} s / ${AUDIO_MAX_SECS} s`) });
  } catch (err) {
    // A refusal is the person's answer; anything else (no microphone, one
    // in use, a recorder that won't start) still lets them pick a file.
    if (isRefusal(err)) show(btn.dataset.denied ?? '');
    else fallback();
    return;
  } finally {
    starting = false;
  }
  current = rec;
  btn.setAttribute('aria-pressed', 'true');
  if (label) label.textContent = btn.dataset.stop ?? idle;

  const file = await rec.done;
  current = null;
  btn.setAttribute('aria-pressed', 'false');
  if (label) label.textContent = idle;
  show('');
  if (file) document.dispatchEvent(new CustomEvent('rastrum:files-dropped', { detail: { files: [file] } }));
}
