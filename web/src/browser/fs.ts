import { content, digestHex, ensureHealthy, error, flush, markDirty, materialize, openStorage, persist, persistFile, resize, type Entry, type Mutation } from './storage';

type Callback<T = void> = (error: Error | null, result?: T) => void;
type Descriptor = { entry: Entry; position: number; flags: number };

const O_WRONLY = 1, O_RDWR = 2, O_CREAT = 64, O_EXCL = 128, O_TRUNC = 512, O_APPEND = 1024, O_DIRECTORY = 65536;
const directoryMode = 0o040000, fileMode = 0o100000;
const decoder = new TextDecoder();
const paths = new Map<string, number>();
const entries = new Map<number, Entry>();
const descriptors = new Map<number, Descriptor>();
const resourceChildren = new Map<string, string[]>();
let nextID = 1, nextFD = 3;
let output = '', currentDirectory = '/', manifestDigest: string | null = null;

function normalize(path: string): string {
  if (typeof path !== 'string' || !path || path.includes('\0')) throw error('EINVAL', path);
  const parts: string[] = path.startsWith('/') ? [] : currentDirectory.split('/').filter(Boolean);
  for (const segment of path.split('/')) {
    if (segment === '..') parts.pop();
    else if (segment && segment !== '.') parts.push(segment);
  }
  return '/' + parts.join('/');
}
function parentOf(path: string): string { return path.slice(0, path.lastIndexOf('/')) || '/'; }
function get(path: string): Entry | undefined { const id = paths.get(path); return id === undefined ? undefined : entries.get(id); }
function requireEntry(path: string): Entry { const entry = get(path); if (!entry) throw error('ENOENT', path); return entry; }
function parentDirectory(path: string): void {
  const parent = requireEntry(parentOf(path));
  if (parent.kind !== 'directory') throw error('ENOTDIR', path);
  if (parent.resource) throw error('EROFS', path);
}
function writable(path: string): void { if (path === '/resources' || path.startsWith('/resources/')) throw error('EROFS', path); }

function newEntry(kind: Entry['kind'], mode: number, resource?: string): Entry {
  const now = Date.now();
  const entry: Entry = { id: nextID++, kind, mode: (kind === 'file' ? fileMode : directoryMode) | (mode & 0o777), mtime: now, ctime: now, atime: now, links: 1 };
  if (resource) entry.resource = resource;
  else if (kind === 'file') entry.data = new Uint8Array();
  entries.set(entry.id, entry);
  return entry;
}
function stat(entry: Entry) {
  const size = entry.kind === 'file' ? entry.size ?? entry.data?.byteLength ?? 0 : 4096;
  return {
    dev: 1, ino: entry.id, mode: entry.mode, nlink: entry.links, uid: 0, gid: 0, rdev: 0,
    size, blksize: 4096, blocks: Math.ceil(size / 512), atimeMs: entry.atime, mtimeMs: entry.mtime, ctimeMs: entry.ctime,
    birthtimeMs: entry.ctime, isDirectory: () => entry.kind === 'directory', isFile: () => entry.kind === 'file',
    isSymbolicLink: () => false,
  };
}

function callback<T>(cb: Callback<T>, action: () => T | Promise<T>): void {
  try { Promise.resolve(action()).then(value => cb(null, value), e => cb(e instanceof Error ? e : error('EIO'))); }
  catch (e) { cb(e instanceof Error ? e : error('EIO')); }
}
function list(path: string): string[] {
  const node = requireEntry(path);
  if (node.kind !== 'directory') throw error('ENOTDIR', path);
  if (node.resource) return resourceChildren.get(path) ?? [];
  const prefix = path === '/' ? '/' : path + '/';
  const result: string[] = [];
  for (const key of paths.keys()) {
    if (key.startsWith(prefix) && key !== path) {
      const rest = key.slice(prefix.length);
      if (rest && !rest.includes('/')) result.push(rest);
    }
  }
  return result.sort();
}
function children(path: string): string[] {
  if (resourceChildren.has(path)) {
    const result: string[] = [];
    const visit = (directory: string): void => {
      for (const name of resourceChildren.get(directory) ?? []) {
        const child = `${directory}/${name}`;
        result.push(child);
        if (resourceChildren.has(child)) visit(child);
      }
    };
    visit(path);
    return result;
  }
  const prefix = path + '/';
  return [...paths.keys()].filter(key => key.startsWith(prefix));
}

