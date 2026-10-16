import { beforeEach, expect, it, vi } from 'vitest';
import type { BrokerPayloadTemplate } from '../broker-phase-d';
const db = vi.hoisted(() => ({ load: vi.fn(), set: vi.fn(), remove: vi.fn() }));
vi.mock('../penguin-db', () => ({ loadAppValuesFromDatabase: db.load, setAppValueInDatabase: db.set, deleteAppValueFromDatabase: db.remove }));
beforeEach(() => { vi.resetModules(); db.load.mockReset().mockResolvedValue({}); db.set.mockReset().mockResolvedValue(true); });
const template = (id: string): BrokerPayloadTemplate => ({ id, name: id, environment: { connectionId: 'A', configVersion: 1, environmentKind: 'fixture', displayName: 'A', fingerprint: 'fA' }, topic: { tenant: 'public', namespace: 'default', topic: 'orders', persistent: true }, schemaVersion: null, payloadEncoding: 'utf8', payload: 'hello', key: null, keyEncoding: 'utf8', properties: [], eventTimeMs: null, createdAt: 1, updatedAt: 1 });
it('serializes concurrent read-modify-write saves and waits for durable acknowledgement', async () => {
    const { saveBrokerTemplate, listBrokerTemplates } = await import('../broker-template-store');
    let release!: (v: boolean) => void;
    db.set.mockReturnValueOnce(new Promise<boolean>(r => release = r));
    let finished = false;
    const first = saveBrokerTemplate(template('one')).then(() => { finished = true; });
    const second = saveBrokerTemplate(template('two'));
    await vi.waitFor(() => expect(db.set).toHaveBeenCalledTimes(1));
    expect(finished).toBe(false);
    release(true);
    await Promise.all([first, second]);
    expect((await listBrokerTemplates(template('one').environment)).map(t => t.id)).toEqual(['one', 'two']);
});
it('retains last durable store on failure and allows the next queued mutation', async () => {
    const { saveBrokerTemplate, listBrokerTemplates } = await import('../broker-template-store');
    await saveBrokerTemplate(template('one'));
    db.set.mockResolvedValueOnce(false);
    await expect(saveBrokerTemplate(template('bad'))).rejects.toThrow(/persist|save|write/i);
    expect((await listBrokerTemplates(template('one').environment)).map(t => t.id)).toEqual(['one']);
    await saveBrokerTemplate(template('two'));
    expect((await listBrokerTemplates(template('one').environment)).map(t => t.id)).toEqual(['one', 'two']);
});
