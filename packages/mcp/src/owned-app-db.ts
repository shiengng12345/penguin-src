import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, realpathSync, type BigIntStats } from "node:fs";
import { basename, dirname, join } from "node:path";
import { ownedContext } from "@penguin/knowledge-core";

type Identity = { dev: string; ino: string; uid: string };
type Held = { path: string; fd: number; identity: Identity; directory: boolean };
function identity(s: BigIntStats): Identity { return { dev: String(s.dev), ino: String(s.ino), uid: String(s.uid) }; }
function same(a: Identity, b: Identity): boolean { return a.dev === b.dev && a.ino === b.ino && a.uid === b.uid; }
export function appDbBoundaryError(message: string): never { throw Object.assign(new Error(`OWNED_APP_DB: ${message}`), { code: "OWNED_APP_DB" }); }
export function isAppDbBoundaryError(error: unknown): boolean { return ["OWNED_APP_DB", "OWNED_STORAGE"].includes((error as { code?: string } | null)?.code ?? ""); }
function missing(error: unknown): boolean { return (error as NodeJS.ErrnoException).code === "ENOENT"; }

/** Read-only desktop boundary. Held identities plus checks retain a same-UID
 * gap before SQLite/path syscalls; this is not atomic OS confinement. */
export class OwnedAppDb {
  readonly dbPath: string;
  private readonly held: Held[] = [];
  private readonly files = new Map<string, Held>();
  private readonly parent: string;
  private parentPresent = false;
  private closed = false;
  private constructor(private readonly context: NonNullable<ReturnType<typeof ownedContext>>, supplied?: string) {
    this.parent = join(context.home, ".penguin");
    this.dbPath = join(this.parent, "penguin.sqlite3");
    if (supplied !== undefined && supplied !== this.dbPath) appDbBoundaryError("outside or aliased database override");
    try {
      if (realpathSync.native(context.root) !== context.root) appDbBoundaryError("root must be canonical");
      this.hold(context.root, true, context.rootIdentity);
      this.exactEntry(context.root, "home");
      this.hold(context.home, true, context.homeIdentity);
      this.exactEntry(context.home, ".penguin");
      const parent = this.named(this.parent);
      if (parent) { this.hold(this.parent, true); this.parentPresent = true; }
      this.check();
    } catch (error) { this.close(); if (isAppDbBoundaryError(error)) throw error; appDbBoundaryError(`cannot bind desktop directories: ${String(error)}`); }
  }
  static fromEnvironment(path?: string): OwnedAppDb | null {
    const context = ownedContext();
    return context ? new OwnedAppDb(context, path) : null;
  }
  private safe(s: BigIntStats, directory: boolean): void {
    if (s.uid !== BigInt(this.context.rootIdentity.uid) || (s.mode & 0o077n) !== 0n || (directory ? !s.isDirectory() : !s.isFile()) || (!directory && s.nlink !== 1n)) appDbBoundaryError("unsafe owner, permissions, type or link count");
  }
  private named(path: string): BigIntStats | null {
    try { return lstatSync(path, { bigint: true }); } catch (error) { if (missing(error)) return null; throw error; }
  }
  private hold(path: string, directory: boolean, expected?: Identity): Held {
    const before = this.named(path);
    if (!before) appDbBoundaryError("required directory or database disappeared");
    this.safe(before, directory);
    if (expected && !same(identity(before), expected)) appDbBoundaryError("directory identity differs from context");
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | (directory ? constants.O_DIRECTORY : 0));
    try {
      const opened = fstatSync(fd, { bigint: true }), after = this.named(path);
      this.safe(opened, directory);
      if (!after || !same(identity(before), identity(opened)) || !same(identity(after), identity(opened))) appDbBoundaryError("opened path binding changed");
      this.safe(after, directory);
      const held = { path, fd, identity: identity(opened), directory }; this.held.push(held); return held;
    } catch (error) { closeSync(fd); throw error; }
  }
  private directories(): void {
    if (this.closed) appDbBoundaryError("boundary already closed");
    for (const held of this.held.filter(h => h.directory)) this.binding(held);
  }
  private binding(held: Held): void {
    const named = this.named(held.path), opened = fstatSync(held.fd, { bigint: true });
    if (!named) appDbBoundaryError("held path disappeared");
    this.safe(named, held.directory); this.safe(opened, held.directory);
    if (!same(identity(named), held.identity) || !same(identity(opened), held.identity)) appDbBoundaryError("held path identity changed");
  }
  private exactEntry(parent: string, leaf: string): void {
    this.directories();
    const names = readdirSync(parent);
    this.directories();
    if (names.some(name => name !== leaf && name.toLowerCase() === leaf.toLowerCase())) appDbBoundaryError("case-aliased directory entry");
    const named = this.named(join(parent, leaf));
    if (named && !names.includes(leaf)) appDbBoundaryError("named entry spelling changed");
    this.directories();
  }
  check(): boolean {
    try {
      this.directories();
      if (realpathSync.native(this.context.root) !== this.context.root) appDbBoundaryError("root canonical spelling changed");
      this.directories();
      this.exactEntry(this.context.root, "home"); this.exactEntry(this.context.home, ".penguin");
      if (!this.parentPresent) {
        if (this.named(this.parent)) appDbBoundaryError("previously absent parent appeared");
        return false;
      }
      for (const path of [this.dbPath, this.dbPath + "-wal", this.dbPath + "-shm", this.dbPath + "-journal"]) {
        this.exactEntry(dirname(path), basename(path));
        const named = this.named(path), held = this.files.get(path);
        if (held) this.binding(held);
        else if (named) { this.directories(); this.files.set(path, this.hold(path, false)); }
        this.directories();
      }
      return this.files.has(this.dbPath);
    } catch (error) { if (isAppDbBoundaryError(error)) throw error; appDbBoundaryError(`desktop binding check failed: ${String(error)}`); }
  }
  close(): void {
    if (this.closed) return; this.closed = true;
    let failed = false, failure: unknown;
    for (const held of this.held.reverse()) try { closeSync(held.fd); } catch (error) { if (!failed) { failed = true; failure = error; } }
    this.held.length = 0;
    if (failed) throw failure;
  }
}
