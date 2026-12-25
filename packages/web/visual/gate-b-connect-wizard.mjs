// GATE-B annotated "what's-new" diff generator (§8 Phase-1) for the Connect-account wizard credential-model reshape
// (R3.5, design/CONNECT-WIZARD-CREDENTIAL-MODELS.md). Drives the REAL app on mock data (VITE_MOCK), captures each
// CHANGED screen/state as a PNG, MEASURES the changed controls' bounding boxes (so badge coords are real, not guessed),
// and emits a self-contained badge-annotated SVG per screen (base64-embedded PNG + numbered badge + connector +
// labelled callout naming the change + why). Writes design/gate-b/manifest.json and an index gallery, then renders
// every SVG back to PNG so badge placement is eyeballed (§1.3). FAILS LOUD on an empty spec / zero badges / missing
// label / out-of-bounds coord (a token artifact that isn't a real diff must not pass).
//
// Run: CHROME_BIN=/usr/bin/google-chrome pnpm --filter @idlezero/web exec node visual/gate-b-connect-wizard.mjs
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome';
const PORT = Number(process.env.VISUAL_PORT || 5181);
const BASE = `http://localhost:${PORT}/`;
const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, '..', '..', '..', 'design', 'gate-b');
mkdirSync(OUT, { recursive: true });
const VP = { width: 1440, height: 1200 }; // tall so a full modal fits in the capture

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

// Build a badge-annotated SVG: embed the PNG (base64) at natural size, then for each change draw a numbered badge at
// its fractional {fx,fy} (resolution-independent), a connector to a callout box on the right rail, and the label.
function annotatedSvg(pngBuf, w, h, badges, title) {
  const b64 = pngBuf.toString('base64');
  const railX = w + 24;
  const railW = 560;
  const totalW = w + 24 + railW + 24;
  const totalH = Math.max(h, 80 + badges.length * 92) + 48;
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
    const cy = 70 + i * 92;
    const color = bd.kind === 'ADDED' ? '#2f9e44' : bd.kind === 'MODIFIED' ? '#1971c2' : bd.kind === 'REMOVED' ? '#e03131' : '#f08c00';
    // connector
    parts.push(`<line x1="${px}" y1="${py}" x2="${railX}" y2="${cy}" stroke="${color}" stroke-width="1.5" stroke-dasharray="4 3"/>`);
    // badge on the control
    parts.push(`<circle cx="${px}" cy="${py}" r="13" fill="${color}" stroke="#fff" stroke-width="2"/>`);
    parts.push(`<text x="${px}" y="${py + 5}" font-size="15" font-weight="700" fill="#fff" text-anchor="middle">${n}</text>`);
    // callout
    parts.push(`<rect x="${railX}" y="${cy - 22}" width="${railW}" height="80" rx="8" fill="#fff" stroke="${color}" stroke-width="1.5"/>`);
    parts.push(`<circle cx="${railX + 20}" cy="${cy}" r="12" fill="${color}"/>`);
    parts.push(`<text x="${railX + 20}" y="${cy + 5}" font-size="14" font-weight="700" fill="#fff" text-anchor="middle">${n}</text>`);
    parts.push(`<text x="${railX + 42}" y="${cy - 2}" font-size="13" font-weight="700" fill="${color}">${bd.kind}</text>`);
    // label (wrap ~62 chars/line)
    const words = bd.label.split(' ');
    let line = '', ln = 0;
    const flush = () => { parts.push(`<text x="${railX + 42}" y="${cy + 16 + ln * 16}" font-size="12.5" fill="#343a40">${line.trim()}</text>`); ln++; line = ''; };
    for (const wd of words) { if ((line + ' ' + wd).length > 62) flush(); line += ' ' + wd; }
    if (line.trim()) flush();
  });
  parts.push(`</svg>`);
  return parts.join('\n');
}

// Validate a badge spec is REAL: non-empty, every badge has a label + kind + in-bounds fractional coords.
function validateBadges(screenName, badges) {
  if (!badges.length) { fail(`${screenName}: ZERO badges — an un-annotated screenshot is not a diff`); return; }
  for (const [i, b] of badges.entries()) {
    if (!b.label || !b.label.trim()) fail(`${screenName} badge#${i + 1}: missing label`);
    if (!['ADDED', 'MODIFIED', 'REMOVED', 'EXPOSED'].includes(b.kind)) fail(`${screenName} badge#${i + 1}: bad kind ${b.kind}`);
    if (!(b.fx >= 0 && b.fx <= 1 && b.fy >= 0 && b.fy <= 1)) fail(`${screenName} badge#${i + 1}: out-of-bounds coord (${b.fx},${b.fy})`);
  }
}

