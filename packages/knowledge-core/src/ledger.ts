import {
  appendFileSync,
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { canonicalJson, sha256Hex } from "./canonical.js";
import { OwnedStorage } from "./owned-storage.js";

export type LedgerOrigin =
  | "parser"
  | "user"
  | "ai"
  | "import"
  | "system"
  // Transport/gateway identity, not an authenticated human or AI principal.
  | "mcp"
  | `plugin:${string}`;
export type LedgerMethod = "EXTRACTED" | "INFERRED" | "ASSERTED";

export interface LedgerTarget {
  node_id?: string | null;
  edge_id?: string | null;
  repo_id?: string | null;
  branch_id?: string | null;
  workspace_id?: string | null;
}

export interface LedgerEventInput {
  type: string;
  origin: LedgerOrigin;
  method: LedgerMethod;
  /** "mcp" identifies the transport/gateway, not an authenticated principal. */
  actor: { type: "user" | "ai" | "system" | "mcp"; id: string };
  target?: LedgerTarget;
  payload?: Record<string, unknown>;
  provenance?: Record<string, unknown>;
}

export interface LedgerEvent extends LedgerEventInput {
  seq: number;
  id: string;
  ts: string;
  checksum: string;
}

export function eventChecksum(body: Omit<LedgerEvent, "checksum">): string {
  return sha256Hex(canonicalJson(body));
}

export interface LedgerReadResult {
  events: LedgerEvent[];
  truncatedAtLine: number | null;
  truncatedReason: string | null;
}

// §2.2 / §9：只接受 checksum 有效且 seq 连续的前缀。
// 任何一行校验失败（JSON 解析 / checksum / seq 断号）即在该行停止，
// 返回之前的完整前缀，并报告截断位置与原因——绝不静默丢弃中间行再继续。
export function readLedgerFile(path: string): LedgerReadResult {
  const guard = OwnedStorage.fromEnvironment({ ledgerPath: path });
  let raw: string | null;
  try { guard?.checkPersistence(); raw = guard ? guard.read(path) : (existsSync(path) ? readFileSync(path, 'utf8') : null); }
  finally { guard?.close(); }
  if (raw === null) {
    return { events: [], truncatedAtLine: null, truncatedReason: null };
  }
  return parseLedger(raw);
}

function parseLedger(raw: string): LedgerReadResult {
  const events: LedgerEvent[] = [];
  const lines = raw.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === "" && i === lines.length - 1) break; // 末尾正常换行
    if (!line.trim()) continue;

    let parsed: LedgerEvent;
    try {
      parsed = JSON.parse(line) as LedgerEvent;
    } catch {
      return {
        events,
        truncatedAtLine: i + 1,
        truncatedReason: `line ${i + 1}: JSON parse failed (possible partial write)`,
      };
    }

    const { checksum, ...body } = parsed;
    if (checksum !== eventChecksum(body as Omit<LedgerEvent, "checksum">)) {
      return {
        events,
        truncatedAtLine: i + 1,
        truncatedReason: `line ${i + 1}: checksum mismatch`,
      };
    }

    const expectedSeq = events.length > 0 ? events[events.length - 1].seq + 1 : 1;
    if (parsed.seq !== expectedSeq) {
      return {
        events,
        truncatedAtLine: i + 1,
        truncatedReason: `line ${i + 1}: seq ${parsed.seq}, expected ${expectedSeq}`,
      };
    }

    events.push(parsed);
  }
  return { events, truncatedAtLine: null, truncatedReason: null };
}

