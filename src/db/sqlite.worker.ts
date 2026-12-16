/// <reference lib="webworker" />
import sqlite3InitModule, { type Database, type SAHPoolUtil, type Sqlite3Static, type SqlValue } from "@sqlite.org/sqlite-wasm";
import type { SqlParam, SqlStatement, StorageBackend } from "./port";
import { PRAGMAS_SQL, SCHEMA_SQL, SCHEMA_VERSION } from "./schema";

const LOCK_NAME = "sqlite-opfs-lock";
const CHANNEL_NAME = "sqlite-lock-control";
const DB_FILE = "/app.sqlite3";

type WorkerRequest =
  | { id: number; type: "init"; demoUrl?: string }
  | { id: number; type: "takeover" }
  | { id: number; type: "query"; sql: string; params?: readonly SqlParam[] }
  | { id: number; type: "exec"; sql: string; params?: readonly SqlParam[] }
  | { id: number; type: "batch"; statements: readonly SqlStatement[] }
  | { id: number; type: "export" }
  | { id: number; type: "import"; bytes: Uint8Array }
  | { id: number; type: "vacuum" }
  | { id: number; type: "reset" }
  | { id: number; type: "close" };

let sqlite3Ref: Sqlite3Static | null = null;
let db: Database | null = null;
let poolUtil: SAHPoolUtil | null = null;
let releaseLock: (() => void) | null = null;
let storageBackend: StorageBackend = "memory";
const tabId = crypto.randomUUID();
const channel = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel(CHANNEL_NAME) : null;

channel?.addEventListener("message", (event) => {
  const msg = event.data as { type?: string; from?: string };
  if (msg?.type === "release-lock" && msg.from !== tabId && releaseLock) {
    closeDatabase();
    releaseLock();
    releaseLock = null;
    self.postMessage({ type: "lock-lost" });
  }
});

function closeDbHandle(): void {
  if (!db) return;
  try {
    db.close();
  } catch {
    // Ignore close error
  }
  db = null;
}

function closeDatabase(): void {
  closeDbHandle();
  if (poolUtil) {
    try {
      poolUtil.pauseVfs();
    } catch {
      // Ignore pause error
    }
  }
}

async function openRawHandle(): Promise<StorageBackend> {
  if (!sqlite3Ref) sqlite3Ref = await sqlite3InitModule();
  try {
    if (!poolUtil) {
      poolUtil = await sqlite3Ref.installOpfsSAHPoolVfs({
        directory: "/db",
        initialCapacity: 6,
        preserveOnInitFailure: true,
      });
    } else if (poolUtil.isPaused()) {
      await poolUtil.unpauseVfs();
    }
    db = new poolUtil.OpfsSAHPoolDb(DB_FILE);
    storageBackend = "opfs-sahpool";
  } catch {
    db = new sqlite3Ref.oo1.DB(":memory:", "ct");
    storageBackend = "memory";
  }
  return storageBackend;
}

function openMemoryFromBytes(bytes: Uint8Array): Database {
  const mem = new sqlite3Ref!.oo1.DB(":memory:", "ct");
  const p = sqlite3Ref!.wasm.allocFromTypedArray(bytes);
  const flags = sqlite3Ref!.capi.SQLITE_DESERIALIZE_FREEONCLOSE | sqlite3Ref!.capi.SQLITE_DESERIALIZE_RESIZEABLE;
  const rc = sqlite3Ref!.capi.sqlite3_deserialize(mem.pointer!, "main", p, bytes.byteLength, bytes.byteLength, flags);
  if (rc !== 0) {
    sqlite3Ref!.wasm.dealloc(p);
    mem.close();
    throw new Error("Invalid SQLite database file.");
  }
  const version = Number(mem.selectValue("PRAGMA user_version") ?? 0);
  if (version !== SCHEMA_VERSION) {
    mem.close();
    throw new Error(`Unsupported database schema v${version} (expected v${SCHEMA_VERSION}).`);
  }
  mem.selectValue("SELECT fields_json FROM items LIMIT 1");
  mem.exec(PRAGMAS_SQL);
  return mem;
}

