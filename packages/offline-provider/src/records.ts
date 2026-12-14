/**
 * Generic offline record store: a local copy of any number of record
 * collections plus an ordered outbox of writes made while the server could
 * not be reached.
 *
 * The store never looks inside `data` or `body`. Keep them in the form the
 * server stores (ciphertext envelopes), not decrypted plaintext, so nothing
 * readable lands on disk.
 */

export type OfflineRecord<TData = unknown> = {
  collection: string;
  data: TData;
  id: string;
  updatedAt: string;
};

export type OfflineOperationKind = 'create' | 'delete' | 'update';

export type OfflineOperation<TBody = unknown> = {
  body: TBody;
  collection: string;
  kind: OfflineOperationKind;
  queuedAt: string;
  recordId: string;
  /** Assigned by the database, increases with every enqueued operation; the outbox is replayed in this order. */
  seq: number;
};

export type NewOfflineOperation<TBody = unknown> = Omit<OfflineOperation<TBody>, 'queuedAt' | 'seq'>;

export interface OfflineRecordsDatabase {
  clear(): Promise<void>;
  close?(): Promise<void>;
  deleteOperation(seq: number): Promise<void>;
  deleteRecord(collection: string, id: string): Promise<void>;
  /** Appends the operation and returns it with its `seq`. */
  enqueueOperation(operation: Omit<OfflineOperation, 'seq'>): Promise<OfflineOperation>;
  getMeta(key: string): Promise<unknown>;
  getRecord(collection: string, id: string): Promise<OfflineRecord | null>;
  init(): Promise<void>;
  /** All queued operations, lowest `seq` first. */
  listOperations(): Promise<OfflineOperation[]>;
  listRecords(collection: string): Promise<OfflineRecord[]>;
  putRecord(record: OfflineRecord): Promise<void>;
  /** Removes every record of `collection`, then stores `records`, as one step where the backend allows it. */
  replaceCollection(collection: string, records: OfflineRecord[]): Promise<void>;
  setMeta(key: string, value: unknown): Promise<void>;
}

export type OfflineRecordStoreSnapshot = {
  isFlushing: boolean;
  isReady: boolean;
  lastFlushAt: string | null;
  lastFlushError: string | null;
  pendingOperationCount: number;
};

export type OfflineFlushOptions = {
  /**
   * Decides what a failed operation means. `true`: the server could not be
   * reached, so stop and keep this and every later operation for the next
   * flush. `false`: the server refused it, so drop it and go on with the
   * next one. Default: every error is retryable.
   */
  isRetryableError?(error: unknown): boolean;
  /** Called for each operation dropped because the server refused it. */
  onRejected?(operation: OfflineOperation, error: unknown): void | Promise<void>;
};

export type OfflineFlushResult = {
  /** Operations the server accepted. */
  applied: number;
  /** Operations dropped because the server refused them. */
  rejected: OfflineOperation[];
  /** Operations still queued, because the server stopped answering. */
  remaining: number;
};

export type OfflineEnqueueOptions = {
  /**
   * Default true. A `delete` of a record whose `create` is still queued
   * removes the record's queued operations instead of queueing the delete,
   * since the server never saw the record. Turn it off when later queued
   * operations of other records depend on the create.
   */
  coalesce?: boolean;
};

export class OfflineRecordStore {
  private flushPromise: Promise<OfflineFlushResult> | null = null;

  private initPromise: Promise<void> | null = null;

  private listeners = new Set<() => void>();

  private snapshot: OfflineRecordStoreSnapshot = {
    isFlushing: false,
    isReady: false,
    lastFlushAt: null,
    lastFlushError: null,
    pendingOperationCount: 0,
  };

  constructor(private readonly database: OfflineRecordsDatabase) {}

  getSnapshot() {
    return this.snapshot;
  }