function fdEntry(fd: number): Descriptor { const item = descriptors.get(fd); if (!item) throw error('EBADF'); return item; }

function create(path: string, mode: number, kind: Entry['kind']): Entry {
  writable(path); parentDirectory(path);
  if (get(path)) throw error('EEXIST', path);
  const entry = newEntry(kind, mode);
  paths.set(path, entry.id);
  return entry;
}
function remove(path: string, kind: Entry['kind']): Mutation {
  writable(path);
  const entry = requireEntry(path);
  if (entry.kind !== kind) throw error(kind === 'file' ? 'EISDIR' : 'ENOTDIR', path);
  if (kind === 'directory' && children(path).length) throw error('ENOTEMPTY', path);
  paths.delete(path);
  entry.links--;
  if (!entry.links) entries.delete(entry.id);
  return { paths: [[path, null]], entries: [[entry.id, entry.links ? entry : null]] };
}
function readFile(path: string): Uint8Array { return content(requireEntry(normalize(path))).slice(); }

async function writeFile(path: string, data: Uint8Array) {
  ensureHealthy();
  const name = normalize(path);
  writable(name);
  const existing = get(name);
  const entry = existing ?? create(name, 0o666, 'file');
  if (entry.kind !== 'file') throw error('EISDIR', name);
  entry.data = data;
  entry.size = data.length;
  entry.mtime = entry.ctime = Date.now();
  await persistFile(entry, existing ? [] : [[name, entry.id]], true);
}

function writeSync(fd: number, buf: Uint8Array, offset = 0, length = buf.length - offset, position: number | null = null): number {
  if (fd <= 2) {
    output += decoder.decode(buf.subarray(offset, offset + length), { stream: true });
    const at = output.lastIndexOf('\n');
    if (at >= 0) { console.log(output.slice(0, at)); output = output.slice(at + 1); }
    return length;
  }
  ensureHealthy();
  const descriptor = fdEntry(fd);
  if (!(descriptor.flags & (O_WRONLY | O_RDWR))) throw error('EBADF');
  const entry = descriptor.entry;
  if (entry.resource) throw error('EROFS');
  const old = content(entry);
  const at = descriptor.flags & O_APPEND ? old.length : position ?? descriptor.position;
  if (!Number.isSafeInteger(at) || at < 0 || length < 0 || offset < 0 || offset + length > buf.length) throw error('EINVAL');
  if (at + length > old.length) resize(entry, at + length);
  content(entry).set(buf.subarray(offset, offset + length), at);
  markDirty(entry, at, at + length);
  if (position === null) descriptor.position = at + length;
  entry.mtime = entry.ctime = Date.now();
  return length;
}
function mkdirSync(path: string, options?: number | { recursive?: boolean; mode?: number }): void {
  ensureHealthy();
  const name = normalize(path);
  const recursive = typeof options === 'object' && options.recursive;
  if (recursive && name !== '/' && !get(parentOf(name))) mkdirSync(parentOf(name), options);
  if (get(name) && recursive) { if (requireEntry(name).kind !== 'directory') throw error('ENOTDIR', name); return; }
  const entry = create(name, typeof options === 'number' ? options : options?.mode ?? 0o777, 'directory');
  void persist({ paths: [[name, entry.id]], entries: [[entry.id, entry]] }).catch(() => {});
}
function open(path: string, flags: number, mode: number, cb: Callback<number>): void {
  callback(cb, async () => {
    ensureHealthy();
    const name = normalize(path);
    let entry = get(name);
    if (!entry && !(flags & O_CREAT)) throw error('ENOENT', name);
    if (entry && flags & O_CREAT && flags & O_EXCL) throw error('EEXIST', name);
    if (!entry) {
      entry = create(name, mode, 'file');
      await persist({ paths: [[name, entry.id]], entries: [[entry.id, entry]] });
    }
    if (flags & O_DIRECTORY && entry.kind !== 'directory') throw error('ENOTDIR', name);
    if (entry.kind === 'directory' && flags & (O_WRONLY | O_RDWR | O_TRUNC)) throw error('EISDIR', name);
    if (entry.resource && flags & (O_WRONLY | O_RDWR | O_TRUNC | O_APPEND)) throw error('EROFS', name);
    if (flags & O_TRUNC) {
      entry.data = new Uint8Array();
      entry.size = 0;
      entry.mtime = entry.ctime = Date.now();
      await persistFile(entry);
    } else await materialize(entry);
    const fd = nextFD++;
    descriptors.set(fd, { entry, flags, position: flags & O_APPEND ? content(entry).length : 0 });
    return fd;
  });
}
function changeEntry(path: string, apply: (entry: Entry) => void, cb: Callback): void {
  callback(cb, async () => { ensureHealthy(); const name = normalize(path); writable(name); const entry = requireEntry(name); apply(entry); await persist({ entries: [[entry.id, entry]] }); });
}
function rename(from: string, to: string, cb: Callback): void {
  callback(cb, async () => {
    ensureHealthy();
    const source = normalize(from), dest = normalize(to);
    writable(source); writable(dest);
    if (source === dest) { requireEntry(source); return; }
    const entry = requireEntry(source);
    parentDirectory(dest);
    if (dest.startsWith(source + '/')) throw error('EINVAL', dest);
    const replaced = get(dest);
    if (replaced && replaced.kind !== entry.kind) throw error(entry.kind === 'file' ? 'EISDIR' : 'ENOTDIR', dest);
    if (replaced && replaced.kind === 'directory' && children(dest).length) throw error('ENOTEMPTY', dest);
    const moved = [source, ...children(source)];
    const updates: Mutation = { paths: [], entries: [] };
    if (replaced) {
      replaced.links--;
      if (!replaced.links) entries.delete(replaced.id);
      updates.entries!.push([replaced.id, replaced.links ? replaced : null]);
    }
    for (const old of moved) {
      const id = paths.get(old)!;
      paths.delete(old);
      updates.paths!.push([old, null]);
      const newPath = dest + old.slice(source.length);
      paths.set(newPath, id);
      updates.paths!.push([newPath, id]);
    }
    entry.ctime = Date.now();
    updates.entries!.push([entry.id, entry]);
    await persist(updates);
  });
}

