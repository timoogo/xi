import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { z } from "zod";
import type { WatchAgent } from "../accounts/types";
import { CANCELLED_REASON, migrateWatchJobs } from "../watch/jobs";
import { TopicError } from "../topics/types";
import { taskQueue, type TaskView } from "./tasks-view";

const requestSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("move"), before: z.string().uuid().optional(), after: z.string().uuid().optional() }).strict().refine(v => Number(!!v.before) + Number(!!v.after) === 1),
  z.object({ action: z.literal("top") }).strict(),
  z.object({ action: z.literal("priority"), value: z.enum(["low", "normal", "high"]) }).strict(),
  z.object({ action: z.enum(["hold", "release", "cancel", "restore"]) }).strict(),
]);
const restoreSchema = z.discriminatedUnion("scope", [
  z.object({ scope: z.literal("agent"), agentId: z.string().uuid() }).strict(),
  z.object({ scope: z.literal("all") }).strict(),
]);
type JobRow = { id: string; key: string; kind: string; payload: string; state: string; run_after: number; owner: string | null; fair_key: string | null; last_error: string | null };

function payloadOf(row: JobRow): Record<string, unknown> { try { const data: unknown = JSON.parse(row.payload); return data && typeof data === "object" && !Array.isArray(data) ? data as Record<string, unknown> : {}; } catch { return {}; } }
function ownJob(row: JobRow, owner: string, agents: readonly WatchAgent[]) {
  if (row.owner === owner) return true;
  if (row.owner !== null) return false;
  const agentId = payloadOf(row).agentId;
  return typeof agentId === "string" && agents.some(agent => agent.id === agentId && agent.owner === owner);
}
function log(db: Database.Database, owner: string, actor: string, jobId: string, action: string, before: unknown, after: unknown, now: number) {
  db.prepare("INSERT INTO watch_job_override_log(id,job_id,owner,actor,action,detail,at) VALUES(?,?,?,?,?,?,?)")
    .run(randomUUID(), jobId, owner, actor, action, JSON.stringify({ before, after }), now);
}
function setRank(db: Database.Database, row: JobRow, owner: string, actor: string, rank: number, now: number) {
  const current = db.prepare<[string, string], { manual_rank: number | null; priority: number | null; held_at: number | null; updated_at: number }>("SELECT manual_rank,priority,held_at,updated_at FROM watch_job_override WHERE job_id=? AND owner=?").get(row.id, owner);
  db.prepare(`INSERT INTO watch_job_override(job_id,owner,manual_rank,priority,held_at,updated_by,updated_at) VALUES(?,?,?,NULL,NULL,?,?)
    ON CONFLICT(job_id) DO UPDATE SET manual_rank=excluded.manual_rank,updated_by=excluded.updated_by,updated_at=excluded.updated_at`).run(row.id, owner, rank, actor, now);
  log(db, owner, actor, row.id, "move", current ?? null, { manualRank: rank }, now);
}
function removeOverrideIfEmpty(db: Database.Database, jobId: string, owner: string) {
  db.prepare("DELETE FROM watch_job_override WHERE job_id=? AND owner=? AND manual_rank IS NULL AND priority IS NULL AND held_at IS NULL").run(jobId, owner);
}

function getAuthorizedJob(db: Database.Database, id: string, owner: string, agents: readonly WatchAgent[]) {
  const row = db.prepare<[string], JobRow>("SELECT id,key,kind,payload,state,run_after,owner,fair_key,last_error FROM watch_job WHERE id=?").get(id);
  if (!row || !ownJob(row, owner, agents)) throw new TopicError("Tâche introuvable.", 404);
  // Older jobs lacked owner. Resolve through the account vault before exposing or changing them.
  if (row.owner === null) db.prepare("UPDATE watch_job SET owner=? WHERE id=? AND owner IS NULL").run(owner, row.id);
  return row;
}

function duePilotable(db: Database.Database, owner: string, agents: readonly WatchAgent[], now: number) {
  const rows = db.prepare<[number, string], JobRow>("SELECT id,key,kind,payload,state,run_after,owner,fair_key,last_error FROM watch_job WHERE state='pending' AND run_after<=? AND (owner=? OR owner IS NULL)").all(now, owner);
  return rows.filter(row => ownJob(row, owner, agents) && ["evaluate-story", "draft-candidate", "discover-sources", "enrich-item", "system-task"].includes(row.kind)
    && (row.kind !== "system-task" || ["manual", "review"].includes(String(payloadOf(row).trigger))));
}

