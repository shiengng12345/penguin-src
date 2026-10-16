export type BrokerEditGroup = 'typing' | 'delete';
export const BROKER_HISTORY_LIMITS = { bytes: 64 * 1024 * 1024, entries: 100, groupMs: 500 } as const;
interface Entry {
    payload: string;
    ordinal: number;
}
interface TargetHistory {
    undo: Entry[];
    redo: Entry[];
    group: {
        kind: BrokerEditGroup;
        epoch: number;
        at: number;
        ordinal: number;
    } | null;
}
/** Exact immutable payload snapshots, owned by the workspace, never by native
 * contenteditable Undo. Limits count two bytes per UTF-16 code unit. The owner
 * additionally evicts these entries against its shared 128 MiB text budget. */
export class BrokerMessageHistory {
    private readonly targets = new Map<string, TargetHistory>();
    private sequence = 0;
    constructor(private readonly byteLimit: number = BROKER_HISTORY_LIMITS.bytes, private readonly entryLimit: number = BROKER_HISTORY_LIMITS.entries) { }
    get bytes(): number { return [...this.targets.values()].reduce((sum, row) => sum + [...row.undo, ...row.redo].reduce((n, item) => n + item.payload.length * 2, 0), 0); }
    get count(): number { return [...this.targets.values()].reduce((sum, row) => sum + row.undo.length + row.redo.length, 0); }
    has(key: string, direction: 'undo' | 'redo'): boolean { return !!this.targets.get(key)?.[direction].length; }
    peek(key: string, direction: 'undo' | 'redo'): string | undefined { return this.targets.get(key)?.[direction].at(-1)?.payload; }
    discard(key: string): void { this.targets.delete(key); }
    record(key: string, before: string, group: BrokerEditGroup | undefined, epoch: number, at = Date.now()): boolean {
        const row = this.targets.get(key) ?? { undo: [], redo: [], group: null };
        this.targets.set(key, row);
        row.redo = [];
        const previous = row.group;
        const grouped = group && previous && previous.kind === group && previous.epoch === epoch
            && at - previous.at <= BROKER_HISTORY_LIMITS.groupMs && row.undo.at(-1)?.ordinal === previous.ordinal;
        if (!grouped)
            row.undo.push({ payload: before, ordinal: ++this.sequence });
        row.group = group ? { kind: group, epoch, at, ordinal: row.undo.at(-1)!.ordinal } : null;
        return this.trim();
    }
    take(key: string, direction: 'undo' | 'redo', current: string): {
        payload: string;
        evicted: boolean;
    } | null {
        const row = this.targets.get(key), entry = row?.[direction].pop();
        if (!row || !entry)
            return null;
        row.group = null;
        row[direction === 'undo' ? 'redo' : 'undo'].push({ payload: current, ordinal: ++this.sequence });
        return { payload: entry.payload, evicted: this.trim() };
    }
    evictOldest(): boolean {
        let oldest: {
            row: TargetHistory;
            direction: 'undo' | 'redo';
            index: number;
            ordinal: number;
        } | null = null;
        for (const row of this.targets.values())
            for (const direction of ['undo', 'redo'] as const) {
                for (let index = 0; index < row[direction].length; index++) {
                    const entry = row[direction][index];
                    if (!oldest || entry.ordinal < oldest.ordinal)
                        oldest = { row, direction, index, ordinal: entry.ordinal };
                }
            }
        if (!oldest)
            return false;
        oldest.row[oldest.direction].splice(oldest.index, 1);
        return true;
    }
    private trim(): boolean {
        let evicted = false;
        while (this.bytes > this.byteLimit || this.count > this.entryLimit) {
            if (!this.evictOldest())
                break;
            evicted = true;
        }
        return evicted;
    }
}
