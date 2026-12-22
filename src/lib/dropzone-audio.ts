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
  const timer = document.getElementById('dz-audio-timer');
  if (!btn) return;
  if (current) {
    current.stop();
    return;
  }
  if (starting) return;
  const label = btn.querySelector<HTMLElement>('[data-dz-audio-label]');
  const idle = label?.textContent ?? '';
  // The timer is aria-hidden; the button's "Stop" label carries the state.
  // Only the refusal goes to the live region.
  const show = (el: HTMLElement | null, text: string): void => {
    if (!el) return;
    el.textContent = text;
    el.classList.toggle('hidden', !text);
  };

  starting = true;
  let rec: Recording;
  try {
    show(status, '');
    rec = await startAudioRecording({ onTick: (s) => show(timer, `${s.toFixed(1)} s / ${AUDIO_MAX_SECS} s`) });
  } catch (err) {
    // A refusal is the person's answer; anything else (no microphone, one
    // in use, a recorder that won't start) still lets them pick a file.
    // The picker is offered as a button: opened after an await, some
    // browsers block it.
    if (isRefusal(err)) {
      show(status, btn.dataset.denied ?? '');
    } else if (status) {
      show(status, btn.dataset.noMic ?? '');
      const pick = document.createElement('button');
      pick.type = 'button';
      pick.className = 'ml-2 underline min-h-[44px]';
      pick.textContent = btn.dataset.pickFile ?? '';
      pick.addEventListener('click', fallback);
      status.append(' ', pick);
    } else {
      fallback();
    }
    return;
  } finally {
    starting = false;
  }
  current = rec;
  btn.setAttribute('aria-pressed', 'true');
  if (label) label.textContent = btn.dataset.stop ?? idle;
  // Another file arriving (a drop, a paste, the gallery) takes over: the
  // Stop button is hidden then, so end the recording and discard it rather
  // than let it replace that file 30 s later.
  let superseded = false;
  const onOtherFiles = () => { superseded = true; rec.stop(); };
  document.addEventListener('rastrum:files-dropped', onOtherFiles, { once: true });

  const file = await rec.done;
  document.removeEventListener('rastrum:files-dropped', onOtherFiles);
  current = null;
  btn.setAttribute('aria-pressed', 'false');
  if (label) label.textContent = idle;
  show(timer, '');
  if (file && !superseded) document.dispatchEvent(new CustomEvent('rastrum:files-dropped', { detail: { files: [file] } }));
}
