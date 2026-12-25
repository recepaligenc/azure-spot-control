// GATE-B annotated "what's-new" diff generator for LIFE-1 W6 (design/BOX-LIFECYCLE-UI.md): the Box operations card,
// the Kept disks card, the new Delete dialog and its result, "Attach a kept disk…" and the create wizard's data-disk
// choice. Same fail-loud contract as gate-b-connection-screens.mjs: drives the REAL app on mock data, measures real
// bounding boxes, emits badge-annotated SVGs + manifest + index, renders every SVG back to PNG (§1.3).
// Run: CHROME_BIN=/usr/bin/google-chrome yarn workspace @idlezero/web exec node visual/gate-b-box-lifecycle.mjs
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome';
const PORT = Number(process.env.VISUAL_PORT || 5186);
const BASE = `http://localhost:${PORT}/`;
const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, '..', '..', '..', 'design', 'gate-b-box-lifecycle');
mkdirSync(OUT, { recursive: true });
const VP = { width: 1440, height: 1300 };

const problems = [];
const fail = (m) => { problems.push(m); console.log('  ✗', m); };

async function waitForServer(timeoutMs = 40000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { if ((await fetch(BASE)).ok) return; } catch { /* not up */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('dev server did not start');
}

const esc = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function annotatedSvg(pngBuf, w, h, badges, title) {
  const b64 = pngBuf.toString('base64');
  const railX = w + 24;
  const railW = 560;
  const totalW = w + 24 + railW + 24;
  const lineCounts = badges.map((bd) => Math.max(2, Math.ceil(bd.label.length / 58)));
  const boxTops = [];
  let accTop = 48;
  for (const lc of lineCounts) { boxTops.push(accTop); accTop += lc * 16 + 48; }
  const totalH = Math.max(h, accTop) + 48;
  const parts = [];
  parts.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${totalW}" height="${totalH}" viewBox="0 0 ${totalW} ${totalH}" font-family="system-ui, sans-serif">`);
  parts.push(`<rect width="${totalW}" height="${totalH}" fill="#f4f5f7"/>`);
  parts.push(`<text x="16" y="30" font-size="18" font-weight="700" fill="#1a1b1e">${esc(title)}</text>`);
  parts.push(`<image x="16" y="44" width="${w}" height="${h}" href="data:image/png;base64,${b64}"/>`);
  parts.push(`<rect x="16" y="44" width="${w}" height="${h}" fill="none" stroke="#adb5bd" stroke-width="1"/>`);
  badges.forEach((bd, i) => {
    const n = i + 1;
    const px = 16 + bd.fx * w;
    const py = 44 + bd.fy * h;
    const cy = boxTops[i] + 22;
    const boxH = lineCounts[i] * 16 + 34;
    const color = bd.kind === 'ADDED' ? '#2f9e44' : bd.kind === 'MODIFIED' ? '#1971c2' : bd.kind === 'REMOVED' ? '#e03131' : '#f08c00';
    parts.push(`<line x1="${px}" y1="${py}" x2="${railX}" y2="${cy}" stroke="${color}" stroke-width="1.5" stroke-dasharray="4 3"/>`);
    parts.push(`<circle cx="${px}" cy="${py}" r="13" fill="${color}" stroke="#fff" stroke-width="2"/>`);
    parts.push(`<text x="${px}" y="${py + 5}" font-size="15" font-weight="700" fill="#fff" text-anchor="middle">${n}</text>`);
    parts.push(`<rect x="${railX}" y="${cy - 22}" width="${railW}" height="${boxH}" rx="8" fill="#fff" stroke="${color}" stroke-width="1.5"/>`);
    parts.push(`<circle cx="${railX + 20}" cy="${cy}" r="12" fill="${color}"/>`);
    parts.push(`<text x="${railX + 20}" y="${cy + 5}" font-size="14" font-weight="700" fill="#fff" text-anchor="middle">${n}</text>`);
    parts.push(`<text x="${railX + 42}" y="${cy - 2}" font-size="13" font-weight="700" fill="${color}">${bd.kind}</text>`);
    const words = bd.label.split(' ');
    let line = '', ln = 0;
    const flush = () => { parts.push(`<text x="${railX + 42}" y="${cy + 16 + ln * 16}" font-size="12.5" fill="#343a40">${esc(line.trim())}</text>`); ln++; line = ''; };
    for (const wd of words) { if ((line + ' ' + wd).length > 62) flush(); line += ' ' + wd; }
    if (line.trim()) flush();
  });
  parts.push(`</svg>`);
  return parts.join('\n');
}

function validateBadges(screenName, badges) {
  if (!badges.length) { fail(`${screenName}: ZERO badges — an un-annotated screenshot is not a diff`); return; }
  for (const [i, b] of badges.entries()) {
    if (!b.label || !b.label.trim()) fail(`${screenName} badge#${i + 1}: missing label`);
    if (!['ADDED', 'MODIFIED', 'REMOVED', 'EXPOSED'].includes(b.kind)) fail(`${screenName} badge#${i + 1}: bad kind ${b.kind}`);
    if (!(b.fx >= 0 && b.fx <= 1 && b.fy >= 0 && b.fy <= 1)) fail(`${screenName} badge#${i + 1}: out-of-bounds coord (${b.fx},${b.fy})`);
  }
}

const vite = spawn('vite', ['--port', String(PORT), '--strictPort'], {
  env: { ...process.env, VITE_MOCK: '1' }, detached: true, stdio: 'ignore',
});

const manifest = [];
let browser;
try {
  await waitForServer();
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  const ctx = await browser.newContext({ viewport: VP });
  const page = await ctx.newPage();
  const start = async (scenario) => {
    await page.goto(BASE, { waitUntil: 'load' });
    await page.evaluate((sc) => { localStorage.setItem('mock.role', 'admin'); localStorage.setItem('mock.scenario', sc); }, scenario);
    await page.reload({ waitUntil: 'load' });
    await page.getByRole('main').getByText('Boxes').first().waitFor({ timeout: 15000 });
    await page.waitForTimeout(900);
  };
  const main = page.getByRole('main');

  // a badge sits on the element's centre, measured in the CURRENT scroll position of a full-viewport screenshot
  const fbox = async (locator) => {
    const bb = await locator.boundingBox();
    if (!bb) return null;
    return { fx: (bb.x + bb.width / 2) / VP.width, fy: (bb.y + bb.height / 2) / VP.height };
  };
  const badgeAt = async (locator, kind, label) => {
    const f = await fbox(locator);
    if (!f) { fail(`could not locate element for badge: ${label}`); return null; }
    return { ...f, kind, label };
  };
  const shoot = async (name, title, badges) => {
    const real = badges.filter(Boolean);
    const png = await page.screenshot();
    validateBadges(name, real);
    writeFileSync(join(OUT, `${name}.svg`), annotatedSvg(png, VP.width, VP.height, real, title));
    manifest.push({ screen: name, file: `${name}.svg`, badges: real.length, changes: real.map((b) => `${b.kind}: ${b.label}`), reviewedRender: false });
  };

  // SCREEN 1 — the Boxes page (healthy): both new cards.
  await start('healthy');
  const opsHeading = main.getByRole('heading', { name: 'Box operations' });
  await opsHeading.waitFor({ timeout: 10000 });
  await opsHeading.scrollIntoViewIfNeeded();
  await page.waitForTimeout(300);
  await shoot('boxes-box-operations', 'Boxes — the new “Box operations” card (top of the page, org-admin)', [
    await badgeAt(opsHeading, 'ADDED', 'NEW card: every unfinished delete, plus finished results not yet dismissed — readable after a refresh or a lost response, even when the box itself is gone (its name and parts are kept).'),
    await badgeAt(main.getByRole('button', { name: 'Dismiss' }).first(), 'ADDED', 'A finished result leaves the card with Dismiss. An unfinished one shows exactly the actions the server allows (Resume / Cancel the delete / Accept leftovers…), never more.'),
    await badgeAt(main.getByRole('button', { name: 'Details' }).first(), 'ADDED', 'Details expands each part of the box: what was removed, what was kept and why, and what a kept part costs per month (unknown, never $0).'),
  ]);
  const keptHeading = main.getByRole('heading', { name: 'Kept disks' });
  await keptHeading.scrollIntoViewIfNeeded();
  await page.waitForTimeout(300);
  await shoot('boxes-kept-disks', 'Boxes — the new “Kept disks” card (below the box list, org-admin)', [
    await badgeAt(keptHeading, 'ADDED', 'NEW card: data disks the app created and a delete kept. Each one bills until it is deleted — also after it is attached to a box again (the header says so).'),
    await badgeAt(main.getByText(/^Total:/).first(), 'ADDED', 'Honest total per currency: “at least … (some prices unknown)” when a price is missing, “(some accounts could not be read)” when an account failed — never a total that looks complete when it is not.'),
    await badgeAt(main.getByRole('button', { name: 'Attach to a box…' }).first(), 'ADDED', 'Attach to a box… offers ONLY boxes that can take the disk (same account, same region, a fitting zone — the same placement rule the server applies).'),
    await badgeAt(main.getByRole('button', { name: 'Delete…' }).first(), 'ADDED', 'Delete… asks for the disk’s exact name. If Azure only ACCEPTS the delete, the row follows THAT disk until Azure confirms it is gone — leaving the list is never read as “deleted”.'),
    await badgeAt(main.getByRole('button', { name: 'Refresh' }).first(), 'ADDED', 'Refresh re-reads at once and restarts the automatic checks (every 15 s, at most 20 rounds, then “Still not confirmed”).'),
  ]);

  // SCREEN 2 — a delete RUNNING right now.
  await start('delete-running');
  await opsHeading.scrollIntoViewIfNeeded();
  await main.getByText('Running').first().waitFor({ timeout: 10000 });
  await page.waitForTimeout(300);
  await shoot('boxes-delete-running', 'Boxes — a delete running right now (state seen after a refresh mid-delete)', [
    await badgeAt(main.getByText('Running').first(), 'ADDED', 'A delete being worked on right now is shown as progress, with NO action offered (the server would refuse them as busy). The card re-reads every 5 seconds.'),
    await badgeAt(main.getByText(/may still be running and billing/).first(), 'ADDED', 'Every unfinished delete says it: the box stays locked until it finishes, and it may still be running and billing (review follow-up W4B-D3).'),
  ]);

  // SCREEN 3 — the Delete dialog on a real box with data disks.
  await start('healthy');
  await main.getByText('spot-devbox-orion', { exact: true }).first().click();
  await main.getByText('Timeline').first().waitFor({ timeout: 10000 });
  const del = main.getByRole('button', { name: 'Delete box…', exact: true });
  await page.waitForFunction((el) => !el.disabled, await del.elementHandle(), { timeout: 10000 });
  await del.scrollIntoViewIfNeeded();
  await page.waitForTimeout(300);
  await shoot('box-danger-zone', 'Box page — the Danger zone before Delete', [
    await badgeAt(main.getByText(/Deletes the VM and the parts the app created with it/).first(), 'MODIFIED', 'The text no longer says the delete is “currently mocked” (it is built), and no longer promises it stops ALL charges: a data disk you keep, and anything the app did not create, keep billing.'),
    await badgeAt(del, 'MODIFIED', 'Delete box… stays disabled until the page has checked for an unfinished delete of this box; if one exists, its state and actions replace the button. A failed check is never read as “none”.'),
  ]);
  await del.click();
  await main.getByText('Data disks the app created').first().waitFor({ timeout: 10000 });
  // the dialog is taller than "if needed" scrolling leaves visible: put its first line at the top of the viewport
  await main.getByText(/^Deletes the VM and the parts the app created with it or for it/).first()
    .evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await page.waitForTimeout(300);
  await shoot('box-delete-dialog', 'Box page — the new Delete dialog (DISKS=CHOOSE)', [
    await badgeAt(main.getByText(/^Deletes the VM and the parts the app created with it or for it/).first(), 'ADDED', 'What Delete covers, in plain words: the VM and the network card, public IP, security group and system disk the app created for it. Snapshots and Bastion stay; anything the app did not create stays and is listed in the result.'),
    await badgeAt(main.getByRole('radio', { name: /Keep these data disks/ }), 'ADDED', 'Data disks the app created: Delete or Keep — NOTHING preselected. Keeping shows the monthly cost (or “cost unknown”, never $0) and, per disk, whether it can be reused (a zonal disk may only keep its data).'),
    await badgeAt(main.getByText(/These stay \(not created by the app\)/).first(), 'ADDED', 'Data disks the app did NOT create are listed apart: they always stay (owner rule: nothing the app did not create is ever deleted).'),
    await badgeAt(main.getByLabel(/Type .* to confirm/), 'MODIFIED', 'Type-the-name confirm: the name field and the Delete button stay closed until the data-disk choice is made.'),
  ]);

  // SCREEN 4 — a Delete result in place: partly failed (scenario delete-partial).
  await start('delete-partial');
  await main.getByText('spot-devbox-orion', { exact: true }).first().click();
  await main.getByText('Timeline').first().waitFor({ timeout: 10000 });
  await page.waitForFunction((el) => !el.disabled, await main.getByRole('button', { name: 'Delete box…', exact: true }).elementHandle(), { timeout: 10000 });
  await main.getByRole('button', { name: 'Delete box…', exact: true }).click();
  await main.getByRole('radio', { name: /Keep these data disks/ }).click();
  await main.getByLabel(/Type .* to confirm/).fill('spot-devbox-orion');
  await main.getByRole('button', { name: 'Delete box', exact: true }).click();
  const resultHeading = main.getByRole('heading', { name: /some parts could not be removed/ });
  await resultHeading.waitFor({ timeout: 10000 });
  await resultHeading.scrollIntoViewIfNeeded();
  await page.waitForTimeout(400);
  await shoot('box-delete-result', 'Box page — a Delete result, in place (here: partly failed)', [
    await badgeAt(resultHeading, 'ADDED', 'The result replaces the dialog and takes focus. Green when done, orange when partly failed or not finished, red when nothing was deleted; progress is blue.'),
    await badgeAt(main.getByRole('table').filter({ hasText: 'Network card' }).first(), 'ADDED', 'Every part with its status and reason (removed / kept / failed / not tried), so leftovers that still bill are visible.'),
    await badgeAt(main.getByRole('button', { name: 'Resume' }).first(), 'ADDED', 'Exactly the actions the server allows for this result — here Resume and Accept leftovers…; Cancel only while nothing has reached Azure.'),
    await badgeAt(main.getByText(/Automatic retries stopped|Next automatic try/).first(), 'ADDED', 'The automatic retry (2, 5, 15, 30, 60, 120 min; 6 tries) is visible: the next try, or why it stopped (a failure only a person can fix).'),
  ]);

  // SCREEN 5 — the box menu: Attach a kept disk…
  await start('healthy');
  await main.getByText('spot-devbox-orion', { exact: true }).first().click();
  await main.getByText('Timeline').first().waitFor({ timeout: 10000 });
  await main.getByRole('button', { name: 'Manage ▾' }).click();
  const attachItem = page.getByRole('menuitem', { name: /Attach a kept disk/ });
  await attachItem.waitFor({ timeout: 8000 });
  await page.waitForTimeout(300);
  await shoot('box-menu-attach-kept', 'Box page — Manage menu: “Attach a kept disk…”', [
    await badgeAt(attachItem, 'ADDED', 'NEW (org-admin): attach a kept disk to this box. It creates nothing, so the money switch never disables it; it is not offered while the box is being deleted, and lists only disks this box can take.'),
  ]);
  await page.keyboard.press('Escape');

  // SCREEN 6 — the create wizard's data-disk choice.
  await page.getByRole('navigation', { name: 'Primary' }).getByText('Create box').first().click();
  // the segmented control's radios are visually hidden inputs: anchor on their visible LABELS
  const segLabel = main.getByText('New empty disk', { exact: true }).first();
  await segLabel.waitFor({ timeout: 10000 });
  await segLabel.scrollIntoViewIfNeeded();
  await page.waitForTimeout(400);
  await shoot('create-data-disk', 'Create box — Storage: None · New empty disk · Kept disk', [
    await badgeAt(segLabel, 'MODIFIED', 'The single “Data disk (GiB)” number became a choice: None, New empty disk (the size field, 32–4095 GiB), or Kept disk.'),
    await badgeAt(main.getByText(/Kept disk: only for a real box/).first(), 'ADDED', 'Kept disk lists only disks of this account and region that a NEW box can take; it is available for a real (Live) create only — here, in mock mode, it is disabled and says why. An unreadable list or account blocks Create instead of guessing.'),
  ]);

  for (const m of manifest) {
    const svg = readFileSync(join(OUT, m.file), 'utf8');
    const p2 = await ctx.newPage();
    await p2.setContent(`<!doctype html><html><body style="margin:0">${svg}</body></html>`, { waitUntil: 'networkidle' });
    const el = await p2.$('svg');
    const bb = await el.boundingBox();
    await p2.setViewportSize({ width: Math.min(4000, Math.ceil(bb.width)), height: Math.min(4000, Math.ceil(bb.height)) });
    await el.screenshot({ path: join(OUT, m.file.replace('.svg', '.rendered.png')) });
    await p2.close();
    m.reviewedRender = true;
  }

  const scopeSource = 'changed UI files (W6): components/lifecycle/{BoxOperationsCard,KeptDisksCard,DeleteBoxCard,BoxOperationView,DataDiskChoice}.tsx (NEW), SaasBoxes.tsx (cards mounted), SaasBoxDetail.tsx (old delete card removed), BoxOperations.tsx (menu item), SaasCreate.tsx (data-disk choice), TypedNameConfirm.tsx (blockedReason); non-screen: lifecycle/rules.ts, api.ts, the mock layer';
  writeFileSync(join(OUT, 'index.html'), ['<!doctype html><meta charset="utf-8"><title>Box lifecycle — what is new</title>',
    '<body style="font-family:system-ui;max-width:1600px;margin:24px auto;padding:0 16px">',
    '<h1>What is new — box lifecycle (LIFE-1 W6)</h1>',
    '<p>Each changed screen on mock data, every change marked with a numbered badge. Design: <code>design/BOX-LIFECYCLE-UI.md</code>.</p>',
    ...manifest.map((m) => `<h2>${m.screen} — ${m.badges} change(s)</h2><img src="${m.file.replace('.svg', '.rendered.png')}" style="max-width:100%;border:1px solid #ccc">`),
    '</body>'].join('\n'));
  writeFileSync(join(OUT, 'manifest.json'), JSON.stringify({ generatedFor: 'LIFE-1 W6 box lifecycle UI', scopeSource, screens: manifest }, null, 2) + '\n');
  console.log(`\nGATE-B diff: ${manifest.length} changed screens, ${manifest.reduce((a, m) => a + m.badges, 0)} badges → design/gate-b-box-lifecycle/`);
  manifest.forEach((m) => console.log(`  ✓ ${m.screen}: ${m.badges} badges (rendered-back: ${m.reviewedRender})`));
} finally {
  if (browser) await browser.close();
  try { process.kill(-vite.pid); } catch { /* already gone */ }
}

if (problems.length) { console.log(`\n✗ GATE-B diff FAILED: ${problems.length} problem(s)`); process.exit(1); }
console.log('\n✓ GATE-B annotated diff generated + rendered-back (every screen has real badges + labels).');
