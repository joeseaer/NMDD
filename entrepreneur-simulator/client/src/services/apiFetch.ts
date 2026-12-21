// Share simultaneous reads. A navigation or a refresh reads current data.
type PendingRead = { request: Promise<Response>; readers: number };
const pendingReads = new Map<string, PendingRead>();

// Hand off one authenticated startup request to its page, including when
// the response arrives before the page chunk. Never reuse it on a return.
let initialRead: { url: string; request: Promise<Response> } | undefined;
export function startInitialRead(url: string, request?: Promise<Response>) {
  if (!url.startsWith('/api/') || initialRead?.url === url) return;
  const entry = { url, request: request ?? globalThis.fetch(url) };
  initialRead = entry;
  const discard = () => { if (initialRead === entry) initialRead = undefined; };
  void entry.request.catch(discard);
  window.setTimeout(discard, 5000);
}

function invalidateReads() {
  initialRead = undefined;
  pendingReads.clear();
}

export function apiFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const method = (init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    // A read started before/during a write must not be reused after it.
    invalidateReads();
    return globalThis.fetch(input, init).finally(invalidateReads);
  }
  if (
    method !== 'GET'
    || typeof input !== 'string'
    || !input.startsWith('/api/')
    || init?.signal
    || (init?.cache && init.cache !== 'default')
  ) return globalThis.fetch(input, init);

  const headers: [string, string][] = [];
  new Headers(init?.headers).forEach((value, name) => headers.push([name, value]));
  const key = JSON.stringify([input, { ...init, headers }]);
  let pending = pendingReads.get(key);
  if (!pending) {
    const startup = !init && initialRead?.url === input ? initialRead.request : undefined;
    if (startup) initialRead = undefined;
    pending = { request: startup ?? globalThis.fetch(input, init), readers: 0 };
    pendingReads.set(key, pending);
    const entry = pending;
    const remove = () => {
      if (pendingReads.get(key) === entry) pendingReads.delete(key);
    };
    void pending.request.then(remove, remove);
  }
  pending.readers += 1;
  const entry = pending;
  // Each caller owns a body stream and can independently read JSON or text.
  return pending.request.then(response => entry.readers > 1 ? response.clone() : response);
}