function nodeFS() {
  return {
    constants: { O_WRONLY, O_RDWR, O_CREAT, O_TRUNC, O_APPEND, O_EXCL, O_DIRECTORY },
    writeSync,
    readFileSync: readFile,
    statSync: (path: string) => stat(requireEntry(normalize(path))),
    readdirSync: (path: string) => list(normalize(path)),
    mkdirSync,
    writeFile,
    open,
    close: (fd: number, cb: Callback) => callback(cb, async () => {
      ensureHealthy();
      const descriptor = fdEntry(fd);
      descriptors.delete(fd);
      if (descriptor.flags & (O_WRONLY | O_RDWR)) {
        const entry = descriptor.entry;
        await persistFile(entry);
      } else await flush();
      if (!descriptor.entry.resource && ![...descriptors.values()].some(other => other.entry === descriptor.entry)) {
        descriptor.entry.data = undefined;
      }
    }),
    read: (fd: number, buffer: Uint8Array, offset: number, length: number, position: number | null, cb: Callback<number>) => callback(cb, () => {
      const d = fdEntry(fd); if (d.flags & O_WRONLY && !(d.flags & O_RDWR)) throw error('EBADF');
      const data = content(d.entry), at = position ?? d.position;
      if (at < 0 || offset < 0 || length < 0 || offset + length > buffer.length) throw error('EINVAL');
      const n = Math.min(length, Math.max(0, data.length - at));
      buffer.set(data.subarray(at, at + n), offset);
      if (position === null) d.position += n;
      return n;
    }),
    write: (fd: number, buffer: Uint8Array, offset: number, length: number, position: number | null, cb: Callback<number>) => callback(cb, () => writeSync(fd, buffer, offset, length, position)),
    stat: (path: string, cb: Callback<ReturnType<typeof stat>>) => callback(cb, () => stat(requireEntry(normalize(path)))),
    lstat: (path: string, cb: Callback<ReturnType<typeof stat>>) => callback(cb, () => stat(requireEntry(normalize(path)))),
    fstat: (fd: number, cb: Callback<ReturnType<typeof stat>>) => callback(cb, () => stat(fdEntry(fd).entry)),
    readdir: (path: string, cb: Callback<string[]>) => callback(cb, () => list(normalize(path))),
    mkdir: (path: string, mode: number, cb: Callback) => callback(cb, async () => { const name = normalize(path), entry = create(name, mode, 'directory'); await persist({ paths: [[name, entry.id]], entries: [[entry.id, entry]] }); }),
    unlink: (path: string, cb: Callback) => callback(cb, () => persist(remove(normalize(path), 'file'))),
    rmdir: (path: string, cb: Callback) => callback(cb, () => persist(remove(normalize(path), 'directory'))),
    rename,
    link: (from: string, to: string, cb: Callback) => callback(cb, async () => {
      ensureHealthy(); const source = normalize(from), dest = normalize(to); writable(source); writable(dest);
      const entry = requireEntry(source); if (entry.kind !== 'file') throw error('EPERM', source);
      parentDirectory(dest); if (get(dest)) throw error('EEXIST', dest);
      paths.set(dest, entry.id); entry.links++; entry.ctime = Date.now();
      await persist({ paths: [[dest, entry.id]], entries: [[entry.id, entry]] });
    }),
    fsync: (fd: number, cb: Callback) => callback(cb, async () => {
      const descriptor = fdEntry(fd);
      if (descriptor.flags & (O_WRONLY | O_RDWR)) {
        const entry = descriptor.entry;
        await persistFile(entry);
      }
      else await flush();
    }),
    ftruncate: (fd: number, size: number, cb: Callback) => callback(cb, async () => {
      const d = fdEntry(fd); if (!(d.flags & (O_WRONLY | O_RDWR))) throw error('EBADF');
      resize(d.entry, size); await persistFile(d.entry);
    }),
    truncate: (path: string, size: number, cb: Callback) => callback(cb, async () => {
      const name = normalize(path); writable(name);
      const entry = requireEntry(name);
      await materialize(entry);
      resize(entry, size);
      await persistFile(entry);
    }),
    chmod: (path: string, mode: number, cb: Callback) => changeEntry(path, entry => { entry.mode = (entry.mode & ~0o777) | (mode & 0o777); entry.ctime = Date.now(); }, cb),
    fchmod: (fd: number, mode: number, cb: Callback) => callback(cb, async () => {
      const entry = fdEntry(fd).entry; if (entry.resource) throw error('EROFS');
      entry.mode = (entry.mode & ~0o777) | (mode & 0o777); entry.ctime = Date.now();
      await persist({ entries: [[entry.id, entry]] });
    }),
    utimes: (path: string, atime: number, mtime: number, cb: Callback) => changeEntry(path, entry => {
      entry.atime = atime * 1000; entry.mtime = mtime * 1000; entry.ctime = Date.now();
    }, cb),
    chown: (path: string, _uid: number, _gid: number, cb: Callback) => callback(cb, () => { writable(normalize(path)); requireEntry(normalize(path)); }),
    fchown: (fd: number, _uid: number, _gid: number, cb: Callback) => callback(cb, () => { fdEntry(fd); }),
    lchown: (path: string, _uid: number, _gid: number, cb: Callback) => callback(cb, () => { writable(normalize(path)); requireEntry(normalize(path)); }),
    readlink: (_path: string, cb: Callback) => cb(error('EINVAL')),
    symlink: (_path: string, _link: string, cb: Callback) => cb(error('ENOSYS')),
  };
}


