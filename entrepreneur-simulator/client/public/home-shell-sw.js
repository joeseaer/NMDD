// Cache only the public, build-generated HTML. Cookies, API responses and the
// HTML returned by a user's actual navigation never enter Cache Storage.
const CACHE = 'nmdd-home-shell-v1';
const SHELL = '/index.html';
const MAX_AGE = 24 * 60 * 60 * 1000;

async function updateShell() {
  const response = await fetch(SHELL, {
    credentials: 'omit', redirect: 'error', cache: 'no-store', priority: 'low',
  });
  if (response.status !== 200) return;
  const cache = await caches.open(CACHE);
  const headers = response.headers;
  const isPublic = headers.get('content-type')?.startsWith('text/html')
    && !/private|no-store/i.test(headers.get('cache-control'))
    && !/cookie|authorization|\*/i.test(headers.get('vary'));
  const html = isPublic ? await response.clone().text() : '';
  if (html.includes('<meta name="nmdd-home-shell" content="1"')
      && /src="\/assets\/index-[\w-]+\.js"/.test(html)) {
    await cache.put(SHELL, response);
  } else {
    // A changed hosting setup or a rollback must retire the old shell.
    await cache.delete(SHELL);
  }
}

self.addEventListener('install', event => {
  event.waitUntil(updateShell().catch(() => {}).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil(self.clients.claim());
});

async function navigate(request) {
  try {
    const cached = await caches.match(SHELL, { cacheName: CACHE });
    if (cached && Date.now() - Date.parse(cached.headers.get('date')) < MAX_AGE) return cached;
  } catch {
    // Blocking storage must not block navigation.
  }
  return fetch(request);
}

let updating;
self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET' || request.mode !== 'navigate' || request.destination !== 'document') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.search || !['/', '/planner'].includes(url.pathname)) return;

  // A reload (including the startup retry button) bypasses obsolete asset URLs.
  if (request.cache === 'default') event.respondWith(navigate(request));

  // Let the browser start the session request and load scripts before checking
  // for a new build. A failed update keeps the last public shell, never data.
  updating ??= new Promise(resolve => setTimeout(resolve, 1000))
    .then(updateShell)
    .catch(() => {})
    .finally(() => { updating = undefined; });
  event.waitUntil(updating);
});
