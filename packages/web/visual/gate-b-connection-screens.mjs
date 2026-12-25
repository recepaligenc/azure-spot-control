// GATE-B annotated "what's-new" diff generator for the CONNECTION SCREENS concept-A reshape
// (GATE-B1 pick "A" 2026-07-04, design/gate-b1/connection-screens/). Same fail-loud contract as
// gate-b-connect-wizard.mjs: drives the REAL app on mock data, measures real bounding boxes,
// emits badge-annotated SVGs + manifest + index, renders every SVG back to PNG (§1.3).
// Run: CHROME_BIN=/usr/bin/google-chrome yarn workspace @idlezero/web exec node visual/gate-b-connection-screens.mjs
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome';
const PORT = Number(process.env.VISUAL_PORT || 5182);
const BASE = `http://localhost:${PORT}/`;
const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, '..', '..', '..', 'design', 'gate-b-conn-a');
mkdirSync(OUT, { recursive: true });
const VP = { width: 1440, height: 1200 };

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

function annotatedSvg(pngBuf, w, h, badges, title) {
  const b64 = pngBuf.toString('base64');
  const railX = w + 24;
  const railW = 560;
  const totalW = w + 24 + railW + 24;
  // dynamic callout heights — long labels must never clip at the box edge (GATE-B build-3)
  const lineCounts = badges.map((bd) => Math.max(2, Math.ceil(bd.label.length / 58)));
  const boxTops = [];
  let accTop = 48;
  for (const lc of lineCounts) { boxTops.push(accTop); accTop += lc * 16 + 48; }
  const totalH = Math.max(h, accTop) + 48;
  const parts = [];
  parts.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${totalW}" height="${totalH}" viewBox="0 0 ${totalW} ${totalH}" font-family="system-ui, sans-serif">`);
  parts.push(`<rect width="${totalW}" height="${totalH}" fill="#f4f5f7"/>`);
  parts.push(`<text x="16" y="30" font-size="18" font-weight="700" fill="#1a1b1e">${title}</text>`);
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
    const flush = () => { parts.push(`<text x="${railX + 42}" y="${cy + 16 + ln * 16}" font-size="12.5" fill="#343a40">${line.trim()}</text>`); ln++; line = ''; };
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
  await page.goto(BASE, { waitUntil: 'load' });
  await page.evaluate(() => { localStorage.setItem('mock.role', 'admin'); localStorage.setItem('mock.scenario', 'healthy'); });
  await page.reload({ waitUntil: 'load' });
  await page.waitForTimeout(900);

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

  const nav = page.getByRole('navigation', { name: 'Primary' });
  await nav.getByText('Cloud accounts').first().click();
  const main = page.getByRole('main');
  await main.getByText('Cloud accounts').first().waitFor({ timeout: 10000 });
  await page.waitForTimeout(600);

  // SCREEN 1 — the reshaped LIST (concept A).
  await shoot('accounts-list', 'Cloud accounts — list (concept A: one state vocabulary · role@scope · state-matched actions)', [
    await badgeAt(main.getByText('connected').first(), 'MODIFIED', 'ONE state vocabulary (AUDIT F3/F5): chips now say connected / broken: sign-in / broken: secret expired / expires soon / broken: role / unverified / verifying… — the coarse healthDetail badge that collapsed distinct states is gone.'),
    await badgeAt(main.getByText('Role @ scope').first(), 'REMOVED', 'The retired “Access tier” column is REMOVED (AUDIT F1, settled decision: the granted role at its scope IS the connection) — replaced by the cloud-aware Role @ scope column (Azure: VM Contributor @ rg/subscription; AWS/GCP: least-privilege role, never Azure copy).'),
    await badgeAt(main.getByRole('button', { name: 'Manage' }).first(), 'MODIFIED', 'State-matched row action (AUDIT F2/F3): Fix ONLY for broken states (orange), Verify for unverified rows (runs the probe IN PLACE — the chip turns “verifying…”, AUDIT F4), Manage for healthy/expiring (maintenance is not repair).'),
    await badgeAt(page.getByRole('button', { name: /^Open / }).first(), 'EXPOSED', 'The account NAME is now a trigger → opens the NEW connection DETAIL PAGE (concept A: the connection gets a durable home — captured next).'),
  ]);

  // SCREEN 2 — the NEW connection detail page (behind the name trigger).
  await page.getByRole('button', { name: /^Open / }).first().click();
  await main.getByText('Health — the three checks').waitFor({ timeout: 8000 });
  await page.waitForTimeout(400);
  await shoot('account-detail', 'Connection detail — the NEW durable home (concept A, picked at GATE B1)', [
    await badgeAt(main.getByText('Health — the three checks').first(), 'ADDED', 'NEW screen: the connection’s HOME. One question on screen — “is this connection ok, and if not, fix it here”: the 3-check panel (signs-in · reads VMs at the scope · billed-cost access) is always visible; a broken check carries its own Fix.'),
    await badgeAt(main.getByRole('button', { name: 'Verify now' }), 'ADDED', 'In-place live probe: Verify now re-runs the sign-in/role checks; the propagation retry state lives on the PAGE/account, not inside a modal (AUDIT F4).'),
    await badgeAt(main.getByRole('button', { name: 'Connection details' }), 'ADDED', 'Low-density bar (§4.0 owner rule): identity · credential · scope · role and Settings (rename · groups · remove) are COLLAPSED — secondary detail behind progressive disclosure.'),
  ]);
  await main.getByRole('button', { name: 'Back to accounts' }).click();
  await main.getByText('Role @ scope').first().waitFor({ timeout: 8000 });

  // SCREEN 3 — Manage on a healthy vaulted-SP account: ACCOUNT frame + typed-name Remove.
  await page.getByRole('row', { name: /contoso-dev/ }).getByRole('button', { name: 'Manage' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByText(/Manage contoso-dev/).waitFor({ timeout: 8000 });
  await page.waitForTimeout(400);
  await shoot('manage-account-frame', 'Manage a healthy account — administration is NOT diagnosis (AUDIT F2) + typed-name Remove (F8)', [
    await badgeAt(dialog.getByText(/Manage contoso-dev/).first(), 'MODIFIED', 'A HEALTHY account’s Manage now opens the “ACCOUNT / Manage {name}” frame — the “DIAGNOSIS / What’s wrong” framing appears ONLY when something is actually broken (AUDIT F2: administration is not pathology).'),
    await badgeAt(dialog.getByLabel(/Type “contoso-dev” to confirm/), 'ADDED', 'Typed-name confirmation on the irreversible Remove (owner rule 2026-07-04, AUDIT F8): the user re-types the exact account name, the button stays DISABLED until it matches, consequences listed up front. Same pattern on the WIF Offboard.'),
  ]);
  await dialog.getByRole('button', { name: 'Close' }).click();

  // SCREEN 4 — WIF connect: first frame after the credential-model choice — tier picker RETIRED.
  await main.getByRole('button', { name: /Connect another account/ }).click();
  await dialog.getByRole('button', { name: /Workload Identity Federation/ }).waitFor({ timeout: 8000 });
  await dialog.getByRole('button', { name: /Workload Identity Federation/ }).click();
  await dialog.getByText(/Which account\?/).waitFor({ timeout: 8000 });
  await page.waitForTimeout(300);
  await shoot('wif-account-step', 'WIF connect — first frame: the graduated Access-tier picker is RETIRED (AUDIT F1)', [
    await badgeAt(dialog.getByText(/Which account\?/).first(), 'REMOVED', 'The graduated “Access tier” picker (Read-only + cost / + Start/stop / + Auto-wake) is REMOVED from this frame — the first WIF step now asks ONLY cloud + account identity. “The granted role IS the tier” (settled GATE-B decision).'),
    await badgeAt(dialog.getByRole('button', { name: /Review least-privilege role/ }), 'MODIFIED', 'The single internal grant request is the product’s core promise (manage/power); the no-silent-downgrade honesty flow (partial install → needs-attention → explicit accept) is unchanged and still tested.'),
  ]);

  // Render every SVG back to PNG (§1.3 eyeball).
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

  const gallery = ['<!doctype html><meta charset="utf-8"><title>GATE-B — Connection screens (concept A)</title>',
    '<body style="font-family:system-ui;max-width:1600px;margin:24px auto;padding:0 16px">',
    '<h1>GATE-B annotated diff — Connection screens, concept A (GATE-B1 pick 2026-07-04)</h1>',
    '<p>Each changed screen on mock data with numbered badges. Design authority: <code>design/gate-b1/connection-screens/</code> (AUDIT F1–F8 + picked ALT A).</p>',
    ...manifest.map((m) => `<h2>${m.screen} — ${m.badges} change(s)</h2><img src="${m.file.replace('.svg', '.rendered.png')}" style="max-width:100%;border:1px solid #ccc">`),
    '</body>'];
  writeFileSync(join(OUT, 'index.html'), gallery.join('\n'));
  writeFileSync(join(OUT, 'manifest.json'), JSON.stringify({
    generatedFor: 'connection-screens concept A (GATE-B1 pick, waves CONN-A-1..A-4b)',
    scopeSource: 'no-git workspace: changed-UI-file list enumerated from the wave ledger — SaasAccounts.tsx, SaasAccountDetail.tsx (NEW), ConnectAccountWizard.tsx (manage/diagnose/WIF/remove), TypedNameConfirm.tsx (NEW), ui-model/{connectionState,clusters}.ts (NEW; non-screen: covered by list/detail rows)',
    screens: manifest,
  }, null, 2) + '\n');

  console.log(`\nGATE-B diff: ${manifest.length} changed screens, ${manifest.reduce((a, m) => a + m.badges, 0)} badges → design/gate-b-conn-a/`);
  manifest.forEach((m) => console.log(`  ✓ ${m.screen}: ${m.badges} badges (rendered-back: ${m.reviewedRender})`));
} finally {
  if (browser) await browser.close();
  try { process.kill(-vite.pid); } catch { /* already gone */ }
}

if (problems.length) { console.log(`\n✗ GATE-B diff FAILED: ${problems.length} problem(s)`); process.exit(1); }
console.log('\n✓ GATE-B annotated diff generated + rendered-back (every screen has real badges + labels).');
