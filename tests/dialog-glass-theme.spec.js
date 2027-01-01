import { test, expect } from '@playwright/test';
import { OUT } from './helpers/screenshots.js';

// Glass dialogue theme (2027-01-02, screenshot-approved): dialogue
// boxes, dropdown/context menus and settings/backup/GoTo/Add panels
// are dark frosted glass. Follow-up approval the same day: the
// first-page header buttons are lighter glass pills and the detail
// Evaluation panel joins the dialogue glass; search, cells and all
// other first/detail surfaces stay untouched.
test.use({ viewport: { width: 1700, height: 950 } });

async function glassStyle(locator) {
  return locator.evaluate((e) => {
    const cs = getComputedStyle(e);
    return {
      bg: cs.backgroundColor,
      filter: cs.backdropFilter || cs.webkitBackdropFilter,
      radius: cs.borderTopLeftRadius,
      border: cs.borderTopColor,
    };
  });
}
function expectGlass(style) {
  // GPU-crash fix: bounded blur kernel (was blur36/saturate2.05/.44).
  expect(style.bg).toBe('rgba(16, 16, 20, 0.5)');
  expect(style.filter).toContain('blur(18px)');
  expect(style.filter).toContain('saturate(1.7)');
  expect(style.radius).toBe('26px');
  expect(style.border).toBe('rgba(0, 0, 0, 0)');
}