  subscribe(listener: () => void) {
    this.listeners.add(listener);

    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Opens the database. Safe to call more than once; every other method calls it first. */
  initialize() {
    if (!this.initPromise) {
      this.initPromise = (async () => {
        await this.database.init();
        await this.refreshSnapshot({ isReady: true });
      })().catch((error) => {
        this.initPromise = null;
        throw error;
      });
    }

    return this.initPromise;
  }

  async list<TData>(collection: string): Promise<OfflineRecord<TData>[]> {
    await this.initialize();
    return (await this.database.listRecords(collection)) as OfflineRecord<TData>[];
  }

  async get<TData>(collection: string, id: string): Promise<OfflineRecord<TData> | null> {
    await this.initialize();
    return (await this.database.getRecord(collection, id)) as OfflineRecord<TData> | null;
  }

  /** Stores one record locally. Nothing is queued: use it for what the server returned and for optimistic copies. */
  async put<TData>(collection: string, id: string, data: TData, updatedAt = new Date().toISOString()) {
    await this.initialize();
    await this.database.putRecord({ collection, data, id, updatedAt });
  }

  /** Removes one record locally. Nothing is queued. */
  async remove(collection: string, id: string) {
    await this.initialize();
    await this.database.deleteRecord(collection, id);
  }

  /**
   * Replaces the local copy of a collection with what the server returned.
   * Records that still have queued operations keep their local version (or
   * stay deleted), so a pull never undoes a write the server has not seen.
   */
  async replaceCollection<TData>(
    collection: string,
    records: { data: TData; id: string; updatedAt?: string }[],
  ) {
    await this.initialize();

    const pendingIds = new Set(
      (await this.database.listOperations())
        .filter((operation) => operation.collection === collection)
        .map((operation) => operation.recordId),
    );
    const now = new Date().toISOString();
    const next: OfflineRecord[] = records
      .filter((record) => !pendingIds.has(record.id))
      .map((record) => ({ collection, data: record.data, id: record.id, updatedAt: record.updatedAt ?? now }));

    for (const id of pendingIds) {
      const local = await this.database.getRecord(collection, id);
      if (local) {
        next.push(local);
      }
    }

    await this.database.replaceCollection(collection, next);
  }

  /** Queues a write for the server. Store the matching local record with `put` or `remove` yourself. */
  async enqueue<TBody>(operation: NewOfflineOperation<TBody>, options: OfflineEnqueueOptions = {}) {
    await this.initialize();

    if (operation.kind === 'delete' && (options.coalesce ?? true)) {
      const queuedForRecord = (await this.database.listOperations()).filter(
        (queued) => queued.collection === operation.collection && queued.recordId === operation.recordId,
      );

      if (queuedForRecord.some((queued) => queued.kind === 'create')) {
        for (const queued of queuedForRecord) {
          await this.database.deleteOperation(queued.seq);
        }
        await this.refreshSnapshot();
        return null;
      }
    }

    const queued = await this.database.enqueueOperation({
      ...operation,
      queuedAt: new Date().toISOString(),
    });
    await this.refreshSnapshot();
    return queued as OfflineOperation<TBody>;
  }

  async pendingOperations(): Promise<OfflineOperation[]> {
    await this.initialize();
    return this.database.listOperations();
  }

  async hasPendingOperations(collection?: string, recordId?: string) {
    const operations = await this.pendingOperations();

    return operations.some(
      (operation) =>
        (collection === undefined || operation.collection === collection) &&
        (recordId === undefined || operation.recordId === recordId),
    );
  }

  /**
   * Sends the queued operations to the server, oldest first, through
   * `execute`. Only one flush runs at a time: a second call while one runs
   * gets the same result.
   */
  flush(execute: (operation: OfflineOperation) => Promise<void>, options: OfflineFlushOptions = {}) {
    if (!this.flushPromise) {
      this.flushPromise = this.performFlush(execute, options).finally(() => {
        this.flushPromise = null;
      });
    }

    return this.flushPromise;
  }

  async getMeta<TValue>(key: string): Promise<TValue | null> {
    await this.initialize();
    return ((await this.database.getMeta(key)) as TValue | undefined) ?? null;
  }

  async setMeta(key: string, value: unknown) {
    await this.initialize();
    await this.database.setMeta(key, value);
  }

  /** Deletes every record, queued operation and meta value, for example on sign-out. */
  async clear() {
    await this.initialize();
    await this.database.clear();
    await this.refreshSnapshot({ lastFlushAt: null, lastFlushError: null });
  }

  async close() {
    await this.database.close?.();
  }

  private async performFlush(
    execute: (operation: OfflineOperation) => Promise<void>,
    options: OfflineFlushOptions,
  ): Promise<OfflineFlushResult> {
    await this.initialize();
    await this.refreshSnapshot({ isFlushing: true });

    const isRetryable = options.isRetryableError ?? (() => true);
    const rejected: OfflineOperation[] = [];
    let applied = 0;
    let lastFlushError: string | null = null;

    for (const operation of await this.database.listOperations()) {
      try {
        await execute(operation);
        applied += 1;
      } catch (error) {
        if (isRetryable(error)) {
          lastFlushError = errorMessage(error);
          break;
        }

        rejected.push(operation);
        await options.onRejected?.(operation, error);
      }

      await this.database.deleteOperation(operation.seq);
    }

    const remaining = (await this.database.listOperations()).length;
    await this.refreshSnapshot({
      isFlushing: false,
      lastFlushAt: lastFlushError ? this.snapshot.lastFlushAt : new Date().toISOString(),
      lastFlushError,
    });

    return { applied, rejected, remaining };
  }

  private async refreshSnapshot(override: Partial<OfflineRecordStoreSnapshot> = {}) {
    this.snapshot = {
      ...this.snapshot,
      ...override,
      pendingOperationCount: (await this.database.listOperations()).length,
    };

    for (const listener of this.listeners) {
      listener();
    }
  }
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : 'Offline flush failed.';
}

/** Keeps everything in memory: for tests, server-side rendering, and as a fallback where no storage exists. */
export class MemoryOfflineRecordsDatabase implements OfflineRecordsDatabase {
  private meta = new Map<string, unknown>();

