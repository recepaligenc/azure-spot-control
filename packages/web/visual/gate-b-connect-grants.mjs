// GATE-B annotated "what's-new" diff generator for GRANT-1 W5 (design/OAUTH-EXPRESS-CONNECT-DESIGN.md, top section):
// the permission review of a Microsoft sign-in connection, its provider results, the superseded and taken-over outcomes, the
// accounts-screen marks and the create wizard's reason. Same fail-loud contract as gate-b-box-lifecycle.mjs: drives the
// REAL app on mock data, measures real bounding boxes, emits badge-annotated SVGs + manifest + index, renders every SVG
// back to PNG (§1.3).
// Run: CHROME_BIN=/usr/bin/google-chrome yarn workspace @idlezero/web exec node visual/gate-b-connect-grants.mjs
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome';
const PORT = Number(process.env.VISUAL_PORT || 5187);
const BASE = `http://localhost:${PORT}/`;
const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, '..', '..', '..', 'design', 'gate-b-connect-grants');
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
  const open = async (url, scenario, ready) => {
    await page.goto(BASE, { waitUntil: 'load' });
    await page.evaluate((sc) => { localStorage.setItem('mock.role', 'admin'); localStorage.setItem('mock.scenario', sc); }, scenario);
    await page.goto(url, { waitUntil: 'load' });
    await page.getByText(ready).first().waitFor({ timeout: 15000 });
    await page.waitForTimeout(900);
  };
  const main = page.getByRole('main');
  const fbox = async (locator) => {
    const bb = await locator.boundingBox();
    if (!bb) return null;
    return { fx: (bb.x + bb.width / 2) / VP.width, fy: (bb.y + bb.height / 2) / VP.height };
  };
  const badgeAt = async (locator, kind, label) => {
    const f = await fbox(locator);
    if (!f) { fail(`could not locate element for badge: ${label}`); return null; }
    if (!(f.fy >= 0 && f.fy <= 1)) { fail(`badge outside the viewport: ${label}`); return null; }
    return { ...f, kind, label };
  };
  const shoot = async (name, title, badges) => {
    const real = badges.filter(Boolean);
    const png = await page.screenshot();
    validateBadges(name, real);
    writeFileSync(join(OUT, `${name}.svg`), annotatedSvg(png, VP.width, VP.height, real, title));
    manifest.push({ screen: name, file: `${name}.svg`, badges: real.length, changes: real.map((b) => `${b.kind}: ${b.label}`), reviewedRender: false });
  };
  const scrollTo = async (locator) => { await locator.evaluate((el) => el.scrollIntoView({ block: 'start' })); await page.waitForTimeout(300); };

  // SCREEN 1 — the permission review (manifest v2) for a Microsoft sign-in connection.
  await open(`${BASE}accounts?attempt=ea-review-demo`, 'healthy', 'Review the Azure permissions this connection grants');
  const review = page.getByText('Review the Azure permissions this connection grants').first();
  await scrollTo(review);
  await shoot('express-review-permissions', 'Microsoft connection — the permission review (what the administrator approves)', [
    await badgeAt(review, 'MODIFIED', 'The review now lists what the app may do, in plain words, one line per permission group — generated from the same manifest the roles are computed from (a test fails if a line and the role disagree). The old sentence that promised “create … delete virtual machines” with a role that could not do it is gone.'),
    await badgeAt(page.getByText(/^Inside /).first(), 'ADDED', 'Inside the chosen resource group: create, start, stop, maintain and delete machines with their disks, snapshots, network and Bastion; read locks before a delete.'),
    await badgeAt(page.getByText('Across the subscription (read-only, plus the spot capacity score)').first(), 'ADDED', 'Across the subscription: read-only (cost, sizes, regions, quota usage, activity log, provider status) plus the one spot capacity score the owner approved (SCORE=INCLUDE).'),
    await badgeAt(page.getByText(/Resource providers to register/).first(), 'ADDED', 'NEW: the providers that will be registered (Microsoft.Compute, Microsoft.Network) — subscription-wide, free, never unregistered by the app.'),
    await badgeAt(page.getByText(/Some of these actions cost money/).first(), 'ADDED', 'NEW: what costs money, before approval — creating machines, disks, public IPs, snapshots and Bastion; spending only when the app’s administrators turned it on; a stopped machine still bills for its disk and public IP.'),
    await badgeAt(page.getByText(/only touches what it created/).first(), 'ADDED', 'NEW warning, complete: inside the group Azure lets these roles change or delete machines the app did not create, delete disks / NICs / IPs / NSGs / snapshots, open inbound rules, change networks, rewrite tags and copy another machine’s disk; only the app’s own check limits it — use a group that holds only this app’s machines.'),
    await badgeAt(page.getByText(/Previously granted roles and assignments are retained/).first(), 'ADDED', 'NEW on every approval surface: older roles and assignments are kept, and this app identity may serve other connections.'),
    await badgeAt(page.getByText(/powerful even without running commands/).first(), 'ADDED', 'NEW warning, stated plainly: creating machines and changing disks can run code in machines of the group even though Run Command is not granted (RUNCOMMAND=HAYIR, precisely).'),
  ]);

  // SCREEN 2 — the result with a provider refused (scenario provider-refused).
  // The result appears only after the grant runs: confirm it (mock data), then wait for the provider lines.
  await open(`${BASE}accounts?attempt=ea-review-demo`, 'provider-refused', 'Review the Azure permissions this connection grants');
  await page.getByRole('button', { name: 'Confirm and grant Azure access' }).first().click();
  const providersHeading = page.getByText('Azure resource providers').first();
  try { await providersHeading.waitFor({ timeout: 15000 }); } catch { /* reported below */ }
  if (await providersHeading.count()) {
    await scrollTo(providersHeading);
    await shoot('express-provider-results', 'Microsoft connection — provider registration results, one line per provider', [
      await badgeAt(providersHeading, 'ADDED', 'NEW: one line per provider, chosen from what Azure actually answered — “is not registered” only from a valid read; a lost answer says “a register request may have been sent”; a refusal names who can finish it.'),
      await badgeAt(page.getByText(/registration was refused/).first(), 'ADDED', 'A refused registration names who can usually finish it (an Owner or Contributor) and that an Azure Policy or a deny assignment can still block it.'),
    ]);
  } else fail('provider-refused scenario did not show the provider results after confirming the grant');

  // SCREEN 3a — completion found a connection for the same target already saved.
  await open(`${BASE}accounts?attempt=ea-superseded-demo`, 'healthy', 'Already connected');
  await scrollTo(page.getByText('Already connected').first());
  await shoot('express-superseded', 'Microsoft connection — a connection for the same target is already saved', [
    await badgeAt(page.getByText('Already connected').first(), 'ADDED', 'NEW outcome: two setups for one subscription and resource group overlapped and the other one’s connection is already saved; nothing else is needed (no second account is ever created).'),
  ]);

  // SCREEN 3b — another setup only took over; this one stays finishable.
  await open(`${BASE}accounts?attempt=ea-taken-over-demo`, 'healthy', 'Another setup took over');
  await scrollTo(page.getByText('Another setup took over').first());
  await shoot('express-taken-over', 'Microsoft connection — another setup took over and may not have finished', [
    await badgeAt(page.getByText('Another setup took over').first(), 'ADDED', 'NEW outcome: another setup took over after this one ran out of time and has saved nothing yet. It may still fail, so this one keeps “Finish setup”.'),
  ]);

  // SCREEN 4 — the accounts screen marks (scenario express-upgrade).
  await open(BASE, 'express-upgrade', 'Boxes');
  await page.getByRole('navigation').getByText('Cloud accounts').first().click();
  await page.getByText('Permissions need updating').first().waitFor({ timeout: 15000 });
  await scrollTo(page.getByText('Permissions need updating').first());
  await shoot('accounts-express-marks', 'Cloud accounts — what an older Microsoft connection needs', [
    await badgeAt(page.getByText('Permissions need updating').first(), 'ADDED', 'NEW mark: the connection’s confirmed permissions do not include creating and deleting boxes or registering providers. An Azure administrator signs in again and approves the current permissions.'),
    await badgeAt(page.getByText('Azure setup incomplete').first(), 'ADDED', 'NEW mark: the permissions are current but a provider is not confirmed registered; each provider’s own line says why, with “Finish Azure setup”.'),
    await badgeAt(page.getByText(/covers a whole subscription/).first(), 'ADDED', 'A connection to a whole subscription cannot be updated in place (owner answer SCOPE=RG): connect again and choose a resource group.'),
  ]);

  // SCREEN 5 — the create wizard's reason for such an account.
  await open(BASE, 'express-upgrade', 'Boxes');
  await page.getByRole('navigation').getByText('Create box').first().click();
  await page.getByText(/Live create on this account/).first().waitFor({ timeout: 15000 });
  await scrollTo(page.getByText(/Live create on this account/).first());
  await shoot('create-express-reason', 'Create box — why Live create is not available on an older Microsoft connection', [
    await badgeAt(page.getByText(/Live create on this account/).first(), 'ADDED', 'NEW: the wizard says why a real create cannot run on this account (its confirmed permissions do not include box creation) instead of letting it fail at the first Azure write.'),
  ]);

  // SCREEN 6 — discovery says this administrator cannot grant the roles (scenario admin-required).
  await open(`${BASE}accounts?attempt=ea-review-demo`, 'admin-required', 'cannot create and assign the required roles');
  await scrollTo(page.getByText(/cannot create and assign the required roles/).first());
  await shoot('express-admin-required', 'Microsoft connection — this administrator cannot grant the roles', [
    await badgeAt(page.getByText(/cannot create and assign the required roles/).first(), 'ADDED', 'NEW: discovery says this administrator cannot grant the roles; Confirm is disabled with that reason (never a dead button) and a link for another administrator is offered.'),
  ]);

  writeFileSync(join(OUT, 'manifest.json'), JSON.stringify({ generatedAt: new Date().toISOString(), plan: 'GRANT-1', screens: manifest, problems }, null, 2));
  const index = ['<!doctype html><meta charset="utf-8"><title>GRANT-1 what is new</title><body style="font-family:system-ui;background:#f4f5f7;margin:16px">',
    '<h1>GRANT-1 — what is new on the screens</h1>',
    ...manifest.map((m) => `<h2>${m.screen}</h2><img src="${m.file}" style="max-width:100%;border:1px solid #ccc">`), '</body>'].join('\n');
  writeFileSync(join(OUT, 'index.html'), index);
  // render every SVG back to PNG and look at it (§1.3)
  for (const m of manifest) {
    // inline the SVG and screenshot the element (the method gate-b-box-lifecycle.mjs uses; a full-page file:// shot timed out)
    const svg = readFileSync(join(OUT, m.file), 'utf8');
    const p2 = await ctx.newPage();
    await p2.setContent(`<!doctype html><html><body style="margin:0">${svg}</body></html>`, { waitUntil: 'networkidle' });
    const el = await p2.$('svg');
    const bb = await el.boundingBox();
    await p2.setViewportSize({ width: Math.min(4000, Math.ceil(bb.width)), height: Math.min(4000, Math.ceil(bb.height)) });
    await el.screenshot({ path: join(OUT, m.file.replace('.svg', '.render.png')) });
    m.reviewedRender = true;
    await p2.close();
  }
  writeFileSync(join(OUT, 'manifest.json'), JSON.stringify({ generatedAt: new Date().toISOString(), plan: 'GRANT-1', screens: manifest, problems }, null, 2));
} finally {
  await browser?.close();
  try { process.kill(-vite.pid); } catch { /* already gone */ }
}
if (problems.length) { console.log(`✗ ${problems.length} problem(s)`); process.exit(1); }
console.log(`✓ ${manifest.length} screens, ${manifest.reduce((n, m) => n + m.badges, 0)} badges → ${OUT}`);
