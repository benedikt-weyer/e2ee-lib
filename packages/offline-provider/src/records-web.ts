import {
  MemoryOfflineRecordsDatabase,
  OfflineRecordStore,
  type OfflineOperation,
  type OfflineRecord,
  type OfflineRecordsDatabase,
} from './records';

const DEFAULT_DATABASE_NAME = 'offline-provider-records';
const DATABASE_VERSION = 1;
const RECORDS = 'records';
const OPERATIONS = 'operations';
const META = 'meta';
const BY_COLLECTION = 'by-collection';

/**
 * A record store kept in IndexedDB. Where IndexedDB does not exist (server
 * rendering, some private modes), it falls back to memory, so the app still
 * works, without keeping anything between visits.
 */
export function createWebOfflineRecordStore(options?: {
  databaseName?: string;
  indexedDB?: IDBFactory;
}) {
  const factory = options?.indexedDB ?? (typeof indexedDB === 'undefined' ? undefined : indexedDB);

  return new OfflineRecordStore(
    factory
      ? new IndexedDbOfflineRecordsDatabase(options?.databaseName ?? DEFAULT_DATABASE_NAME, factory)
      : new MemoryOfflineRecordsDatabase(),
  );
}

export class IndexedDbOfflineRecordsDatabase implements OfflineRecordsDatabase {
  private database: IDBDatabase | null = null;

  constructor(
    private readonly databaseName: string,
    private readonly factory: IDBFactory,
  ) {}

  async init() {
    if (this.database) {
      return;
    }

    this.database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = this.factory.open(this.databaseName, DATABASE_VERSION);

      request.onupgradeneeded = () => {
        const database = request.result;

        if (!database.objectStoreNames.contains(RECORDS)) {
          const records = database.createObjectStore(RECORDS, { keyPath: ['collection', 'id'] });
          records.createIndex(BY_COLLECTION, 'collection');
        }
        if (!database.objectStoreNames.contains(OPERATIONS)) {
          database.createObjectStore(OPERATIONS, { autoIncrement: true, keyPath: 'seq' });
        }
        if (!database.objectStoreNames.contains(META)) {
          database.createObjectStore(META);
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('Could not open the offline database.'));
      request.onblocked = () => reject(new Error('The offline database is blocked by another open tab.'));
    });

    // Another tab upgrading the schema closes this connection instead of blocking it.
    this.database.onversionchange = () => {
      this.database?.close();
      this.database = null;
    };
  }

  listRecords(collection: string) {
    return this.read<OfflineRecord[]>(RECORDS, (store) =>
      store.index(BY_COLLECTION).getAll(collection),
    );
  }

  async getRecord(collection: string, id: string) {
    return (await this.read<OfflineRecord | undefined>(RECORDS, (store) => store.get([collection, id]))) ?? null;
  }

  putRecord(record: OfflineRecord) {
    return this.write([RECORDS], ([store]) => {
      store.put(record);
    });
  }

  deleteRecord(collection: string, id: string) {
    return this.write([RECORDS], ([store]) => {
      store.delete([collection, id]);
    });
  }

  replaceCollection(collection: string, records: OfflineRecord[]) {
    return this.write([RECORDS], ([store]) => {
      // Delete through the index cursor first; the puts are queued after it on
      // the same transaction, so they cannot be removed by it.
      const cursorRequest = store.index(BY_COLLECTION).openKeyCursor(collection);
      cursorRequest.onsuccess = () => {
        const cursor = cursorRequest.result;
        if (cursor) {
          store.delete(cursor.primaryKey);
          cursor.continue();
          return;
        }
        for (const record of records) {
          store.put({ ...record, collection });
        }
      };
    });
  }

  listOperations() {
    return this.read<OfflineOperation[]>(OPERATIONS, (store) => store.getAll());
  }

  async enqueueOperation(operation: Omit<OfflineOperation, 'seq'>) {
    let seq = 0;

    await this.write([OPERATIONS], ([store]) => {
      const request = store.add(operation);
      request.onsuccess = () => {
        seq = request.result as number;
      };
    });

    return { ...operation, seq };
  }

  deleteOperation(seq: number) {
    return this.write([OPERATIONS], ([store]) => {
      store.delete(seq);
    });
  }

  getMeta(key: string) {
    return this.read<unknown>(META, (store) => store.get(key));
  }

  setMeta(key: string, value: unknown) {
    return this.write([META], ([store]) => {
      store.put(value, key);
    });
  }

  clear() {
    return this.write([RECORDS, OPERATIONS, META], (stores) => {
      for (const store of stores) {
        store.clear();
      }
    });
  }

  async close() {
    this.database?.close();
    this.database = null;
  }

  private async requireDatabase() {
    if (!this.database) {
      await this.init();
    }

    return this.database as IDBDatabase;
  }

  private async read<T>(storeName: string, query: (store: IDBObjectStore) => IDBRequest) {
    const database = await this.requireDatabase();

    return new Promise<T>((resolve, reject) => {
      const request = query(database.transaction(storeName, 'readonly').objectStore(storeName));
      request.onsuccess = () => resolve(request.result as T);
      request.onerror = () => reject(request.error);
    });
  }

  private async write(storeNames: string[], apply: (stores: IDBObjectStore[]) => void) {
    const database = await this.requireDatabase();

    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(storeNames, 'readwrite');
      apply(storeNames.map((name) => transaction.objectStore(name)));
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error ?? new Error('The offline database write was aborted.'));
    });
  }
}
