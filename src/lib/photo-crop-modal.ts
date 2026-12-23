/**
 * The photo crop / rotate modal's behaviour (PhotoCropModal.astro). The modal
 * is on every page but opened on few, so this loads on its first open.
 */
import { cropAndRotate, normalizeCropRect, rotatedDims, buildFilterString } from './photo-crop';
import type { Rotation } from './photo-crop';

/** Wires the modal once; returns the function that opens it for a file. */
export function setupCropModal(root: HTMLElement): (file: File) => void {
  const canvas = document.getElementById('rastrum-crop-canvas') as HTMLCanvasElement | null;
  const stage  = document.getElementById('rastrum-crop-stage') as HTMLElement | null;
  const useBtn    = document.getElementById('rastrum-crop-use')          as HTMLButtonElement | null;
  const skipBtn   = document.getElementById('rastrum-crop-skip')         as HTMLButtonElement | null;
  const cancelBtn = document.getElementById('rastrum-crop-cancel')       as HTMLButtonElement | null;
  const rotLBtn   = document.getElementById('rastrum-crop-rotate-left')  as HTMLButtonElement | null;
  const rotRBtn   = document.getElementById('rastrum-crop-rotate-right') as HTMLButtonElement | null;
  const resetBtn  = document.getElementById('rastrum-crop-reset')        as HTMLButtonElement | null;
  const brightInput = document.getElementById('rastrum-crop-brightness')     as HTMLInputElement | null;
  const brightVal   = document.getElementById('rastrum-crop-brightness-val') as HTMLElement | null;
  const contrInput  = document.getElementById('rastrum-crop-contrast')       as HTMLInputElement | null;
  const contrVal    = document.getElementById('rastrum-crop-contrast-val')   as HTMLElement | null;
  const exposInput  = document.getElementById('rastrum-crop-exposure')       as HTMLInputElement | null;
  const exposVal    = document.getElementById('rastrum-crop-exposure-val')   as HTMLElement | null;

  type State = {
    file: File;
    bitmap: ImageBitmap;
    rotation: Rotation;
    // Crop rect in *rotated source-image* pixel space.
    crop: { x: number; y: number; w: number; h: number };
    // The most recent display→source scale. Recomputed on each redraw.
    scale: number;
    brightness: number;
    contrast: number;
    exposure: number;
  };
  let state: State | null = null;
  let prevFocus: Element | null = null;

  const HANDLE_RADIUS = 14;

  function openModal(file: File) {
    prevFocus = document.activeElement;
    void prepare(file).catch((err) => {
      console.warn('[rastrum] crop modal prepare failed', err);
      emit('skip');
      close();
    });
  }

  async function prepare(file: File) {
    let bitmap: ImageBitmap;
    try {
      bitmap = await createImageBitmap(file);
    } catch {
      emit('skip');
      return;
    }
    state = {
      file,
      bitmap,
      rotation: 0,
      crop: { x: 0, y: 0, w: bitmap.width, h: bitmap.height },
      scale: 1,
      brightness: 0,
      contrast: 0,
      exposure: 0,
    };
    if (brightInput) brightInput.value = '0';
    if (brightVal) brightVal.textContent = '0';
    if (contrInput) contrInput.value = '0';
    if (contrVal) contrVal.textContent = '0';
    if (exposInput) exposInput.value = '0';
    if (exposVal) exposVal.textContent = '0';
    root?.classList.remove('hidden');
    requestAnimationFrame(() => {
      useBtn?.focus();
      redraw();
    });
  }

  function close() {
    if (state) {
      state.bitmap.close?.();
      state = null;
    }
    root?.classList.add('hidden');
    if (prevFocus instanceof HTMLElement) prevFocus.focus();
  }

  function emit(kind: 'use' | 'skip' | 'cancel', file?: File) {
    const detail: Record<string, unknown> = { kind };
    if (file) detail.file = file;
    window.dispatchEvent(new CustomEvent('rastrum:cropmodal-result', { detail }));
  }

  function redraw() {
    if (!state || !canvas || !stage) return;
    const rd = rotatedDims(state.bitmap.width, state.bitmap.height, state.rotation);
    const stageW = stage.clientWidth;
    const stageH = stage.clientHeight;
    const scale = Math.min(stageW / rd.w, stageH / rd.h);
    state.scale = scale;
    const dispW = Math.max(1, Math.round(rd.w * scale));
    const dispH = Math.max(1, Math.round(rd.h * scale));
    // Match canvas pixel buffer to its on-screen size to stay sharp.
    canvas.width = dispW;
    canvas.height = dispH;
    canvas.style.width = dispW + 'px';
    canvas.style.height = dispH + 'px';
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, dispW, dispH);
    // Draw rotated source.
    ctx.save();
    const filter = buildFilterString(state.brightness, state.contrast, state.exposure);
    if (filter !== 'none') ctx.filter = filter;
    switch (state.rotation) {
      case 90:
        ctx.translate(dispW, 0);
        ctx.rotate(Math.PI / 2);
        ctx.drawImage(state.bitmap, 0, 0, state.bitmap.width * scale, state.bitmap.height * scale);
        break;
      case 180:
        ctx.translate(dispW, dispH);
        ctx.rotate(Math.PI);
        ctx.drawImage(state.bitmap, 0, 0, state.bitmap.width * scale, state.bitmap.height * scale);
        break;
      case 270:
        ctx.translate(0, dispH);
        ctx.rotate(-Math.PI / 2);
        ctx.drawImage(state.bitmap, 0, 0, state.bitmap.width * scale, state.bitmap.height * scale);
        break;
      default:
        ctx.drawImage(state.bitmap, 0, 0, dispW, dispH);
    }
    ctx.restore();

    // Dim outside the crop rect.
    const cx = state.crop.x * scale;
    const cy = state.crop.y * scale;
    const cw = state.crop.w * scale;
    const ch = state.crop.h * scale;
    ctx.fillStyle = 'rgba(9, 9, 11, 0.55)';
    ctx.fillRect(0, 0, dispW, cy);
    ctx.fillRect(0, cy + ch, dispW, dispH - (cy + ch));
    ctx.fillRect(0, cy, cx, ch);
    ctx.fillRect(cx + cw, cy, dispW - (cx + cw), ch);

    // Crop border.
    ctx.strokeStyle = 'rgba(16, 185, 129, 0.95)';
    ctx.lineWidth = 2;
    ctx.strokeRect(cx, cy, cw, ch);

    // Corner handles.
    ctx.fillStyle = 'rgba(16, 185, 129, 1)';
    const r = 6;
    for (const [hx, hy] of [
      [cx, cy], [cx + cw, cy], [cx, cy + ch], [cx + cw, cy + ch],
    ]) {
      ctx.beginPath();
      ctx.arc(hx, hy, r, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  function reset() {
    if (!state) return;
    state.rotation = 0;
    state.crop = { x: 0, y: 0, w: state.bitmap.width, h: state.bitmap.height };
    state.brightness = 0;
    state.contrast = 0;
    state.exposure = 0;
    if (brightInput) brightInput.value = '0';
    if (brightVal) brightVal.textContent = '0';
    if (contrInput) contrInput.value = '0';
    if (contrVal) contrVal.textContent = '0';
    if (exposInput) exposInput.value = '0';
    if (exposVal) exposVal.textContent = '0';
    redraw();
  }

  function rotate(direction: 'left' | 'right') {
    if (!state) return;
    const delta = direction === 'left' ? 270 : 90;
    state.rotation = ((state.rotation + delta) % 360) as Rotation;
    const rd = rotatedDims(state.bitmap.width, state.bitmap.height, state.rotation);
    // After rotation the previous crop coords are no longer valid; reset
    // the crop to the full rotated frame. Users can re-crop after rotating.
    state.crop = { x: 0, y: 0, w: rd.w, h: rd.h };
    redraw();
  }

  type DragMode = 'move' | 'tl' | 'tr' | 'bl' | 'br' | null;
  let drag: { mode: DragMode; startX: number; startY: number; orig: { x: number; y: number; w: number; h: number } } | null = null;

  function pointerToImage(ev: PointerEvent): { x: number; y: number } {
    if (!canvas || !state) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    return {
      x: (ev.clientX - rect.left) / state.scale,
      y: (ev.clientY - rect.top) / state.scale,
    };
  }

  function hitTest(ev: PointerEvent): DragMode {
    if (!state || !canvas) return null;
    const rect = canvas.getBoundingClientRect();
    const px = ev.clientX - rect.left;
    const py = ev.clientY - rect.top;
    const cx = state.crop.x * state.scale;
    const cy = state.crop.y * state.scale;
    const cw = state.crop.w * state.scale;
    const ch = state.crop.h * state.scale;
    const corners: Array<[number, number, DragMode]> = [
      [cx, cy, 'tl'], [cx + cw, cy, 'tr'], [cx, cy + ch, 'bl'], [cx + cw, cy + ch, 'br'],
    ];
    for (const [hx, hy, mode] of corners) {
      if (Math.hypot(px - hx, py - hy) <= HANDLE_RADIUS) return mode;
    }
    if (px >= cx && px <= cx + cw && py >= cy && py <= cy + ch) return 'move';
    return null;
  }

  canvas?.addEventListener('pointerdown', (ev) => {
    if (!state) return;
    const mode = hitTest(ev);
    if (!mode) return;
    canvas.setPointerCapture(ev.pointerId);
    const p = pointerToImage(ev);
    drag = { mode, startX: p.x, startY: p.y, orig: { ...state.crop } };
  });

  canvas?.addEventListener('pointermove', (ev) => {
    if (!drag || !state) return;
    const p = pointerToImage(ev);
    const dx = p.x - drag.startX;
    const dy = p.y - drag.startY;
    const rd = rotatedDims(state.bitmap.width, state.bitmap.height, state.rotation);
    const o = drag.orig;
    let next = { ...o };
    switch (drag.mode) {
      case 'move':
        next.x = o.x + dx;
        next.y = o.y + dy;
        break;
      case 'tl':
        next.x = o.x + dx;
        next.y = o.y + dy;
        next.w = o.w - dx;
        next.h = o.h - dy;
        break;
      case 'tr':
        next.y = o.y + dy;
        next.w = o.w + dx;
        next.h = o.h - dy;
        break;
      case 'bl':
        next.x = o.x + dx;
        next.w = o.w - dx;
        next.h = o.h + dy;
        break;
      case 'br':
        next.w = o.w + dx;
        next.h = o.h + dy;
        break;
    }
    const r = normalizeCropRect({ x: next.x, y: next.y, width: next.w, height: next.h }, rd.w, rd.h);
    state.crop = { x: r.x, y: r.y, w: r.width, h: r.height };
    redraw();
  });

  function endDrag(ev: PointerEvent) {
    if (drag) {
      try { canvas?.releasePointerCapture(ev.pointerId); } catch { /* ignore */ }
    }
    drag = null;
  }
  canvas?.addEventListener('pointerup', endDrag);
  canvas?.addEventListener('pointercancel', endDrag);

  rotLBtn?.addEventListener('click', () => rotate('left'));
  rotRBtn?.addEventListener('click', () => rotate('right'));
  resetBtn?.addEventListener('click', reset);

  cancelBtn?.addEventListener('click', () => {
    emit('cancel');
    close();
  });
  skipBtn?.addEventListener('click', () => {
    const f = state?.file;
    emit('skip');
    close();
    if (f) {
      // re-emit with the file so listeners that want the original
      // file (without crop) can pick it up uniformly.
      window.dispatchEvent(new CustomEvent('rastrum:cropmodal-result', { detail: { kind: 'skip', file: f } }));
    }
  });
  useBtn?.addEventListener('click', async () => {
    if (!state) {
      emit('cancel');
      close();
      return;
    }
    const { file, rotation, crop, brightness, contrast, exposure } = state;
    try {
      const out = await cropAndRotate(file, {
        rect: { x: crop.x, y: crop.y, width: crop.w, height: crop.h },
        rotation,
        brightness,
        contrast,
        exposure,
      });
      emit('use', out);
    } catch (err) {
      console.warn('[rastrum] crop failed, falling back to original', err);
      emit('skip', file);
    }
    close();
  });

  brightInput?.addEventListener('input', () => {
    if (!state || !brightInput) return;
    const v = Number(brightInput.value);
    state.brightness = Number.isFinite(v) ? v : 0;
    if (brightVal) brightVal.textContent = String(state.brightness);
    redraw();
  });
  contrInput?.addEventListener('input', () => {
    if (!state || !contrInput) return;
    const v = Number(contrInput.value);
    state.contrast = Number.isFinite(v) ? v : 0;
    if (contrVal) contrVal.textContent = String(state.contrast);
    redraw();
  });
  exposInput?.addEventListener('input', () => {
    if (!state || !exposInput) return;
    const v = Number(exposInput.value);
    state.exposure = Number.isFinite(v) ? v : 0;
    if (exposVal) exposVal.textContent = String(state.exposure);
    redraw();
  });

  function focusableEls(): HTMLElement[] {
    if (!root) return [];
    const sel = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
    return Array.from(root.querySelectorAll<HTMLElement>(sel))
      .filter((el) => el.offsetParent !== null);
  }

  document.addEventListener('keydown', (ev) => {
    if (root?.classList.contains('hidden')) return;
    if (ev.key === 'Escape') {
      ev.preventDefault();
      emit('cancel');
      close();
      return;
    }
    // Focus trap — keep Tab navigation inside the modal so screen-reader
    // / keyboard users don't fall through to content behind the dialog.
    if (ev.key === 'Tab') {
      const els = focusableEls();
      if (els.length === 0) return;
      const first = els[0];
      const last = els[els.length - 1];
      const active = document.activeElement as HTMLElement | null;
      if (ev.shiftKey && active === first) {
        ev.preventDefault();
        last.focus();
      } else if (!ev.shiftKey && active === last) {
        ev.preventDefault();
        first.focus();
      }
    }
  });

  window.addEventListener('resize', () => { if (state) redraw(); });

  return (file: File) => { void openModal(file); };
}