test('glass dialogue theme on menus, settings, confirm, header buttons, Evaluation panel', async ({ page }) => {
  test.setTimeout(180000);
  await page.goto('/');
  await expect(page.getByTestId('add-week-btn')).toBeVisible({ timeout: 30000 });
  // Seed colourful gradient charts (like the approved prototype
  // screenshots) so colour bleed through the glass is visible in
  // the settings/dropdown/confirm comparison shots.
  for (let i = 0; i < 3; i++) await page.getByTestId('add-week-btn').click();
  await page.waitForTimeout(600);
  const seedWeekIds = await page.locator('[data-testid^="week-row-"]').evaluateAll(
    (els) => els.map((el) => el.getAttribute('data-testid').replace('week-row-', '')));
  await page.evaluate(async (weekIds) => {
    const s = await import('/src/data/storage.js');
    const hues = [[90, 20, 160], [200, 30, 40], [0, 160, 110], [30, 90, 220], [170, 20, 120]];
    let n = 0;
    for (const weekId of weekIds) {
      for (const day of ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday']) {
        const c = document.createElement('canvas'); c.width = 800; c.height = 450;
        const x = c.getContext('2d');
        const [r, g, b] = hues[n++ % hues.length];
        const grad = x.createLinearGradient(0, 0, 800, 450);
        grad.addColorStop(0, `rgb(${r},${g},${b})`);
        grad.addColorStop(1, `rgb(${b},${r},${g})`);
        x.fillStyle = grad; x.fillRect(0, 0, 800, 450);
        x.strokeStyle = 'rgba(255,255,255,.35)';
        for (let i = 0; i < 800; i += 40) { x.beginPath(); x.moveTo(i, 0); x.lineTo(i, 450); x.stroke(); }
        const blob = await new Promise((res) => c.toBlob(res, 'image/png'));
        await s.setStoredImg(weekId, day, new File([blob], 'chart.png', { type: 'image/png' }));
      }
    }
    await s.flushAllWeekDocs();
  }, seedWeekIds);
  await page.reload();
  await expect(page.locator('[data-testid^="day-cell-"] img').first()).toBeVisible({ timeout: 30000 });
  await page.waitForTimeout(800);

  // Header buttons: fake-glass pills (GPU-crash fix — backdrop
  // blur over the solid header was invisible pure GPU cost),
  // white 900 text, transparent border; toggle/zoom one pill each.
  const headerGlass = async (locator) => locator.evaluate((e) => {
    const cs = getComputedStyle(e);
    return { bg: cs.backgroundColor, filter: cs.backdropFilter || cs.webkitBackdropFilter,
      border: cs.borderTopColor, weight: cs.fontWeight, height: e.getBoundingClientRect().height };
  });
  for (const id of ['dataset-menu-btn', 'dataset-year-select', 'groups-btn',
    'view-mode-toggle', 'zoom-controls', 'add-week-btn', 'settings-btn']) {
    const st = await headerGlass(page.getByTestId(id));
    expect(st.bg, id).toBe('rgba(255, 255, 255, 0.08)');
    expect(st.filter, id).toBe('none');
    expect(st.border, id).toBe('rgba(0, 0, 0, 0)');
    expect(st.weight, id).toBe('900');
    expect(st.height, id).toBeGreaterThan(0);
    expect(st.height, id).toBeLessThanOrEqual(40);
  }
  const gotoBtn = page.getByRole('button', { name: 'Go to date filter' });
  expect((await headerGlass(gotoBtn)).bg).toBe('rgba(255, 255, 255, 0.08)');
  // Active Charts brighter translucent glass/white text (not solid
  // white); inactive + zoom inner clear.
  const active = await page.getByTestId('view-charts-btn').evaluate((e) => {
    const cs = getComputedStyle(e); return { bg: cs.backgroundColor, color: cs.color };
  });
  expect(active).toEqual({ bg: 'rgba(255, 255, 255, 0.3)', color: 'rgb(255, 255, 255)' });
  for (const id of ['view-evaluation-btn', 'zoom-out-btn', 'zoom-in-btn']) {
    const bg = await page.getByTestId(id).evaluate((e) => getComputedStyle(e).backgroundColor);
    expect(bg, id).toBe('rgba(0, 0, 0, 0)');
  }
  // Search field untouched: still matte black #050505.
  const searchBg = await page.getByTestId('search-input')
    .evaluate((e) => getComputedStyle(e).backgroundColor);
  expect(searchBg).toBe('rgb(5, 5, 5)');
  await page.screenshot({ path: `${OUT}/dialog-glass-impl-buttons-wide.png` });
  await page.locator('header').screenshot({ path: `${OUT}/dialog-glass-impl-buttons-header-wide.png` });

  // Dropdown menu.
  await page.getByTestId('dataset-menu-btn').click();
  await expect(page.getByTestId('dataset-menu')).toBeVisible();
  expectGlass(await glassStyle(page.getByTestId('dataset-menu')));
  await page.screenshot({ path: `${OUT}/dialog-glass-impl-dropdown-wide.png` });
  await page.keyboard.press('Escape');

  // Settings panel; inner solid button is translucent white.
  await page.getByTestId('settings-btn').click();
  await expect(page.getByTestId('settings-panel')).toBeVisible();
  expectGlass(await glassStyle(page.getByTestId('settings-panel')));
  const exportBg = await page.getByTestId('backup-export-btn')
    .evaluate((e) => getComputedStyle(e).backgroundColor);
  expect(exportBg).toBe('rgba(255, 255, 255, 0.08)');
  await page.screenshot({ path: `${OUT}/dialog-glass-impl-settings-wide.png` });
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('settings-panel')).toHaveCount(0);

  // Destructive confirm: glass, Delete red, Cancel translucent.
  await page.evaluate(async () => {
    const m = await import('/src/components/appDialogQueue.js');
    window.__glassConfirm = m.showConfirm('Delete this column? All cells in the column, including pictures, will be permanently deleted.', { danger: true, confirmLabel: 'Delete' });
  });
  await expect(page.getByTestId('app-dialog')).toBeVisible();
  expectGlass(await glassStyle(page.getByTestId('app-dialog')));
  const delBg = await page.getByTestId('app-dialog-confirm')
    .evaluate((e) => getComputedStyle(e).backgroundColor);
  expect(delBg).toBe('rgba(220, 38, 38, 0.5)');
  await page.screenshot({ path: `${OUT}/dialog-glass-impl-confirm-wide.png` });

  // Narrow: same dialog fully inside the viewport.
  await page.setViewportSize({ width: 1280, height: 850 });
  await page.waitForTimeout(300);
  const box = await page.getByTestId('app-dialog').boundingBox();
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(1280);
  await page.screenshot({ path: `${OUT}/dialog-glass-impl-confirm-narrow.png` });
  await page.getByTestId('app-dialog-cancel').click();
  await expect(page.getByTestId('app-dialog')).toHaveCount(0);
  expect(await page.evaluate(() => window.__glassConfirm)).toBe(false);
  await page.screenshot({ path: `${OUT}/dialog-glass-impl-buttons-narrow.png` });

  // Detail Evaluation panel: dialogue glass, translucent unselected
  // buttons/points input, selected brighter glass, green total kept.
  await page.setViewportSize({ width: 1700, height: 950 });
  const monday = page.locator('[data-testid^="day-cell-"][data-testid$="-Monday"]').first();
  await expect(monday).toBeVisible({ timeout: 30000 });
  await monday.dblclick();
  await expect(page.getByTestId('notes-view-toggle')).toBeVisible({ timeout: 30000 });
  await page.getByTestId('notes-view-evaluation-btn').click();
  await page.waitForTimeout(1000);
  await expect(page.getByTestId('eval-panel')).toBeVisible({ timeout: 10000 });
  // Evaluation panel: fake glass on solid black page — no
  // backdrop root (GPU-crash fix), same frosted read.
  const evalStyle = await glassStyle(page.getByTestId('eval-panel'));
  expect(evalStyle.filter).toBe('none');
  expect(evalStyle.bg).toBe('rgba(22, 22, 28, 0.88)');
  expect(evalStyle.radius).toBe('26px');
  const setup = page.getByTestId('param-setup');
  await setup.getByRole('button', { name: /followed, plus 1 points/ }).click();
  await expect(page.getByTestId('rule-check-total')).toHaveText('+1');
  await page.mouse.move(10, 10); // leave hover so resting glass is measured
  const evalStyles = await page.evaluate(() => {
    const panel = document.querySelector('[data-testid="eval-panel"]');
    const btn = (re) => [...panel.querySelectorAll('button')].find((b) => re.test(b.getAttribute('aria-label') || ''));
    const bg = (el) => getComputedStyle(el).backgroundColor;
    return {
      selected: bg(btn(/followed, plus 1 points/)),
      unselected: bg(btn(/broke, minus 1 points/)),
      points: bg(panel.querySelector('input')),
      total: bg(document.querySelector('[data-testid="rule-check-total"]')),
    };
  });
  expect(evalStyles.selected).toBe('rgba(255, 255, 255, 0.24)');
  expect(evalStyles.unselected).toBe('rgba(255, 255, 255, 0.08)');
  expect(evalStyles.points).toBe('rgba(255, 255, 255, 0.08)');
  expect(evalStyles.total).toBe('rgb(34, 197, 94)');
  await page.screenshot({ path: `${OUT}/dialog-glass-impl-eval-wide.png` });
});
