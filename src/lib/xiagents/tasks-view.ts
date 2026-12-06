import type Database from "better-sqlite3";
import type { WatchAgent } from "../accounts/types";
import { systemAgentDefinition } from "../system-agents/registry";
import { ledgerKey, nextJob, type Candidate, type Reason } from "../watch/scheduling";
import { migrateWatchJobs } from "../watch/jobs";
import { activeGrants, admit } from "../watch/orchestrator";
import { readResult } from "./outcomes";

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
/** What the task amounts to for a reader, independent of the queue state used to pilot it. */
export type TaskResultState = "success" | "warning" | "failed" | "running" | "pending" | "held" | "cancelled";
export type TaskResult = { state: TaskResultState; reason: string; attention: boolean };
export type TaskView = {
  id: string; kind: string; title: string; agentId: string | null; status: TaskStatus; trigger: string;
  computed: { priority: number; score: number; band: number };
  override: { rank: number | null; priority: "low" | "normal" | "high" | null; heldAt: number | null; updatedAt: number } | null;
  position: number | null; reasons: { code: Reason; label: string }[]; runAfter: number; createdAt: number; updatedAt: number;
  attempts: number; maxAttempts: number; lastError: string | null; result: TaskResult; actions: string[];
};

// Readings of persisted results are shared with the "Exécutions" view (outcomes.ts).
// Only fixed sentences leave this module: handler errors and results may hold private text.
const LEASE_EXPIRED = "Lease expired after the last attempt.";
type RunFacts = { retried: number; latest: string | null };

const finishedOutcome = (row: TaskRow) => readResult(safeJson(row.result)).kind;

/** Same work on the same subject: a later success makes an earlier error obsolete. */
function subjectOf(kind: string, payload: Record<string, unknown>) {
  if (kind === "system-task") return null;
  const target = payload.target && typeof payload.target === "object" ? payload.target as Record<string, unknown> : {};
  const parts = [payload.agentId, payload.storyId, payload.sourceId, target.kind, target.key].filter((part): part is string => typeof part === "string");
  return parts.length ? [kind, ...parts].join("\u0000") : null;
}

function taskResult(row: TaskRow, status: TaskStatus, runs: RunFacts | undefined, superseded: boolean): TaskResult {
  const attempt = `tentative ${row.attempts}/${row.max_attempts}`;
  const later = " Une exécution ultérieure de la même tâche a réussi depuis.";
  switch (status) {
    case "running": return { state: "running", reason: `En cours d’exécution (${attempt}).`, attention: false };
    case "held": return { state: "held", reason: "En pause à votre demande : elle ne démarrera pas avant sa reprise.", attention: false };
    case "cancelled": return { state: "cancelled", reason: "Annulée avant son démarrage.", attention: false };
    case "pending": case "scheduled": {
      if (runs?.latest === "retrying") return { state: "pending", reason: `Nouvel essai prévu après un échec temporaire (${attempt} consommée).`, attention: false };
      if (runs?.latest === "waiting" || runs?.latest === "interrupted") return { state: "pending", reason: "Reportée sans consommer de tentative : reprise automatique prévue.", attention: false };
      return { state: "pending", reason: status === "scheduled" ? "Planifiée : elle attend sa date ou sa plage d’exécution." : "En attente de démarrage.", attention: false };
    }
    case "failed": {
      const reason = row.last_error === LEASE_EXPIRED ? "Échec définitif : la dernière tentative n’a pas abouti (bail expiré)."
        : row.attempts < row.max_attempts ? "Échec définitif : erreur permanente, la tâche n’a pas été réessayée."
        : `Échec définitif après ${row.attempts}/${row.max_attempts} tentatives.`;
      return { state: "failed", reason: superseded ? reason + later : reason, attention: !superseded };
    }
    case "done": {
      const reading = readResult(safeJson(row.result), row.kind);
      const retried = runs?.retried ? ` après ${runs.retried} échec${runs.retried > 1 ? "s" : ""} temporaire${runs.retried > 1 ? "s" : ""} résolu${runs.retried > 1 ? "s" : ""}` : "";
      if (reading.kind === "warning") return { state: "warning", reason: superseded ? reading.reason + later : reading.reason!, attention: reading.attention && !superseded };
      if (reading.kind === "refusal") return { state: "success", reason: reading.reason ? `${reading.reason}${retried ? ` (terminée${retried})` : ""}` : `Terminée sans suite${retried} : décision normale du pipeline, aucune intervention nécessaire.`, attention: false };
      return { state: "success", reason: `Terminée avec succès${retried}.`, attention: false };
    }
  }
}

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
  if (kind === "system-task" && payload.kind === "konstruktor" && payload.task === "plan-idea") return "Préparer un plan à partir d’une idée";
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
    if (row.owner !== null) return false;
    const payload = safeJson(row.payload);
    return typeof payload.agentId === "string" && ids.has(payload.agentId);
  });
}

