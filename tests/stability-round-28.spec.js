import { test, expect } from '@playwright/test';
import { seedDefaultJournalWeek, expectJournalReady } from './helpers/datasets.js';

// Round 28 SHELL (scan C): dev-server identity, year-agnostic seed,
// bounded worker queues. Packaging/CSP/modulepreload pins are
// unit-tested (round28.test.js) and gated by verify-dist on build;
// the built bundle itself is smoked by dist-smoke/electron-packaging.

test.use({ viewport: { width: 1700, height: 950 } });

test('dev origin is the pinned loopback server; seed survives reload', async ({ page }) => {
  await seedDefaultJournalWeek(page);
  // C3: strictPort + host pin — the suite talks to 127.0.0.1:5173,
  // never a silently-relocated or stale server on another origin.
  expect(new URL(page.url()).origin).toBe('http://127.0.0.1:5173');
  await page.reload();
  await expectJournalReady(page);
  expect(new URL(page.url()).origin).toBe('http://127.0.0.1:5173');
});

test('worker channels report their queue bounds (C7)', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByTestId('add-week-btn')).toBeVisible({ timeout: 30000 });
  const stats = await page.evaluate(async () => {
    const s = await import('/src/data/storage.js');
    return s.getWorkerStats();
  });
  expect(stats.image).toMatchObject({ maxConcurrent: 2, maxQueue: 64 });
  expect(stats.backup).toMatchObject({ maxConcurrent: 1, maxQueue: 4 });
});
