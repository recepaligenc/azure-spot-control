import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
const require = createRequire(resolve(process.cwd(), 'package.json'));

test('an oversized bounded collection is refused before evaluating attacker-controlled elements', () => {
  const { z } = require('zod');
  let evaluated = 0;
  const schema = z.array(z.preprocess(value => { evaluated++; return value; }, z.string())).max(8);
  const result = schema.safeParse(Array(10000).fill(42));
  assert.equal(result.success, false);
  assert.equal(evaluated, 0);
  assert.equal(result.error.issues.length, 1);
});

test('an IPv4-mapped IPv6 trust subnet cannot trust arbitrary IPv4 clients', () => {
  const proxyaddr = require('proxy-addr');
  const shortMapped = proxyaddr.compile('::ffff:10.0.0.0/8');
  assert.equal(shortMapped('203.0.113.9'), false);
  const correctMapped = proxyaddr.compile('::ffff:10.0.0.0/104');
  assert.equal(correctMapped('10.1.2.3'), true);
  assert.equal(correctMapped('203.0.113.9'), false);
});

test('a compressed body with trailing garbage cannot crash the HTTP process', () => {
  // Run the malformed body in a disposable process: the vulnerable parser throws
  // asynchronously after its response, so an assertion on HTTP status alone misses it.
  const probe = String.raw`
    const http = require('node:http'), zlib = require('node:zlib');
    const express = require('express');
    const app = express(); app.use(express.json());
    app.post('/', (req, res) => res.json({ ok: true }));
    app.use((err, req, res, next) => res.status(400).end());
    const server = app.listen(0, '127.0.0.1', async () => {
      const port = server.address().port;
      const send = body => new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/',
          headers: { 'content-type': 'application/json', 'content-encoding': 'gzip', 'content-length': body.length } },
          res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
        req.on('error', reject); req.end(body);
      });
      try {
        await send(Buffer.concat([zlib.gzipSync('{}'), Buffer.from('trailing-garbage')]));
        await new Promise(resolve => setTimeout(resolve, 100));
        if (await send(zlib.gzipSync('{}')) !== 200) throw Error('server no longer handles valid requests');
        server.close(() => process.exit(0));
      } catch (err) { console.error(err); server.close(() => process.exit(1)); }
    });
  `;
  const result = spawnSync(process.execPath, ['-e', probe], { cwd: process.cwd(), timeout: 10000, encoding: 'utf8' });
  assert.equal(result.error, undefined, String(result.error));
  assert.equal(result.status, 0, result.stderr);
});
