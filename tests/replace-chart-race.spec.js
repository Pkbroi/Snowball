import { test, expect } from '@playwright/test';

// Scan fix #4 (MEDIUM): replacing a chart while its tiers were still
// loading left a broken image — persistChart never bumped the imgGenRef
// epoch (deleteChart does), so the OLD tier's preload, already fetching,
// resolved after the replacement and set state to the now-revoked URL.
// The chart stayed broken until the day was re-entered. persistChart
// now bumps the epoch first, like deleteChart.

const firstCell = '[data-testid^="day-cell-"]';

// A noise PNG: every pixel random, so the file is large and SLOW to
// decode. A gradient chart PNG decodes in ~50ms no matter its
// dimensions — the full image always won the race against the drop.
// Noise makes the full decode take ~1s while the 1600px medium still
// lands in ~100ms, so the full load is still in flight when the
// container appears on the medium.
async function dispatchNoiseDrop(page, selector, w, h) {
  await page.evaluate(async ({ selector, w, h }) => {
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d');
    const img = ctx.createImageData(w, h);
    const d = img.data;
    for (let i = 0; i < d.length; i += 4) {
      d[i] = (Math.random() * 255) | 0;
      d[i + 1] = (Math.random() * 255) | 0;
      d[i + 2] = (Math.random() * 255) | 0;
      d[i + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
    const blob = await new Promise((r) => canvas.toBlob(r, 'image/png'));
    const f = new File([blob], 'chart.png', { type: 'image/png' });
    const dt = new DataTransfer();
    dt.items.add(f);
    const el = document.querySelector(selector);
    for (const type of ['dragenter', 'dragover', 'drop']) {
      el.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true }));
    }
  }, { selector, w, h });
}

// A small, fast grid chart (800×450) as the replacement.
async function dispatchGridDrop(page, selector) {
  await page.evaluate(async ({ selector }) => {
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
    const f = new File([blob], 'chart.png', { type: 'image/png' });
    const dt = new DataTransfer();
    dt.items.add(f);
    const el = document.querySelector(selector);
    for (const type of ['dragenter', 'dragover', 'drop']) {
      el.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true }));
    }
  }, { selector });
}

test.describe('Replace-chart race (scan fix #4)', () => {
  test('replacing a chart while its full image is still loading shows the replacement, not a broken image', { timeout: 180000 }, async ({ page, context }) => {
    await page.goto('/');
    await page.getByTestId('add-week-btn').click();
    const testid = await page.locator(firstCell).first().getAttribute('data-testid');
    const weekId = testid.replace('day-cell-', '').replace('-Monday', '');
    await dispatchNoiseDrop(page, firstCell, 3840, 2160);
    await expect(page.locator(firstCell).first().locator('img')).toHaveCount(1, { timeout: 120000 });

    // Fresh tab, deep link: the tiers load from scratch at mount.
    const detail = await context.newPage();
    await detail.goto(`/#/trade/${weekId}`);
    // Tight in-page wait: the container appears the moment the medium
    // lands, and the replacement must land before the full image
    // finishes decoding (~1s for 4K noise).
    await detail.waitForFunction(() => document.querySelector('[data-testid="chart-image-container"]'), null, { timeout: 60000 });
    await dispatchGridDrop(detail, '[data-testid="chart-image-container"]');

    // Past the window in which the stale preload would land.
    await detail.waitForTimeout(3000);
    // The chart is the replacement: a loaded image (not broken) whose
    // stored metadata is the replacement's 800×450, not the 4K original.
    const imgState = await detail.evaluate(() => {
      const img = document.querySelector('[data-testid="chart-image-container"] img');
      return img ? { src: img.currentSrc, naturalWidth: img.naturalWidth, complete: img.complete } : null;
    });
    expect(imgState).not.toBeNull();
    expect(imgState.complete).toBe(true);
    expect(imgState.naturalWidth).toBeGreaterThan(0);
    const meta = await detail.evaluate(async ({ weekId }) => {
      const s = await import('/src/data/storage.js');
      return s.getImageMeta(weekId, 'Monday');
    }, { weekId });
    expect(meta?.width).toBe(800);
    expect(meta?.height).toBe(450);
  });
});
