import type Database from "better-sqlite3";
import type { WatchAgent } from "../accounts/types";
import { nextJob, type Candidate, type Reason } from "../watch/scheduling";
import { migrateWatchJobs } from "../watch/jobs";
import { activeGrants, admit } from "../watch/orchestrator";

const DAY = 86_400_000;
const PAGE = 50;
const PILOTABLE = new Set(["evaluate-story", "draft-candidate", "discover-sources", "enrich-item", "system-task"]);
const REASONS: Record<Reason, string> = {
  major: "Actualité majeure", aged: "Ancienneté", stage: "Étape de rédaction", manual: "Demande manuelle",
  "fair-turn": "Tour équitable", "manual-order": "Votre ordre manuel", "priority-override": "Priorité modifiée", order: "Ordre d’arrivée",
};
const labels: Record<string, string> = {
  "evaluate-story": "Évaluer une actualité", "draft-candidate": "Préparer une publication", "discover-sources": "Découvrir des sources",
  "collect-source": "Collecter une source", "publish-alert": "Publier une alerte", "publication-window": "Fenêtre de publication",
  "weekly-review": "Bilan hebdomadaire", "enrich-item": "Enrichir une source", "system-task": "Tâche système", "editorial-diffusion": "Diffusion éditoriale",
};
const safeJson = (raw: string | null) => { try { return raw ? JSON.parse(raw) as Record<string, unknown> : {}; } catch { return {}; } };

type TaskRow = { id: string; kind: string; key: string; payload: string; state: string; priority: number; run_after: number; attempts: number; max_attempts: number; last_error: string | null; result: string | null; created_at: number; updated_at: number; fair_key: string | null; owner: string | null; rowid: number; manual_rank: number | null; override_priority: number | null; held_at: number | null; override_at: number | null };
export type TaskStatus = "running" | "pending" | "scheduled" | "held" | "done" | "failed" | "cancelled";
export type TaskView = {
  id: string; kind: string; title: string; agentId: string | null; status: TaskStatus; trigger: string;
  computed: { priority: number; score: number; band: number };
  override: { rank: number | null; priority: "low" | "normal" | "high" | null; heldAt: number | null; updatedAt: number } | null;
  position: number | null; reasons: { code: Reason; label: string }[]; runAfter: number; createdAt: number; updatedAt: number;
  attempts: number; maxAttempts: number; lastError: string | null; outcome: string | null; actions: string[];
};

export type TaskCursor = { at: number; id: string };
export const cursorOfTask = (task: Pick<TaskView, "updatedAt" | "id">) => `${task.updatedAt}:${encodeURIComponent(task.id)}`;
export function parseTaskCursor(value: string): TaskCursor | null {
  const match = /^(\d{1,16}):([^:]{1,400})$/.exec(value);
  if (!match) return null;
  try { return { at: Number(match[1]), id: decodeURIComponent(match[2]) }; } catch { return null; }
}

function taskStatus(row: TaskRow, now: number): TaskStatus {
  if (row.state === "running") return "running";
  if (row.state === "done") return "done";
  if (row.state === "failed") return row.last_error === "Annulé par l’utilisateur." ? "cancelled" : "failed";
  if (row.held_at !== null) return "held";
  if (row.run_after > now) return "scheduled";
  return "pending";
}

function title(db: Database.Database, owner: string, kind: string, payload: Record<string, unknown>) {
  if (typeof payload.title === "string") return payload.title.slice(0, 160);
  if (typeof payload.storyId === "string") return db.prepare<[string, string], { title: string }>("SELECT title FROM watch_story WHERE id=? AND owner=?").get(payload.storyId, owner)?.title ?? labels[kind] ?? kind;
  return labels[kind] ?? kind;
}

