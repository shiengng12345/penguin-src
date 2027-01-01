import { constants, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync, type BigIntStats } from 'node:fs';
import { dirname, isAbsolute, join, normalize, relative, resolve } from 'node:path';

// Owned-fixture mode: the packaged end-to-end harness runs Penguin inside a
// private fixture root. The app passes the checked context in these variables;
// every runtime-file operation then refuses aliases, links and foreign owners.
type Identity = {
  dev: string;
  ino: string;
  uid: string;
};
type OwnedContext = {
  version: 1;
  root: string;
  home: string;
  rootIdentity: Identity;
  homeIdentity: Identity;
  repositoryRoots?: string[];
};
const MODE = 'PENGUIN_OWNED_MODE';
const CONTEXT = 'PENGUIN_OWNED_CONTEXT';
function failContext(message: string): never { throw Object.assign(new Error(`OWNED_STORAGE: ${message}`), { code: 'OWNED_STORAGE' }); }
function exactPath(path: unknown): path is string {
  return typeof path === 'string' && isAbsolute(path) && !path.includes('\0') && !path.includes('\\') && normalize(path) === path && path !== '/' && !path.endsWith('/') && !path.split('/').some(p => p === '.' || p === '..');
}
function validIdentity(value: unknown): value is Identity {
  return !!value && typeof value === 'object' && ['dev', 'ino', 'uid'].every(key => typeof (value as Record<string, unknown>)[key] === 'string' && /^(0|[1-9][0-9]*)$/.test((value as Record<string, string>)[key]));
}
export function ownedContext(): OwnedContext | null {
  const marker = process.env[MODE], raw = process.env[CONTEXT];
  if (marker === undefined && raw === undefined)
    return null;
  if (marker !== '1' || raw === undefined)
    failContext('owned marker requires a versioned context');
  let value: OwnedContext;
  try {
    value = JSON.parse(raw) as OwnedContext;
  }
  catch {
    return failContext('invalid context JSON');
  }
  if (!value || value.version !== 1 || !exactPath(value.root) || !exactPath(value.home) || value.home !== join(value.root, 'home') || !validIdentity(value.rootIdentity) || !validIdentity(value.homeIdentity))
    failContext('invalid context shape');
  if (typeof process.getuid !== 'function' || value.rootIdentity.uid !== String(process.getuid()) || value.homeIdentity.uid !== String(process.getuid()))
    failContext('context owner differs from current UID');
  return value;
}

function fail(message: string): never { throw new Error(`OWNED_RUNTIME: ${message}`); }
function sameStat(a: BigIntStats, b: BigIntStats): boolean { return a.dev === b.dev && a.ino === b.ino && a.uid === b.uid; }
const leases = new Map<string, BigIntStats>();

/** A bounded, no-follow runtime-file operation with retained ancestor handles.
 * The Node syscall path still has the documented same-UID race limit. */
export function ownedRuntimeFile<T>(path: string, operation: 'read' | 'lease' | 'release' | 'stat', body?: string): { value: T } | null {
  const context = ownedContext();
  if (!context) return null;
  const root = join(context.home, '.penguin', 'runtimes');
  const rel = relative(root, path);
  if (resolve(path) !== path || !rel || rel.startsWith('../') || rel.includes('\\') || rel.split('/').some(p => p === '..' || p === '.' || !p)) fail('runtime path escapes owned runtime root');
  const parts = rel.split('/');
  if ((operation === 'lease' || operation === 'release') && (parts.length !== 3 || parts[1] !== '.leases' || !/^[1-9][0-9]*\.lease$/.test(parts[2]!))) fail('invalid lease path');
  const held: Array<{ path: string; fd: number; identity: BigIntStats }> = [];
  const checkType = (stat: BigIntStats, directory: boolean) => {
    if (String(stat.uid) !== context.rootIdentity.uid || (stat.mode & 0o077n) !== 0n || (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n)) fail('unsafe runtime owner, mode, type or links');
  };
  const check = () => {
    for (const entry of held) {
      const named = lstatSync(entry.path, { bigint: true }), opened = fstatSync(entry.fd, { bigint: true });
      checkType(named, true); checkType(opened, true);
      if (!sameStat(named, entry.identity) || !sameStat(opened, entry.identity)) fail('runtime ancestor identity changed');
    }
  };
  try {
    if (realpathSync(context.root) !== context.root) fail('owned root alias');
    const parents = [context.root, context.home, join(context.home, '.penguin'), root];
    for (let i = 0; i < parts.length - 1; i++) parents.push(join(root, ...parts.slice(0, i + 1)));
    for (const parent of parents) {
      check();
      let named: BigIntStats;
      try { named = lstatSync(parent, { bigint: true }); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        if (operation !== 'lease' || parent !== dirname(path)) {
          if (operation === 'read' || operation === 'stat') return { value: null as T };
          throw error;
        }
        // A peer may create the shared .leases directory after our real
        // ENOENT. EEXIST only permits the normal no-follow validation below;
        // it never makes an alias, public directory or changed ancestor safe.
        try { mkdirSync(parent, { mode: 0o700 }); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
        named = lstatSync(parent, { bigint: true });
      }
      checkType(named, true);
      const expected = parent === context.root ? context.rootIdentity : parent === context.home ? context.homeIdentity : null;
      if (expected && (String(named.dev) !== expected.dev || String(named.ino) !== expected.ino || String(named.uid) !== expected.uid)) fail('owned context identity changed');
      const fd = openSync(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      held.push({ path: parent, fd, identity: named }); check();
    }
    let before: BigIntStats | null = null;
    try { before = lstatSync(path, { bigint: true }); checkType(before, false); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (operation === 'release') {
      const own = leases.get(path);
      if (!own) fail('lease was not created by this process');
      if (before && !sameStat(before, own)) fail('lease identity changed');
      check(); if (before) unlinkSync(path); leases.delete(path); check();
      return { value: undefined as T };
    }
    if (operation === 'lease' && before) fail('lease already exists');
    if (operation !== 'lease' && !before) return { value: null as T };
    const fd = openSync(path, operation === 'lease' ? constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW : constants.O_RDONLY | constants.O_NOFOLLOW, 0o600);
    try {
      const opened = fstatSync(fd, { bigint: true }); checkType(opened, false);
      if (before && !sameStat(before, opened)) fail('runtime file identity changed');
      let result: unknown;
      if (operation === 'lease') { writeFileSync(fd, body ?? ''); leases.set(path, opened); result = path; }
      else if (operation === 'read') { if (opened.size > 8n * 1024n * 1024n) fail('runtime manifest too large'); result = readFileSync(fd, 'utf8'); }
      else result = Number(opened.mtimeMs);
      const after = lstatSync(path, { bigint: true }); checkType(after, false);
      if (!sameStat(after, opened)) fail('runtime named file changed');
      check(); return { value: result as T };
    } finally { closeSync(fd); }
  } finally { for (const entry of held) closeSync(entry.fd); }
}