function writeOverride(db: Database.Database, row: JobRow, owner: string, actor: string, patch: { priority?: number | null; heldAt?: number | null; restoreRank?: boolean }, action: string, now: number) {
  const before = db.prepare<[string, string], { manual_rank: number | null; priority: number | null; held_at: number | null }>("SELECT manual_rank,priority,held_at FROM watch_job_override WHERE job_id=? AND owner=?").get(row.id, owner) ?? { manual_rank: null, priority: null, held_at: null };
  const rank = patch.restoreRank ? null : before.manual_rank;
  const priority = patch.priority === undefined ? before.priority : patch.priority;
  const heldAt = patch.heldAt === undefined ? before.held_at : patch.heldAt;
  db.prepare(`INSERT INTO watch_job_override(job_id,owner,manual_rank,priority,held_at,updated_by,updated_at) VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(job_id) DO UPDATE SET manual_rank=excluded.manual_rank,priority=excluded.priority,held_at=excluded.held_at,updated_by=excluded.updated_by,updated_at=excluded.updated_at`)
    .run(row.id, owner, rank, priority, heldAt, actor, now);
  removeOverrideIfEmpty(db, row.id, owner);
  log(db, owner, actor, row.id, action, before, { manualRank: rank, priority, heldAt }, now);
}

export function actOnTask(db: Database.Database, owner: string, actor: string, agents: readonly WatchAgent[], id: string, input: unknown, now = Date.now()): TaskView {
  migrateWatchJobs(db);
  const action = requestSchema.parse(input);
  return db.transaction(() => {
    const row = getAuthorizedJob(db, id, owner, agents);
    if (row.state !== "pending") throw new TopicError("La tâche a déjà démarré ou est terminée.", 409);
    const status = taskQueue(db, owner, agents, { now }).pending.find(item => item.id === id)?.status ?? taskQueue(db, owner, agents, { now }).scheduled.find(item => item.id === id)?.status;
    if (status === "running" || row.run_after > now) throw new TopicError("La tâche n’est pas pilotable à cet instant.", 409);
    const originalView = taskQueue(db, owner, agents, { now }).pending.concat(taskQueue(db, owner, agents, { now }).held, taskQueue(db, owner, agents, { now }).scheduled).find(item => item.id === id);
    if (!["evaluate-story", "draft-candidate", "discover-sources", "enrich-item", "system-task"].includes(row.kind)
      || (row.kind === "system-task" && !["manual", "review"].includes(String(payloadOf(row).trigger)))) throw new TopicError("Cette tâche est en lecture seule.", 409);
    const override = db.prepare<[string, string], { manual_rank: number | null; priority: number | null; held_at: number | null }>("SELECT manual_rank,priority,held_at FROM watch_job_override WHERE job_id=? AND owner=?").get(row.id, owner);
    const held = override?.held_at != null;
    if (action.action === "top") {
      const due = duePilotable(db, owner, agents, now).filter(item => item.id !== row.id);
      const pins = due.map(item => db.prepare<[string, string], { manual_rank: number | null }>("SELECT manual_rank FROM watch_job_override WHERE job_id=? AND owner=?").get(item.id, owner)?.manual_rank).filter((rank): rank is number => rank !== null && rank !== undefined);
      if (pins.length >= 200) throw new TopicError("La limite de 200 tâches ordonnées est atteinte. Restaurez des tâches pour continuer.", 409);
      const ordered = [row, ...due.filter(item => db.prepare<[string, string], { manual_rank: number | null }>("SELECT manual_rank FROM watch_job_override WHERE job_id=? AND owner=?").get(item.id, owner)?.manual_rank != null).sort((a,b) => (db.prepare<[string,string], {manual_rank:number}>("SELECT manual_rank FROM watch_job_override WHERE job_id=? AND owner=?").get(a.id,owner)!.manual_rank - db.prepare<[string,string], {manual_rank:number}>("SELECT manual_rank FROM watch_job_override WHERE job_id=? AND owner=?").get(b.id,owner)!.manual_rank))];
      ordered.forEach((item, index) => setRank(db, item, owner, actor, index + 1, now));
    } else if (action.action === "move") {
      const anchorId = action.before ?? action.after!;
      const anchor = getAuthorizedJob(db, anchorId, owner, agents);
      const due = duePilotable(db, owner, agents, now);
      if (anchor.state !== "pending" || anchor.run_after > now || !due.some(item => item.id === anchor.id) || anchor.id === row.id) throw new TopicError("La file a changé, rechargez.", 409);
      const overrides = new Map(due.map(item => [item.id, db.prepare<[string,string], { manual_rank: number | null }>("SELECT manual_rank FROM watch_job_override WHERE job_id=? AND owner=?").get(item.id, owner)?.manual_rank ?? null]));
      const ordered = [...due].sort((a,b) => {
        const ar = overrides.get(a.id), br = overrides.get(b.id);
        if (ar !== null || br !== null) return (ar ?? Number.MAX_SAFE_INTEGER) - (br ?? Number.MAX_SAFE_INTEGER);
        return a.run_after - b.run_after || a.id.localeCompare(b.id);
      });
      ordered.splice(ordered.findIndex(item => item.id === row.id), 1);
      const index = ordered.findIndex(item => item.id === anchor.id) + (action.after ? 1 : 0);
      ordered.splice(index, 0, row);
      const prefix = ordered.slice(0, index + 1);
      const pinnedSuffix = ordered.slice(index + 1).filter(item => overrides.get(item.id) !== null);
      if (prefix.length + pinnedSuffix.length > 200) throw new TopicError("La limite de 200 tâches ordonnées est atteinte.", 409);
      prefix.forEach((item, i) => setRank(db, item, owner, actor, i + 1, now));
      pinnedSuffix.forEach((item, i) => setRank(db, item, owner, actor, prefix.length + i + 1, now));
    } else if (action.action === "priority") {
      writeOverride(db, row, owner, actor, { priority: action.value === "low" ? -5 : action.value === "high" ? 5 : 0 }, "priority", now);
    } else if (action.action === "hold") {
      if (held) throw new TopicError("Cette tâche est déjà en pause.", 409);
      writeOverride(db, row, owner, actor, { heldAt: now }, "hold", now);
    } else if (action.action === "release") {
      if (!held) throw new TopicError("Cette tâche n’est pas en pause.", 409);
      writeOverride(db, row, owner, actor, { heldAt: null }, "release", now);
    } else if (action.action === "restore") {
      if (!override) throw new TopicError("Aucune surcharge à restaurer.", 409);
      writeOverride(db, row, owner, actor, { restoreRank: true, priority: null }, "restore", now);
    } else if (action.action === "cancel") {
      const changed = db.prepare("UPDATE watch_job SET state='failed',last_error=?,updated_at=? WHERE id=? AND state='pending'").run(CANCELLED_REASON, now, row.id).changes;
      if (!changed) throw new TopicError("La tâche a démarré. Rechargez la file.", 409);
      if (row.kind === "evaluate-story") {
        const payload = payloadOf(row);
        if (typeof payload.agentId === "string" && typeof payload.storyId === "string") {
          const stillQueued = db.prepare("SELECT 1 FROM watch_job WHERE kind='evaluate-story' AND state IN ('pending','running') AND id<>? AND json_extract(payload,'$.agentId')=? AND json_extract(payload,'$.storyId')=?").get(row.id, payload.agentId, payload.storyId);
          if (!stillQueued) db.prepare("UPDATE watch_candidate SET status='held',reason='Analyse annulée',updated_at=? WHERE agent_id=? AND owner=? AND story_id=? AND status='evaluating'").run(now, payload.agentId, owner, payload.storyId);
        }
      }
      writeOverride(db, row, owner, actor, { restoreRank: true, priority: null, heldAt: null }, "cancel", now);
    }
    const view = taskQueue(db, owner, agents, { now }).pending.concat(taskQueue(db, owner, agents, { now }).held, taskQueue(db, owner, agents, { now }).scheduled).find(item => item.id === id);
    if (action.action === "cancel") return { ...(originalView ?? (() => { throw new TopicError("La tâche a changé, rechargez.", 409); })()), status: "cancelled" as const, actions: [] };
    return view ?? (() => { throw new TopicError("La tâche a changé, rechargez.", 409); })();
  }).immediate();
}

