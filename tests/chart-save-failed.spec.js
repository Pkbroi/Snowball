import { test, expect } from '@playwright/test';
import { collectAppDialogs } from './helpers/app-dialog.js';

// Scan fix #5 (MEDIUM): a failed chart upload or delete used to fail
// silently on the detail page — an upload throw became an unhandled
// rejection with the chart simply never appearing, a null return still
// flashed "Saved ✓", and a failed delete left the chart looking deleted
// until it reappeared on reload. Uploads now alert on failure and only
// flash Saved on success; a failed delete alerts and shows the chart
// again if it is still stored.

const firstCell = '[data-testid^="day-cell-"]';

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

test.describe('Chart upload / delete failures are surfaced (scan fix #5)', () => {
  test('a failed chart upload alerts instead of failing silently', async ({ page }) => {
    await page.addInitScript(() => {
      const origPut = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (value, key) {
        if (typeof key === 'string' && key.includes('img_')) {
          throw new Error('simulated IndexedDB failure');
        }
        return origPut.call(this, value, key);
      };
    });

    await page.goto('/');
    await page.getByTestId('add-week-btn').click();
    await page.locator(firstCell).first().dblclick();
    await expect(page.getByTestId('chart-dropzone')).toBeVisible({ timeout: 15000 });

    const dialogPromise = page.waitForEvent('dialog', { timeout: 10000 });
    await dispatchGridDrop(page, '[data-testid="chart-dropzone"]');
    const dialog = await dialogPromise;
    expect(dialog.message()).toMatch(/Could not save the chart/);
    await dialog.accept();

    // No chart appeared, and no false "Saved ✓".
    await expect(page.getByTestId('chart-dropzone')).toBeVisible();
    await expect(page.getByText('Saved ✓')).toHaveCount(0);

    // And no phantom chart: the upload never landed in IndexedDB, so
    // re-entering the day must still show the empty dropzone.
    await page.getByRole('button', { name: 'BACK' }).click();
    await expect(page.getByTestId('search-input')).toBeVisible({ timeout: 10000 });
    await page.locator(firstCell).first().dblclick();
    await expect(page.getByTestId('chart-dropzone')).toBeVisible({ timeout: 15000 });
  });

  test('a failed chart delete alerts and shows the chart again', async ({ page }) => {
    await page.addInitScript(() => {
      const origDelete = IDBObjectStore.prototype.delete;
      IDBObjectStore.prototype.delete = function (key) {
        if (typeof key === 'string' && (key.includes('img_') || key.includes('thumb_') || key.includes('med_') || key.includes('meta_'))) {
          throw new Error('simulated IndexedDB failure');
        }
        return origDelete.call(this, key);
      };
    });

    await page.goto('/');
    await page.getByTestId('add-week-btn').click();
    await dispatchGridDrop(page, firstCell);
    await expect(page.locator(firstCell).first().locator('img')).toHaveCount(1, { timeout: 60000 });
    await page.locator(firstCell).first().dblclick();
    await expect(page.getByTestId('chart-image-container')).toBeVisible({ timeout: 15000 });

    // The alert fires asynchronously after the click (deleteChart awaits
    // the storage delete), and Playwright's click waits for an open
    // dialog to be handled — so accept it in a listener up front.
    const dialogs = collectAppDialogs(page);
    const dialogMessage = () => dialogs.join(' ');
    // The Remove button only appears on hover over the chart.
    await page.getByTestId('chart-image-container').hover();
    await page.locator('button[title="Remove image"]').click({ force: true });
    await expect.poll(dialogMessage, { timeout: 10000 }).toMatch(/Could not delete the chart/);

    // The chart is shown again — it was never actually deleted.
    await expect(page.getByTestId('chart-image-container')).toBeVisible({ timeout: 10000 });
  });
});
