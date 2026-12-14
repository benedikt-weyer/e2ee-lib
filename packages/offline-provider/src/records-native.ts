import { openDatabaseAsync, type SQLiteDatabase } from 'expo-sqlite';

import {
  OfflineRecordStore,
  type OfflineOperation,
  type OfflineRecord,
  type OfflineRecordsDatabase,
} from './records';

const DEFAULT_DATABASE_NAME = 'offline-provider-records.db';

export function createNativeOfflineRecordStore(options?: { databaseName?: string }) {
  return new OfflineRecordStore(new NativeOfflineRecordsDatabase(options?.databaseName ?? DEFAULT_DATABASE_NAME));
}

class NativeOfflineRecordsDatabase implements OfflineRecordsDatabase {
  private database: SQLiteDatabase | null = null;

  constructor(private readonly databaseName: string) {}

  async init() {
    if (this.database) {
      return;
    }

    this.database = await openDatabaseAsync(this.databaseName);
    await this.database.execAsync(SCHEMA_SQL);
  }

  async listRecords(collection: string) {
    const rows = await this.requireDatabase().getAllAsync<RecordRow>(
      'SELECT collection, id, data, updated_at FROM records WHERE collection = ?',
      [collection],
    );
    return rows.map(mapRecordRow);
  }

  async getRecord(collection: string, id: string) {
    const row = await this.requireDatabase().getFirstAsync<RecordRow>(
      'SELECT collection, id, data, updated_at FROM records WHERE collection = ? AND id = ?',
      [collection, id],
    );
    return row ? mapRecordRow(row) : null;
  }

  async putRecord(record: OfflineRecord) {
    await this.requireDatabase().runAsync(UPSERT_RECORD_SQL, [
      record.collection,
      record.id,
      JSON.stringify(record.data),
      record.updatedAt,
    ]);
  }

  async deleteRecord(collection: string, id: string) {
    await this.requireDatabase().runAsync('DELETE FROM records WHERE collection = ? AND id = ?', [collection, id]);
  }

  async replaceCollection(collection: string, records: OfflineRecord[]) {
    const database = this.requireDatabase();

    await database.withTransactionAsync(async () => {
      await database.runAsync('DELETE FROM records WHERE collection = ?', [collection]);
      for (const record of records) {
        await database.runAsync(UPSERT_RECORD_SQL, [
          collection,
          record.id,
          JSON.stringify(record.data),
          record.updatedAt,
        ]);
      }
    });
  }

  async listOperations() {
    const rows = await this.requireDatabase().getAllAsync<OperationRow>(
      'SELECT seq, collection, record_id, kind, body, queued_at FROM operations ORDER BY seq',
    );
    return rows.map(mapOperationRow);
  }

  async enqueueOperation(operation: Omit<OfflineOperation, 'seq'>) {
    const result = await this.requireDatabase().runAsync(
      'INSERT INTO operations (collection, record_id, kind, body, queued_at) VALUES (?, ?, ?, ?, ?)',
      [operation.collection, operation.recordId, operation.kind, JSON.stringify(operation.body), operation.queuedAt],
    );
    return { ...operation, seq: result.lastInsertRowId };
  }

  async deleteOperation(seq: number) {
    await this.requireDatabase().runAsync('DELETE FROM operations WHERE seq = ?', [seq]);
  }

  async getMeta(key: string) {
    const row = await this.requireDatabase().getFirstAsync<{ value: string }>('SELECT value FROM meta WHERE key = ?', [
      key,
    ]);
    return row ? JSON.parse(row.value) : undefined;
  }

  async setMeta(key: string, value: unknown) {
    await this.requireDatabase().runAsync(
      'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      [key, JSON.stringify(value)],
    );
  }

  async clear() {
    await this.requireDatabase().execAsync('DELETE FROM records; DELETE FROM operations; DELETE FROM meta;');
  }

  async close() {
    await this.database?.closeAsync();
    this.database = null;
  }

  private requireDatabase() {
    if (!this.database) {
      throw new Error('The native offline records database has not been initialized.');
    }
    return this.database;
  }
}

type RecordRow = { collection: string; data: string; id: string; updated_at: string };
type OperationRow = {
  body: string;
  collection: string;
  kind: string;
  queued_at: string;
  record_id: string;
  seq: number;
};

function mapRecordRow(row: RecordRow): OfflineRecord {
  return { collection: row.collection, data: JSON.parse(row.data), id: row.id, updatedAt: row.updated_at };
}

function mapOperationRow(row: OperationRow): OfflineOperation {
  return {
    body: JSON.parse(row.body),
    collection: row.collection,
    kind: row.kind === 'create' || row.kind === 'delete' ? row.kind : 'update',
    queuedAt: row.queued_at,
    recordId: row.record_id,
    seq: row.seq,
  };
}

const UPSERT_RECORD_SQL = `INSERT INTO records (collection, id, data, updated_at) VALUES (?, ?, ?, ?)
  ON CONFLICT(collection, id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`;

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS records (
    collection TEXT NOT NULL,
    id TEXT NOT NULL,
    data TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (collection, id)
  );

  CREATE TABLE IF NOT EXISTS operations (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    collection TEXT NOT NULL,
    record_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    body TEXT NOT NULL,
    queued_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`;
