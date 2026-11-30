import type Database from "better-sqlite3";
import type { WatchAgent } from "../accounts/types";
import { TopicError } from "../topics/types";
import { workerCadenceSeconds } from "../xiagents/autonomy";
import { planCollection, migrateWatchCollection } from "./collect";
import { planEvaluation } from "./evaluate";
import { PRIORITY, type JobQueue } from "./jobs";
import { isCollectable, type Source } from "./sources";
import { migrateWatchItems } from "./stories";

export type CycleKind = "collect" | "evaluate";
type Cycle = { agent_id: string; kind: CycleKind; state: "idle" | "fetching"; next_due_at: number; started_at: number | null; requested_at: number | null; watermark: number; last_trigger: string | null };
const RECENT_MS = 72 * 3_600_000;
const FETCH_TIMEOUT = 30 * 60_000;

export function migrateAgentCycles(db: Database.Database) {
  migrateWatchItems(db);
  // SQLite may reuse watch_item.rowid after a purge. Keep an independent monotone
  // sequence so a new item can never fall behind an agent's persisted cursor.
  const exists = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='xiagent_item_order'").get();
  if (!exists) db.transaction(() => {
    db.exec(`CREATE TABLE IF NOT EXISTS xiagent_item_order (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, item_id TEXT NOT NULL UNIQUE
    );
    CREATE TRIGGER IF NOT EXISTS xiagent_item_order_insert AFTER INSERT ON watch_item BEGIN
      INSERT OR IGNORE INTO xiagent_item_order(item_id) VALUES (NEW.id);
    END;
    INSERT OR IGNORE INTO xiagent_item_order(item_id) SELECT id FROM watch_item ORDER BY rowid;`);
  }).immediate();
  db.exec(`CREATE TABLE IF NOT EXISTS xiagent_cycle (
    agent_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('collect','evaluate')), owner TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'idle' CHECK(state IN ('idle','fetching')), next_due_at INTEGER NOT NULL DEFAULT 0,
    started_at INTEGER, requested_at INTEGER, requested_run TEXT, last_trigger TEXT,
    watermark INTEGER NOT NULL DEFAULT 0, last_planned INTEGER, remaining INTEGER, last_skip TEXT,
    updated_at INTEGER NOT NULL, PRIMARY KEY(agent_id,kind)
  )`);
}

function ensure(db: Database.Database, agent: WatchAgent, kind: CycleKind, now: number) {
  db.prepare("INSERT INTO xiagent_cycle(agent_id,kind,owner,updated_at) VALUES (?,?,?,?) ON CONFLICT(agent_id,kind) DO NOTHING").run(agent.id, kind, agent.owner, now);
}
function get(db: Database.Database, agent: WatchAgent, kind: CycleKind) {
  return db.prepare<[string, CycleKind], Cycle>("SELECT * FROM xiagent_cycle WHERE agent_id = ? AND kind = ?").get(agent.id, kind)!;
}

/** Idempotent on retries: do not accept a second request while it is pending or collecting. */
export function requestCycle(db: Database.Database, agent: WatchAgent, kind: CycleKind, now: number, runId: string) {
  migrateAgentCycles(db);
  return db.transaction(() => {
    ensure(db, agent, kind, now);
    const changed = db.prepare("UPDATE xiagent_cycle SET requested_at = ?, requested_run = ?, updated_at = ? WHERE agent_id = ? AND kind = ? AND requested_at IS NULL AND state = 'idle'")
      .run(now, runId, now, agent.id, kind).changes;
    if (!changed) throw new TopicError("Une demande de ce cycle est déjà en cours.", 409);
  }).immediate();
}

function matchingSources(sources: Source[], agent: WatchAgent) {
  const topics = new Set([agent.primaryTopicId, ...agent.secondaryTopicIds]);
  return sources.filter(source => source.owner === agent.owner && isCollectable(source) && source.topicIds.some(topic => topics.has(topic)));
}

/** Advance only this agent's cursor, leaving the owner's shared source items untouched. */
function integrate(db: Database.Database, agent: WatchAgent, cycle: Cycle, limit: number, now: number) {
  const topics = new Set([agent.primaryTopicId, ...agent.secondaryTopicIds]);
  const items = db.prepare<[string, number], { seq: number; topic_ids: string; fetched_at: number }>("SELECT o.seq, i.topic_ids, i.fetched_at FROM xiagent_item_order o JOIN watch_item i ON i.id=o.item_id WHERE i.owner = ? AND o.seq > ? ORDER BY o.seq").all(agent.owner, cycle.watermark);
  let watermark = cycle.watermark, count = 0, remaining = 0;
  for (const item of items) {
    const eligible = item.fetched_at >= now - RECENT_MS && (JSON.parse(item.topic_ids) as string[]).some(topic => topics.has(topic));
    if (eligible && count >= limit) { remaining++; continue; }
    if (remaining) { if (eligible) remaining++; continue; }
    watermark = item.seq;
    if (eligible) count++;
  }
  db.prepare("UPDATE xiagent_cycle SET state='idle', watermark=?, last_planned=?, remaining=?, last_skip=NULL, updated_at=? WHERE agent_id=? AND kind='collect'")
    .run(watermark, count, remaining, now, agent.id);
}

