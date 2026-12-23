/**
 * The photo crop modal on Observe: its code loads on the first open (it is
 * mounted on every page but used on few), then rotating and "Use" replace the
 * photo in the form. If its code cannot load, the photo stays as it was and
 * nothing hangs. Runs on desktop and on the phone project.
 */
import { test, expect, type Page } from '@playwright/test';
import { dismissConsent, collectPageErrors } from './fixtures/journey-helpers';

async function jpeg(page: Page): Promise<Buffer> {
  const b64 = await page.evaluate(() => {
    const c = document.createElement('canvas');
    c.width = 320; c.height = 200;
    const g = c.getContext('2d')!;
    g.fillStyle = '#2a7'; g.fillRect(0, 0, 320, 200);
    return c.toDataURL('image/jpeg').split(',')[1];
  });
  return Buffer.from(b64, 'base64');
}

async function addPhoto(page: Page) {
  await page.goto('/en/observe/');
  await page.setInputFiles('#dz-gallery-input', { name: 'leaf.jpg', mimeType: 'image/jpeg', buffer: await jpeg(page) });
  await expect(page.locator('#dz-previews img[alt="leaf.jpg"]')).toBeVisible();
}

test.beforeEach(async ({ page }) => { await dismissConsent(page); });

test('the crop modal opens on first use, and Use puts the rotated photo in the form', async ({ page }) => {
  const errors = collectPageErrors(page);
  await addPhoto(page);
  const before = await page.locator('#dz-previews img[alt="leaf.jpg"]').getAttribute('src');
  const edited = page.evaluate(() => new Promise<{ w: number; h: number }>((resolve) => {
    document.addEventListener('rastrum:photo-edited', async (e) => {
      const f = (e as CustomEvent<{ edited: File }>).detail.edited;
      const bmp = await createImageBitmap(f);
      resolve({ w: bmp.width, h: bmp.height });
    }, { once: true });
  }));

  await page.getByRole('button', { name: 'Edit photo' }).first().click();
  const modal = page.locator('#rastrum-crop-modal');
  await expect(modal).toBeVisible();
  await page.locator('#rastrum-crop-rotate-right').click();
  // Reachable on a short window too: the panel scrolls instead of running off screen.
  await page.locator('#rastrum-crop-use').scrollIntoViewIfNeeded();
  await expect(page.locator('#rastrum-crop-use')).toBeInViewport();
  await page.locator('#rastrum-crop-use').click();
  await expect(modal).toBeHidden();

  expect(await edited).toEqual({ w: 200, h: 320 });
  await expect(page.locator('#dz-previews img[alt="leaf.jpg"]')).not.toHaveAttribute('src', before ?? '');
  expect(errors).toEqual([]);
});

test('Escape closes it and keeps the photo as it was', async ({ page }) => {
  await addPhoto(page);
  const before = await page.locator('#dz-previews img[alt="leaf.jpg"]').getAttribute('src');
  await page.getByRole('button', { name: 'Edit photo' }).first().click();
  await expect(page.locator('#rastrum-crop-modal')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('#rastrum-crop-modal')).toBeHidden();
  await expect(page.locator('#dz-previews img[alt="leaf.jpg"]')).toHaveAttribute('src', before ?? '');
});

test('if the modal\'s code cannot load, the photo stays and the page goes on', async ({ page }) => {
  await page.route(/\/_astro\/photo-crop-modal\.[\w-]+\.js$/, (route) => route.abort());
  await addPhoto(page);
  const before = await page.locator('#dz-previews img[alt="leaf.jpg"]').getAttribute('src');
  // The opener is answered ("keep the photo"), so nothing waits forever.
  const answered = page.evaluate(() => new Promise<string>((resolve) => {
    window.addEventListener('rastrum:cropmodal-result', (e) => resolve((e as CustomEvent<{ kind: string }>).detail.kind), { once: true });
  }));
  await page.getByRole('button', { name: 'Edit photo' }).first().click();
  expect(await answered).toBe('skip');
  await expect(page.locator('#rastrum-crop-modal')).toBeHidden();
  await expect(page.locator('#dz-previews img[alt="leaf.jpg"]')).toHaveAttribute('src', before ?? '');
});
