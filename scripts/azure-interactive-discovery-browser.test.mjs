import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { URL } from 'node:url';
import { guardProofRequest } from './azure-interactive-discovery-proof.mjs';
import { interceptExactCallback } from './azure-interactive-provider-smoke.mjs';

const { chromium } = createRequire(import.meta.url)('playwright-core');
const callback = 'https://application.example/api/mt/azure-interactive/callback';
const returned = callback + '?state=local-canary&code=local-canary';

// Local browser boundary tests only: no Microsoft, live application, credential, or token exchange.
async function fixture(t) {
  const received = [];
  let slowStarted;
  const slowRequest = new Promise(resolve => { slowStarted = resolve; });
  const server = createServer((req, res) => {
    received.push(req.url);
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: returned }); res.end();
    } else if (req.url === '/slow') slowStarted();
    else { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<!doctype html><title>Local provider canary</title>'); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let browser, context, boundary;
  t.after(async () => {
    await boundary?.close().catch(() => {});
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  });
  const local = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true,
    args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
  context = await browser.newContext({ serviceWorkers: 'block' });
  let activePage;
  await context.route('**/*', route => guardProofRequest(route, activePage));
  const page = await context.newPage(); activePage = page;
  const deliveries = [];
  boundary = await interceptExactCallback(page, callback, url => { deliveries.push(url); });
  return { page, context, boundary, deliveries, received, local, slowRequest };
}

test('proof blocks first popup requests and still intercepts active-page HTTP redirect callbacks', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  await f.page.goto(f.local + '/start');
  for (const destination of [returned, f.local + '/redirect']) {
    const popup = f.context.waitForEvent('page');
    const rejected = f.context.waitForEvent('requestfailed', { predicate: request => request.url() === destination });
    await f.page.evaluate(url => globalThis.open(url, '_blank'), destination);
    const otherPage = await popup;
    await rejected;
    await otherPage.close();
  }
  assert.equal(f.received.includes('/redirect'), false, 'a popup must be blocked before its first local network request');
  assert.deepEqual(f.deliveries, []);
  await f.page.goto(f.local + '/redirect');
  assert.deepEqual(await f.boundary.completion, { intercepted: true, handlerCompleted: true });
  assert.deepEqual(f.deliveries, [returned]);
  assert.equal(f.received.filter(path => path === '/redirect').length, 1);
  assert.equal(await f.page.title(), 'Microsoft return received');
  assert.equal(new URL(f.page.url()).search, '', 'the fulfilled document removes its canary callback query');
});

test('proof blocks a callback subframe and accepts only the active top-level document', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  await f.page.goto(f.local + '/start');
  const rejected = f.context.waitForEvent('requestfailed', { predicate: request => request.url() === returned });
  await f.page.evaluate(url => {
    const frame = globalThis.document.createElement('iframe'); frame.src = url; globalThis.document.body.append(frame);
  }, returned);
  await rejected;
  assert.deepEqual(f.deliveries, []);
  await f.page.goto(f.local + '/redirect');
  assert.equal((await f.boundary.completion).handlerCompleted, true);
  assert.deepEqual(f.deliveries, [returned]);
});

test('closing during a pending local navigation leaves no completed callback and cleanup is repeatable', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  // Consume navigation failure immediately, just as a live runner must consume its close promise immediately.
  const navigation = f.page.goto(f.local + '/slow').then(() => false, () => true);
  await f.slowRequest;
  await f.page.close();
  assert.equal(await navigation, true);
  await f.boundary.close();
  assert.deepEqual(await f.boundary.completion, { intercepted: false, handlerCompleted: false });
  assert.deepEqual(f.deliveries, []);
  assert.deepEqual(f.received, ['/slow']);
});
