import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import type { EnrichedField, ProviderId, Target } from "./types";

export type EnrichmentRecord = { id: string; target: Target; provider: ProviderId; version: string; status: "done" | "empty" | "ineligible" | "failed"; reason: string | null; fields: EnrichedField[]; sourceUrl: string | null; retrievedAt: number | null; attempts: number; nextAttemptAt: number | null; lastUsedAt: number };
type RecordRow = { id: string; target_kind: Target["kind"]; target_key: string; provider: ProviderId; provider_version: string; status: EnrichmentRecord["status"]; reason: string | null; fields: string; source_url: string | null; retrieved_at: number | null; attempts: number; next_attempt_at: number | null; last_used_at: number };

export function migrateEnrichment(db: Database.Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS enrichment_record (
      id TEXT PRIMARY KEY, target_kind TEXT NOT NULL, target_key TEXT NOT NULL, provider TEXT NOT NULL,
      provider_version TEXT NOT NULL, status TEXT NOT NULL, reason TEXT, fields TEXT NOT NULL DEFAULT '[]',
      source_url TEXT, content_hash TEXT, retrieved_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER, last_used_at INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      UNIQUE(target_kind,target_key,provider)
    );
    CREATE INDEX IF NOT EXISTS enrichment_expiry ON enrichment_record(status,last_used_at,next_attempt_at);
    CREATE TABLE IF NOT EXISTS watch_item_enrichment (
      item_id TEXT NOT NULL, target_kind TEXT NOT NULL, target_key TEXT NOT NULL, relation TEXT NOT NULL,
      linked_at INTEGER NOT NULL, PRIMARY KEY(item_id,target_kind,target_key)
    );
    CREATE INDEX IF NOT EXISTS watch_item_enrichment_target ON watch_item_enrichment(target_kind,target_key);`);
}

export function enrichmentRecord(db: Database.Database, target: Target, provider: ProviderId, _now = Date.now()): EnrichmentRecord | null {
  void _now; // Retained for call-site symmetry with time-aware cache operations.
  migrateEnrichment(db);
  const row = db.prepare<[Target["kind"], string, ProviderId], RecordRow>("SELECT * FROM enrichment_record WHERE target_kind=? AND target_key=? AND provider=?").get(target.kind, target.key, provider);
  if (!row) return null;
  let fields: EnrichedField[] = [];
  try { const parsed: unknown = JSON.parse(row.fields); if (Array.isArray(parsed)) fields = parsed as EnrichedField[]; } catch { /* Malformed cache data is not shown. */ }
  return { id: row.id, target: { kind: row.target_kind, key: row.target_key }, provider: row.provider, version: row.provider_version, status: row.status, reason: row.reason, fields, sourceUrl: row.source_url, retrievedAt: row.retrieved_at, attempts: row.attempts, nextAttemptAt: row.next_attempt_at, lastUsedAt: row.last_used_at };
}

export function saveEnrichmentRecord(db: Database.Database, record: Omit<EnrichmentRecord, "id" | "lastUsedAt"> & { id?: string }, now = Date.now()) {
  migrateEnrichment(db);
  db.prepare(`INSERT INTO enrichment_record(id,target_kind,target_key,provider,provider_version,status,reason,fields,source_url,retrieved_at,attempts,next_attempt_at,last_used_at,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(target_kind,target_key,provider) DO UPDATE SET provider_version=excluded.provider_version,status=excluded.status,reason=excluded.reason,fields=excluded.fields,source_url=excluded.source_url,retrieved_at=excluded.retrieved_at,attempts=excluded.attempts,next_attempt_at=excluded.next_attempt_at,last_used_at=excluded.last_used_at,updated_at=excluded.updated_at`)
    .run(record.id ?? randomUUID(), record.target.kind, record.target.key, record.provider, record.version, record.status, record.reason, JSON.stringify(record.fields), record.sourceUrl, record.retrievedAt, record.attempts, record.nextAttemptAt, now, now, now);
  return enrichmentRecord(db, record.target, record.provider, now)!;
}

export function linkItem(db: Database.Database, itemId: string, target: Target, relation: string, now = Date.now()) {
  migrateEnrichment(db);
  db.prepare("INSERT INTO watch_item_enrichment(item_id,target_kind,target_key,relation,linked_at) VALUES(?,?,?,?,?) ON CONFLICT(item_id,target_kind,target_key) DO UPDATE SET relation=excluded.relation,linked_at=excluded.linked_at")
    .run(itemId, target.kind, target.key, relation, now);
  db.prepare("UPDATE enrichment_record SET last_used_at=?,updated_at=? WHERE target_kind=? AND target_key=?").run(now, now, target.kind, target.key);
}

export function itemEnrichments(db: Database.Database, itemId: string): EnrichmentRecord[] {
  migrateEnrichment(db);
  const rows = db.prepare<[string], { target_kind: Target["kind"]; target_key: string; provider: ProviderId }>("SELECT e.target_kind,e.target_key,e.provider FROM watch_item_enrichment l JOIN enrichment_record e USING(target_kind,target_key) WHERE l.item_id=? ORDER BY e.retrieved_at DESC").all(itemId);
  return rows.map(row => enrichmentRecord(db, { kind: row.target_kind, key: row.target_key }, row.provider)!).filter(Boolean);
}

export function targetPending(db: Database.Database, itemIds: string[]) {
  if (!itemIds.length) return false;
  // Evaluations read this before any enrichment ran (fresh install, re-evaluation, worker without enrichment handler).
  migrateEnrichment(db);
  const placeholders = itemIds.map(() => "?").join(",");
  return !!db.prepare(`SELECT 1 FROM watch_item_enrichment l WHERE l.item_id IN (${placeholders})
    AND EXISTS (SELECT 1 FROM watch_job j WHERE j.kind='enrich-item' AND j.state IN ('pending','running') AND json_extract(j.payload,'$.target.kind')=l.target_kind AND json_extract(j.payload,'$.target.key')=l.target_key) LIMIT 1`).get(...itemIds);
}

export function purgeEnrichment(db: Database.Database, now: number) {
  migrateEnrichment(db);
  return db.transaction(() => {
    // The worker also drains system-agent jobs in databases that have not enabled the watch
    // subsystem. In that case watch_item has not been migrated yet, so there cannot be stale
    // item links to remove.
    const hasWatchItems = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='watch_item'").get();
    const links = hasWatchItems
      ? db.prepare("DELETE FROM watch_item_enrichment WHERE NOT EXISTS (SELECT 1 FROM watch_item i WHERE i.id=watch_item_enrichment.item_id)").run().changes
      : 0;
    const records = db.prepare("DELETE FROM enrichment_record WHERE last_used_at < ?").run(now - 30 * 86_400_000).changes;
    return links + records;
  }).immediate();
}
