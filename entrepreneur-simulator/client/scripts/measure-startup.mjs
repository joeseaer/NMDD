// After vite build: node scripts/measure-startup.mjs [build-directory]
// No credentials, production APIs or database required.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium } from '@playwright/test';
import { preview } from 'vite';

const outDir = resolve(process.argv[2] || 'dist');
assert(existsSync(resolve(outDir, 'index.html')), 'Run vite build first');
const config = resolve(outDir, 'vercel.json');
const hosting = JSON.parse(readFileSync(existsSync(config) ? config : 'vercel.json', 'utf8'));
const cache = hosting.headers?.find(rule => rule.source === '/assets/(.*)')
  ?.headers.find(header => header.key.toLowerCase() === 'cache-control')?.value;
const lists = [{ id: 'inbox', name: 'Inbox', is_default_inbox: true }];
const task = { id: '1', title: 'Test task', status: 'open', type: 'task', list_id: 'inbox' };
let authenticated = false;

function fixture(url) {
  const { pathname, searchParams } = new URL(url, 'http://localhost');
  if (pathname === '/api/auth/session') return { authenticated };
  if (pathname.startsWith('/api/sop/')) {
    return [{ id: 'doc', title: 'Test document', category: 'note', domain: searchParams.get('domain'), research_type: 'document' }];
  }
  if (pathname.includes('/planner/lists/')) return lists;
  const tasks = [{ ...task, due_at: searchParams.get('startAt') }];
  if (pathname.includes('/planner/view/')) return { lists, tasks, overdue: [] };
  if (pathname.includes('/planner/items/') && searchParams.get('type') === 'calendar') return tasks;
  if (pathname.includes('/secretary/daily/')) return {};
  return [];
}

const server = await preview({
  configFile: false,
  build: { outDir },
  preview: { host: '127.0.0.1', port: 0, open: false },
  plugins: [{
    name: 'offline-startup',
    configurePreviewServer({ middlewares }) {
      middlewares.use((req, res, next) => {
        if (!req.url.startsWith('/api/')) {
          if (cache && req.url.startsWith('/assets/')) res.setHeader('Cache-Control', cache);
          return next();
        }
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Content-Type', 'application/json');
        if (!authenticated) res.statusCode = 401;
        else if (req.url.includes('/planner/view/')) res.setHeader('X-NMDD-Authenticated', '1');
        setTimeout(() => res.end(JSON.stringify(fixture(req.url))), 250);
      });
    },
  }],
});
const base = 'http://127.0.0.1:' + server.httpServer.address().port;
const pages = { login: '/', planner: '/', notes: '/notes?view=notes', research: '/research?type=document' };

async function measure(page, name) {
  const reads = [];
  const record = request => {
    if (request.url().startsWith(base + '/api/')) reads.push(request.url());
  };
  page.on('request', record);
  const navigation = await page.goto(base + pages[name], { waitUntil: 'commit' });
  // Measure usable content, excluding loading indicators and empty shells.
  await page.waitForFunction(name => {
    if (name === 'login') return document.querySelector('input[type=password]')?.offsetWidth;
    if (name === 'planner') {
      return document.querySelector('option[value=inbox]') &&
        document.querySelector('input[value="Test task"]')?.offsetWidth &&
        !document.querySelector('main main .animate-spin');
    }
    return document.querySelector('[role=treeitem] button[title="Test document"]')?.offsetWidth;
  }, name, { timeout: 20000 });
  const timing = await page.evaluate(async () => {
    await new Promise(requestAnimationFrame);
    const entries = performance.getEntriesByType('resource');
    const assets = entries.filter(entry => entry.name.includes('/assets/'));
    return {
      ms: Math.round(performance.now()),
      jsCssRequests: assets.filter(entry => entry.transferSize > 0).length,
      jsCssBytes: assets.reduce((sum, entry) => sum + entry.transferSize, 0),
    };
  });
  page.off('request', record);
  return {
    ...timing,
    shellFromWorker: navigation.fromServiceWorker(),
    sessionChecks: reads.filter(url => url.endsWith('/api/auth/session')).length,
    viewReads: reads.filter(url => url.includes('/planner/view/')).length,
    apiReads: reads.length,
  };
}

let browser;
try {
  browser = await chromium.launch();
  console.log('Chromium, 150 ms latency, 4 Mbps, 250 ms mock API processing, median of 3 visits');
  for (const name of Object.keys(pages)) {
    authenticated = name !== 'login';
    const samples = { cold: [], revisit: [] };
    for (let run = 0; run < 3; run++) {
      const page = await browser.newPage();
      page.on('pageerror', error => console.error(error));
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Network.enable');
      await cdp.send('Network.emulateNetworkConditions', {
        offline: false, latency: 150, downloadThroughput: 500000, uploadThroughput: 500000,
      });
      for (const results of Object.values(samples)) {
        const sample = await measure(page, name);
        const home = name === 'login' || name === 'planner';
        const combined = home && sample.viewReads === 1 && existsSync(resolve(outDir, 'home-shell-sw.js'));
        assert.equal(sample.sessionChecks, combined ? 0 : 1, 'The authenticated view replaces the session request');
        if (name === 'planner') assert.equal(sample.viewReads, 1, 'The initial planner must load once');
        if (!authenticated) assert.equal(sample.apiReads, 1, 'Login must not request private data');
        results.push(sample);
        if (home && results === samples.cold && existsSync(resolve(outDir, 'home-shell-sw.js'))) {
          await page.waitForFunction(() => !!navigator.serviceWorker.controller);
        }
        await page.goto('about:blank');
      }
      await page.close();
    }
    for (const [visit, results] of Object.entries(samples)) {
      console.log(name, visit, JSON.stringify(results.sort((a, b) => a.ms - b.ms)[1]));
    }
  }
} finally {
  await browser?.close();
  await new Promise(done => server.httpServer.close(done));
}
