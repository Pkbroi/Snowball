import { test, expect } from '@playwright/test';

// Scan fix #1 (HIGH): a chart deleted or replaced while its derivatives
// were still generating came back — setStoredImg's post-await writes
// (meta, thumb, medium, week-doc save) landed after the delete's dels
// and resurrected the chart at thumb/medium quality. A per-cell epoch,
// bumped by the delete path and by every new upload for the same cell,
// now drops every stale continuation. The UI epoch (imgGenRef, bug 7)
// guards React state only, not these storage writes.

const firstCell = '[data-testid^="day-cell-"]';

async function storageState(page, weekId, day) {
  return page.evaluate(async ({ weekId, day }) => {
    const s = await import('/src/data/storage.js');
    return {
      img: await s.getStoredImgAsync(weekId, day),
      thumb: s.getStoredThumb(weekId, day),
      meta: s.getImageMeta(weekId, day),
    };
  }, { weekId, day });
}

test.describe('Image-tier epoch (scan fix #1)', () => {
  test('a chart deleted while its derivatives are still generating stays deleted', { timeout: 180000 }, async ({ page }) => {
    await page.goto('/');
    await page.getByTestId('add-week-btn').click();
    const testid = await page.locator(firstCell).first().getAttribute('data-testid');
    const weekId = testid.replace('day-cell-', '').replace('-Monday', '');

    // Start a slow (4K noise) upload and do NOT await it.
    await page.evaluate(async ({ weekId }) => {
      const s = await import('/src/data/storage.js');
      const canvas = document.createElement('canvas');
      canvas.width = 3840; canvas.height = 2160;
      const ctx = canvas.getContext('2d');
      const img = ctx.createImageData(3840, 2160);
      const d = img.data;
      for (let i = 0; i < d.length; i += 4) {
        d[i] = (Math.random() * 255) | 0;
        d[i + 1] = (Math.random() * 255) | 0;
        d[i + 2] = (Math.random() * 255) | 0;
        d[i + 3] = 255;
      }
      ctx.putImageData(img, 0, 0);
      const blob = await new Promise((r) => canvas.toBlob(r, 'image/png'));
      const file = new File([blob], 'chart.png', { type: 'image/png' });
      window.__upA = s.setStoredImg(weekId, 'Monday', file);
    }, { weekId });

    // Delete immediately, the same way deleteChart does, while the
    // upload's derivatives are still in flight.
    await page.evaluate(async ({ weekId }) => {
      const s = await import('/src/data/storage.js');
      await s.setStoredImg(weekId, 'Monday', 'DELETED');
      await s.flushAllWeekDocs();
    }, { weekId });

    // Past the window in which the stale continuation would land.
    await page.waitForTimeout(4000);
    const st = await storageState(page, weekId, 'Monday');
    expect(st.img).toBeNull();
    expect(st.thumb).toBeNull();
    expect(st.meta).toBeNull();

    // And the delete persisted at the IndexedDB level — a reload must
    // not resurrect it either.
    await page.reload();
    await expect(page.locator(firstCell).first()).toBeVisible({ timeout: 15000 });
    const st2 = await storageState(page, weekId, 'Monday');
    expect(st2.img).toBeNull();
    expect(st2.thumb).toBeNull();
    expect(st2.meta).toBeNull();
  });

  test('a slow upload does not overwrite a fast replacement\'s tiers', { timeout: 180000 }, async ({ page }) => {
    await page.goto('/');
    await page.getByTestId('add-week-btn').click();
    const testid = await page.locator(firstCell).first().getAttribute('data-testid');
    const weekId = testid.replace('day-cell-', '').replace('-Monday', '');

    // Start a slow (4K noise) upload and do NOT await it.
    await page.evaluate(async ({ weekId }) => {
      const s = await import('/src/data/storage.js');
      const canvas = document.createElement('canvas');
      canvas.width = 3840; canvas.height = 2160;
      const ctx = canvas.getContext('2d');
      const img = ctx.createImageData(3840, 2160);
      const d = img.data;
      for (let i = 0; i < d.length; i += 4) {
        d[i] = (Math.random() * 255) | 0;
        d[i + 1] = (Math.random() * 255) | 0;
        d[i + 2] = (Math.random() * 255) | 0;
        d[i + 3] = 255;
      }
      ctx.putImageData(img, 0, 0);
      const blob = await new Promise((r) => canvas.toBlob(r, 'image/png'));
      const file = new File([blob], 'chart.png', { type: 'image/png' });
      window.__upA = s.setStoredImg(weekId, 'Monday', file);
    }, { weekId });

    // Replace it right away with a small, fast chart.
    await page.evaluate(async ({ weekId }) => {
      const s = await import('/src/data/storage.js');
      const canvas = document.createElement('canvas');
      canvas.width = 800; canvas.height = 450;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#0a0a0a';
      ctx.fillRect(0, 0, 800, 450);
      ctx.strokeStyle = '#4a8fff';
      for (let x = 0; x < 800; x += 40) {
        ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, 450); ctx.stroke();
      }
      const blob = await new Promise((r) => canvas.toBlob(r, 'image/png'));
      const file = new File([blob], 'chart.png', { type: 'image/png' });
      await s.setStoredImg(weekId, 'Monday', file);
      await s.flushAllWeekDocs();
    }, { weekId });

    // Past the window in which the slow upload's continuation would land.
    await page.waitForTimeout(4000);
    const st = await storageState(page, weekId, 'Monday');
    expect(st.img).not.toBeNull();
    expect(st.thumb).not.toBeNull();
    // The tiers belong to the replacement (800×450), not the 4K original.
    expect(st.meta?.width).toBe(800);
    expect(st.meta?.height).toBe(450);
  });
});
