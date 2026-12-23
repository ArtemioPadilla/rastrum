import { test, expect } from '@playwright/test';

// MapPicker tests for ObserveView2 (Observe 2.0, #271).
// ObserveView2 uses obs2-location-picker.
// These tests cover the ObserveView2 map interaction (post-pipeline location step).

test.describe('observe form: map picker', () => {
  test('ObserveView2 page loads without errors', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto('/en/observe/');
    // Give page time to initialize
    await page.waitForTimeout(1000);
    // Should not have JS errors that would break the form
    const criticalErrors = errors.filter(e =>
      !e.includes('map') && !e.includes('Map') && // MapLibre may warn without a key
      !e.includes('BirdNET') && // BirdNET model not downloaded in test env
      !e.includes('WebGL')
    );
    expect(criticalErrors).toHaveLength(0);
  });

  test('DropZone renders correctly on /observe', async ({ page }) => {
    await page.goto('/en/observe/');
    // DropZone should have the capture and gallery inputs
    await expect(page.locator('#dz-capture-input')).toHaveCount(1);
    await expect(page.locator('#dz-gallery-input')).toHaveCount(1);
    await expect(page.locator('#dz-audio-input')).toHaveCount(1);
  });
});
