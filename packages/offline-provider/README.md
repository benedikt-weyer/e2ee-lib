# @e2ee-lib/offline-provider

Offline-first storage and change tracking for browser and Expo/React Native applications: a note store and a generic record store with a write outbox.

## Install

```sh
npm install @e2ee-lib/offline-provider
```

The package ships TypeScript source. Configure your application bundler to transpile this dependency.

## Entry Points

```ts
import { createWebOfflineNotesProvider } from '@e2ee-lib/offline-provider/web';

const provider = createWebOfflineNotesProvider({
  storageKey: 'my-notes',
  wasmPath: '/vendor/sql-wasm.wasm',
});

await provider.init();
```

Use `@e2ee-lib/offline-provider/web` for browser storage backed by `sql.js` and `localStorage`. Serve the `sql.js` WASM file at the configured `wasmPath`.

Use `@e2ee-lib/offline-provider/native` for Expo/React Native storage backed by `expo-sqlite`:

```ts
import { createNativeOfflineNotesProvider } from '@e2ee-lib/offline-provider/native';

const provider = createNativeOfflineNotesProvider({ databaseName: 'my-notes.db' });
await provider.init();
```

## Offline record store

`OfflineRecordStore` works for any kind of record, not only notes. It keeps a local copy of named collections and an ordered outbox of writes made while the server could not be reached. It never looks inside the records, so store them as the server stores them, as ciphertext envelopes; then nothing readable lands on disk.

```ts
import { createWebOfflineRecordStore } from '@e2ee-lib/offline-provider/records/web';

const store = createWebOfflineRecordStore({ databaseName: 'my-app-offline' });

// Cache what the server returned. Records with queued writes keep their local version.
await store.replaceCollection('tasks', remoteTasks.map((task) => ({ id: task.id, data: task })));

// Offline: write locally and queue the request body for later.
await store.put('tasks', task.id, encryptedTask);
await store.enqueue({ collection: 'tasks', kind: 'update', recordId: task.id, body: request });

// Back online: replay the outbox, oldest first.
const result = await store.flush((operation) => sendToServer(operation), {
  isRetryableError: (error) => error instanceof NetworkError, // stop and keep the rest
  onRejected: (operation, error) => console.warn('server refused', operation, error), // dropped
});
```

- `@e2ee-lib/offline-provider/records/web` stores in IndexedDB and falls back to memory where IndexedDB does not exist. It does not load `sql.js`.
- `@e2ee-lib/offline-provider/records/native` stores in Expo SQLite (`createNativeOfflineRecordStore`).
- `@e2ee-lib/offline-provider/records` has the platform-neutral `OfflineRecordStore` and an in-memory database for tests.

A `delete` of a record whose `create` is still queued removes that record's queued writes instead, since the server never saw it; pass `{ coalesce: false }` to `enqueue` to keep them. `getMeta` / `setMeta` keep small values such as the last session, and `clear()` removes everything on sign-out. The application still owns encryption, conflict policy and choosing record ids: give records created offline their final id on the client, so later writes can refer to them.

The root entry point exports the provider classes and the shared note, record, database, and synchronization types. Run `pnpm --filter @e2ee-lib/offline-provider typecheck` to check the package.
