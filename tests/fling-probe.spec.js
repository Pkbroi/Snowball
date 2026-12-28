import { test, expect, chromium } from '@playwright/test';
import { makeChartPng } from './helpers/chart-png.js';

/* ── Laptop fling probe (Package 2 item 9 / report C4) ──────────
 * Measures the one unmet smoothness target — warm-fling longtasks
 * and >50 ms frames — with attribution, on the machine that runs
 * it. It is a PROBE, not a gate: it asserts only that frames were
 * measured, and prints/attaches a JSON report. Skipped unless
 * SNOWBALL_FLING_PROBE=1, so the normal suite never runs it.
 *
 * HOW TO RUN (synthetic journal, dev server auto-started):
 *   SNOWBALL_FLING_PROBE=1 npx playwright test tests/fling-probe.spec.js
 * Options:
 *   SNOWBALL_PROBE_WEEKS=200        synthetic weeks (default 120)
 *   SNOWBALL_PROBE_SPEED=2600       fling speed px/s (default 2600)
 *   SNOWBALL_PROBE_SECONDS=4        seconds per direction (default 4)
 *   SNOWBALL_PROBE_ZOOM=50          click zoom-out to ~50% first
 *                                   (85 mounted glass cells — the
 *                                   report's worst case)
 * HOW TO RUN ON THE REAL JOURNAL (laptop): point it at a COPY of
 * the Electron/Chromium user-data dir so the probe sees the real
 * IndexedDB (never the live profile — Chromium locks it, and the
 * probe scrolls, which persists scroll position in that copy):
 *   SNOWBALL_FLING_PROBE=1 SNOWBALL_PROBE_EXISTING=1 \
 *   SNOWBALL_PROBE_USER_DATA_DIR=/path/to/profile-copy \
 *   SNOWBALL_PROBE_URL=http://localhost:5173 \
 *     npx playwright test tests/fling-probe.spec.js --headed
 * (start `npm run dev` first, or let the config's webServer do it;
 *  --headed shows the real raster path, headless numbers differ.)
 *
 * Report fields: frame p50/p95/max + >50 ms frame count, longtask
 * count/total/max with start offsets (attribution vs the fling
 * timeline), blank/skeleton cells sampled per frame (max/mean),
 * mounted day cells (max), pre-decode + memory-budget state,
 * deviceMemory/cores/viewport. Compare runs on the SAME machine
 * and journal; VM numbers do not transfer to the laptop.
 */

const PROBE = process.env.SNOWBALL_FLING_PROBE === '1';
const WEEKS = Number(process.env.SNOWBALL_PROBE_WEEKS || 120);
const SPEED = Number(process.env.SNOWBALL_PROBE_SPEED || 2600);
const SECONDS = Number(process.env.SNOWBALL_PROBE_SECONDS || 4);
const EXISTING = process.env.SNOWBALL_PROBE_EXISTING === '1';
const USER_DATA_DIR = process.env.SNOWBALL_PROBE_USER_DATA_DIR || '';
const PROBE_URL = process.env.SNOWBALL_PROBE_URL || 'http://localhost:5173';