// 跨进程文件锁（spec §8.3）：app 和 CLI 可能同时追加账本。
// 「读 lastSeq → 写行 → fsync」必须整体在锁内，否则 seq 会分叉。
function acquireLock(lockPath: string, timeoutMs = 5000, guard?: OwnedStorage | null): { identity: ReturnType<OwnedStorage['fileIdentity']>; fd: number | null } {
  const start = Date.now();
  for (;;) {
    try {
      if (guard) {
        const fd = guard.openFile(lockPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL);
        return { identity: guard.descriptorIdentity(fd), fd };
      }
      closeSync(openSync(lockPath, 'wx'));
      return { identity: null, fd: null };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      try {
        // 持锁进程崩溃的残留锁：超过 30s 视为死锁残骸，清掉重试
        const recorded = guard?.fileIdentity(lockPath);
        const stat = guard ? guard.checkFile(lockPath) : statSync(lockPath);
        if (stat && Date.now() - Number(stat.mtimeMs) > 30_000) {
          if (guard && recorded) guard.unlinkBound(lockPath, recorded); else unlinkSync(lockPath);
          continue;
        }
      } catch (error) {
        if (guard && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        continue; // 锁文件在检查间隙被释放，直接重试
      }
      if (Date.now() - start > timeoutMs) {
        throw new Error(`ledger lock timeout: ${lockPath}`);
      }
      const spinUntil = Date.now() + 5;
      while (Date.now() < spinUntil) {
        // 自旋 5ms：append 是毫秒级操作，不值得为它引入异步 API
      }
    }
  }
}

// JSON 归一化：把 payload/target/provenance 先过一遍 JSON.parse(JSON.stringify(...))，
// 使 checksum（canonicalJson）与落盘（JSON.stringify）看到完全一致的值。否则带
// toJSON 的对象（如 Date）会：checksum 按对象自身键算（{}）、磁盘写成 ISO 串，
// 读回必然 checksum 失败并连坐丢失后缀。
function normalizeJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value ?? null)) as T;
}

// writeSync 可能部分写入——循环直到整段落盘。
function writeAll(fd: number, data: string): void {
  const buf = Buffer.from(data, "utf8");
  let off = 0;
  while (off < buf.length) {
    off += writeSync(fd, buf, off, buf.length - off);
  }
}

// 崩溃残尾/损坏修复：把文件截断到「有效前缀」（第 truncatedAtLine 行之前），
// 坏尾字节存档到 <path>.corrupt。必须在 append 写入前做，否则新事件会粘在残行
// 同一物理行上、或落在损坏行之后——两种情况下 readLedgerFile 都会在坏行停止，
// 使新写入的不可再生知识在重放/重建时静默蒸发（终审 Critical）。
// 说明：全文件按行校验的成本是 O(n)，但只在检测到损坏时才重写；正常 append
// 在普通模式保持一次前缀读取；owned 路径在变更边界额外核对原始字节快照（同为 O(n)）。
function repairToValidPrefix(path: string, truncatedAtLine: number, guard?: OwnedStorage | null, checkLock: () => void = () => {}, checkSnapshot: (written?: Buffer) => void = () => {}, capturedInput: Buffer | null = null): void {
  if (guard && capturedInput === null) throw new Error('owned ledger repair requires captured input');
  // Owned seq, valid prefix and corrupt archive share one immutable input.
  const lines = (guard ? capturedInput!.toString('utf8') : readFileSync(path, "utf8")).split("\n");
  const keep = lines.slice(0, truncatedAtLine - 1);
  const corrupt = lines.slice(truncatedAtLine - 1).join("\n");
  if (corrupt.trim()) {
    if (guard) {
      const archive = `--- repaired ${new Date().toISOString()} (from line ${truncatedAtLine}) ---\n${corrupt}\n`;
      checkLock(); checkSnapshot();
      const fd = guard.openFile(path + '.corrupt', constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND);
      try {
        guard.checkBound(path + '.corrupt', fd); checkLock(); checkSnapshot();
        writeAll(fd, archive); fsyncSync(fd);
        guard.checkBound(path + '.corrupt', fd); checkLock();
      }
      finally { closeSync(fd); }
    } else {
      try {
        appendFileSync(
          path + ".corrupt",
          `--- repaired ${new Date().toISOString()} (from line ${truncatedAtLine}) ---\n${corrupt}\n`,
        );
      } catch {
        // 存档失败不阻塞修复：账本一致性优先于取证副本
      }
    }
  }
  const prefix = keep.length > 0 ? keep.join("\n") + "\n" : "";
  if (guard) {
    // No O_TRUNC until both opened handle and named identity are validated.
    checkLock(); checkSnapshot();
    const fd = guard.openFile(path, constants.O_WRONLY);
    try {
      guard.checkBound(path, fd); checkLock(); checkSnapshot(); ftruncateSync(fd, 0);
      guard.checkBound(path, fd); checkLock(); checkSnapshot(Buffer.alloc(0));
      writeAll(fd, prefix); fsyncSync(fd);
      guard.checkBound(path, fd); checkLock(); checkSnapshot(Buffer.from(prefix, "utf8"));
    }
    finally { closeSync(fd); }
  } else writeFileSync(path, prefix);
}