/** Worker-only planning: each cycle transition and its enqueues share one SQLite transaction. */
export function planAgentCycles(db: Database.Database, queue: JobQueue, sources: Source[], watching: WatchAgent[], lightly: WatchAgent[], ready: (agent: WatchAgent) => boolean, now: number,
  options: { collect: boolean; evaluate: boolean; fetch?: boolean; grants?: Map<string, { kind: "catch-up" | "manual" }>; env?: Record<string, string | undefined> }) {
  migrateAgentCycles(db); migrateWatchCollection(db);
  const slack = Math.min(60_000, workerCadenceSeconds(options.env) * 100);
  let planned = 0;
  for (const agent of [...watching, ...lightly]) {
    // Missing autonomy occurs only in legacy callers/fixtures: keep the earlier behavior.
    if (agent.autonomy && !agent.autonomy.ok) continue;
    const settings = agent.autonomy?.values;
    const collectSources = matchingSources(sources, agent);
    const inWindow = watching.includes(agent);
    planned += db.transaction(() => {
      let count = 0;
      if (options.collect) {
        ensure(db, agent, "collect", now);
        let cycle = get(db, agent, "collect");
        if (cycle.state === "fetching") {
          const pending = collectSources.some(source => !!db.prepare("SELECT 1 FROM watch_job WHERE kind='collect-source' AND state IN ('pending','running') AND json_extract(payload,'$.sourceId') = ?").get(source.id));
          if (!pending || now - (cycle.started_at ?? now) >= FETCH_TIMEOUT) { integrate(db, agent, cycle, settings?.collectLimit ?? 200, now); cycle = get(db, agent, "collect"); }
        }
        if (cycle.state === "idle" && (cycle.requested_at !== null || ((settings?.collectStrategy ?? "auto") === "auto" && cycle.next_due_at <= now + slack))) {
          const manual = cycle.requested_at !== null;
          db.prepare("UPDATE xiagent_cycle SET state='fetching', started_at=?, next_due_at=?, requested_at=NULL, requested_run=NULL, last_trigger=?, updated_at=? WHERE agent_id=? AND kind='collect' AND state='idle'")
            .run(now, now + (settings?.collectInterval ?? 900) * 1000, manual ? "manual" : "calendar", now, agent.id);
          if (options.fetch !== false) count += planCollection(db, queue, collectSources, [agent], now, manual ? PRIORITY.manual : PRIORITY.ordinary);
          const pending = collectSources.some(source => !!db.prepare("SELECT 1 FROM watch_job WHERE kind='collect-source' AND state IN ('pending','running') AND json_extract(payload,'$.sourceId') = ?").get(source.id));
          if (!pending) integrate(db, agent, get(db, agent, "collect"), settings?.collectLimit ?? 200, now);
        }
      }
      if (inWindow && options.evaluate && ready(agent)) {
        ensure(db, agent, "evaluate", now);
        const cycle = get(db, agent, "evaluate");
        if (cycle.state === "idle" && (cycle.requested_at !== null || ((settings?.evaluationStrategy ?? "auto") === "auto" && cycle.next_due_at <= now + slack))) {
          const manual = cycle.requested_at !== null;
          const hasOverrides = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='watch_job_override'").get();
          const outstanding = (db.prepare(`SELECT count(*) AS n FROM watch_job j WHERE kind='evaluate-story' AND state IN ('pending','running') AND json_extract(payload,'$.agentId') = ?${hasOverrides ? " AND NOT EXISTS (SELECT 1 FROM watch_job_override o WHERE o.job_id=j.id AND o.held_at IS NOT NULL)" : ""}`).get(agent.id) as { n: number }).n;
          const limit = Math.max(0, (settings?.evaluationLimit ?? 30) - outstanding);
          const watermark = get(db, agent, "collect")?.watermark ?? 0;
          const done = limit ? planEvaluation(db, queue, [agent], ready, now, { grants: options.grants, watermark, limit, manual }) : 0;
          count += done;
          db.prepare("UPDATE xiagent_cycle SET state='idle', started_at=?, next_due_at=?, requested_at=NULL, requested_run=NULL, last_trigger=?, last_planned=?, last_skip=?, updated_at=? WHERE agent_id=? AND kind='evaluate'")
            .run(now, now + (settings?.evaluationInterval ?? 600) * 1000, manual ? "manual" : "calendar", done, limit ? null : "limit", now, agent.id);
        }
      }
      return count;
    }).immediate();
  }
  return planned;
}
