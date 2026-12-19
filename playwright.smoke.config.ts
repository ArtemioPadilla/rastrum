import { defineConfig } from '@playwright/test';
import base from './playwright.config';

// tests/smoke/ lives outside the main config's testDir (tests/e2e), so
// `playwright test tests/smoke/` with that config found 0 tests and the
// nightly production smoke failed every night without testing anything.
export default defineConfig({ ...base, testDir: 'tests/smoke' });
