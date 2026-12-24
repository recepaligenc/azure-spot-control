// Focused §4.5 (axe colour-contrast, GATING) + §4.4 (eyes-on screenshot) audit of the SaaS proactive alerts banner
// (SaasAlertsBanner). The main harness (check.mjs) runs in the 'healthy' scenario where the banner is QUIET (renders
// null), so it never exercises the banner's alert colours. This companion drives the alert-bearing scenarios so every
// severity/category the banner renders (critical red-light, warning orange-filled+black, info blue-light, and the
// dismiss control) is contrast-checked and captured. Reuses check.mjs's server+Chrome+axe pattern. Own port (5181).
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const AXE_PATH = require.resolve('axe-core/axe.min.js');
const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome';
const PORT = Number(process.env.BANNER_PORT || 5181);
const BASE = `http://localhost:${PORT}/`;
const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, '__screens__');
mkdirSync(OUT, { recursive: true });

// Each scenario forces a distinct set of banner alerts (see the /mt/alerts mock handler).
const SCENARIOS = ['over-budget', 'near-budget', 'error', 'capacity', 'quota'];
const failures = [];
const fail = (m) => { failures.push(m); console.log('  ✗', m); };

async function waitForServer(timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { const r = await fetch(BASE); if (r.ok) return; } catch { /* not up */ }
    await new Promise((res) => setTimeout(res, 500));
  }
  throw new Error('dev server did not start');
}

const vite = spawn('vite', [ '--port', String(PORT), '--strictPort'], {
  env: { ...process.env, VITE_MOCK: '1' }, detached: true, stdio: 'ignore',
});

let browser;
try {
  await waitForServer();
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  for (const sc of SCENARIOS) {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    try {
      await page.goto(BASE, { waitUntil: 'load' });
      await page.waitForTimeout(400);
      await page.evaluate((s) => { localStorage.setItem('mock.role', 'admin'); localStorage.setItem('mock.scenario', s); }, sc);
      await page.reload({ waitUntil: 'load' });
      await page.waitForTimeout(1200);
      // The banner is a cross-page region at the top of <main>; it MUST render alerts in these scenarios.
      const banner = page.getByRole('region', { name: 'Active alerts' });
      const shown = await banner.first().isVisible().catch(() => false);
      if (!shown) { fail(`${sc}: banner region 'Active alerts' not visible — expected alerts in this scenario`); continue; }
      const count = await banner.getByRole('listitem').count().catch(() => 0);
      const alertRoles = await page.evaluate(() => document.querySelectorAll('[role="region"][aria-label="Active alerts"] [role="alert"], [role="region"][aria-label="Active alerts"] .mantine-Alert-root').length);
      // axe colour-contrast SCOPED to the banner region (the AA floor, 4.5:1 normal / 3:1 large).
      await page.addScriptTag({ path: AXE_PATH });
      const axeRes = await page.evaluate(() =>
        window.axe.run('[role="region"][aria-label="Active alerts"]', { runOnly: { type: 'rule', values: ['color-contrast'] } })
          .then((r) => r.violations.map((v) => ({ id: v.id, impact: v.impact, n: v.nodes.length, target: v.nodes[0]?.target?.join(' ') || '?', help: v.help }))));
      for (const v of axeRes.filter((v) => v.impact === 'serious' || v.impact === 'critical'))
        fail(`${sc}: axe [${v.impact}] ${v.id} (${v.n}) @${v.target} — ${v.help}`);
      // Full a11y (structural) scoped to the banner too — roles/ARIA/focusability.
      const axeAll = await page.evaluate(() =>
        window.axe.run('[role="region"][aria-label="Active alerts"]', { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa'] } })
          .then((r) => r.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => `${v.id}[${v.impact}×${v.nodes.length}]`)));
      if (axeAll.length) fail(`${sc}: axe structural — ${axeAll.join(', ')}`);
      await banner.first().screenshot({ path: join(OUT, `banner-${sc}.png`) }).catch(async () => {
        await page.screenshot({ path: join(OUT, `banner-${sc}-full.png`) });
      });
      if (!failures.some((f) => f.startsWith(sc))) console.log(`  ✓ ${sc}: banner shown (${alertRoles} alert(s)), contrast+structural AA clean`);
    } catch (e) {
      fail(`${sc}: ${String(e).split('\n')[0]}`);
    } finally {
      await ctx.close();
    }
  }
} finally {
  if (browser) await browser.close();
  try { process.kill(-vite.pid, 'SIGTERM'); } catch { /* gone */ }
}

if (failures.length) { console.log(`\n✗ banner audit FAILED (${failures.length})`); process.exit(1); }
console.log(`\n✓ banner audit passed: ${SCENARIOS.length} alert scenarios × axe colour-contrast (GATING) + structural WCAG2A/AA, scoped to the banner region. Screenshots → visual/__screens__/banner-*.png for the §4.4 eyes-on.`);