test.describe('Fling probe (manual, env-gated)', () => {
  test.skip(!PROBE, 'set SNOWBALL_FLING_PROBE=1 to run the fling probe');

  test('warm fling: frames, longtasks, blank cells', async ({ page }, testInfo) => {
    test.setTimeout(300000);
    let ctx = null;
    let pg = page;
    if (USER_DATA_DIR) {
      ctx = await chromium.launchPersistentContext(USER_DATA_DIR, {
        headless: process.env.SNOWBALL_PROBE_HEADED !== '1',
        viewport: { width: 1700, height: 950 },
      });
      pg = ctx.pages()[0] || await ctx.newPage();
    }
    try {
      await pg.setViewportSize({ width: 1700, height: 950 }).catch(() => {});
      if (!EXISTING) {
        // Synthetic journal: WEEKS x 5 charts (originals only;
        // startup backfill derives the 480px thumbs, as legacy).
        const dataUrl = 'data:image/png;base64,' + makeChartPng(1920, 1000).toString('base64');
        const p = 'sb_ds_nifty-50_2026__';
        const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];
        const entries = [
          ['sb_datasets', [{ id: 'nifty-50_2026', index: 'Nifty 50', year: 2026 }]],
          ['sb_current_dataset', 'nifty-50_2026'],
        ];
        const weeks = [];
        for (let w = 0; w < WEEKS; w++) {
          const id = `week-probe-${w}`;
          weeks.push({
            id, weekStart: '', weekEnd: '', remarks: '', isCustom: true,
            days: days.map((d) => ({
              day: d, img: null, outcome: null, notes: '', instrument: null, timeframe: null, session: null, rr: null,
            })),
          });
          for (const d of days) entries.push([`${p}img_${id}_${d}`, dataUrl]);
        }
        entries.push([`${p}extra_weeks`, weeks]);
        await pg.goto(PROBE_URL);
        await pg.evaluate(async (json) => {
          const s = await import('/src/data/storage.js');
          await s.importDatabase(json);
        }, JSON.stringify(entries));
        await pg.reload();
      } else {
        await pg.goto(PROBE_URL);
      }
      await expect(pg.getByTestId('search-input')).toBeVisible({ timeout: 60000 });
      // Let thumbs/backfill settle, then one warm pass so the
      // measured fling is the WARM case the target names.
      await pg.waitForTimeout(3000);
      const container = pg.getByTestId('main-scroll-container');
      await container.evaluate(async (el) => {
        const step = () => new Promise((r) => requestAnimationFrame(r));
        for (let y = 0; y < el.scrollHeight; y += 1200) { el.scrollTop = y; await step(); }
        el.scrollTop = 0;
        await step();
      });
      await pg.waitForTimeout(1500);
      if (process.env.SNOWBALL_PROBE_ZOOM === '50') {
        const zoomOut = pg.getByTestId('zoom-out-btn');
        for (let i = 0; i < 5; i++) { await zoomOut.click().catch(() => {}); await pg.waitForTimeout(250); }
      }

      const report = await pg.evaluate(async ({ speed, seconds }) => {
        const el = document.querySelector('[data-testid="main-scroll-container"]');
        const longtasks = [];
        let observer = null;
        try {
          observer = new PerformanceObserver((list) => {
            for (const e of list.getEntries()) {
              longtasks.push({ start: Math.round(e.startTime), duration: Math.round(e.duration) });
            }
          });
          observer.observe({ type: 'longtask', buffered: false });
        } catch { /* longtask unsupported: frames still measured */ }
        const frames = [];
        const blanks = [];
        const mounted = [];
        const sample = () => {
          const cells = document.querySelectorAll('[data-testid^="day-cell-"]');
          mounted.push(cells.length);
          let blank = 0;
          for (const cell of cells) {
            // Chart cell still waiting: no img, and not "No Trade".
            if (!cell.querySelector('img') && !cell.textContent.includes('No Trade')) blank++;
          }
          blanks.push(blank);
        };
        const fling = (dir) => new Promise((resolve) => {
          const t0 = performance.now();
          let last = t0;
          const tick = (now) => {
            frames.push(now - last);
            last = now;
            el.scrollTop += dir * speed * ((now - (tick.prev ?? now)) / 1000);
            tick.prev = now;
            sample();
            if (now - t0 < seconds * 1000) requestAnimationFrame(tick);
            else resolve();
          };
          requestAnimationFrame(tick);
        });
        const startedAt = performance.now();
        await fling(1);
        await new Promise((r) => setTimeout(r, 500));
        await fling(-1);
        observer?.disconnect();
        const sorted = [...frames].sort((a, b) => a - b);
        const pct = (q) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : 0;
        let storage = null;
        try {
          const s = await import('/src/data/storage.js');
          storage = {
            predecode: s.thumbPredecodeStats?.(),
            mediumIntent: s.mediumIntentStats?.(),
            memoryBudget: s.getMemoryBudget?.(),
          };
        } catch { /* dist build: module path differs */ }
        return {
          startedAt: Math.round(startedAt),
          frames: frames.length,
          frameP50Ms: +pct(0.5).toFixed(1),
          frameP95Ms: +pct(0.95).toFixed(1),
          frameMaxMs: +Math.max(...frames).toFixed(1),
          framesOver50Ms: frames.filter((f) => f > 50).length,
          longtaskCount: longtasks.length,
          longtaskTotalMs: longtasks.reduce((a, t) => a + t.duration, 0),
          longtaskMaxMs: longtasks.length ? Math.max(...longtasks.map((t) => t.duration)) : 0,
          longtasks: longtasks.slice(0, 50),
          blankCellsMax: Math.max(...blanks, 0),
          blankCellsMean: +(blanks.reduce((a, b) => a + b, 0) / Math.max(1, blanks.length)).toFixed(2),
          mountedCellsMax: Math.max(...mounted, 0),
          scrollHeight: el.scrollHeight,
          deviceMemory: navigator.deviceMemory ?? null,
          hardwareConcurrency: navigator.hardwareConcurrency ?? null,
          viewport: { w: innerWidth, h: innerHeight, dpr: devicePixelRatio },
          storage,
        };
      }, { speed: SPEED, seconds: SECONDS });

      const full = {
        probe: { weeks: EXISTING ? 'existing' : WEEKS, speedPxPerSec: SPEED, secondsPerDirection: SECONDS, zoom: process.env.SNOWBALL_PROBE_ZOOM || '100' },
        ...report,
      };
      console.log(`FLING-PROBE ${JSON.stringify(full, null, 2)}`);
      await testInfo.attach('fling-probe.json', {
        body: JSON.stringify(full, null, 2), contentType: 'application/json',
      });
      expect(report.frames).toBeGreaterThan(10);
    } finally {
      await ctx?.close().catch(() => {});
    }
  });
});