const vite = spawn('vite', [ '--port', String(PORT), '--strictPort'], {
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

  // Fractional box of a located element within the captured image (natural CSS px == screenshot px at dpr 1).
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

  // ── Navigate to Cloud accounts ──
  const nav = page.getByRole('navigation', { name: 'Primary' });
  await nav.getByText('Cloud accounts').first().click();
  const main = page.getByRole('main');
  await main.getByText('Cloud accounts').first().waitFor({ timeout: 10000 });
  await page.waitForTimeout(600);

  // SCREEN 1 — the Accounts LIST (changed: Identity column shows the credential model; header copy source-neutral).
  {
    const badges = [
      await badgeAt(page.getByText('SP · client secret (vaulted)').first(), 'ADDED', 'Identity column now shows each account’s CREDENTIAL MODEL, derived from `source` (SP · client secret / SP · certificate / Federated). A vaulted SP account is now visible + distinguishable from secret-less WIF.'),
      await badgeAt(main.getByText(/Identities are least-privilege and revocable/).first(), 'MODIFIED', 'Header copy is now SOURCE-NEUTRAL: “WIF (secret-less) OR a service principal we vault” — the old “secret-less” claim was wrong once an SP account can be vaulted (§5.3 honesty).'),
    ].filter(Boolean);
    const png = await page.screenshot();
    validateBadges('accounts-list', badges);
    writeFileSync(join(OUT, 'accounts-list.svg'), annotatedSvg(png, VP.width, VP.height, badges, 'Cloud accounts — list (credential model surfaced)'));
    manifest.push({ screen: 'accounts-list', file: 'accounts-list.svg', badges: badges.length, changes: badges.map((b) => `${b.kind}: ${b.label}`), reviewedRender: false });
  }

  // Open the wizard → SCREEN 2: Step-0 credential-model choice (NEW).
  await main.getByRole('button', { name: /Connect another account/ }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: /Workload Identity Federation/ }).waitFor({ timeout: 8000 });
  await page.waitForTimeout(300);
  {
    const badges = [
      await badgeAt(dialog.getByRole('button', { name: /Workload Identity Federation/ }), 'ADDED', 'NEW Step-0 card: Workload Identity Federation — secret-less, RECOMMENDED (no per-account customer secret/cert for us to store). Routes into the existing IaC/consent flow, unchanged.'),
      await badgeAt(dialog.getByRole('button', { name: /Service Principal/ }), 'ADDED', 'NEW Step-0 card: Service Principal — the model that never surfaced before. Register an existing app registration’s client secret or certificate; we vault it org+user-scoped.'),
    ].filter(Boolean);
    const png = await page.screenshot();
    validateBadges('wizard-step0-choice', badges);
    writeFileSync(join(OUT, 'wizard-step0-choice.svg'), annotatedSvg(png, VP.width, VP.height, badges, 'Connect wizard — Step 0: credential-model choice (NEW)'));
    manifest.push({ screen: 'wizard-step0-choice', file: 'wizard-step0-choice.svg', badges: badges.length, changes: badges.map((b) => `${b.kind}: ${b.label}`), reviewedRender: false });
  }

  // Click Service Principal → SCREEN 3: the SP form (NEW).
  await dialog.getByRole('button', { name: /Service Principal/ }).click();
  await dialog.getByText('Service Principal — Azure').waitFor({ timeout: 8000 });
  await page.waitForTimeout(300);
  {
    const badges = [
      await badgeAt(dialog.getByLabel('Client (application) id (GUID)'), 'ADDED', 'NEW SP identity form: name · subscription · tenant · client id, each GUID-validated with the EXACT backend grammar (CreateMtAccountDto), so mock↔real is a seam flip.'),
      await badgeAt(dialog.getByRole('radio', { name: 'Secret' }).first(), 'ADDED', 'NEW credential-method choice: Secret | Certificate (PEM). Secret → masked input + a REQUIRED expiry (false-healthy guard, F4). Cert → PEM with an unencrypted private key (validateSpCertPem).'),
      await badgeAt(dialog.getByText(/We vault your credential/).first(), 'ADDED', 'NEW honesty banner: the secret/cert is stored ENCRYPTED IN OUR VAULT, org+user-scoped — never logged; “prefer WIF if you’d rather we hold no secret” (§5.3, never imply not-held).'),
      await badgeAt(dialog.getByText(/Grant the service principal a least-privilege role/).first(), 'ADDED', 'NEW least-privilege ROLE ARTIFACT (domain pass): the EXACT Azure actions to grant (VM read/instanceView/start/deallocate + CostManagement query) scoped to the managed resource group — the operator grants it in THEIR portal; we never grant ourselves access.'),
    ].filter(Boolean);
    const png = await page.screenshot();
    validateBadges('wizard-sp-form', badges);
    writeFileSync(join(OUT, 'wizard-sp-form.svg'), annotatedSvg(png, VP.width, VP.height, badges, 'Connect wizard — Service Principal form (NEW)'));
    manifest.push({ screen: 'wizard-sp-form', file: 'wizard-sp-form.svg', badges: badges.length, changes: badges.map((b) => `${b.kind}: ${b.label}`), reviewedRender: false });
  }

  // Fill + register → SCREEN 4: the honest "registered — not verified" result (NEW).
  const G = '11111111-1111-1111-1111-111111111111';
  await dialog.getByLabel('Account name').fill('contoso-dev');
  await dialog.getByLabel('Subscription id (GUID)').fill(G);
  await dialog.getByLabel('Tenant id (GUID)').fill(G);
  await dialog.getByLabel('Client (application) id (GUID)').fill(G);
  await dialog.getByLabel('Client secret').fill('the-secret-value');
  await dialog.getByLabel('Secret expiry').fill('2027-01-01');
  await dialog.getByRole('button', { name: /Register service principal/ }).click();
  await dialog.getByText(/access not yet verified/).waitFor({ timeout: 8000 });
  await page.waitForTimeout(300);
  {
    const badges = [
      await badgeAt(dialog.getByText(/access not yet verified/).first(), 'ADDED', 'NEW honest result state: “Credential registered — access not yet verified”. Storing the credential is NOT the same as verifying RBAC — the wizard says so rather than a false “connected”.'),
      await badgeAt(dialog.getByRole('button', { name: /Verify it signs in/ }), 'ADDED', 'NEW live SIGN-IN probe (renamed from “permission check” per the domain pass — it proves the credential AUTHENTICATES, not that its RBAC scope is least-privilege, which is explicitly deferred). Owner-verify; honest failure without live Azure.'),
    ].filter(Boolean);
    const png = await page.screenshot();
    validateBadges('wizard-sp-result', badges);
    writeFileSync(join(OUT, 'wizard-sp-result.svg'), annotatedSvg(png, VP.width, VP.height, badges, 'Connect wizard — SP result: honest “registered, not verified” (NEW)'));
    manifest.push({ screen: 'wizard-sp-result', file: 'wizard-sp-result.svg', badges: badges.length, changes: badges.map((b) => `${b.kind}: ${b.label}`), reviewedRender: false });
  }

  // ── Render every generated SVG back to PNG and eyeball badge placement (§1.3 — not just "the file exists"). ──
  for (const m of manifest) {
    const svg = readFileSync(join(OUT, m.file), 'utf8');
    const p2 = await ctx.newPage();
    await p2.setContent(`<!doctype html><html><body style="margin:0">${svg}</body></html>`, { waitUntil: 'networkidle' });
    const el = await p2.$('svg');
    const bb = await el.boundingBox();
    await p2.setViewportSize({ width: Math.ceil(bb.width), height: Math.ceil(bb.height) });
    await el.screenshot({ path: join(OUT, m.file.replace('.svg', '.rendered.png')) });
    await p2.close();
    m.reviewedRender = true;
  }

  // Index gallery.
  const gallery = ['<!doctype html><meta charset="utf-8"><title>GATE-B — Connect wizard reshape</title>',
    '<body style="font-family:system-ui;max-width:1600px;margin:24px auto;padding:0 16px">',
    '<h1>GATE-B annotated diff — Connect-account wizard credential-model reshape (R3.5)</h1>',
    '<p>Each changed screen on mock data, with numbered badges marking what was ADDED / MODIFIED since the last approved design. Design: <code>design/CONNECT-WIZARD-CREDENTIAL-MODELS.md</code>.</p>',
    ...manifest.map((m) => `<h2>${m.screen} — ${m.badges} change(s)</h2><img src="${m.file.replace('.svg', '.rendered.png')}" style="max-width:100%;border:1px solid #ccc">`),
    '</body>'];
  writeFileSync(join(OUT, 'index.html'), gallery.join('\n'));
  writeFileSync(join(OUT, 'manifest.json'), JSON.stringify({ generatedFor: 'R3.5 connect-wizard credential-model reshape', screens: manifest }, null, 2) + '\n');

  console.log(`\nGATE-B diff: ${manifest.length} changed screens, ${manifest.reduce((a, m) => a + m.badges, 0)} badges → design/gate-b/`);
  manifest.forEach((m) => console.log(`  ✓ ${m.screen}: ${m.badges} badges (rendered-back: ${m.reviewedRender})`));
} finally {
  if (browser) await browser.close();
  try { process.kill(-vite.pid); } catch { /* already gone */ }
}

if (problems.length) { console.log(`\n✗ GATE-B diff FAILED: ${problems.length} problem(s)`); process.exit(1); }
console.log('\n✓ GATE-B annotated diff generated + rendered-back (every screen has real badges + labels).');