export function restoreTaskOverrides(db: Database.Database, owner: string, actor: string, agents: readonly WatchAgent[], input: unknown, now = Date.now()) {
  migrateWatchJobs(db);
  const scope = restoreSchema.parse(input);
  if (scope.scope === "agent" && !agents.some(agent => agent.id === scope.agentId && agent.owner === owner)) throw new TopicError("ΞAgent introuvable.", 404);
  return db.transaction(() => {
    const rows = db.prepare<unknown[], { job_id: string }>(`SELECT o.job_id FROM watch_job_override o JOIN watch_job j ON j.id=o.job_id
      WHERE o.owner=? AND j.state='pending' ${scope.scope === "agent" ? "AND json_extract(j.payload,'$.agentId')=?" : ""}`).all(owner, ...(scope.scope === "agent" ? [scope.agentId] : []));
    const eligible = rows.filter(({ job_id }) => {
      const job = db.prepare<[string], JobRow>("SELECT id,key,kind,payload,state,run_after,owner,fair_key,last_error FROM watch_job WHERE id=?").get(job_id)!;
      return ownJob(job, owner, agents) && (scope.scope === "all" || payloadOf(job).agentId === scope.agentId);
    });
    for (const { job_id } of eligible) {
      const before = db.prepare<[string,string], unknown>("SELECT manual_rank,priority,held_at FROM watch_job_override WHERE job_id=? AND owner=?").get(job_id, owner);
      db.prepare("DELETE FROM watch_job_override WHERE job_id=? AND owner=?").run(job_id, owner);
      log(db, owner, actor, job_id, scope.scope === "all" ? "restore-all" : "restore-agent", before ?? null, null, now);
    }
    return { restored: eligible.length };
  }).immediate();
}

export { requestSchema as taskActionSchema };