export function taskQueue(db: Database.Database, owner: string, agents: readonly WatchAgent[], options: { agent?: string; kind?: string; state?: string; before?: string; now: number }) {
  migrateWatchJobs(db);
  const agentById = new Map(agents.map(agent => [agent.id, agent]));
  const allRows = ownerJobs(db, owner, agents);
  let rows = allRows;
  if (options.agent) rows = rows.filter(row => safeJson(row.payload).agentId === options.agent || (row.owner === owner && row.kind === "system-task"));
  if (options.kind) rows = rows.filter(row => row.kind === options.kind);
  const candidateRows = db.prepare<[number], TaskRow>(`SELECT j.rowid,j.id,j.kind,j.key,j.payload,j.state,j.priority,j.run_after,j.attempts,j.max_attempts,j.last_error,j.result,j.created_at,j.updated_at,j.fair_key,j.owner,
    o.manual_rank,o.priority AS override_priority,o.held_at,o.updated_at AS override_at FROM watch_job j
    LEFT JOIN watch_job_override o ON o.job_id=j.id AND o.owner=j.owner WHERE j.state='pending' AND j.run_after<=?`).all(options.now).filter(row => row.held_at === null);
  const candidates: Candidate[] = candidateRows.map(row => ({ id: row.id, kind: row.kind, rowid: row.rowid, fairKey: ledgerKey(row.fair_key ?? "legacy", row.kind), owner: row.owner ?? (typeof safeJson(row.payload).agentId === "string" ? agentById.get(String(safeJson(row.payload).agentId))?.owner ?? null : null), priority: row.priority, createdAt: row.created_at, override: row.manual_rank !== null || row.override_priority !== null ? { rank: row.manual_rank, priority: row.override_priority } : null }));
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
  // Attempt history (kept for the retention period): retries resolved by a later success, and
  // whether a pending job is waiting for a retry or only deferred.
  const runFacts = new Map<string, RunFacts>();
  for (const run of db.prepare<[string], { job_id: string; status: string }>("SELECT job_id,status FROM xiagent_run WHERE owner=? AND job_id IS NOT NULL ORDER BY started_at, attempt").all(owner)) {
    const facts = runFacts.get(run.job_id) ?? { retried: 0, latest: null };
    if (run.status === "retrying") facts.retried++;
    facts.latest = run.status;
    runFacts.set(run.job_id, facts);
  }
  const lastSuccess = new Map<string, number>();
  for (const row of allRows) {
    const subject = row.state === "done" && finishedOutcome(row) !== "warning" ? subjectOf(row.kind, safeJson(row.payload)) : null;
    if (subject) lastSuccess.set(subject, Math.max(lastSuccess.get(subject) ?? 0, row.updated_at));
  }
  const rowViews = rows.map(row => {
    const payload = safeJson(row.payload);
    const status = taskStatus(row, options.now);
    const due = dueOrder.get(row.id);
    const delayed = deferredById.get(row.id);
    const computedPriority = row.priority + (row.kind === "draft-candidate" ? 9 : 0);
    const score = due?.score ?? computedPriority;
    const rank = row.override_priority;
    // System agents are shared instance identities, but their jobs are visible only to the
    // requesting owner. Verify both fixed registry fields before exposing the identity.
    const systemAgent = row.owner === owner && row.kind === "system-task" && typeof payload.kind === "string" ? systemAgentDefinition(payload.kind) : null;
    const subject = subjectOf(row.kind, payload);
    const superseded = !!subject && (lastSuccess.get(subject) ?? 0) > row.updated_at;
    const view: TaskView = {
      id: row.id, kind: row.kind, title: title(db, owner, row.kind, payload), agentId: typeof payload.agentId === "string" && (agentById.has(payload.agentId) || systemAgent?.id === payload.agentId) ? payload.agentId : null,
      status: delayed && status === "pending" ? "scheduled" : status, trigger: typeof payload.trigger === "string" ? payload.trigger : "calendar",
      computed: { priority: row.priority, score, band: due?.band ?? Math.floor(score / 5) },
      override: row.manual_rank !== null || rank !== null || row.held_at !== null ? { rank: row.manual_rank, priority: rank === -5 ? "low" : rank === 5 ? "high" : rank === 0 ? "normal" : null, heldAt: row.held_at, updatedAt: row.override_at ?? row.updated_at } : null,
      position: position.get(row.id) ?? null,
      reasons: due ? due.reasons.map(code => ({ code, label: REASONS[code] })) : delayed ? [{ code: "order", label: delayed }] : [],
      runAfter: row.run_after, createdAt: row.created_at, updatedAt: row.updated_at, attempts: row.attempts, maxAttempts: row.max_attempts,
      // Handler errors and results may contain model output or private context. Only a current,
      // definitive failure is indicated; the fixed reason is in `result`.
      lastError: status === "failed" ? "Une erreur a été enregistrée." : null,
      result: taskResult(row, status, runFacts.get(row.id), superseded),
      actions: (status === "pending" || status === "held") && row.run_after <= options.now ? (PILOTABLE.has(row.kind) && (row.kind !== "system-task" || ["manual", "review"].includes(String(payload.trigger))) ? ["move", "top", "priority", ...(status === "held" ? ["release"] : ["hold"]), "cancel", ...(row.manual_rank !== null || row.override_priority !== null ? ["restore"] : [])] : []) : [],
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
