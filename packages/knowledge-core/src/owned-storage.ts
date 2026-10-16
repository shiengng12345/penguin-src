import { constants, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, unlinkSync, linkSync, renameSync, writeFileSync, type Stats, type BigIntStats } from 'node:fs';
import { join, normalize, isAbsolute, dirname, basename } from 'node:path';
type MigrationOwnerObservation = { readonly bytes: Buffer };
type Identity = {
  dev: string;
  ino: string;
  uid: string;
};
type MigrationPhysicalProof = {
  suffix?: string;
  size: number;
  mtimeMs: number;
  dev?: number;
  device?: number;
  ino: number;
  birthtimeMs: number;
  sha256?: string;
};
type MigrationOwnerProof = {
  format: number;
  attemptId: string;
  sourcePath: string;
  fromVersion: number;
  toVersion: number;
  ownerPid: number;
  sourceIdentity?: { path: string; schemaVersion?: number; files?: MigrationPhysicalProof[] };
  createdAt?: string;
  ownerProcessStartToken?: unknown;
  backupIdentity?: { path: string; files?: MigrationPhysicalProof[] };
  manifestIdentity?: MigrationPhysicalProof & { path: string };
};
type OwnedContext = {
  version: 1;
  root: string;
  home: string;
  rootIdentity: Identity;
  homeIdentity: Identity;
  repositoryRoots?: string[];
};
const MODE = 'PENGUIN_KNOWLEDGE_OWNED_MODE';
const CONTEXT = 'PENGUIN_KNOWLEDGE_OWNED_CONTEXT';
const MIGRATION_UUID = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-5][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}';
const MIGRATION_BASE = /^(knowledge\.db\.schema-v([1-9][0-9]*)-to-v([1-9][0-9]*)\.bak)(.*)$/;
const MIGRATION_ATTEMPT = new RegExp(`^\\.attempt-(${MIGRATION_UUID})\\.(tmp|owner\\.json)(.*)$`);
const MIGRATION_OWNER_SUFFIX = new RegExp(`^(?:\\.(?:update|scavenge)-${MIGRATION_UUID})?$`);
const MIGRATION_TEMP_SUFFIX = new RegExp(`^(?:\\.(?:scavenge|orphan)-${MIGRATION_UUID})?(?:-(?:wal|shm|journal))?$`);
const MIGRATION_CLAIM_SUFFIX = new RegExp(`^(?:\\.(?:reap|release)-${MIGRATION_UUID})?$`);
const MIGRATION_FIXED_SUFFIX = new RegExp(`^(?:\\.(?:cleanup|rollback)-${MIGRATION_UUID})?(?:-(?:wal|shm|journal))?$`);
function fail(message: string): never { throw Object.assign(new Error(`OWNED_STORAGE: ${message}`), { code: 'OWNED_STORAGE' }); }
function missing(error: unknown): boolean { return (error as NodeJS.ErrnoException).code === 'ENOENT'; }
function identity(s: BigIntStats): Identity { return { dev: String(s.dev), ino: String(s.ino), uid: String(s.uid) }; }
function same(a: Identity, b: Identity): boolean { return a.dev === b.dev && a.ino === b.ino && a.uid === b.uid; }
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
    fail('owned marker requires a versioned context');
  let value: OwnedContext;
  try {
    value = JSON.parse(raw) as OwnedContext;
  }
  catch {
    return fail('invalid context JSON');
  }
  if (!value || value.version !== 1 || !exactPath(value.root) || !exactPath(value.home) || value.home !== join(value.root, 'home') || !validIdentity(value.rootIdentity) || !validIdentity(value.homeIdentity))
    fail('invalid context shape');
  if (typeof process.getuid !== 'function' || value.rootIdentity.uid !== String(process.getuid()) || value.homeIdentity.uid !== String(process.getuid()))
    fail('context owner differs from current UID');
  return value;
}
/** Incremental fixture guard. Node/SQLite path APIs retain a same-UID race at
* the last syscall; this is validation and held identity, not OS confinement.
* Migration IO shares these held identities. SQLite temp_store=MEMORY avoids
* SQLite sort/TEMP files at the cost of workload-dependent process RAM. */
export class OwnedStorage {
  readonly directory: string;
  readonly dbPath: string;
  readonly ledgerPath: string;
  private readonly directories: Array<{
    path: string;
    fd: number;
    identity: Identity;
  }> = [];
  private closed = false;
  private readonly files = new Map<string, Identity>();
  private readonly migrationFiles = new Map<string, Identity>();
  // Only links created through this guard acquire in-process alias provenance.
  private readonly migrationLinks = new Map<string, Set<string>>();
  private readonly ownerObservations = new WeakMap<MigrationOwnerObservation, { path: string; identity: Identity; newlyBound: boolean }>();
  private constructor(private readonly value: OwnedContext, private readonly liveMigrationPeer?: (pid: number, token: unknown) => boolean) {
    this.directory = join(value.home, '.penguin', 'knowledge');
    this.dbPath = join(this.directory, 'knowledge.db');
    this.ledgerPath = join(this.directory, 'ledger.jsonl');
    try {
      if (realpathSync(value.root) !== value.root)
        fail('root must be canonical without aliases');
      this.holdDirectory(value.root, value.rootIdentity);
      this.holdDirectory(value.home, value.homeIdentity);
      for (const path of [join(value.home, '.penguin'), this.directory]) {
        this.checkDirectories();
        try {
          lstatSync(path);
        }
        catch (error) {
          if (!missing(error))
            throw error;
          mkdirSync(path, { mode: 0o700 });
        }
        this.holdDirectory(path);
      }
      this.checkDirectories();
    }
    catch (error) {
      this.close();
      throw error;
    }
  }
  static fromEnvironment(paths?: {
    dbPath?: string;
    ledgerPath?: string;
  }, liveMigrationPeer?: (pid: number, token: unknown) => boolean): OwnedStorage | null {
    const value = ownedContext();
    if (!value)
      return null;
    // Reject raw overrides before directory creation. Never canonicalize an
    // outside/aliased override and accept its resolved spelling.
    const dbPath = join(value.home, '.penguin', 'knowledge', 'knowledge.db');
    const ledgerPath = join(value.home, '.penguin', 'knowledge', 'ledger.jsonl');
    for (const [supplied, expected] of [[paths?.dbPath, dbPath], [paths?.ledgerPath, ledgerPath], [process.env.PENGUIN_KNOWLEDGE_DB, dbPath], [process.env.PENGUIN_KNOWLEDGE_LEDGER, ledgerPath]]) {
      if (supplied !== undefined && supplied !== expected)
        fail('outside or aliased persistence override');
    }
    return new OwnedStorage(value, liveMigrationPeer);
  }
  private checkType(s: BigIntStats, directory: boolean, allowBackupLinks = false): void {
    if (s.uid !== BigInt(this.value.rootIdentity.uid) || (s.mode & (allowBackupLinks ? 0o022n : 0o077n)) !== 0n || (directory ? !s.isDirectory() : !s.isFile()) || (!directory && !allowBackupLinks && s.nlink !== 1n))
      fail('unsafe owner, permissions, type or link count');
  }
  private holdDirectory(path: string, expected?: Identity): void {
    const before = lstatSync(path, { bigint: true });
    this.checkType(before, true);
    if (expected && !same(identity(before), expected))
      fail('directory identity differs from context');
    const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const opened = fstatSync(fd, { bigint: true });
      this.checkType(opened, true);
      if (!same(identity(before), identity(opened)) || !same(identity(lstatSync(path, { bigint: true })), identity(opened)))
        fail('directory binding changed');
      this.directories.push({ path, fd, identity: identity(opened) });
    }
    catch (error) {
      closeSync(fd);
      throw error;
    }
  }
  checkDirectories(): void {
    if (this.closed)
      fail('guard already closed');
    for (const held of this.directories) {
      const named = lstatSync(held.path, { bigint: true }), opened = fstatSync(held.fd, { bigint: true });
      this.checkType(named, true);
      this.checkType(opened, true);
      if (!same(identity(named), held.identity) || !same(identity(opened), held.identity))
        fail('directory binding changed');
    }
  }
  private allowed(path: string): void {
    if (![this.dbPath, this.dbPath + '-wal', this.dbPath + '-shm', this.dbPath + '-journal', this.ledgerPath, this.ledgerPath + '.lock', this.ledgerPath + '.corrupt'].includes(path))
      fail('unexpected persistence path');
  }
  checkFile(path: string): BigIntStats | null {
    this.allowed(path);
    this.checkDirectories();
    try {
      const s = lstatSync(path, { bigint: true });
      this.checkType(s, false);
      const expected = this.files.get(path);
      if (expected && !same(identity(s), expected))
        fail('previously opened file binding changed');
      return s;
    }
    catch (error) {
      if (missing(error) && !this.files.has(path))
        return null;
      if (missing(error))
        fail('previously opened file disappeared');
      throw error;
    }
  }
  checkPersistence(): void {
    this.checkDirectories();
    for (const path of [this.dbPath, this.dbPath + '-wal', this.dbPath + '-shm', this.dbPath + '-journal', this.ledgerPath, this.ledgerPath + '.lock', this.ledgerPath + '.corrupt'])
      this.checkFile(path);
    for (const name of this.migrationNames())
      this.checkMigrationObservation(join(this.directory, name), true);
    this.checkDirectories();
  }
  openFile(path: string, flags: number): number {
    const before = this.checkFile(path);
    const fd = openSync(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      this.checkBound(path, fd);
      if (before && !same(identity(before), identity(fstatSync(fd, { bigint: true }))))
        fail('file changed during open');
      this.files.set(path, identity(fstatSync(fd, { bigint: true })));
      return fd;
    }
    catch (error) {
      closeSync(fd);
      throw error;
    }
  }
  checkBound(path: string, fd: number): void {
    const named = this.checkFile(path), opened = fstatSync(fd, { bigint: true });
    this.checkType(opened, false);
    if (!named || !same(identity(named), identity(opened)))
      fail('file binding changed');
  }
  read(path: string): string | null {
    return this.readBytes(path)?.toString('utf8') ?? null;
  }
  readBytes(path: string): Buffer | null {
    if (!this.checkFile(path))
      return null;
    const fd = this.openFile(path, constants.O_RDONLY);
    try {
      this.checkBound(path, fd);
      const raw = readFileSync(fd);
      this.checkBound(path, fd);
      return raw;
    }
    finally {
      closeSync(fd);
    }
  }
  unlinkBound(path: string, expected: Identity): void {
    const named = this.checkFile(path);
    if (!named || !same(identity(named), expected))
      fail('refusing to unlink replaced lock');
    this.checkDirectories();
    unlinkSync(path);
    this.checkDirectories();
  }
  fileIdentity(path: string): Identity | null { const s = this.checkFile(path); return s ? identity(s) : null; }
  descriptorIdentity(fd: number): Identity { return identity(fstatSync(fd, { bigint: true })); }
  /** Exact generated leaves, never an arbitrary prefix or descendant. */
  private migrationLeaf(path: string): { base: string; from: number; to: number; attempt?: string; kind: 'backup' | 'manifest' | 'owner' | 'claim'; sidecar: boolean } {
    if (dirname(path) !== this.directory || join(this.directory, basename(path)) !== path)
      fail('outside or aliased migration path');
    const match = MIGRATION_BASE.exec(basename(path));
    if (!match) fail('unexpected migration path');
    const from = Number(match[2]), to = Number(match[3]);
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from >= to) fail('invalid migration versions');
    let rest = match[4], kind: 'backup' | 'manifest' | 'owner' | 'claim' = 'backup';
    if (rest.startsWith('.manifest.json')) { kind = 'manifest'; rest = rest.slice('.manifest.json'.length); }
    let attempt: string | undefined;
    const temporary = MIGRATION_ATTEMPT.exec(rest);
    if (temporary) {
      attempt = temporary[1];
      if (temporary[2] === 'owner.json') {
        if (kind !== 'backup') fail('unexpected migration owner');
        kind = 'owner';
        if (!MIGRATION_OWNER_SUFFIX.test(temporary[3])) fail('unexpected owner suffix');
        return { base: match[1], from, to, attempt, kind, sidecar: false };
      }
      rest = temporary[3];
      if (!MIGRATION_TEMP_SUFFIX.test(rest)) fail('unexpected attempt suffix');
    } else if (kind === 'manifest' && rest.startsWith('.cleanup-claim.json')) {
      rest = rest.slice('.cleanup-claim.json'.length);
      if (!MIGRATION_CLAIM_SUFFIX.test(rest)) fail('unexpected claim suffix');
      return { base: match[1], from, to, kind: 'claim', sidecar: false };
    } else if (!MIGRATION_FIXED_SUFFIX.test(rest)) {
      fail('unexpected migration suffix');
    }
    const sidecar = /-(wal|shm|journal)$/.test(rest);
    if (kind !== 'backup' && sidecar) fail('unexpected JSON sidecar');
    return { base: match[1], from, to, attempt, kind, sidecar };
  }
  migrationNames(): string[] {
    this.checkDirectories();
    const names = readdirSync(this.directory).filter(name => {
      try { this.migrationLeaf(join(this.directory, name)); return true; }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'OWNED_STORAGE') return false; throw error; }
    });
    this.checkDirectories();
    return names;
  }
  /** Bind the exact directory entry as well as its inode: case-insensitive
   * filesystems can resolve a canonical spelling to a differently named leaf.
   * This retains the documented same-UID race before the final path syscall. */
  private migrationNamedStat(path: string, census = false): BigIntStats | null {
    this.migrationLeaf(path);
    const exactEntry = () => {
      this.checkDirectories();
      const present = readdirSync(this.directory).includes(basename(path));
      this.checkDirectories();
      return present;
    };
    const before = exactEntry();
    let value: BigIntStats;
    try { value = lstatSync(path, { bigint: true }); }
    catch (error) {
      this.checkDirectories();
      if (missing(error)) return null;
      throw error;
    }
    if (!before) fail('migration actual directory entry spelling changed');
    if (!exactEntry() && !(census && this.checkPublishedPeerUpdate(path, value)))
      fail('migration actual directory entry spelling changed');
    return value;
  }

  /** Only a directory census can observe this completed atomic transition.
   * Actual IO and every held binding keep the strict named-path contract. */
  private checkPublishedPeerUpdate(path: string, observed: BigIntStats): boolean {
    const leaf = this.migrationLeaf(path);
    const target = join(this.directory, `${leaf.base}.attempt-${leaf.attempt}.owner.json`);
    if (leaf.kind !== 'owner' || !leaf.attempt || !path.startsWith(target + '.update-') ||
      this.migrationFiles.has(path) || this.migrationFiles.has(target) || !this.liveMigrationPeer)
      return false;
    this.migrationType(observed);
    if (observed.nlink !== 1n) fail('unproven owner update links');
    // A case-only rename, surviving alias, or source replacement is not the
    // producer's rename-to-stable operation, even on case-insensitive volumes.
    const absent = () => {
      this.checkDirectories();
      try { lstatSync(path, { bigint: true }); return false; }
      catch (error) { if (!missing(error)) throw error; }
      this.checkDirectories();
      return true;
    };
    if (!absent()) return false;
    let fd: number;
    try { fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch { return fail('published owner update target is unavailable'); }
    try {
      const check = () => {
        const named = this.migrationNamedStat(target), opened = fstatSync(fd, { bigint: true });
        if (!named) fail('published owner update missing');
        this.migrationType(named); this.migrationType(opened);
        if (named.nlink !== 1n || opened.nlink !== 1n ||
          !same(identity(observed), identity(named)) || !same(identity(named), identity(opened)) ||
          this.migrationFiles.has(path) || this.migrationFiles.has(target) || !absent())
          fail('published owner update binding changed');
        this.checkDirectories();
      };
      check();
      const raw = readFileSync(fd, 'utf8');
      check();
      let owner: MigrationOwnerProof;
      try { owner = JSON.parse(raw) as MigrationOwnerProof; }
      catch { return fail('invalid published owner update JSON'); }
      if (!owner || typeof owner !== 'object') fail('invalid published owner update shape');
      const source = this.checkFile(this.dbPath);
      const sourceNumeric = lstatSync(this.dbPath);
      const sourceAfter = this.checkFile(this.dbPath);
      const sourceProof = Array.isArray(owner.sourceIdentity?.files) ? owner.sourceIdentity.files.find(file => file?.suffix === '') : undefined;
      const backupPath = join(this.directory, `${leaf.base}.attempt-${leaf.attempt}.tmp`);
      const proof = Array.isArray(owner.backupIdentity?.files) ? owner.backupIdentity.files.find(file => file?.suffix === '') : undefined;
      const createdAt = Date.parse(owner.createdAt ?? '');
      if (owner.format !== 3 || owner.attemptId !== leaf.attempt || owner.sourcePath !== this.dbPath ||
        owner.fromVersion !== leaf.from || owner.toVersion !== leaf.to ||
        !Number.isSafeInteger(owner.ownerPid) || owner.ownerPid <= 0 || owner.ownerPid === process.pid ||
        !Number.isFinite(createdAt) || createdAt > Date.now() + 60_000 ||
        owner.sourceIdentity?.path !== this.dbPath || owner.sourceIdentity.schemaVersion !== leaf.from ||
        !source || !sourceAfter || !same(identity(source), identity(sourceAfter)) || !sourceProof || sourceProof.device !== Number(source.dev) ||
        sourceProof.ino !== Number(source.ino) || sourceNumeric.dev !== Number(source.dev) ||
        sourceNumeric.ino !== Number(source.ino) || sourceProof.birthtimeMs !== sourceNumeric.birthtimeMs ||
        owner.backupIdentity?.path !== backupPath || !proof)
        fail('published owner update provenance is unproven');
      // An update is published only after the producer recorded its completed
      // VACUUM preimage. Corroborate that phase with the actual private inode.
      const backup = this.checkMigrationFile(backupPath);
      const backupNumeric = lstatSync(backupPath);
      const backupAfter = this.checkMigrationFile(backupPath);
      if (!backup || proof.device !== Number(backup.dev) || proof.ino !== Number(backup.ino) ||
        !backupAfter || !same(identity(backup), identity(backupAfter)) ||
        backupNumeric.dev !== Number(backup.dev) || backupNumeric.ino !== Number(backup.ino) ||
        proof.size !== backupNumeric.size || proof.mtimeMs !== backupNumeric.mtimeMs ||
        proof.birthtimeMs !== backupNumeric.birthtimeMs ||
        !this.liveMigrationPeer(owner.ownerPid, owner.ownerProcessStartToken))
        fail('published owner update peer or phase is unproven');
      check();
      return true;
    } catch (error) { if (missing(error)) fail('published owner update proof disappeared'); throw error; }
    finally { closeSync(fd); }
  }

  private migrationType(s: BigIntStats): void {
    if (s.uid !== BigInt(this.value.rootIdentity.uid) || (s.mode & 0o077n) !== 0n || !s.isFile() || s.nlink < 1n)
      fail('unsafe migration owner, permissions or type');
  }
  private inodeKey(s: BigIntStats): string { return `${s.dev}:${s.ino}`; }
  private readSingleOwner(path: string): MigrationOwnerProof {
    this.migrationLeaf(path); this.checkDirectories();
    const before = this.migrationNamedStat(path);
    if (!before) fail('migration owner missing');
    this.migrationType(before);
    if (before.nlink !== 1n) fail('unproven migration owner links');
    const expected = this.migrationFiles.get(path);
    if (expected && !same(identity(before), expected)) fail('migration owner binding changed');
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const check = () => {
        this.checkDirectories();
        const named = this.migrationNamedStat(path), opened = fstatSync(fd, { bigint: true });
        if (!named) fail('migration owner missing');
        this.migrationType(named); this.migrationType(opened);
        if (named.nlink !== 1n || opened.nlink !== 1n || !same(identity(before), identity(named)) || !same(identity(named), identity(opened))) fail('owner binding changed');
      };
      check(); const raw = readFileSync(fd, 'utf8'); check();
      this.migrationFiles.set(path, identity(before));
      try { return JSON.parse(raw) as MigrationOwnerProof; } catch { return fail('invalid interrupted publication owner JSON'); }
    } finally { closeSync(fd); }
  }
  private checkMigrationLinks(path: string, s: BigIntStats): void {
    if (s.nlink === 1n) return;
    const leaf = this.migrationLeaf(path);
    if (leaf.sidecar) fail('unproven migration hardlinks');
    const aliases = this.migrationNames().map(name => join(this.directory, name)).filter(candidate => {
      const other = this.migrationNamedStat(candidate);
      return other !== null && same(identity(other), identity(s));
    });
    if (BigInt(aliases.length) !== s.nlink || aliases.length !== 2) fail('migration links escape checked directory');
    for (const alias of aliases) {
      const other = this.migrationNamedStat(alias);
      if (!other) fail('migration alias missing');
      this.migrationType(other);
      const parsed = this.migrationLeaf(alias);
      if (parsed.base !== leaf.base || parsed.kind !== leaf.kind || parsed.sidecar || (leaf.kind === 'owner' && parsed.attempt !== leaf.attempt)) fail('unrelated migration aliases');
    }
    const known = this.migrationLinks.get(this.inodeKey(s));
    if (known && aliases.every(alias => known.has(alias))) return;
    // A JSON restore may briefly have two links created by this held guard.
    // Re-entry cannot adopt such aliases without this operation provenance.
    if (leaf.kind !== 'backup' && leaf.kind !== 'manifest') fail('unproven migration hardlinks');
    // Re-entry after interruption: exactly a fixed publication plus its
    // UUID temporary leaf, corroborated by a private, single-link owner file.
    const fixed = join(this.directory, leaf.base + (leaf.kind === 'manifest' ? '.manifest.json' : ''));
    const temporary = aliases.find(alias => {
      const parsed = this.migrationLeaf(alias);
      return parsed.attempt && alias === fixed + `.attempt-${parsed.attempt}.tmp`;
    });
    if (!aliases.includes(fixed) || !temporary) fail('unproven interrupted publication links');
    const attempt = this.migrationLeaf(temporary).attempt!;
    const owner = this.readSingleOwner(join(this.directory, leaf.base + `.attempt-${attempt}.owner.json`));
    if (![1, 2, 3].includes(owner?.format) || owner.attemptId !== attempt || owner.sourcePath !== this.dbPath || owner.fromVersion !== leaf.from || owner.toVersion !== leaf.to || !Number.isSafeInteger(owner.ownerPid) || owner.ownerPid <= 0 || owner.sourceIdentity?.path !== this.dbPath)
      fail('interrupted publication owner is invalid');
    if (!this.migrationNamedStat(temporary)) fail('migration temporary missing');
    const numeric = lstatSync(temporary);
    if (!this.migrationNamedStat(temporary)) fail('migration temporary missing');
    const proof = leaf.kind === 'manifest' ? owner.manifestIdentity : (Array.isArray(owner.backupIdentity?.files) ? owner.backupIdentity.files.find(file => file.suffix === '') : undefined);
    const proofPath = leaf.kind === 'manifest' ? owner.manifestIdentity?.path : owner.backupIdentity?.path;
    if (!proof || proofPath !== temporary || proof.size !== numeric.size || proof.mtimeMs !== numeric.mtimeMs || (leaf.kind === 'manifest' ? proof.dev : proof.device) !== numeric.dev || proof.ino !== numeric.ino || proof.birthtimeMs !== numeric.birthtimeMs || (leaf.kind === 'manifest' && (typeof proof.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(proof.sha256))))
      fail('interrupted publication inode is unproven');
    this.migrationLinks.set(this.inodeKey(s), new Set(aliases));
  }
  checkMigrationFile(path: string): BigIntStats | null {
    return this.checkMigrationObservation(path, false);
  }
  private checkMigrationObservation(path: string, census: boolean): BigIntStats | null {
    this.migrationLeaf(path); this.checkDirectories();
    try {
      const s = this.migrationNamedStat(path, census);
      if (!s) {
        if (this.migrationFiles.has(path)) fail('held migration file disappeared');
        return null;
      }
      this.migrationType(s);
      const expected = this.migrationFiles.get(path);
      if (expected && !same(identity(s), expected)) fail('migration file binding changed');
      this.checkMigrationLinks(path, s);
      this.checkDirectories();
      return s;
    } catch (error) {
      if (missing(error) && !this.migrationFiles.has(path)) return null;
      if (missing(error)) fail('held migration file disappeared');
      throw error;
    }
  }
  private migrationBound(path: string, fd: number): void {
    const named = this.checkMigrationFile(path), opened = fstatSync(fd, { bigint: true });
    this.migrationType(opened);
    if (!named || !same(identity(named), identity(opened))) fail('migration descriptor binding changed');
  }
  private openMigrationFile(path: string, flags: number): number {
    if ((flags & constants.O_TRUNC) !== 0) fail('migration truncation before validation');
    const before = this.checkMigrationFile(path);
    const fd = openSync(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      this.migrationBound(path, fd);
      const opened = fstatSync(fd, { bigint: true });
      if (before && !same(identity(before), identity(opened))) fail('migration changed during open');
      this.migrationFiles.set(path, identity(opened));
      return fd;
    } catch (error) { closeSync(fd); throw error; }
  }
  migrationRead(path: string): Buffer {
    const fd = this.openMigrationFile(path, constants.O_RDONLY);
    try { this.migrationBound(path, fd); const bytes = readFileSync(fd); this.migrationBound(path, fd); return bytes; }
    finally { closeSync(fd); }
  }
  /** A scavenger may observe a live peer's atomically updated owner metadata.
   * Reads still retain their exact identity until the caller validates the
   * owner/source and process birth/liveness. Existing creator bindings survive. */
  observeMigrationOwner(path: string): MigrationOwnerObservation {
    const leaf = this.migrationLeaf(path);
    if (leaf.kind !== 'owner' || !leaf.attempt || path !== join(this.directory, `${leaf.base}.attempt-${leaf.attempt}.owner.json`))
      fail('unexpected observed owner path');
    const newlyBound = !this.migrationFiles.has(path);
    const bytes = this.migrationRead(path);
    const expected = this.migrationFiles.get(path);
    if (!expected) fail('owner observation lost binding');
    const observation = Object.freeze({ bytes });
    this.ownerObservations.set(observation, { path, identity: expected, newlyBound });
    return observation;
  }
  /** Called only after the schema scavenger's full validation reports a live
   * peer. This retires this observation, never adopts a replacement inode. */
  releaseLivePeerOwnerObservation(observation: MigrationOwnerObservation, peerPid: number): void {
    const held = this.ownerObservations.get(observation);
    if (!held) fail('unknown owner observation');
    if (!Number.isSafeInteger(peerPid) || peerPid <= 0 || peerPid === process.pid)
      fail('owner observation is not a peer');
    const owner = JSON.parse(observation.bytes.toString('utf8')) as MigrationOwnerProof;
    if (owner.ownerPid !== peerPid) fail('owner observation peer differs');
    const current = this.migrationFiles.get(held.path);
    if (!current || !same(current, held.identity)) fail('owner observation binding changed');
    this.ownerObservations.delete(observation);
    // A later read/stat re-registers even the same inode. Its persistent
    // binding must survive retirement of an older observation.
    if (held.newlyBound && current === held.identity) this.migrationFiles.delete(held.path);
  }
  migrationStat(path: string): Stats {
    const fd = this.openMigrationFile(path, constants.O_RDONLY);
    try { this.migrationBound(path, fd); return fstatSync(fd); } finally { closeSync(fd); }
  }
  migrationWrite(path: string, bytes: string | Buffer): void {
    const fd = this.openMigrationFile(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL);
    try { this.migrationBound(path, fd); writeFileSync(fd, bytes); this.migrationBound(path, fd); }
    finally { closeSync(fd); }
  }
  migrationRename(source: string, target: string): void {
    const s = this.checkMigrationFile(source);
    if (!s) { const error = Object.assign(new Error('migration source missing'), { code: 'ENOENT' }); throw error; }
    this.checkMigrationFile(target); this.checkDirectories(); renameSync(source, target);
    this.migrationFiles.delete(source); this.migrationFiles.set(target, identity(s));
    const aliases = this.migrationLinks.get(this.inodeKey(s)); if (aliases?.delete(source)) aliases.add(target);
    this.checkMigrationFile(target);
  }
  migrationLink(source: string, target: string): void {
    const s = this.checkMigrationFile(source);
    if (!s) throw Object.assign(new Error('migration source missing'), { code: 'ENOENT' });
    this.checkMigrationFile(target); this.checkDirectories(); linkSync(source, target);
    this.migrationFiles.set(source, identity(s)); this.migrationFiles.set(target, identity(s));
    const aliases = this.migrationLinks.get(this.inodeKey(s)) ?? new Set([source]); aliases.add(target); this.migrationLinks.set(this.inodeKey(s), aliases);
    this.checkMigrationFile(source); this.checkMigrationFile(target);
  }
  migrationRemove(path: string, force = false): void {
    const s = this.checkMigrationFile(path);
    if (!s) { if (force) return; throw Object.assign(new Error('migration file missing'), { code: 'ENOENT' }); }
    this.checkDirectories(); unlinkSync(path); this.migrationFiles.delete(path);
    this.migrationLinks.get(this.inodeKey(s))?.delete(path); this.checkDirectories();
  }
  /** Native APIs use path syscalls; pre/post checks retain the last-syscall
   * same-UID race. Precreate the VACUUM leaf privately, without truncation. */
  migrationVacuum(path: string, run: () => void): void {
    this.migrationWrite(path, '');
    this.checkMigrationFile(path); run(); this.checkMigrationFile(path);
  }
  checkMigrationDatabase(path: string): void {
    const main = this.checkMigrationFile(path);
    if (main) this.migrationFiles.set(path, identity(main));
    for (const suffix of ['-wal', '-shm', '-journal']) this.checkMigrationFile(path + suffix);
  }
  close(): void {
    if (this.closed)
      return;
    this.closed = true;
    for (const held of this.directories.reverse())
      closeSync(held.fd);
    this.directories.length = 0;
  }
}
export function prepareKnowledgeStorage(paths: {
  dbPath: string;
  ledgerPath: string;
}): void {
  const guard = OwnedStorage.fromEnvironment(paths);
  try {
    guard?.checkPersistence();
  }
  finally {
    guard?.close();
  }
}
