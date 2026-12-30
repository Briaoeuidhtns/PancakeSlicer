let ownerId;
let discovery;
const active = new Set();
self.addEventListener('message', event => {
  if (event.data?.type === 'pancake-owner' && event.source?.type === 'window') {
    ownerId = event.source.id;
    discovery?.resolve(event.source);
  } else if (event.data?.type === 'pancake-stop' && event.source?.id === ownerId) {
    ownerId = undefined;
    for (const exchange of active) if (exchange.owner === event.source.id) exchange.fail(new Error(event.data.message));
  }
});

async function workspace() {
  if (ownerId) {
    const owner = await self.clients.get(ownerId);
    if (owner) return owner;
    ownerId = undefined;
  }
  if (!discovery) {
    const pending = discovery = deferred();
    const timer = setTimeout(() => pending.resolve(null), 5000);
    pending.promise.finally(() => { clearTimeout(timer); discovery = undefined; });
    for (const client of await self.clients.matchAll({ type: 'window' })) client.postMessage({ type: 'pancake-find-owner' });
    return pending.promise;
  }
  return discovery.promise;
}
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

async function serve(request) {
  const client = await workspace();
  if (!client) return Response.json({ error: 'Browser workspace is not open.' }, { status: 503 });
  const { port1: port, port2 } = new MessageChannel();
  const body = /^(GET|HEAD)$/.test(request.method) ? null : await request.blob();
  const { promise, resolve, reject } = deferred();
  let controller, hasChunk = false, finished = false;
  const exchange = { owner: client.id, fail };
  active.add(exchange);
  function detach() {
    finished = true;
    active.delete(exchange);
    request.signal.removeEventListener('abort', abort);
    clearInterval(check);
    port.close();
  }
  function fail(error) {
    if (finished) return;
    controller?.error(error);
    reject(error);
    detach();
  }
  function abort() {
    port.postMessage('abort');
    fail(new DOMException('Browser request canceled', 'AbortError'));
  }
  const check = setInterval(async () => {
    if (!finished && !(await self.clients.get(client.id))) fail(new Error('The browser workspace tab was closed.'));
  }, 2000);
  request.signal.addEventListener('abort', abort, { once: true });
  port.onmessage = ({data}) => {
    if (data.type === 'head') {
      const stream = [204, 205, 304].includes(data.status) || request.method === 'HEAD' ? null : new ReadableStream({
        start(c) { controller = c; },
        pull() { if (hasChunk) { hasChunk = false; port.postMessage('ack'); } },
        cancel() { port.postMessage('abort'); detach(); },
      });
      resolve(new Response(stream, { status: data.status, headers: data.headers }));
    } else if (data.type === 'chunk') {
      controller?.enqueue(data.bytes);
      if (!controller || controller.desiredSize > 0) port.postMessage('ack');
      else hasChunk = true;
    } else if (data.error) fail(new Error(data.error));
    else { controller?.close(); detach(); }
  };
  port.onmessageerror = () => fail(new Error('Could not read browser workspace response.'));
  client.postMessage({ type: 'pancake-api', method: request.method, url: request.url, headers: [...request.headers], body }, [port2]);
  if (request.signal.aborted) abort();
  return promise;
}
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (url.origin === self.location.origin && url.pathname.startsWith('/api/'))
    event.respondWith(serve(event.request).catch(error => Response.json({ error: String(error.message || error) }, { status: 503 })));
});
