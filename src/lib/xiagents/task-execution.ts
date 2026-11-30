import type Database from "better-sqlite3";
import { IDEA_STEPS, STEP_DONE, STEP_STARTED, ideaSteps, stepMessage } from "../konstruktor/idea-steps";
import type { WatchAgent } from "../accounts/types";
import { TopicError } from "../topics/types";
import { CANCELLED_REASON, migrateWatchJobs } from "../watch/jobs";
import { jobRuns, type RunLog } from "../watch/orchestrator";
import { runSteps, type RunStep, type StepLog, type StepResult } from "../watch/steps";
import { isHeldCode, RUN_STATUS_READING, STEP_STATE_READING } from "./outcomes";

// A run can contain arbitrary handler errors or results. Only expose fixed descriptions and
// well-defined scalar outcomes here; never copy model output, prompts, URLs or exception text.
const outcomes = new Set(["ok", "not-modified", "error", "robots", "skipped", "already-evaluated", "merged", "accepted", "rejected", "held", "drafted", "already-drafted", "published", "nothing-published", "no-candidates", "deferred", "queued", "no-ready", "no-material", "selected", "empty", "done", "complete", "invalid-payload", "ineligible", "obsolete", "model", "deterministic", "not-public", "already"]);
function safeResult(value: unknown): Record<string, string | number | boolean> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  const result: Record<string, string | number | boolean> = {};
  if (typeof input.outcome === "string" && outcomes.has(input.outcome)) result.outcome = input.outcome;
  for (const key of ["new", "seen", "examined", "proposed", "skipped", "published", "waiting", "selected", "durationMs"] as const) {
    if (typeof input[key] === "number" && Number.isFinite(input[key])) result[key] = input[key];
  }
  if (typeof input.llm === "boolean") result.llm = input.llm;
  // A held draft keeps its stable code (outcomes.ts HELD_REASONS), never its free text.
  if (input.outcome === "held" && isHeldCode(input.reason)) result.reason = input.reason;
  return Object.keys(result).length ? result : null;
}
const ideaMessages = new Set(IDEA_STEPS.flatMap(step => [stepMessage(step.key, STEP_STARTED), stepMessage(step.key, STEP_DONE)]));
function safeLog(log: RunLog): RunLog {
  let message = "Événement enregistré pendant la tentative.";
  if (log.message === "Terminée." || ideaMessages.has(log.message)) message = log.message;
  else if (/^Tentative \d+\/\d+/.test(log.message)) message = "Tentative démarrée.";
  else if (log.message.startsWith("Tentative interrompue")) message = "Tentative interrompue après un redémarrage ou une expiration du bail.";
  else if (log.message.startsWith("Bail perdu")) message = "Bail perdu : la tâche a été reprise ailleurs.";
  else if (log.level === "error") message = "La tentative a échoué.";
  else if (log.level === "warn") message = "La tentative a été interrompue ou reportée.";
  return { at: log.at, level: log.level, message };
}

