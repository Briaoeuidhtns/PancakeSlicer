export type Entry = { id: number; kind: 'file' | 'directory'; mode: number; mtime: number; ctime: number; atime: number; links: number; data?: Uint8Array; size?: number; resource?: string; sha256?: string };
export type Mutation = { paths?: Array<[string, number | null]>; entries?: Array<[number, Entry | null]>; chunks?: Array<[[number, number], Uint8Array]>; trim?: Array<[number, number]> };

let database: IDBDatabase, pending = Promise.resolve(), failure: Error | null = null;
const chunkSize = 256 * 1024;
const dirty = new WeakMap<Entry, Set<number>>();
const storedChunks = new WeakMap<Entry, number>();
function chunkCount(size: number): number { return Math.ceil(size / chunkSize); }
export function markDirty(entry: Entry, start: number, end: number): void {
  if (start >= end) return;
  let indices = dirty.get(entry);
  if (!indices) { indices = new Set(); dirty.set(entry, indices); }
  for (let i = Math.floor(start / chunkSize); i < chunkCount(end); i++) indices.add(i);
}

export function error(code: string, path?: string): Error {
  return Object.assign(new Error(`${code}${path ? `: ${path}` : ''}`), { code });
}
export async function digestHex(bytes: ArrayBuffer): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return [...digest].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

export function ensureHealthy(): void { if (failure) throw failure; }

function metadata(entry: Entry): Entry { const { data: _data, ...rest } = entry; return rest; }
function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => { req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error); });
}
function transaction(mutation: Mutation): Promise<void> {
  const tx = database.transaction(['paths', 'entries', 'chunks'], 'readwrite', { durability: 'strict' });
  const p = tx.objectStore('paths'), e = tx.objectStore('entries'), c = tx.objectStore('chunks');
  for (const [path, id] of mutation.paths ?? []) id === null ? p.delete(path) : p.put(id, path);
  for (const [id, entry] of mutation.entries ?? []) entry === null ? e.delete(id) : e.put(entry, id);
  for (const [key, bytes] of mutation.chunks ?? []) c.put(bytes, key);
  for (const [id, entry] of mutation.entries ?? []) {
    if (entry === null) c.delete(IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]));
  }
  for (const [id, from] of mutation.trim ?? []) {
    c.delete(IDBKeyRange.bound([id, from], [id, Number.MAX_SAFE_INTEGER]));
  }
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? error('EIO'));
    tx.onerror = () => reject(tx.error ?? error('EIO'));
  });
}
export function persist(mutation: Mutation): Promise<void> {
  const stable: Mutation = {
    ...mutation,
    entries: mutation.entries?.map(([id, entry]) => [id, entry ? metadata(entry) : null]),
  };
  const result = pending.then(() => { ensureHealthy(); return transaction(stable); });
  pending = result.catch(e => { failure = e instanceof Error ? e : error('EIO'); });
  return result;
}
export function persistFile(entry: Entry, paths?: Mutation['paths'], replace = false): Promise<void> {
  if (!entry.links) return flush();
  const data = content(entry), size = data.length, count = chunkCount(size);
  const previous = storedChunks.get(entry) ?? 0;
  const indices = replace
    ? Array.from({ length: count }, (_, i) => i)
    : [...(dirty.get(entry) ?? [])].filter(i => i < count);
  const chunks: Mutation['chunks'] = indices.map(i => [[entry.id, i], data.slice(i * chunkSize, Math.min(size, (i + 1) * chunkSize))]);
  dirty.delete(entry);
  storedChunks.set(entry, count);
  return persist({
    paths, entries: [[entry.id, entry]], chunks,
    trim: previous > count ? [[entry.id, count]] : [],
  });
}

const loading = new Map<number, Promise<void>>();
export async function materialize(entry: Entry): Promise<void> {
  if (entry.kind !== 'file' || entry.data) return;
  let current = loading.get(entry.id);
  if (!current) {
    current = (async () => {
      if (entry.resource) {
        const response = await fetch(entry.resource);
        if (!response.ok) throw error('EIO', entry.resource);
        const bytes = await response.arrayBuffer();
        if (entry.size !== undefined && entry.size !== bytes.byteLength) throw error('EIO', entry.resource);
        if (entry.sha256 && await digestHex(bytes) !== entry.sha256) throw error('EIO', entry.resource);
        entry.data = new Uint8Array(bytes);
        entry.size = bytes.byteLength;
      } else {
        await pending;
        ensureHealthy();
        if (entry.data) return;
        const size = entry.size ?? 0, bytes = new Uint8Array(size);
        const count = chunkCount(size);
        if (count) {
          const store = database.transaction('chunks', 'readonly').objectStore('chunks');
          for (let i = 0; i < count; i += 16) {
            const end = Math.min(count, i + 16);
            const parts = await request<Uint8Array[]>(store.getAll(IDBKeyRange.bound([entry.id, i], [entry.id, end - 1])));
            if (entry.data) return;
            if (parts.length !== end - i) throw error('EIO');
            for (let j = 0; j < parts.length; j++) {
              const offset = (i + j) * chunkSize;
              if (parts[j].length !== Math.min(chunkSize, size - offset)) throw error('EIO');
              bytes.set(parts[j], offset);
            }
          }
        }
        if (!entry.data) entry.data = bytes;
      }
    })();
    loading.set(entry.id, current);
    void current.finally(() => loading.delete(entry.id)).catch(() => {});
  }
  await current;
}

export function content(entry: Entry): Uint8Array {
  if (entry.kind !== 'file') throw error('EISDIR');
  if (!entry.data) throw error('EAGAIN', entry.resource);
  return entry.data.subarray(0, entry.size ?? entry.data.length);
}
export function resize(entry: Entry, size: number): void {
  if (!Number.isSafeInteger(size) || size < 0) throw error('EINVAL');
  const old = content(entry);
  if (size > entry.data!.length) {
    const next = new Uint8Array(Math.max(size, entry.data!.length * 2, 1024));
    next.set(old);
    entry.data = next;
  } else if (size > old.length) entry.data!.fill(0, old.length, size);
  if (size > old.length) markDirty(entry, old.length, size);
  else if (size < old.length && size % chunkSize) markDirty(entry, size - 1, size);
  entry.size = size;
  entry.mtime = entry.ctime = Date.now();
}

export async function openStorage() {
  database = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open('orca-browser-fs', 2);
    req.onupgradeneeded = () => {
      if (req.result.objectStoreNames.length) {
        req.transaction!.abort();
        return;
      }
      for (const name of ['paths', 'entries', 'chunks']) req.result.createObjectStore(name);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(error('EBUSY'));
  });
  const tx = database.transaction(['paths', 'entries'], 'readonly');
  const [storedPaths, storedIDs, storedEntries] = await Promise.all([
    request(tx.objectStore('paths').getAllKeys()),
    request<number[]>(tx.objectStore('paths').getAll()),
    request<Entry[]>(tx.objectStore('entries').getAll()),
  ]);
  for (const entry of storedEntries) {
    if (entry.kind === 'file') storedChunks.set(entry, chunkCount(entry.size ?? 0));
  }
  return { storedPaths, storedIDs, storedEntries };
}

export async function flush() {
  await pending;
  ensureHealthy();
}
