import { test, expect } from '@playwright/test';
import { makeChartPng } from './helpers/chart-png.js';

// Scroll glitch rounds A–D: a cell whose chart exists but whose
// thumbnail is not resident yet shows a neutral skeleton — never
// "No Trade" — and the grid never decodes the full-res original
// while waiting (legacy backfill used to install it as the grid
// source). Mounted grid imgs are eager with no opacity fade.
test.describe('Scroll glitch rounds A–D', () => {
  test('legacy charts show skeleton (not No Trade), then 480px thumbs only', async ({ page }) => {
    test.setTimeout(180000);
    const pngBytes = makeChartPng(2560, 1440);
    const dataUrl = 'data:image/png;base64,' + pngBytes.toString('base64');
    const p = 'sb_ds_nifty-50_2026__';
    const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];
    const entries = [
      ['sb_datasets', [{ id: 'nifty-50_2026', index: 'Nifty 50', year: 2026 }]],
      ['sb_current_dataset', 'nifty-50_2026'],
    ];
    const weeks = [];
    for (let w = 0; w < 6; w++) {
      const id = `week-scroll-${w}`;
      weeks.push({
        id, weekStart: '', weekEnd: '', remarks: '', isCustom: true,
        days: days.map((d) => ({
          day: d, img: null, outcome: null, notes: '', instrument: null, timeframe: null, session: null, rr: null,
        })),
      });
      // Charts Mon–Thu (legacy: original only, no thumb); Friday empty.
      for (const d of days.slice(0, 4)) entries.push([`${p}img_${id}_${d}`, dataUrl]);
    }
    entries.push([`${p}extra_weeks`, weeks]);
    const backup = JSON.stringify(entries);

    await page.goto('/');
    await page.evaluate(async (json) => {
      const s = await import('/src/data/storage.js');
      await s.importDatabase(json);
    }, backup);
    await page.reload();
    await expect(page.getByTestId('search-input')).toBeVisible();

    // Sample during backfill: chart cells must never read
    // "No Trade", and no grid img may be wider than the 480px
    // thumb tier (full-res fallback would read 2560).
    const violations = await page.evaluate(async () => {
      const bad = [];
      const t0 = Date.now();
      while (Date.now() - t0 < 20000) {
        for (const cell of document.querySelectorAll('[data-testid^="day-cell-week-scroll-"]')) {
          const isFriday = cell.dataset.testid.endsWith('-Friday');
          if (!isFriday && cell.textContent.includes('No Trade')) {
            bad.push(`No Trade on chart cell ${cell.dataset.testid}`);
          }
          const img = cell.querySelector('img');
          if (img && img.naturalWidth > 480) {
            bad.push(`full-res in grid ${cell.dataset.testid} ${img.naturalWidth}`);
          }
        }
        const imgs = document.querySelectorAll('[data-testid^="day-cell-week-scroll-"] img');
        if (imgs.length >= 20) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      return bad;
    });
    expect(violations).toEqual([]);

    // All chart cells arrive as eager, unfaded 480px thumbs;
    // Friday (truly empty) still says No Trade.
    const firstImg = page.locator('[data-testid^="day-cell-week-scroll-"] img').first();
    await expect(firstImg).toBeVisible();
    const imgProps = await firstImg.evaluate((img) => ({
      loading: img.loading,
      fetchPriority: img.fetchPriority,
      opacity: getComputedStyle(img).opacity,
      naturalWidth: img.naturalWidth,
    }));
    expect(imgProps.loading).toBe('eager');
    // Loading P5: first-screen (visible) rows decode high priority.
    expect(imgProps.fetchPriority).toBe('high');
    expect(imgProps.naturalWidth).toBe(480);
    expect(parseFloat(imgProps.opacity)).toBeGreaterThan(0.85);
    await expect(page.getByTestId('day-cell-week-scroll-0-Friday')).toContainText('No Trade');

    // Scrolling class appears during scroll (hover transitions off)
    // and the position persists (250ms throttle + flush).
    const container = page.getByTestId('main-scroll-container');
    await container.evaluate((el) => { el.scrollTop = 400; el.dispatchEvent(new Event('scroll')); });
    await expect(container).toHaveClass(/sb-scrolling/);
    await page.waitForTimeout(600);
    const saved = await page.evaluate(() => sessionStorage.getItem('sb_scroll_top'));
    expect(Number(saved)).toBeGreaterThan(0);
  });
});