function ownerJobs(db: Database.Database, owner: string, agents: readonly WatchAgent[]) {
  const ids = new Set(agents.filter(agent => agent.owner === owner).map(agent => agent.id));
  // Agent ownership is checked against this request's actual account vault, including old rows whose owner was not stored.
  const all = db.prepare<[string, string], TaskRow>(`SELECT j.rowid,j.id,j.kind,j.key,j.payload,j.state,j.priority,j.run_after,j.attempts,j.max_attempts,j.last_error,j.result,j.created_at,j.updated_at,j.fair_key,j.owner,
    o.manual_rank,o.priority AS override_priority,o.held_at,o.updated_at AS override_at
    FROM watch_job j LEFT JOIN watch_job_override o ON o.job_id=j.id AND o.owner=? WHERE j.owner=? OR j.owner IS NULL OR j.fair_key LIKE 'agent:%'`).all(owner, owner);
  return all.filter(row => {
    if (row.owner === owner) return true;
    const payload = safeJson(row.payload);
    return typeof payload.agentId === "string" && ids.has(payload.agentId);
  });
}

export function taskQueue(db: Database.Database, owner: string, agents: readonly WatchAgent[], options: { agent?: string; kind?: string; state?: string; before?: string; now: number }) {
  migrateWatchJobs(db);
  const agentById = new Map(agents.map(agent => [agent.id, agent]));
  let rows = ownerJobs(db, owner, agents);
  if (options.agent) rows = rows.filter(row => safeJson(row.payload).agentId === options.agent || (row.owner === owner && row.kind === "system-task"));
  if (options.kind) rows = rows.filter(row => row.kind === options.kind);
  const candidateRows = db.prepare<[number], TaskRow>(`SELECT j.rowid,j.id,j.kind,j.key,j.payload,j.state,j.priority,j.run_after,j.attempts,j.max_attempts,j.last_error,j.result,j.created_at,j.updated_at,j.fair_key,j.owner,
    o.manual_rank,o.priority AS override_priority,o.held_at,o.updated_at AS override_at FROM watch_job j
    LEFT JOIN watch_job_override o ON o.job_id=j.id AND o.owner=j.owner WHERE j.state='pending' AND j.run_after<=?`).all(options.now).filter(row => row.held_at === null);
  const candidates: Candidate[] = candidateRows.map(row => ({ id: row.id, kind: row.kind, rowid: row.rowid, fairKey: row.fair_key ?? "legacy", owner: row.owner ?? (typeof safeJson(row.payload).agentId === "string" ? agentById.get(String(safeJson(row.payload).agentId))?.owner ?? null : null), priority: row.priority, createdAt: row.created_at, override: row.manual_rank !== null || row.override_priority !== null ? { rank: row.manual_rank, priority: row.override_priority } : null }));
  const candidateById = new Map(candidateRows.map(row => [row.id, row]));
  const allAgents = db.prepare<[], { fair_key: string; last_served_at: number }>("SELECT fair_key,last_served_at FROM watch_fairness").all();
  const served = new Map(allAgents.map(row => [row.fair_key, row.last_served_at]));
  const grants = activeGrants(db, options.now);
  const forecast: { id: string; reasons: Reason[]; score: number; band: number }[] = [];
  const deferred: { id: string; reason: string }[] = [];
  const remaining = [...candidates];
  let ticks = 0;
  while (remaining.length && ticks++ < 200) {
    const pick = nextJob(remaining, served, options.now);
    if (!pick) break;
    const row = candidateById.get(pick.job.id)!;
    const payload = safeJson(row.payload);
    const agent = typeof payload.agentId === "string" ? agentById.get(payload.agentId) : undefined;
    const admission = admit({ kind: row.kind, payload }, agent, grants, options.now);
    remaining.splice(remaining.findIndex(item => item.id === pick.job.id), 1);
    if (!admission.allowed) { deferred.push({ id: row.id, reason: admission.reason }); continue; }
    forecast.push({ id: pick.job.id, reasons: pick.reasons, score: pick.slot.score, band: pick.slot.band });
    served.set(pick.slot.fairKey, options.now + forecast.length);
  }
  const position = new Map(forecast.map((item, i) => [item.id, i + 1]));
  const dueOrder = new Map(forecast.map(item => [item.id, item]));
  const deferredById = new Map(deferred.map(item => [item.id, item.reason]));
  const rowViews = rows.map(row => {
    const payload = safeJson(row.payload);
    const status = taskStatus(row, options.now);
    const due = dueOrder.get(row.id);
    const delayed = deferredById.get(row.id);
    const computedPriority = row.priority + (row.kind === "draft-candidate" ? 9 : 0);
    const score = due?.score ?? computedPriority;
    const rank = row.override_priority;
    const view: TaskView = {
      id: row.id, kind: row.kind, title: title(db, owner, row.kind, payload), agentId: typeof payload.agentId === "string" && agentById.has(payload.agentId) ? payload.agentId : null,
      status: delayed && status === "pending" ? "scheduled" : status, trigger: typeof payload.trigger === "string" ? payload.trigger : "calendar",
      computed: { priority: row.priority, score, band: due?.band ?? Math.floor(score / 5) },
      override: row.manual_rank !== null || rank !== null || row.held_at !== null ? { rank: row.manual_rank, priority: rank === -5 ? "low" : rank === 5 ? "high" : rank === 0 ? "normal" : null, heldAt: row.held_at, updatedAt: row.override_at ?? row.updated_at } : null,
      position: position.get(row.id) ?? null,
      reasons: due ? due.reasons.map(code => ({ code, label: REASONS[code] })) : delayed ? [{ code: "order", label: delayed }] : [],
      runAfter: row.run_after, createdAt: row.created_at, updatedAt: row.updated_at, attempts: row.attempts, maxAttempts: row.max_attempts,
      lastError: row.last_error, outcome: (safeJson(row.result).outcome as string | undefined) ?? null,
      actions: status === "pending" || status === "held" ? (PILOTABLE.has(row.kind) && (row.kind !== "system-task" || ["manual", "review"].includes(String(payload.trigger))) ? ["move", "top", "priority", ...(status === "held" ? ["release"] : ["hold"]), "cancel", ...(row.manual_rank !== null || row.override_priority !== null ? ["restore"] : [])] : []) : [],
    };
    return view;
  });
  const filteredViews = options.state ? rowViews.filter(item => item.status === options.state) : rowViews;
  const historicBefore = options.before ? parseTaskCursor(options.before) : null;
  const cutoff = options.now - 30 * DAY;
  const history = filteredViews.filter(item => ["done", "failed", "cancelled"].includes(item.status) && item.updatedAt >= cutoff && (!historicBefore || item.updatedAt < historicBefore.at || (item.updatedAt === historicBefore.at && item.id > historicBefore.id)))
    .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id)).slice(0, PAGE + 1);
  const more = history.length > PAGE ? cursorOfTask(history[PAGE - 1]) : null;
  const active = filteredViews.filter(item => ["running", "pending"].includes(item.status));
  const held = filteredViews.filter(item => item.status === "held");
  const scheduled = filteredViews.filter(item => item.status === "scheduled");
  return {
    forecastAt: options.now, horizon: 200, beyond: Math.max(0, remaining.length), modelBusy: !!db.prepare("SELECT 1 FROM watch_job WHERE state='running' AND kind IN ('evaluate-story','draft-candidate','weekly-review','enrich-item') LIMIT 1").get(),
    running: active.filter(item => item.status === "running"), pending: active.filter(item => item.status === "pending").sort((a, b) => (a.position ?? Number.MAX_SAFE_INTEGER) - (b.position ?? Number.MAX_SAFE_INTEGER)), held, scheduled,
    finished: history.slice(0, PAGE), more, counts: { running: active.filter(item => item.status === "running").length, pending: active.filter(item => item.status === "pending").length, held: held.length, scheduled: scheduled.length, failed: history.filter(item => item.status === "failed").length, cancelled: history.filter(item => item.status === "cancelled").length, done: history.filter(item => item.status === "done").length },
  };
}

export { REASONS };