/** Owner-scoped view of persisted attempts, distinct from the durable task itself. */
export function taskExecution(db: Database.Database, owner: string, agents: readonly WatchAgent[], id: string) {
  migrateWatchJobs(db);
  const row = db.prepare<[string], { owner: string | null; payload: string; key: string; kind: string; state: "pending" | "running" | "done" | "failed"; last_error: string | null; created_at: number; updated_at: number; run_after: number; attempts: number; max_attempts: number }>("SELECT owner,payload,key,kind,state,last_error,created_at,updated_at,run_after,attempts,max_attempts FROM watch_job WHERE id=?").get(id);
  let agentId: unknown;
  let task: unknown;
  let systemKind: unknown;
  try { const payload = row && JSON.parse(row.payload) as { agentId?: unknown; task?: unknown; kind?: unknown }; agentId = payload?.agentId; task = payload?.task; systemKind = payload?.kind; } catch { /* malformed legacy payload */ }
  const ownedAgent = typeof agentId === "string" && agents.some(agent => agent.id === agentId && agent.owner === owner);
  if (!row || (row.owner !== owner && !(row.owner === null && ownedAgent))) throw new TopicError("Tâche introuvable.", 404);
  const runs = jobRuns(db, owner, id);
  const latest = runs.at(-1);
  const recorded = runSteps(db, runs.map(run => run.id));
  const stepsOf = (run: typeof runs[number]) => (recorded.get(run.id) ?? []).map(recordedStep);
  const legacyIdea = row.kind === "system-task" && systemKind === "konstruktor" && task === "plan-idea";
  // The pipeline shown is the latest attempt that really recorded its steps.
  const withSteps = [...runs].reverse().find(run => recorded.get(run.id)?.length);
  let steps: ExecutionStep[] | null = withSteps ? stepsOf(withSteps) : null;
  let stepsSource: "recorded" | "legacy-log" | "none" = steps ? "recorded" : "none";
  if (!steps && legacyIdea) {
    // Attempts before structured steps: the log lines of plan-idea (idea-steps.ts), without dates.
    steps = ideaSteps({ state: row.state, createdAt: row.created_at, updatedAt: row.updated_at, runAfter: row.run_after, attempts: row.attempts, maxAttempts: row.max_attempts, message: null, result: null, runs })
      .map(step => {
        if (row.last_error === CANCELLED_REASON && (step.state === "waiting" || (step.state === "error" && latest?.status !== "failed"))) return { ...step, state: "cancelled" as const };
        return step.state === "running" && latest?.status !== "running" ? { ...step, state: "waiting" as const } : step;
      }).map(legacyStep);
    stepsSource = "legacy-log";
  }
  // not-started: nothing ran yet; unavailable: attempts ran but their history is gone (retention) or
  // was never kept; no-steps: attempts without structured steps (before instrumentation, or kinds
  // without steps); partial: some attempts lack steps.
  const history = !runs.length ? (row.attempts === 0 && row.state !== "done" && row.state !== "failed" ? "not-started" : "unavailable")
    : stepsSource === "none" ? "no-steps" : stepsSource === "recorded" && runs.some(run => !recorded.get(run.id)?.length) ? "partial" : "available";
  const hasPipelineTables = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='konstruktor_pipeline_job'").get();
  const pipelineLinks = hasPipelineTables ? db.prepare<[string, string, string], { id: string; number: number }>(`SELECT DISTINCT r.id,r.number FROM konstruktor_pipeline_run r JOIN konstruktor_pipeline_job j ON j.run_id=r.id
    WHERE r.owner=? AND (j.job_key=? OR EXISTS (SELECT 1 FROM json_each(j.previous_keys) WHERE value=?)) ORDER BY r.number DESC`).all(owner, row.key, row.key)
    .map(run => ({ href: `/dashboard/konstruktor/pipelines/${encodeURIComponent(run.id)}`, label: `Pipeline de connaissances #${run.number}` })) : [];
  return { steps, stepsSource, history, pipelineLinks, attempts: runs.map(run => ({
    id: run.id, status: run.status, statusLabel: RUN_STATUS_READING[run.status]?.label ?? run.status, attempt: run.attempt, maxAttempts: run.maxAttempts,
    startedAt: run.startedAt, finishedAt: run.finishedAt, trigger: run.trigger,
    logs: run.logs.map(safeLog), result: safeResult(run.result), steps: stepsOf(run),
    detailHref: run.agentId && agents.some(agent => agent.id === run.agentId && agent.owner === owner)
      ? `/dashboard/xiagents/${encodeURIComponent(run.agentId)}/runs/${encodeURIComponent(run.id)}` : null,
  })) };
}

/** One step as shown in the execution pipeline: recorded, or legacy (plan-idea log lines, no dates). */
export type ExecutionStep = {
  key: string; label: string; state: string; resultState: string; stateLabel: string;
  dependsOn: string[]; attempt: number | null; startedAt: number | null; finishedAt: number | null; durationMs: number | null;
  model: string | null; result: StepResult | null; reason: string | null; logs: StepLog[];
};
function recordedStep(step: RunStep): ExecutionStep {
  const reading = STEP_STATE_READING[step.state];
  return { key: step.key, label: step.label, state: step.state, resultState: reading.result, stateLabel: reading.label, dependsOn: step.dependsOn, attempt: step.attempt,
    startedAt: step.startedAt, finishedAt: step.finishedAt, durationMs: step.durationMs, model: step.model, result: step.result, reason: step.reason, logs: step.logs };
}
// Legacy steps keep their own states (idea-steps.ts); only their badge uses the task vocabulary.
const LEGACY = { waiting: { result: "pending", label: "En attente" }, running: { result: "running", label: "En cours" }, done: { result: "success", label: "Réussie" }, error: { result: "failed", label: "Échouée" }, cancelled: { result: "cancelled", label: "Annulée" } } as const;
function legacyStep(step: { key: string; label: string; state: keyof typeof LEGACY }): ExecutionStep {
  const reading = LEGACY[step.state];
  return { key: step.key, label: step.label, state: step.state, resultState: reading.result, stateLabel: reading.label, dependsOn: [], attempt: null, startedAt: null, finishedAt: null, durationMs: null, model: null, result: null, reason: null, logs: [] };
}