export const fs = nodeFS();

export async function preloadFiles(filePaths: string[]): Promise<void> {
  const files: Entry[] = [];
  for (const path of filePaths) {
    const name = normalize(path);
    const entry = get(name);
    if (!entry) continue;
    if (entry.kind === 'directory') {
      for (const child of children(name)) {
        const node = requireEntry(child);
        if (node.kind === 'file') files.push(node);
      }
    } else files.push(entry);
  }
  let index = 0;
  const workers = Array.from({ length: Math.min(8, files.length) }, async () => {
    while (index < files.length) await materialize(files[index++]);
  });
  await Promise.all(workers);
}

export function releaseFiles(filePaths: string[]): void {
  for (const path of filePaths) {
    const name = normalize(path);
    const descendants = get(name)?.kind === 'directory' ? children(name) : [name];
    for (const child of descendants) {
      const entry = get(child);
      if (entry && !entry.resource && ![...descriptors.values()].some(open => open.entry === entry)) entry.data = undefined;
    }
  }
}


export async function installFS(): Promise<string> {
  if (manifestDigest !== null) return manifestDigest;
  const { storedPaths, storedIDs, storedEntries } = await openStorage();
  for (let i = 0; i < storedPaths.length; i++) paths.set(String(storedPaths[i]), storedIDs[i] as number);
  for (const entry of storedEntries) {
    entries.set(entry.id, entry);
    nextID = Math.max(nextID, entry.id + 1);
  }
  const initial: Mutation = { paths: [], entries: [] };
  for (const path of ['/', '/tmp', '/data', '/jobs', '/resources']) {
    if (!get(path)) {
      const entry = newEntry('directory', 0o755, path === '/resources' ? '/resources' : undefined);
      paths.set(path, entry.id); initial.paths!.push([path, entry.id]); initial.entries!.push([entry.id, entry]);
    }
  }
  if (initial.paths!.length) await persist(initial);
  const manifestResponse = await fetch('/runtime/resources.json');
  if (!manifestResponse.ok) throw error('EIO', '/runtime/resources.json');
  const manifestBytes = await manifestResponse.arrayBuffer();
  const digest = await digestHex(manifestBytes);
  const manifest: unknown = JSON.parse(new TextDecoder().decode(manifestBytes));
  if (!Array.isArray(manifest) || !manifest.every(item => item && typeof item === 'object' &&
    typeof item.path === 'string' && Number.isSafeInteger(item.size) && item.size >= 0 &&
    typeof item.sha256 === 'string' && /^[a-f0-9]{64}$/.test(item.sha256))) throw error('EINVAL', '/runtime/resources.json');
  resourceChildren.set('/resources', []);
  for (const item of manifest as Array<{ path: string; size: number; sha256: string; shared?: boolean }>) {
    const relative = item.path;
    if (!relative || relative.startsWith('/') || relative.split('/').some(part => part === '..' || part === '.' || !part)) throw error('EINVAL', relative);
    const path = `/resources/${relative}`;
    const segments = relative.split('/');
    let prefix = '/resources';
    for (const segment of segments.slice(0, -1)) {
      prefix += '/' + segment;
      if (!get(prefix)) {
        const dir = newEntry('directory', 0o555, prefix);
        paths.set(prefix, dir.id);
        resourceChildren.set(prefix, []);
        resourceChildren.get(parentOf(prefix))!.push(segment);
      }
    }
    if (!get(path)) {
      const base = item.shared ? '/' : '/runtime/resources/';
      const entry = newEntry('file', 0o444, base + segments.map(encodeURIComponent).join('/'));
      entry.size = item.size;
      entry.sha256 = item.sha256;
      paths.set(path, entry.id);
      resourceChildren.get(parentOf(path))!.push(segments[segments.length - 1]);
    }
  }
  for (const names of resourceChildren.values()) names.sort();
  Object.assign(globalThis, { fs });
  const runtime = globalThis as unknown as { process?: unknown; path?: unknown };
  if (!runtime.process) runtime.process = {
    cwd: () => currentDirectory,
    chdir: (path: string) => {
      const name = normalize(path), entry = requireEntry(name);
      if (entry.kind !== 'directory') throw error('ENOTDIR', name);
      currentDirectory = name;
    },
    getuid: () => 0, getgid: () => 0, geteuid: () => 0, getegid: () => 0,
    getgroups: () => [0], umask: () => 0o022, pid: 1, ppid: 0,
  };
  if (!runtime.path) runtime.path = { resolve: (...parts: string[]) => {
    let resolved = currentDirectory;
    for (const part of parts) resolved = part.startsWith('/') ? normalize(part) : normalize(resolved + '/' + part);
    return resolved;
  } };
  manifestDigest = digest;
  return digest;
}
