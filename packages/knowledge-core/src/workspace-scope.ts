import { constants, closeSync, existsSync, fstatSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { ownedContext } from "./owned-storage.js";

function denied(message: string): never { throw new Error(`WORKSPACE_SCOPE_DENIED: ${message}`); }

/** Validate the explicit owned repository set at every writer boundary. No
 * canonicalization may turn a supplied alias into authorization. Node's path
 * APIs still have a same-UID last-check-to-syscall race; this is not a sandbox. */
export function ownedRepositoryRoots(): string[] | null {
  const context = ownedContext();
  if (!context) return null;
  const held: number[] = [];
  try {
    for (const [path, expected] of [[context.root, context.rootIdentity], [context.home, context.homeIdentity]] as const) {
      if (realpathSync.native(path) !== path) denied("owned home alias");
      const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); held.push(fd);
      const opened = fstatSync(fd, { bigint: true }), named = lstatSync(path, { bigint: true });
      if (!opened.isDirectory() || (opened.mode & 0o077n) !== 0n || String(opened.uid) !== expected.uid || String(opened.dev) !== expected.dev || String(opened.ino) !== expected.ino || opened.dev !== named.dev || opened.ino !== named.ino) denied("owned home identity changed");
    }
    if (!Array.isArray(context.repositoryRoots)) denied("owned repository allowlist is missing");
    const roots = context.repositoryRoots;
    for (const root of roots) {
      if (typeof root !== 'string' || !root.startsWith(join(context.home, 'repos') + '/') || resolve(root) !== root) denied("invalid owned repository root");
      // Missing checkouts may be removed from autostart by the owner. They do
      // not gain authorization by resolving their nearest existing ancestor.
      if (existsSync(root)) validateOwnedRepository(root, false);
    }
    return [...new Set(roots)];
  } finally { for (const fd of held) closeSync(fd); }
}

function validateOwnedRepository(path: string, tree: boolean): void {
  if (!isAbsolute(path) || resolve(path) !== path || realpathSync.native(path) !== path) denied("owned repository alias");
  let count = 0;
  const visit = (entry: string, depth: number) => {
    if (++count > 100000 || depth > 64) denied("owned repository tree bound exceeded");
    const st = lstatSync(entry);
    if (st.uid !== process.getuid?.() || (st.mode & 0o022) !== 0 || st.isSymbolicLink() || (!st.isDirectory() && (!st.isFile() || st.nlink !== 1))) denied("unsafe owned repository entry");
    if (st.isFile()) {
      const local = relative(path, entry).replaceAll('\\', '/');
      if (basename(entry) === '.git' || /(?:^|\/)\.git\/(?:commondir|objects\/info\/(?:alternates|http-alternates))$/.test(local)) denied('owned Git storage indirection');
      if (/(?:^|\/)\.git\/config(?:\.worktree)?$/.test(local)) {
        const fd = openSync(entry, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          const file = fstatSync(fd);
          if (file.size > 1024 * 1024 || file.ino !== st.ino || file.dev !== st.dev) denied('owned Git configuration changed or exceeds limit');
          const text = readFileSync(fd, 'utf8');
          if (/^\s*\[\s*include(?:if)?(?:\s|\])/im.test(text) || /^\s*(?:worktree|worktreeConfig)\s*=/im.test(text)) denied('owned Git configuration indirection');
        } finally { closeSync(fd); }
      }
    }
    if (tree && st.isDirectory()) for (const name of readdirSync(entry)) visit(join(entry, name), depth + 1);
  };
  visit(path, 0);
  if (!lstatSync(path).isDirectory()) denied("owned repository root is not a directory");
}

export function assertOwnedRepository(path: string): void {
  const roots = ownedRepositoryRoots();
  if (!roots) return;
  if (!roots.includes(path)) denied("repository is outside the owned allowlist");
  validateOwnedRepository(path, true);
}

/** Resolve workspace roots canonically so lexical traversal and symlink escapes cannot widen scope. */
export function parseWorkspaceRoots(value: string | undefined, fallback: string): string[] {
  const owned = ownedRepositoryRoots();
  if (owned) {
    if (value === undefined) denied("owned workspace roots must be passed explicitly");
    const roots = value.split(/[,\n]/).map(item => item.trim()).filter(Boolean);
    for (const root of roots) if (!owned.includes(root)) denied("workspace root is outside the owned allowlist");
    return [...new Set(roots)];
  }
  const raw = (value ?? "").split(/[,\n]/).map((item) => item.trim()).filter(Boolean);
  const candidates = raw.length > 0 ? raw : [fallback];
  return [...new Set(candidates.map(canonicalExistingPath).filter((item): item is string => item !== null))];
}

export function canonicalExistingPath(path: string): string | null {
  const absolute = isAbsolute(path) ? path : resolve(path);
  if (!existsSync(absolute)) return null;
  try { return realpathSync.native(absolute).replace(/\/+$/, "") || "/"; } catch { return null; }
}

export function canonicalPathForCheck(path: string): string {
  const existing = canonicalExistingPath(path);
  if (existing) return existing;
  let candidate = isAbsolute(path) ? resolve(path) : resolve(path);
  const suffix: string[] = [];
  while (!existsSync(candidate) && candidate !== dirname(candidate)) {
    suffix.unshift(basename(candidate));
    candidate = dirname(candidate);
  }
  const base = canonicalExistingPath(candidate) ?? candidate;
  return resolve(base, ...suffix).replace(/\/+$/, "") || "/";
}

export function isPathWithinWorkspace(path: string, roots: readonly string[]): boolean {
  const target = canonicalPathForCheck(path);
  return roots.some((root) => {
    const rest = relative(canonicalPathForCheck(root), target);
    return rest === "" || (!rest.startsWith(".." + "/") && rest !== ".." && !isAbsolute(rest));
  });
}

export function assertWorkspacePath(path: string, roots: readonly string[], label = "path"): string {
  assertOwnedRepository(path);
  const canonical = canonicalPathForCheck(path);
  if (!isPathWithinWorkspace(canonical, roots)) {
    throw new Error(`WORKSPACE_SCOPE_DENIED: ${label} is outside configured workspace roots`);
  }
  return canonical;
}
