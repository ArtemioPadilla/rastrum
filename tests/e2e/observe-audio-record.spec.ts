/**
 * Observe records a sound in the page: the drop zone's "Record audio" button
 * starts the microphone, a second tap stops it, and the recording goes down
 * the same path as a dropped audio file. The microphone is an oscillator,
 * so nothing real is captured. Hermetic: no identifier runs (no BirdNET
 * model is cached), as in load-error-observe.spec.ts.
 */
import { test, expect, type Page } from '@playwright/test';
import { dismissConsent } from './fixtures/journey-helpers';

/** A fake microphone, and a log of every file Observe receives. */
async function fakeMic(page: Page, mode: 'ok' | 'slow' | 'denied' | 'nomic' | 'none'): Promise<void> {
  await page.addInitScript((m) => {
    const w = window as unknown as { __dropped: { name: string; type: string; size: number }[]; __mics: number };
    w.__dropped = [];
    w.__mics = 0;
    document.addEventListener('rastrum:files-dropped', (e) => {
      for (const f of (e as CustomEvent<{ files: File[] }>).detail.files) w.__dropped.push({ name: f.name, type: f.type, size: f.size });
    });
    if (m === 'none') {
      delete (window as unknown as { MediaRecorder?: unknown }).MediaRecorder;
      return;
    }
    navigator.mediaDevices.getUserMedia = async () => {
      if (m === 'denied') throw new DOMException('Permission denied', 'NotAllowedError');
      if (m === 'nomic') throw new DOMException('Requested device not found', 'NotFoundError');
      w.__mics++;
      if (m === 'slow') await new Promise((r) => setTimeout(r, 800));
      const ctx = new AudioContext();
      const osc = ctx.createOscillator();
      const dest = ctx.createMediaStreamDestination();
      osc.connect(dest);
      osc.start();
      return dest.stream;
    };
  }, mode);
}

const dropped = (page: Page) => page.evaluate(() => (window as unknown as { __dropped: { name: string; type: string; size: number }[] }).__dropped);

for (const { path, stop, record } of [
  { path: '/en/observe/', stop: 'Stop', record: 'Record audio' },
  { path: '/es/observar/', stop: 'Detener', record: 'Grabar audio' },
]) {
  test(`${path}: a recording made in the page is saved like a dropped sound`, async ({ page }) => {
    await dismissConsent(page);
    await fakeMic(page, 'ok');
    await page.goto(path, { waitUntil: 'domcontentloaded' });
    const btn = page.locator('#dz-audio-btn');

    await btn.click();
    await expect(btn).toHaveAttribute('aria-pressed', 'true');
    await expect(btn).toContainText(stop);
    // The running time is shown but kept out of every live region, so a
    // screen reader does not read numbers through the recording.
    const timer = page.locator('#dz-audio-timer');
    await expect(timer).toContainText('/ 30 s');
    await expect(timer).toHaveAttribute('aria-hidden', 'true');
    expect(await timer.evaluate((el) => !!el.closest('[role="status"],[role="alert"],[aria-live]'))).toBe(false);
    await expect(page.locator('#dz-audio-status')).toBeHidden();
    await page.waitForTimeout(1_500);
    await btn.click();

    await expect.poll(() => dropped(page)).toHaveLength(1);
    const [file] = await dropped(page);
    expect(file.type).toMatch(/^audio\//);
    expect(file.size).toBeGreaterThan(0);
    expect(file.name).toMatch(/^recording-.*\.(webm|ogg|m4a)$/);
    await expect(btn).toHaveAttribute('aria-pressed', 'false');
    await expect(btn).toContainText(record);
    await expect(timer).toBeHidden();

    await page.locator('#obs2-audio-skip-continue').click({ timeout: 15_000 });
    await page.locator('#obs2-save-btn').click();
    await expect(page.locator('#obs2-success')).toBeVisible();
  });
}

test('a refused microphone says so and receives nothing', async ({ page }) => {
  await dismissConsent(page);
  await fakeMic(page, 'denied');
  await page.goto('/en/observe/', { waitUntil: 'domcontentloaded' });
  await page.locator('#dz-audio-btn').click();
  await expect(page.locator('#dz-audio-status')).toHaveText('Microphone access denied. Allow it in your browser settings to record.');
  await expect(page.locator('#dz-audio-btn')).toHaveAttribute('aria-pressed', 'false');
  expect(await dropped(page)).toEqual([]);
});

test('a second tap while the microphone is starting does not start a second recording', async ({ page }) => {
  await dismissConsent(page);
  await fakeMic(page, 'slow');
  await page.goto('/en/observe/', { waitUntil: 'domcontentloaded' });
  const btn = page.locator('#dz-audio-btn');
  await btn.click();
  await btn.click();
  await expect(btn).toHaveAttribute('aria-pressed', 'true');
  await page.waitForTimeout(1_500);
  await btn.click();
  await expect.poll(() => dropped(page)).toHaveLength(1);
  expect(await page.evaluate(() => (window as unknown as { __mics: number }).__mics)).toBe(1);
});

test('with no microphone it says so and offers the audio file picker as a button', async ({ page }) => {
  await dismissConsent(page);
  await fakeMic(page, 'nomic');
  await page.goto('/en/observe/', { waitUntil: 'domcontentloaded' });
  await page.locator('#dz-audio-btn').click();
  const status = page.locator('#dz-audio-status');
  await expect(status).toContainText('The microphone could not be used here.');
  await expect(status).not.toContainText('denied');
  const chooser = page.waitForEvent('filechooser');
  await status.getByRole('button', { name: 'Choose an audio file' }).click();
  expect((await chooser).element()).toBeTruthy();
});

test('a file that arrives during a recording ends it, and the recording is dropped', async ({ page }) => {
  await dismissConsent(page);
  await fakeMic(page, 'ok');
  await page.goto('/en/observe/', { waitUntil: 'domcontentloaded' });
  const btn = page.locator('#dz-audio-btn');
  await btn.click();
  await expect(btn).toHaveAttribute('aria-pressed', 'true');
  await page.waitForTimeout(1_200);
  await page.evaluate(() => {
    const f = new File([new Uint8Array(1024)], 'call.webm', { type: 'audio/webm' });
    document.dispatchEvent(new CustomEvent('rastrum:files-dropped', { detail: { files: [f] } }));
  });
  await expect(btn).toHaveAttribute('aria-pressed', 'false');
  await page.waitForTimeout(1_500);
  expect((await dropped(page)).map((f) => f.name)).toEqual(['call.webm']);
});

test('without MediaRecorder the button opens the audio file picker', async ({ page }) => {
  await dismissConsent(page);
  await fakeMic(page, 'none');
  await page.goto('/en/observe/', { waitUntil: 'domcontentloaded' });
  const chooser = page.waitForEvent('filechooser');
  await page.locator('#dz-audio-btn').click();
  expect((await chooser).element()).toBeTruthy();
});
