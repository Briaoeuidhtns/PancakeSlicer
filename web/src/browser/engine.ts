import { fs, preloadFiles, releaseFiles } from './fs';

type Fins = { input: string; output: string; nozzle: number; height: number };
export type Entry = { path: string; data?: Uint8Array; url?: string };
export type Request = { args: string[]; dir: string; env: string[]; entries: Entry[]; fins?: Fins; digest: string; resources: Entry[] };
type Reply = { type: 'output'; stream: 'stdout' | 'stderr'; chunk: string } | { type: 'result'; code: number; files: Entry[] } | { type: 'failure'; message: string };

type EngineGlobal = typeof globalThis & {
  pancakeEngineDigest: string;
  orcaEngineRun?: (args: string[], dir: string, env: string[], fins: Fins | undefined,
    output: (stream: 'stdout' | 'stderr', chunk: string) => void, done: (code: number, error: string) => void) => () => void;
};

function gather(root: string, entries: Entry[], resource: boolean) {
  let stat;
  try { stat = fs.statSync(root); }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return;
    throw error;
  }
  if (stat.isDirectory()) {
    entries.push({ path: root });
    for (const name of fs.readdirSync(root)) gather(`${root.replace(/\/$/, '')}/${name}`, entries, resource);
  } else if (stat.isFile()) {
    if (resource) {
      if (!root.endsWith('.wasm') && !root.startsWith('/resources/browser/')) entries.push({ path: root, url: `/api/browser-resource/${root.slice('/resources/'.length).split('/').map(encodeURIComponent).join('/')}` });
    } else entries.push({ path: root, data: fs.readFileSync(root) });
  }
}

async function saveFiles(files: Entry[]) {
  for (const file of files) {
    const data = file.data;
    if (!data) continue;
    fs.mkdirSync(file.path.slice(0, file.path.lastIndexOf('/')) || '/', { recursive: true });
    await fs.writeFile(file.path, data);
  }
}

export function installEngine() {
  const browser = globalThis as EngineGlobal;
  let queue = Promise.resolve();
  let resources: Entry[] | undefined;

  browser.orcaEngineRun = (args, dir, env, fins, output, done) => {
    let worker: Worker | undefined;
    let settled = false;
    let resolve!: () => void;
    const promise = new Promise<void>(ready => { resolve = ready; });
    const finish = (code: number, error = '') => {
      if (settled) return;
      settled = true;
      worker?.terminate();
      resolve();
      done(code, error);
    };
    const fail = (error: unknown) => finish(-1, error instanceof Error ? error.message : String(error));
    const execute = async () => {
      if (settled) return;
      const paths = fins ? [fins.input] : [dir, ...args.filter(arg => arg.startsWith('/') && !arg.startsWith('/resources/'))].filter(Boolean);
      try {
        await preloadFiles(paths);
        if (settled) return;
        const entries: Entry[] = [];
        for (const path of new Set(paths)) {
          if (fins || !dir || !path.startsWith(`${dir}/`)) gather(path, entries, false);
        }
        if (!fins && !resources) {
          const tree: Entry[] = [];
          gather('/resources', tree, true);
          resources = tree;
        }
        worker = new Worker(new URL('./engine.worker.ts', import.meta.url), { type: 'module' });
        worker.onerror = event => { event.preventDefault(); fail(event.message || 'Engine worker stopped'); };
        worker.onmessageerror = () => fail('Engine worker returned unreadable data');
        worker.onmessage = ({ data }: MessageEvent<Reply>) => {
          if (settled) return;
          if (data.type === 'output') output(data.stream, data.chunk);
          else if (data.type === 'failure') fail(data.message);
          else void saveFiles(data.files).then(() => finish(data.code), fail);
        };
        const request: Request = { args, dir: dir || '/', env, entries, fins, digest: browser.pancakeEngineDigest, resources: fins ? [] : resources! };
        worker.postMessage(request, entries.flatMap(entry => entry.data ? [entry.data.buffer as ArrayBuffer] : []));
      } finally {
        releaseFiles(paths);
      }
      await promise;
    };
    queue = queue.then(execute).catch(fail);
    return () => fail('Engine cancelled');
  };
}