export class Ledger {
  private constructor(readonly path: string) {}

  static open(path: string): { ledger: Ledger; read: LedgerReadResult } {
    const read = readLedgerFile(path);
    return { ledger: new Ledger(path), read };
  }

  // §2.2：单行完整写入 + fsync，整体持跨进程锁。
  append(
    input: LedgerEventInput,
    now: () => string = () => new Date().toISOString(),
  ): LedgerEvent {
    const guard = OwnedStorage.fromEnvironment({ ledgerPath: this.path });
    const lockPath = this.path + ".lock";
    let lockIdentity: ReturnType<OwnedStorage['fileIdentity']> = null;
    let lockFd: number | null = null;
    let acquired = false;
    try {
      guard?.checkPersistence();
      if (!guard) mkdirSync(dirname(this.path), { recursive: true });
      const lock = acquireLock(lockPath, 5000, guard);
      lockIdentity = lock.identity;
      lockFd = lock.fd;
      acquired = true;
      const checkLock = (): void => {
        if (guard && lockFd !== null) guard.checkBound(lockPath, lockFd);
      };
      // 锁内读一次有效前缀：拿 lastSeq，并在检测到坏尾时先修复，保证新事件
      // 落在一个连续有效的账本尾部。
      const capturedInput = guard ? guard.readBytes(this.path) : null;
      let snapshot = capturedInput;
      const read = guard ? parseLedger(capturedInput?.toString('utf8') ?? '') : readLedgerFile(this.path);
      const checkSnapshot = (written?: Buffer): void => {
        if (!guard) return;
        // Advance only to bytes this append itself just created or wrote.
        // Never accept freshly observed unknown contents as a new baseline.
        if (written !== undefined) snapshot = written;
        const current = guard.readBytes(this.path);
        if (snapshot === null ? current !== null : current === null || !snapshot.equals(current)) {
          throw Object.assign(new Error('LEDGER_SNAPSHOT_CHANGED: ledger changed during append'), { code: 'LEDGER_SNAPSHOT_CHANGED' });
        }
      };
      if (read.truncatedAtLine !== null && !guard) {
        repairToValidPrefix(this.path, read.truncatedAtLine);
      }
      const lastSeq =
        read.events.length > 0 ? read.events[read.events.length - 1].seq : 0;
      const body: Omit<LedgerEvent, "checksum"> = {
        seq: lastSeq + 1,
        id: `led_${randomUUID()}`,
        ts: now(),
        type: input.type,
        origin: input.origin,
        method: input.method,
        actor: normalizeJson(input.actor),
        target: normalizeJson(input.target ?? {}),
        payload: normalizeJson(input.payload ?? {}),
        provenance: normalizeJson(input.provenance ?? {}),
      };
      const event: LedgerEvent = { ...body, checksum: eventChecksum(body) };
      // Close over the disk bytes before checking the lock: now(), getters,
      // normalization and final toJSON can all run caller-controlled code.
      // Owned repair must also wait until those callbacks have finished.
      const line = JSON.stringify(event) + "\n";
      if (guard && read.truncatedAtLine !== null) {
        checkLock(); checkSnapshot();
        repairToValidPrefix(this.path, read.truncatedAtLine, guard, checkLock, checkSnapshot, capturedInput);
      }
      checkLock(); checkSnapshot();
      const fd = guard ? guard.openFile(this.path, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND) : openSync(this.path, "a");
      try {
        guard?.checkBound(this.path, fd); checkLock();
        // An absent ledger was created empty by this open, before append.
        checkSnapshot(snapshot === null ? Buffer.alloc(0) : undefined);
        writeAll(fd, line);
        fsyncSync(fd);
        guard?.checkBound(this.path, fd); checkLock();
      } finally {
        closeSync(fd);
      }
      return event;
    } finally {
      try {
        if (acquired && guard && lockIdentity) guard.unlinkBound(lockPath, lockIdentity);
        else if (acquired) {
          try {
            unlinkSync(lockPath);
          } catch {
            // 锁已被 stale 清理逻辑移除——无害
          }
        }
      } finally {
        try {
          if (lockFd !== null) closeSync(lockFd);
        } finally {
          guard?.close();
        }
      }
    }
  }
}
