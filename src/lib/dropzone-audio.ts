/**
 * DropZone's "Record audio" button: the first tap starts recording, the
 * next one (or the 30 s cap) stops it and hands the file to the same path
 * a dropped file takes. Loaded on the first tap.
 */
import { AUDIO_MAX_SECS, startAudioRecording, type Recording } from './audio-recorder';

let current: Recording | null = null;

export async function toggleAudioRecording(
  btn: HTMLButtonElement,
  status: HTMLElement | null,
  deliver: (file: File) => void,
): Promise<void> {
  if (current) {
    current.stop();
    return;
  }
  const label = btn.querySelector<HTMLElement>('[data-dz-audio-label]');
  const idle = label?.textContent ?? '';
  const show = (text: string): void => {
    if (!status) return;
    status.textContent = text;
    status.classList.toggle('hidden', !text);
  };

  let rec: Recording;
  try {
    rec = await startAudioRecording({ onTick: (s) => show(`${s.toFixed(1)} s / ${AUDIO_MAX_SECS} s`) });
  } catch {
    show(btn.dataset.denied ?? '');
    return;
  }
  current = rec;
  btn.setAttribute('aria-pressed', 'true');
  if (label) label.textContent = btn.dataset.stop ?? idle;

  const file = await rec.done;
  current = null;
  btn.setAttribute('aria-pressed', 'false');
  if (label) label.textContent = idle;
  show('');
  if (file) deliver(file);
}
