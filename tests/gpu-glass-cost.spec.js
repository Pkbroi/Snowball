import { test, expect } from '@playwright/test';

// GPU process crash (2027-01-02 photo): always-on header backdrop
// blur (8 surfaces, 19,892px2 at blur36, measured) over a solid
// header was invisible pure GPU cost; dialogue blur36/saturate2.05
// over many chart cells was the other pressure. Regression guard:
// at rest ZERO backdrop-filter surfaces; an open dialogue/menu/
// settings panel is exactly ONE bounded blur (18px); scrolling
// under it drops the blur for the gesture.
test.use({ viewport: { width: 1700, height: 950 } });

async function blurSurfaces(page) {
  return page.evaluate(() => [...document.querySelectorAll('*')].map((e) => {
    const cs = getComputedStyle(e);
    const f = cs.backdropFilter || cs.webkitBackdropFilter || 'none';
    const r = e.getBoundingClientRect();
    return { testid: e.dataset?.testid || '', f, area: Math.round(r.width * r.height),
      visible: r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden' };
  }).filter((x) => x.visible && x.f !== 'none'));
}

test('backdrop blur budget: none at rest, one bounded surface per overlay, off while scrolling', async ({ page }) => {
  test.setTimeout(120000);
  await page.goto('/');
  await expect(page.getByTestId('add-week-btn')).toBeVisible({ timeout: 30000 });
  for (let i = 0; i < 3; i++) await page.getByTestId('add-week-btn').click();
  await page.waitForTimeout(800);

  expect(await blurSurfaces(page)).toEqual([]);

  await page.getByTestId('settings-btn').click();
  await expect(page.getByTestId('settings-panel')).toBeVisible();
  let surfaces = await blurSurfaces(page);
  expect(surfaces).toHaveLength(1);
  expect(surfaces[0].testid).toBe('settings-panel');
  expect(surfaces[0].f).toContain('blur(18px)');

  // Scrolling the grid under the open panel drops its blur.
  await page.evaluate(() => {
    const scroller = document.querySelector('[data-testid="main-scroll-container"]');
    scroller.scrollTop += 300;
    scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
  });
  await page.waitForTimeout(100);
  surfaces = await blurSurfaces(page);
  expect(surfaces).toEqual([]);
  // ...and it returns after scrolling stops.
  await page.waitForTimeout(400);
  surfaces = await blurSurfaces(page);
  expect(surfaces).toHaveLength(1);
  await page.keyboard.press('Escape');

  await page.getByTestId('dataset-menu-btn').click();
  await expect(page.getByTestId('dataset-menu')).toBeVisible();
  surfaces = await blurSurfaces(page);
  expect(surfaces).toHaveLength(1);
  expect(surfaces[0].f).toContain('blur(18px)');
});
