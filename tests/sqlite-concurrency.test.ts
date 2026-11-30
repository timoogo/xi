import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { createIndex, migratePublicationIndex } from "../src/lib/publications/index-db";
import { createPublicationStore } from "../src/lib/publications/store";
import { openVault } from "../src/lib/publications/vault";
import { migrateWatchItems, recordEntries } from "../src/lib/watch/stories";
import { holdWriteLock } from "./helpers/sqlite-lock";

/**
 * The Next.js server, the watch worker and maintenance scripts each open their own connection to
 * the same WAL database. A transaction that reads before writing must take the write lock up front
 * (IMMEDIATE): a deferred one cannot upgrade its read while another connection writes, and SQLite
 * then fails at once with SQLITE_BUSY without waiting for busy_timeout. These cases wait for the
 * other writer's commit instead.
 */
async function sharedDatabase(t: { after: (fn: () => Promise<void>) => void }) {
  const directory = await mkdtemp(join(tmpdir(), "xi-sqlite-concurrency-"));
  const path = join(directory, "xi.sqlite");
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 5000");
  t.after(async () => { db.close(); await rm(directory, { recursive: true, force: true }); });
  return { directory, path, db };
}

test("publication reconciliation waits for another process's write instead of failing with SQLITE_BUSY", async t => {
  const { directory, path, db } = await sharedDatabase(t);
  await mkdir(join(directory, "vault"));
  const store = createPublicationStore({ vault: await openVault(join(directory, "vault")), db });
  await store.reconcileAll();
  const lock = await holdWriteLock(path, 300);
  await store.reconcileAll();
  await lock.released;
});

test("publication indexing waits for another process's write", async t => {
  const { path, db } = await sharedDatabase(t);
  migratePublicationIndex(db);
  const index = createIndex(db);
  const lock = await holdWriteLock(path, 300);
  index.remove("00000000-0000-4000-8000-000000000000");
  await lock.released;
});

test("feed collection records its entries while another process writes", async t => {
  const { path, db } = await sharedDatabase(t);
  migrateWatchItems(db);
  const lock = await holdWriteLock(path, 300);
  const entry = { url: "https://quotidien.example/a/1", guid: null, title: "Le Parlement adopte la réforme", summary: "Le texte a été adopté jeudi.", publishedAt: null, author: null, credits: [], links: [] };
  const result = recordEntries(db, { owner: "alice", source: { id: "source-1", publisher: "Le Quotidien", ownerGroup: null, topicIds: [] }, entries: [entry], now: Date.now() });
  assert.equal(result.new, 1);
  await lock.released;
});