async function openDemoDatabase(url: string): Promise<{ backend: StorageBackend; schemaError?: string }> {
  if (!sqlite3Ref) sqlite3Ref = await sqlite3InitModule();
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to load demo database (${res.status})`);
  db = openMemoryFromBytes(new Uint8Array(await res.arrayBuffer()));
  storageBackend = "memory";
  return { backend: "memory" };
}

async function importDatabase(bytes: Uint8Array): Promise<StorageBackend> {
  if (!sqlite3Ref) sqlite3Ref = await sqlite3InitModule();
  // Validate file integrity and schema in memory BEFORE touching existing OPFS data
  const validated = openMemoryFromBytes(bytes);
  if (poolUtil) {
    validated.close();
    closeDbHandle();
    if (poolUtil.isPaused()) await poolUtil.unpauseVfs();
    await poolUtil.importDb(DB_FILE, bytes);
    db = new poolUtil.OpfsSAHPoolDb(DB_FILE);
    db.exec(PRAGMAS_SQL);
    storageBackend = "opfs-sahpool";
  } else {
    closeDbHandle();
    db = validated;
    storageBackend = "memory";
  }
  return storageBackend;
}

function applyFreshSchema(database: Database): void {
  database.exec(PRAGMAS_SQL);
  database.exec(SCHEMA_SQL);
  database.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
}

async function wipeAndReopen(): Promise<StorageBackend> {
  closeDbHandle();
  if (poolUtil) {
    if (poolUtil.isPaused()) await poolUtil.unpauseVfs();
    await poolUtil.wipeFiles();
  }
  const backend = await openRawHandle();
  applyFreshSchema(db!);
  return backend;
}

async function openAndVerifyDatabase(): Promise<{ backend: StorageBackend; schemaError?: string }> {
  const backend = await openRawHandle();
  try {
    const version = Number(db!.selectValue("PRAGMA user_version") ?? 0);
    const hasItems = Number(db!.selectValue("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='items'") ?? 0) > 0;

    if (version === 0 && !hasItems) {
      applyFreshSchema(db!);
      return { backend };
    }

    if (version !== SCHEMA_VERSION) {
      let pendingLocal = 0;
      try {
        pendingLocal =
          Number(db!.selectValue("SELECT COUNT(*) FROM outbox") ?? 0) + Number(db!.selectValue("SELECT COUNT(*) FROM items WHERE sync_status = 'draft'") ?? 0);
      } catch {
        pendingLocal = 0;
      }
      if (pendingLocal === 0) {
        return { backend: await wipeAndReopen() };
      }
      return {
        backend,
        schemaError: `Local DB schema v${version} differs from app schema v${SCHEMA_VERSION} with ${pendingLocal} local draft/outbox item(s). Export or Reset & Re-sync in Settings.`,
      };
    }

    // Verify expected schema is readable (catches corrupted files without hanging)
    db!.exec(PRAGMAS_SQL);
    db!.selectValue("SELECT fields_json FROM items LIMIT 1");
    return { backend };
  } catch (err) {
    return {
      backend,
      schemaError: `Local DB schema needs reset: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function acquireAndOpen(waitForLock: boolean): Promise<{ ok: boolean; backend?: StorageBackend; schemaError?: string }> {
  if (!navigator.locks) {
    return openAndVerifyDatabase().then((res) => ({ ok: true, ...res }));
  }

  return new Promise((resolve, reject) => {
    navigator.locks
      .request(LOCK_NAME, { ifAvailable: !waitForLock }, async (lock) => {
        if (!lock) {
          resolve({ ok: false });
          return;
        }
        try {
          const res = await openAndVerifyDatabase();
          const holdPromise = new Promise<void>((done) => {
            releaseLock = done;
          });
          resolve({ ok: true, ...res });
          await holdPromise;
        } catch (err) {
          reject(err);
        }
      })
      .catch(reject);
  });
}

function bindParams(params?: readonly SqlParam[]): SqlValue[] | undefined {
  if (!params || params.length === 0) return undefined;
  return params.map((p) => (p === undefined ? null : p));
}

function runQuery(sql: string, params?: readonly SqlParam[]): Record<string, SqlValue>[] {
  if (!db) throw new Error("SQLite database is not open");
  const rows: Record<string, SqlValue>[] = [];
  db.exec({ sql, bind: bindParams(params), rowMode: "object", resultRows: rows });
  return rows;
}

const INSERT_SQL_RE = /^\s*INSERT\b/i;

function runExec(sql: string, params?: readonly SqlParam[]): { changes: number; lastInsertRowid: number } {
  if (!db) throw new Error("SQLite database is not open");
  db.exec({ sql, bind: bindParams(params) });
  return {
    changes: db.changes(),
    lastInsertRowid: INSERT_SQL_RE.test(sql) ? Number(db.selectValue("SELECT last_insert_rowid()") ?? 0) : 0,
  };
}

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const msg = event.data;
  try {
    switch (msg.type) {
      case "init": {
        if (msg.demoUrl) {
          const res = await openDemoDatabase(msg.demoUrl);
          self.postMessage({ id: msg.id, ok: true, result: { locked: false, backend: res.backend, schemaError: res.schemaError } });
          return;
        }
        const res = await acquireAndOpen(false);
        self.postMessage({ id: msg.id, ok: true, result: res.ok ? { locked: false, backend: res.backend, schemaError: res.schemaError } : { locked: true } });
        return;
      }
      case "takeover": {
        channel?.postMessage({ type: "release-lock", from: tabId });
        const res = await acquireAndOpen(true);
        self.postMessage({ id: msg.id, ok: true, result: { locked: !res.ok, backend: res.backend, schemaError: res.schemaError } });
        return;
      }
      case "query": {
        self.postMessage({ id: msg.id, ok: true, result: runQuery(msg.sql, msg.params) });
        return;
      }
      case "exec": {
        self.postMessage({ id: msg.id, ok: true, result: runExec(msg.sql, msg.params) });
        return;
      }
      case "batch": {
        if (!db) throw new Error("SQLite database is not open");
        db.exec("BEGIN IMMEDIATE");
        try {
          for (const st of msg.statements) db.exec({ sql: st.sql, bind: bindParams(st.params) });
          db.exec("COMMIT");
        } catch (err) {
          try {
            db.exec("ROLLBACK");
          } catch {
            // Ignore rollback error
          }
          throw err;
        }
        self.postMessage({ id: msg.id, ok: true, result: null });
        return;
      }
      case "export": {
        if (!db || !sqlite3Ref) throw new Error("SQLite database is not open");
        const bytes = sqlite3Ref.capi.sqlite3_js_db_export(db);
        self.postMessage({ id: msg.id, ok: true, result: bytes }, [bytes.buffer]);
        return;
      }
      case "import": {
        const backend = await importDatabase(msg.bytes);
        self.postMessage({ id: msg.id, ok: true, result: { backend } });
        return;
      }
      case "vacuum": {
        if (!db) throw new Error("SQLite database is not open");
        db.exec("INSERT INTO items_fts(items_fts) VALUES('optimize'); VACUUM;");
        self.postMessage({ id: msg.id, ok: true, result: null });
        return;
      }
      case "reset": {
        const backend = await wipeAndReopen();
        self.postMessage({ id: msg.id, ok: true, result: { backend } });
        return;
      }
      case "close": {
        closeDatabase();
        releaseLock?.();
        releaseLock = null;
        self.postMessage({ id: msg.id, ok: true, result: null });
        return;
      }
    }
  } catch (err) {
    self.postMessage({ id: msg.id, ok: false, error: err instanceof Error ? err.message : String(err) });
  }
};
