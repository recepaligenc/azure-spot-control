// Quick verification: does selecting each Step-0 credential-model card transition to the CORRECT screen?
// Drives the REAL app bundle on mock data (the same components the deployed prod build serves) and asserts:
//   WIF card  → the graduated-tier / cloud / "Review least-privilege role" flow
//   SP  card  → the Service-Principal form ("Register service principal" + the client-id field)
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome';
const PORT = Number(process.env.VISUAL_PORT || 5182);
const BASE = `http://localhost:${PORT}/`;
const HERE = dirname(fileURLToPath(import.meta.url));

async function waitForServer(t = 40000) {
  const d = Date.now() + t;
  while (Date.now() < d) { try { if ((await fetch(BASE)).ok) return; } catch {} await new Promise((r) => setTimeout(r, 500)); }
  throw new Error('dev server did not start');
}
const vite = spawn('vite', [ '--port', String(PORT), '--strictPort'], { env: { ...process.env, VITE_MOCK: '1' }, detached: true, stdio: 'ignore' });
const results = [];
let browser;
try {
  await waitForServer();
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await ctx.newPage();
  await page.goto(BASE, { waitUntil: 'load' });
  await page.evaluate(() => { localStorage.setItem('mock.role', 'admin'); localStorage.setItem('mock.scenario', 'healthy'); });
  await page.reload({ waitUntil: 'load' });
  await page.waitForTimeout(800);
  const main = page.getByRole('main');
  await page.getByRole('navigation', { name: 'Primary' }).getByText('Cloud accounts').first().click();
  await main.getByText('Cloud accounts').first().waitFor({ timeout: 10000 });

  const openStep0 = async () => {
    await main.getByRole('button', { name: /Connect (another|your first) account/ }).click();
    const d = page.getByRole('dialog');
    await d.getByRole('button', { name: /Workload Identity Federation/ }).waitFor({ timeout: 8000 });
    return d;
  };

  // 1) WIF card → the graduated flow (Cloud selector + tier + "Review least-privilege role")
  {
    const d = await openStep0();
    await d.getByRole('button', { name: /Workload Identity Federation/ }).click();
    const ok = await d.getByRole('button', { name: /Review least-privilege role/ }).isVisible().catch(() => false)
      && await d.getByText('Which account?').isVisible().catch(() => false);
    results.push(['WIF card → graduated tier / cloud / Review-role screen', ok]);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
  }
  // 2) SP card → the Service-Principal form (client-id field + Register button + vault banner)
  {
    const d = await openStep0();
    await d.getByRole('button', { name: /Service Principal/ }).click();
    const ok = await d.getByText('Service Principal — Azure').isVisible().catch(() => false)
      && await d.getByLabel('Client (application) id (GUID)').isVisible().catch(() => false)
      && await d.getByRole('button', { name: /Register service principal/ }).isVisible().catch(() => false);
    results.push(['SP card → Service-Principal form (client-id + Register)', ok]);
    // and the Back button returns to Step-0 (both cards visible again)
    await d.getByRole('button', { name: /^← Back$/ }).first().click();
    const back = await d.getByRole('button', { name: /Workload Identity Federation/ }).isVisible().catch(() => false)
      && await d.getByRole('button', { name: /Service Principal/ }).isVisible().catch(() => false);
    results.push(['SP form → ← Back returns to the Step-0 choice', back]);
  }
} finally {
  if (browser) await browser.close();
  try { process.kill(-vite.pid); } catch {}
}
let allOk = true;
for (const [name, ok] of results) { console.log(`  ${ok ? '✓' : '✗'} ${name}`); if (!ok) allOk = false; }
console.log(allOk ? '\n✓ Both Step-0 selections transition to the correct screen.' : '\n✗ A transition failed.');
process.exit(allOk ? 0 : 1);
