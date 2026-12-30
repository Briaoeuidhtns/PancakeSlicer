import type { Entry, Request } from './engine';
import { digestHex } from './storage';
type RuntimeFS = {
  mkdirTree(path: string): void;
  createLazyFile(parent: string, name: string, url: string, canRead: boolean, canWrite: boolean): void;
  writeFile(path: string, data: Uint8Array, options?: { canOwn: boolean }): void;
  readFile(path: string): Uint8Array;
  readdir(path: string): string[];
  stat(path: string): { mode: number };
  isDir(mode: number): boolean;
  chdir(path: string): void;
};
type Module = { FS: RuntimeFS; ENV: Record<string, string>; callMain(args: string[]): number };

const workerScope = self as unknown as { postMessage(message: unknown, transfer?: Transferable[]): void };

function collect(fs: RuntimeFS, path: string, files: Entry[], originals: Map<string, Uint8Array>) {
  for (const name of fs.readdir(path)) {
    if (name === '.' || name === '..') continue;
    const file = `${path.replace(/\/$/, '')}/${name}`;
    if (fs.isDir(fs.stat(file).mode)) collect(fs, file, files, originals);
    else {
      const original = originals.get(file);
      if (original && (file.includes('/input/') || file.includes('/datadir/'))) continue;
      const data = fs.readFile(file);
      if (!original || data.length !== original.length || !data.every((value, index) => value === original[index])) files.push({ path: file, data });
    }
  }
}

async function runFins(request: Request) {
  const { input, output, nozzle, height } = request.fins!;
  const data = request.entries.find(entry => entry.path === input)?.data;
  if (!data) throw new Error('Missing Support Fins input');
  const supportFinsURL = '/runtime/support-fins.mjs';
  const { runSupportFins } = await import(/* @vite-ignore */ supportFinsURL) as {
    runSupportFins(input: Uint8Array, name: string, nozzle: number, height: number): Promise<{ stl?: Uint8Array; stats: unknown; report: string }>;
  };
  const result = await runSupportFins(data, input, nozzle, height);
  const files: Entry[] = result.stl ? [{ path: output, data: result.stl }] : [];
  workerScope.postMessage({ type: 'output', stream: 'stdout', chunk: JSON.stringify({ output: result.stl ? output : null, stats: result.stats, report: result.report }) + '\n' });
  workerScope.postMessage({ type: 'result', code: 0, files }, files.flatMap((file) => file.data ? [file.data.buffer as ArrayBuffer] : []));
}

async function runEngine(request: Request) {
  if (!/^[a-f0-9]{64}$/.test(request.digest)) throw new Error('Missing browser engine identity');
  const moduleURL = '/runtime/nonplanar_slice_tool.mjs';
  const { default: createModule } = await import(/* @vite-ignore */ moduleURL) as {
    default: (options: Record<string, unknown>) => Promise<Module>;
  };
  const binaryResponse = await fetch('/runtime/resources/nonplanar_slice_tool.wasm');
  if (!binaryResponse.ok) throw new Error(`Cannot load browser engine: HTTP ${binaryResponse.status}`);
  const binary = new Uint8Array(await binaryResponse.arrayBuffer());
  if (await digestHex(binary.buffer) !== request.digest) throw new Error('Browser engine identity does not match this application');
  const module = await createModule({
    wasmBinary: binary,
    noInitialRun: true,
    noExitRuntime: true,
    preRun: (module: Module) => {
      for (const item of request.env) {
        const separator = item.indexOf('=');
        if (separator > 0) module.ENV[item.slice(0, separator)] = item.slice(separator + 1);
      }
      module.ENV.IGL_NUM_THREADS = '1';
      for (const entry of request.resources) {
        if (!entry.url) { module.FS.mkdirTree(entry.path); continue; }
        const split = entry.path.lastIndexOf('/');
        module.FS.createLazyFile(entry.path.slice(0, split) || '/', entry.path.slice(split + 1), entry.url, true, false);
      }
    },
    locateFile: (name: string) => `/runtime/${name === 'nonplanar_slice_tool.wasm' ? 'resources/' : ''}${name}`,
    print: (line: string) => workerScope.postMessage({ type: 'output', stream: 'stdout', chunk: `${line}\n` }),
    printErr: (line: string) => workerScope.postMessage({ type: 'output', stream: 'stderr', chunk: `${line}\n` }),
  });
  const fs = module.FS;
  for (const entry of request.entries) {
    fs.mkdirTree(entry.data ? entry.path.slice(0, entry.path.lastIndexOf('/')) || '/' : entry.path);
    if (entry.data) fs.writeFile(entry.path, entry.data, { canOwn: entry.path.includes('/input/') || entry.path.includes('/datadir/') });
  }
  fs.mkdirTree(request.dir);
  fs.chdir(request.dir);
  let code = 0;
  try { code = module.callMain(request.args); }
  catch (error) {
    if (error && typeof error === 'object' && 'status' in error && typeof error.status === 'number') code = error.status;
    else throw error;
  }
  const files: Entry[] = [];
  if (request.dir !== '/') {
    const originals = new Map<string, Uint8Array>();
    for (const entry of request.entries) if (entry.data) originals.set(entry.path, entry.data);
    collect(fs, request.dir, files, originals);
  }
  workerScope.postMessage({ type: 'result', code, files }, files.flatMap((file) => file.data ? [file.data.buffer as ArrayBuffer] : []));
}

self.onmessage = ({ data }: MessageEvent<Request>) => {
  void (data.fins ? runFins(data) : runEngine(data)).catch((error: unknown) => {
    workerScope.postMessage({ type: 'failure', message: error instanceof Error ? error.message : String(error) });
  });
};
