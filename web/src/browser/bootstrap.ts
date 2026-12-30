import { showBrowserNotice } from '../browser-support';

async function start() {
  if (!navigator.serviceWorker || !navigator.locks || !globalThis.indexedDB || !globalThis.crossOriginIsolated)
    throw new Error('The bundled slicer requires HTTPS or localhost, IndexedDB and cross-origin isolation. Serve the bundle with Cross-Origin-Opener-Policy: same-origin and Cross-Origin-Embedder-Policy: require-corp.');
  const sw = navigator.serviceWorker;
  const script = new URL('/browser-runtime-sw.js', location.origin).href;
  await sw.register(script, { scope: '/' });
  if (sw.controller?.scriptURL !== script) await new Promise<void>(resolve => {
    const changed = () => { if (sw.controller?.scriptURL === script) { sw.removeEventListener('controllerchange', changed); resolve(); } };
    sw.addEventListener('controllerchange', changed); changed();
  });
  const lock = 'pancakeslicer/browser-workspace';
  let worker: Worker | undefined;
  sw.addEventListener('message', e => {
    if (e.source !== sw.controller) return;
    if (e.data?.type === 'pancake-find-owner' && worker) sw.controller?.postMessage({ type: 'pancake-owner' });
    if (e.data?.type !== 'pancake-api' || !e.ports[0]) return;
    if (worker) worker.postMessage(e.data, [e.ports[0]]);
    else e.ports[0].postMessage({ type: 'end', error: 'The browser workspace is restarting.' });
  });
  const released = new AbortController();
  window.addEventListener('pagehide', () => released.abort(), { once: true });
  window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
  void navigator.locks.request(lock, { signal: released.signal }, async () => {
    worker = new Worker(new URL('./coordinator.worker.ts', import.meta.url), { type: 'module' });
    const stopped = (message: string) => {
      sw.controller?.postMessage({ type: 'pancake-stop', message });
      released.abort();
      showBrowserNotice(document.getElementById('root')!, message, 'Workspace unavailable');
    };
    worker.onerror = event => stopped(event.message || 'The browser workspace worker stopped.');
    worker.onmessage = ({ data }) => { if (data?.type === 'pancake-fatal') stopped(data.message); };
    sw.controller?.postMessage({ type: 'pancake-owner' });
    try { await new Promise<void>(resolve => released.signal.addEventListener('abort', () => resolve(), { once: true })); }
    finally { worker.terminate(); worker = undefined; }
  }).catch(error => { if (!released.signal.aborted) showBrowserNotice(document.getElementById('root')!, String(error), 'Workspace unavailable'); });
  const response = await fetch('/api/boot?page=' + encodeURIComponent(location.hash.slice(1) || '/'));
  if (!response.ok) throw new Error((await response.json()).error || 'Could not open the local workspace.');
  const boot = document.createElement('script');
  boot.type = 'application/json'; boot.id = 'pancake-boot'; boot.textContent = await response.text(); document.head.append(boot);
  await import('../bootstrap');
}
void start().catch(error => showBrowserNotice(document.getElementById('root')!, error instanceof Error ? error.message : String(error), 'Workspace unavailable'));
