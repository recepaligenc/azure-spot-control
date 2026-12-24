import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { screenLoaders } from './loader-guard.mjs';
let browser;
before(async () => { browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox'] }); });
after(async () => { await browser?.close(); });
test('closed/inert/hidden panels do not look like loading screens', async () => {
  const page = await browser.newPage();
  try {
    await page.setContent('<main><div aria-hidden="true" inert style="height:0;overflow:hidden"><span aria-label="Loading sizes">...</span></div><div inert><span aria-label="Loading inert">...</span></div><span hidden aria-label="Loading hidden">...</span></main>');
    assert.equal(await screenLoaders(page.locator('main')).count(), 0);
  } finally { await page.close(); }
});
test('a visible loader still blocks even when a hidden loader comes first', async () => {
  const page = await browser.newPage();
  try {
    await page.setContent('<main><span hidden aria-label="Loading old">...</span><span aria-label="Loading current">...</span></main>');
    const loaders = screenLoaders(page.locator('main'));
    assert.equal(await loaders.count(), 1);
    assert.equal(await loaders.first().getAttribute('aria-label'), 'Loading current');
    await page.locator('[aria-label="Loading current"]').evaluate((el) => { el.hidden = true; });
    assert.equal(await loaders.count(), 0);
  } finally { await page.close(); }
});
test('the placeholder shown while a screen’s code is fetched counts as loading (TEST-F-006)', async () => {
  const page = await browser.newPage();
  try {
    await page.setContent('<main><h1>Budgets</h1><p role="status">Loading Budgets…</p></main>');
    const loaders = screenLoaders(page.locator('main'));
    assert.equal(await loaders.count(), 1);
    // the screen arrives: its own labelled spinner replaces the placeholder, then the content replaces the spinner
    await page.locator('[role="status"]').evaluate((el) => { el.outerHTML = '<span aria-label="Loading budgets">...</span>'; });
    assert.equal(await loaders.count(), 1);
    await page.locator('[aria-label="Loading budgets"]').evaluate((el) => { el.outerHTML = '<table><tr><td>ml</td></tr></table><p role="status">3 budgets</p>'; });
    assert.equal(await loaders.count(), 0);
  } finally { await page.close(); }
});
