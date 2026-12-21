// node --test scripts/home-shell.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';
import { build } from 'vite';

test('only the public shell survives between visits and every session still goes to the network', async t => {
  const worker = readFileSync(new URL('../public/home-shell-sw.js', import.meta.url));
  const [registration] = await build({
    configFile: false, logLevel: 'silent',
    build: {
      write: false,
      lib: { entry: fileURLToPath(new URL('../src/registerHomeShell.ts', import.meta.url)), formats: ['es'] },
    },
  });
  let version = 'first';
  let privateResponse = false;
  const sentCookies = [];
  const server = createServer((req, res) => {
    if (req.url === '/home-shell-sw.js' || req.url === '/assets/index-test.js') {
      res.setHeader('Content-Type', 'text/javascript');
      return res.end(req.url === '/home-shell-sw.js' ? worker : registration.output[0].code);
    }
    if (req.url.startsWith('/api/')) {
      res.setHeader('Cache-Control', 'no-store');
      return res.end('private ' + version);
    }
    const template = req.url === '/index.html';
    if (template) sentCookies.push(req.headers.cookie);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', privateResponse && template ? 'private' : 'public, max-age=0, must-revalidate');
    res.end(`<!doctype html><meta name="nmdd-home-shell" content="1">
      <title>${template ? 'shell' : 'network'} ${version}</title>
      <script type="module" src="/assets/index-test.js"></script>
      <script type="module">
        import { registerHomeShell } from '/assets/index-test.js';
        registerHomeShell();
      </script>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const origin = 'http://127.0.0.1:' + server.address().port;
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.context().addCookies([{ url: origin, name: 'session', value: 'test', httpOnly: true }]);
  const waitForCache = name => expect.poll(() => page.evaluate(async name => {
    const cached = await caches.match('/index.html');
    return name ? (await cached?.text())?.includes('shell ' + name) : !cached;
  }, name), { intervals: [100], timeout: 8000 }).toBe(true);
  const session = () => page.evaluate(() => fetch('/api/auth/session').then(r => r.text()).catch(() => 'offline'));

  await page.goto(origin);
  await page.waitForFunction(() => !!navigator.serviceWorker.controller, null, { timeout: 8000 });
  await waitForCache('first');
  assert.equal(await session(), 'private first');
  version = 'second';
  await page.goto(origin + '/planner');
  assert.equal(page.url(), origin + '/planner');
  assert.equal(await page.title(), 'shell first');
  assert.equal(await session(), 'private second');
  await waitForCache('second');
  await page.goto(origin);
  assert.equal(await page.title(), 'shell second');

  version = 'third';
  await page.reload();
  assert.equal(await page.title(), 'network third', 'retry must bypass stale entry chunks');
  await waitForCache('third');
  for (const route of ['/planner?extra=1', '/notes']) {
    await page.goto(origin + route);
    assert.equal(await page.title(), 'network third');
  }
  await page.context().setOffline(true);
  await page.goto(origin + '/planner');
  assert.equal(await page.title(), 'shell third');
  assert.equal(await session(), 'offline');
  const keys = await page.evaluate(async () => {
    const names = await caches.keys();
    return (await Promise.all(names.map(async name => (await caches.open(name)).keys())))
      .flat().map(request => request.url);
  });
  assert.deepEqual(keys, [origin + '/index.html']);
  await page.context().setOffline(false);
  privateResponse = true;
  await page.goto(origin);
  await waitForCache(null);
  assert.ok(sentCookies.every(cookie => cookie === undefined));
});
