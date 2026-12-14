import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';

import { MemoryOfflineRecordsDatabase, OfflineRecordStore, type OfflineRecordsDatabase } from './records';
import { IndexedDbOfflineRecordsDatabase, createWebOfflineRecordStore } from './records-web';

const backends: [string, () => OfflineRecordsDatabase][] = [
  ['memory', () => new MemoryOfflineRecordsDatabase()],
  ['indexeddb', () => new IndexedDbOfflineRecordsDatabase('test-records', new IDBFactory())],
];

class NetworkDown extends Error {}

describe.each(backends)('OfflineRecordStore on %s', (_name, createDatabase) => {
  const createStore = () => new OfflineRecordStore(createDatabase());

  it('keeps records per collection', async () => {
    const store = createStore();
    await store.put('tasks', 't1', { ciphertext: 'a' }, '2026-01-01T00:00:00.000Z');
    await store.put('projects', 't1', { ciphertext: 'b' });

    expect(await store.list('tasks')).toEqual([
      { collection: 'tasks', data: { ciphertext: 'a' }, id: 't1', updatedAt: '2026-01-01T00:00:00.000Z' },
    ]);
    expect((await store.get<{ ciphertext: string }>('projects', 't1'))?.data.ciphertext).toBe('b');

    await store.remove('tasks', 't1');
    expect(await store.get('tasks', 't1')).toBeNull();
    expect(await store.list('projects')).toHaveLength(1);
  });

  it('replaces a collection but keeps records with queued writes', async () => {
    const store = createStore();
    await store.put('tasks', 'local', { v: 'local edit' });
    await store.enqueue({ body: { v: 'local edit' }, collection: 'tasks', kind: 'update', recordId: 'local' });
    await store.put('tasks', 'stale', { v: 'old' });
    await store.put('projects', 'p1', { v: 'other collection' });

    await store.replaceCollection('tasks', [
      { data: { v: 'server' }, id: 'local' },
      { data: { v: 'new' }, id: 'fresh' },
    ]);

    const tasks = Object.fromEntries((await store.list<{ v: string }>('tasks')).map((r) => [r.id, r.data.v]));
    expect(tasks).toEqual({ fresh: 'new', local: 'local edit' });
    expect(await store.list('projects')).toHaveLength(1);
  });

  it('replays the outbox in order and stops when the network is down', async () => {
    const store = createStore();
    for (const id of ['a', 'b', 'c']) {
      await store.enqueue({ body: { id }, collection: 'tasks', kind: 'create', recordId: id });
    }

    const sent: string[] = [];
    const first = await store.flush(
      async (operation) => {
        if (operation.recordId === 'b') throw new NetworkDown('offline');
        sent.push(operation.recordId);
      },
      { isRetryableError: (error) => error instanceof NetworkDown },
    );

    expect(first).toEqual({ applied: 1, rejected: [], remaining: 2 });
    expect(store.getSnapshot()).toMatchObject({ isFlushing: false, lastFlushError: 'offline', pendingOperationCount: 2 });

    const second = await store.flush(async (operation) => {
      sent.push(operation.recordId);
    });
    expect(second).toEqual({ applied: 2, rejected: [], remaining: 0 });
    expect(sent).toEqual(['a', 'b', 'c']);
    expect(store.getSnapshot()).toMatchObject({ lastFlushError: null, pendingOperationCount: 0 });
  });

  it('drops operations the server refuses and reports them', async () => {
    const store = createStore();
    await store.enqueue({ body: {}, collection: 'tasks', kind: 'update', recordId: 'gone' });
    await store.enqueue({ body: {}, collection: 'tasks', kind: 'update', recordId: 'ok' });

    const reported: string[] = [];
    const result = await store.flush(
      async (operation) => {
        if (operation.recordId === 'gone') throw new Error('404');
      },
      {
        isRetryableError: (error) => error instanceof NetworkDown,
        onRejected: (operation) => {
          reported.push(operation.recordId);
        },
      },
    );

    expect(result.applied).toBe(1);
    expect(result.rejected.map((operation) => operation.recordId)).toEqual(['gone']);
    expect(reported).toEqual(['gone']);
    expect(await store.pendingOperations()).toEqual([]);
  });

  it('drops every queued write of a record deleted before the server saw it', async () => {
    const store = createStore();
    await store.enqueue({ body: {}, collection: 'tasks', kind: 'create', recordId: 'x' });
    await store.enqueue({ body: {}, collection: 'tasks', kind: 'update', recordId: 'x' });
    await store.enqueue({ body: {}, collection: 'tasks', kind: 'create', recordId: 'y' });

    expect(await store.enqueue({ body: {}, collection: 'tasks', kind: 'delete', recordId: 'x' })).toBeNull();
    expect((await store.pendingOperations()).map((operation) => operation.recordId)).toEqual(['y']);

    await store.enqueue({ body: {}, collection: 'tasks', kind: 'delete', recordId: 'y' }, { coalesce: false });
    expect((await store.pendingOperations()).map((operation) => operation.kind)).toEqual(['create', 'delete']);
    expect(await store.hasPendingOperations('tasks', 'y')).toBe(true);
    expect(await store.hasPendingOperations('projects')).toBe(false);
  });

  it('runs one flush at a time', async () => {
    const store = createStore();
    await store.enqueue({ body: {}, collection: 'tasks', kind: 'create', recordId: 'a' });

    let calls = 0;
    const execute = async () => {
      calls += 1;
    };
    const [first, second] = await Promise.all([store.flush(execute), store.flush(execute)]);

    expect(calls).toBe(1);
    expect(first).toBe(second);
  });

  it('stores meta values and clears everything', async () => {
    const store = createStore();
    await store.setMeta('session', { principal: 'p1' });
    await store.put('tasks', 'a', {});
    await store.enqueue({ body: {}, collection: 'tasks', kind: 'create', recordId: 'a' });

    expect(await store.getMeta('session')).toEqual({ principal: 'p1' });
    expect(await store.getMeta('missing')).toBeNull();

    await store.clear();
    expect(await store.getMeta('session')).toBeNull();
    expect(await store.list('tasks')).toEqual([]);
    expect(store.getSnapshot().pendingOperationCount).toBe(0);
  });
});

describe('createWebOfflineRecordStore', () => {
  it('keeps data between store instances on the same IndexedDB', async () => {
    const factory = new IDBFactory();
    const first = createWebOfflineRecordStore({ databaseName: 'persist', indexedDB: factory });
    await first.put('tasks', 'a', { ciphertext: 'x' });
    await first.enqueue({ body: { ciphertext: 'x' }, collection: 'tasks', kind: 'create', recordId: 'a' });
    await first.close();

    const second = createWebOfflineRecordStore({ databaseName: 'persist', indexedDB: factory });
    expect((await second.get('tasks', 'a'))?.data).toEqual({ ciphertext: 'x' });
    expect(await second.pendingOperations()).toHaveLength(1);
    expect(second.getSnapshot().pendingOperationCount).toBe(1);
  });

  it('falls back to memory without IndexedDB', async () => {
    const store = createWebOfflineRecordStore();
    await store.put('tasks', 'a', {});
    expect(await store.list('tasks')).toHaveLength(1);
  });
});
