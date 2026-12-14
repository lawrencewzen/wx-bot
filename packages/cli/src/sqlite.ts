import { Database } from "bun:sqlite";
import { closeSync, openSync } from "node:fs";
import { join } from "node:path";
import { Inbox, type Sql } from "@wx-bot/core";

/**
 * Reserve a writer on an empty, separate file for the lifetime of one run.
 * Never unlink it: a new inode would bypass the current owner's lock.
 * SQLite releases the lock on close or process death, even after SIGKILL.
 */
export function acquireRunLock(stateDir: string): Database {
  const path = join(stateDir, ".wx-bot-run.lock");
  closeSync(openSync(path, "a", 0o600));
  const db = new Database(path);
  try {
    db.exec("PRAGMA busy_timeout = 0; PRAGMA journal_mode = MEMORY; BEGIN IMMEDIATE;");
    return db;
  } catch (err) {
    db.close();
    if ((err as { code?: string }).code === "SQLITE_BUSY") {
      throw new Error("state_dir is already in use by another wx-bot run; stop it first or use a separate state_dir");
    }
    throw err;
  }
}

/** Open (creating 0600) the inbox database; safe to share between processes. */
export function openInbox(path: string): Inbox & { close(): void } {
  closeSync(openSync(path, "a", 0o600));
  const db = new Database(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;");
  const sql: Sql = {
    all: (q, ...p) => db.query(q).all(...(p as never[])) as never,
    run: (q, ...p) => ({ changes: db.query(q).run(...(p as never[])).changes }),
    transaction: (fn) => db.transaction(fn).immediate(),
  };
  const inbox = new Inbox(sql) as Inbox & { close(): void };
  inbox.close = () => db.close();
  return inbox;
}
