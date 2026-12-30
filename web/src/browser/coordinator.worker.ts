import { installFS } from './fs';
import { installEngine } from './engine';

type Meta = { method: string; url: string; headers: [string, string][]; body: Blob | null };
interface Peer {
  control?(abort: boolean): void;
  head(code: number, headers: string): void;
  chunk(data: Uint8Array<ArrayBuffer>): void;
  read(pos: number, size: number): Uint8Array;
  finish(error: string): void;
}
type Dispatch = (meta: Meta & { size: number }, peer: Peer) => void;
type GoVM = { env: Record<string, string>; importObject: WebAssembly.Imports; run(instance: WebAssembly.Instance): Promise<void>; exit(code: number): void };
const host = globalThis as unknown as { Go: new () => GoVM; pancakeServe: (dispatch: Dispatch) => void; FileReaderSync: new () => { readAsArrayBuffer(blob: Blob): ArrayBuffer } };
async function start(): Promise<Dispatch> {
  const indexDigest = await installFS();
  installEngine();
  const glue = '/runtime/wasm_exec.js';
  await import(/* @vite-ignore */ glue);
  const go = new host.Go();
  const config = await fetch('/runtime/config.json');
  if (!config.ok) throw new Error(`Bundled configuration: HTTP ${config.status}`);
  Object.assign(go.env, await config.json(), { TMPDIR: '/tmp', ORCA_BROWSER_INDEX_SHA256: indexDigest, ORCA_WEB_TOOL: '/resources/nonplanar_slice_tool.wasm', ORCA_WEB_RESOURCES: '/resources', ORCA_WEB_DATA_DIR: '/data', ORCA_WEB_JOB_ROOT: '/jobs' });
  const { instance } = await WebAssembly.instantiateStreaming(fetch('/runtime/application.wasm'), go.importObject);
  return new Promise<Dispatch>((resolve, reject) => {
    let serving = false;
    host.pancakeServe = dispatch => {
      serving = true;
      resolve(dispatch);
    };
    const failed = (error: unknown) => {
      if (serving) self.postMessage({ type: 'pancake-fatal', message: String(error) });
      else reject(error);
    };
    go.exit = code => failed(new Error(`Local workspace exited (${code}); see the worker log.`));
    void go.run(instance).catch(failed);
  });
}
const ready = start();
void ready.catch(() => {});
self.addEventListener('message', async ({ data, ports }: MessageEvent<Meta>) => {
  const port = ports[0];
  const peer: Peer = {
    head(status, encoded) {
      const headers = Object.entries(JSON.parse(encoded) as Record<string, string[]>).flatMap(([k, vs]) => vs.map(v => [k, v]));
      port.postMessage({ type: 'head', status, headers });
    },
    chunk(bytes) { port.postMessage({ type: 'chunk', bytes }, [bytes.buffer]); },
    read(pos, size) { return new Uint8Array(new host.FileReaderSync().readAsArrayBuffer(data.body!.slice(pos, pos + size))); },
    finish(error) { port.onmessage = null; port.postMessage({ type: 'end', error }); port.close(); },
  };
  let canceled = false;
  port.onmessage = ({ data }) => { canceled ||= data === 'abort'; peer.control?.(canceled); };
  try {
    const dispatch = await ready;
    if (!canceled) dispatch({ ...data, size: data.body?.size ?? 0 }, peer);
    else peer.finish('Request canceled');
  } catch (err) { peer.finish(err instanceof Error ? err.message : String(err)); }
});