  private nextSeq = 1;

  private operations: OfflineOperation[] = [];

  private records = new Map<string, OfflineRecord>();

  async init() {}

  async listRecords(collection: string) {
    return [...this.records.values()].filter((record) => record.collection === collection).map(clone);
  }

  async getRecord(collection: string, id: string) {
    const record = this.records.get(recordKey(collection, id));
    return record ? clone(record) : null;
  }

  async putRecord(record: OfflineRecord) {
    this.records.set(recordKey(record.collection, record.id), clone(record));
  }

  async deleteRecord(collection: string, id: string) {
    this.records.delete(recordKey(collection, id));
  }

  async replaceCollection(collection: string, records: OfflineRecord[]) {
    for (const [key, record] of this.records) {
      if (record.collection === collection) {
        this.records.delete(key);
      }
    }

    for (const record of records) {
      await this.putRecord({ ...record, collection });
    }
  }

  async listOperations() {
    return this.operations.map(clone);
  }

  async enqueueOperation(operation: Omit<OfflineOperation, 'seq'>) {
    const queued = { ...clone(operation), seq: this.nextSeq++ };
    this.operations.push(queued);
    return clone(queued);
  }

  async deleteOperation(seq: number) {
    this.operations = this.operations.filter((operation) => operation.seq !== seq);
  }

  async getMeta(key: string) {
    return this.meta.has(key) ? clone(this.meta.get(key)) : undefined;
  }

  async setMeta(key: string, value: unknown) {
    this.meta.set(key, clone(value));
  }

  async clear() {
    this.meta.clear();
    this.operations = [];
    this.records.clear();
  }
}

export function createMemoryOfflineRecordStore() {
  return new OfflineRecordStore(new MemoryOfflineRecordsDatabase());
}

function recordKey(collection: string, id: string) {
  return `${collection}\u0000${id}`;
}

function clone<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}
