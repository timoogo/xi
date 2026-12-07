import type Database from "better-sqlite3";
import { z } from "zod";
import type { WatchAgent } from "../accounts/types";
import { TopicError } from "../topics/types";
import { intervals } from "../xiagents/calendar";
import { agentSchedule, nextWatchOpening, watchOpen, watchWindowEnd, DEFAULT_RETENTION_DAYS } from "../xiagents/schedule";
import { FeedError } from "./feeds";
import { InferenceConfigError, InferenceUnavailableError } from "./inference";
import type { Job } from "./jobs";
import { FetchError } from "./net";
import { closeOpenSteps, migrateRunSteps, purgeOrphanSteps, resetSteps } from "./steps";
import { INFERENCE_KINDS } from "./scheduling";

/**
 * Orchestration of the ΞAgents on top of the durable queue (jobs.ts):
 * - admission: calendars, pauses and grants are checked when a task starts, even after waiting;
 * - grants: bounded permissions to watch outside the calendar (catch-up after an outage or a
 *   pause, manual run). They never open a publication calendar;
 * - execution history (`xiagent_run`): one row per attempt, with real results and logs only;
 * - error classification for retries.
 */
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** A gap between two worker passes longer than this is an involuntary outage (timer: 10 min). */
export const OUTAGE_MS = 30 * MINUTE;

export type Trigger = "calendar" | "manual" | "catch-up" | "major-event";
export const TRIGGER_LABELS: Record<Trigger, string> = { calendar: "Calendrier", manual: "Manuel", "catch-up": "Rattrapage", "major-event": "Événement majeur" };
/** Monitoring tasks follow the watch calendar; publication tasks check the publish calendar themselves. */
export const WATCH_KINDS = ["discover-sources", "evaluate-story", "draft-candidate", "enrich-item"] as const;
/** The central diffuser of the editorial queue (publisher.ts `diffuse`): one job at a time across processes. */
export const DIFFUSION_KIND = "editorial-diffusion";
export const PUBLISH_KINDS = ["publication-window", "weekly-review", "publish-alert", DIFFUSION_KIND] as const;
/**
 * Tasks of the system ΞAgents (system-agents/tasks.ts): one kind, dispatched by the payload. Never
 * bound to an editorial calendar; at most SYSTEM_CONCURRENCY run at once across processes, so they
 * can never take every inference slot from editorial work (aging does the rest, see jobs.ts).
 */
export const SYSTEM_TASK_KIND = "system-task";
export const SYSTEM_CONCURRENCY = 1;
/** Jobs that call the local model: they share XI_INFERENCE_CONCURRENCY across processes, and have their own fairness turns. */
export { INFERENCE_KINDS } from "./scheduling";
/** Concurrency limits of every drain: the local model, and the system agents' share of it. */
export const drainLimits = (inferenceConcurrency: number) => [{ kinds: INFERENCE_KINDS, max: inferenceConcurrency }, { kinds: [SYSTEM_TASK_KIND], max: SYSTEM_CONCURRENCY }, { kinds: [DIFFUSION_KIND], max: 1 }, { kinds: ["enrich-item"], max: 1 }];
/** XI_INFERENCE_CONCURRENCY (1–16, default 1): inference jobs at once, across the worker and the web server. */
export const inferenceConcurrency = (env: Record<string, string | undefined> = process.env) => {
  const value = Number(env.XI_INFERENCE_CONCURRENCY);
  return Number.isInteger(value) && value >= 1 && value <= 16 ? value : 1;
};

const jobAgentId = (job: Pick<Job, "payload">) => (job.payload as { agentId?: unknown } | null)?.agentId;
export const jobAgent = (job: Pick<Job, "payload">) => typeof jobAgentId(job) === "string" ? jobAgentId(job) as string : null;
export const jobTrigger = (job: Pick<Job, "payload">): Trigger => {
  const value = (job.payload as { trigger?: unknown } | null)?.trigger;
  return value === "manual" || value === "catch-up" || value === "major-event" ? value : "calendar";
};

export function migrateOrchestrator(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS xiagent_run (
      id TEXT PRIMARY KEY,
      job_id TEXT,
      agent_id TEXT,
      owner TEXT NOT NULL,
      kind TEXT NOT NULL,
      trigger TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('running', 'done', 'waiting', 'retrying', 'failed', 'interrupted', 'lost')),
      attempt INTEGER NOT NULL DEFAULT 1,
      max_attempts INTEGER NOT NULL DEFAULT 1,
      started_at INTEGER NOT NULL,
      finished_at INTEGER,
      result TEXT,
      error TEXT,
      logs TEXT NOT NULL DEFAULT '[]'
    );
    CREATE INDEX IF NOT EXISTS xiagent_run_agent ON xiagent_run (owner, agent_id, started_at);
    CREATE INDEX IF NOT EXISTS xiagent_run_owner ON xiagent_run (owner, started_at);
    CREATE TABLE IF NOT EXISTS xiagent_grant (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      owner TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('catch-up', 'manual')),
      from_at INTEGER NOT NULL,
      until_at INTEGER NOT NULL,
      reason TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS xiagent_grant_agent ON xiagent_grant (agent_id, until_at);
  `);
  migrateRunSteps(db);
}

// ---------------------------------------------------------------- errors

export type ErrorClass = "permanent" | "transient" | "unavailable";
/** Invalid data or refused configuration never improves by retrying; network and model hiccups may. */
export function classifyError(error: unknown): ErrorClass {
  if (error instanceof InferenceUnavailableError) return "unavailable";
  if (error instanceof z.ZodError || error instanceof InferenceConfigError || error instanceof FeedError) return "permanent";
  if (error instanceof TopicError) return error.status >= 400 && error.status < 500 && error.status !== 409 ? "permanent" : "transient";
  if (error instanceof FetchError) return ["blocked-url", "blocked-address", "too-large"].includes(error.code) ? "permanent" : "transient";
  return "transient";
}

// ---------------------------------------------------------------- grants

export type Grant = { id: string; agentId: string; kind: "catch-up" | "manual"; from: number; until: number; reason: string };
/** Idempotent by id. */
export function grant(db: Database.Database, input: Grant & { owner: string }, now: number) {
  migrateOrchestrator(db);
  return db.prepare("INSERT INTO xiagent_grant VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING")
    .run(input.id, input.agentId, input.owner, input.kind, input.from, input.until, input.reason, now).changes === 1;
}
export function activeGrants(db: Database.Database, now: number) {
  migrateOrchestrator(db);
  const rows = db.prepare<[number], { id: string; agent_id: string; kind: Grant["kind"]; from_at: number; until_at: number; reason: string }>("SELECT * FROM xiagent_grant WHERE until_at > ? ORDER BY until_at DESC").all(now);
  const grants = new Map<string, Grant>();
  for (const row of rows) if (!grants.has(row.agent_id)) grants.set(row.agent_id, { id: row.id, agentId: row.agent_id, kind: row.kind, from: row.from_at, until: row.until_at, reason: row.reason });
  return grants;
}

/**
 * Missed watch time of an agent in [from, to), bounded by its catch-up limit. Null when nothing
 * was missed (calendar closed during the gap, or catch-up disabled).
 */
export function missedWatch(agent: WatchAgent, from: number, to: number) {
  const schedule = agentSchedule(agent);
  if (!schedule.catchUpHours) return null;
  // Nothing is missed before the agent existed.
  const created = agent.createdAt ? Date.parse(agent.createdAt) : -Infinity;
  const start = Math.max(from, to - schedule.catchUpHours * HOUR, created);
  const spans = intervals(schedule.watch, schedule.timeZone, start, to);
  const missed = spans.reduce((total, span) => total + span.end - span.start, 0);
  return missed > 0 ? { from: spans[0].start, to: spans.at(-1)!.end, missedMs: missed, limited: to - schedule.catchUpHours * HOUR > from } : null;
}

/** Catch-up grant: watch for long enough to collect and evaluate what was missed (1 to 6 hours). */
export function catchUp(db: Database.Database, agent: WatchAgent, from: number, now: number, cause: string) {
  const missed = missedWatch(agent, from, now);
  if (!missed) return null;
  const until = now + Math.min(6 * HOUR, Math.max(HOUR, missed.missedMs));
  const reason = `${cause} Veille manquée : ${Math.round(missed.missedMs / MINUTE)} min entre ${new Date(missed.from).toISOString()} et ${new Date(missed.to).toISOString()}${missed.limited ? ` (limitée à ${agentSchedule(agent).catchUpHours} h)` : ""}.`;
  const id = `catch-up:${agent.id}:${missed.from}`;
  if (!grant(db, { id, agentId: agent.id, owner: agent.owner, kind: "catch-up", from: missed.from, until, reason }, now)) return null;
  const run = startRun(db, { id, agentId: agent.id, owner: agent.owner, kind: "catch-up", trigger: "catch-up" }, now);
  finishRun(db, run, "done", now, { result: { from: missed.from, to: missed.to, missedMinutes: Math.round(missed.missedMs / MINUTE), grantedUntil: until }, log: reason });
  return { from: missed.from, until, reason };
}

// ---------------------------------------------------------------- admission

export type Admission =
  | { allowed: true; deadline: number | null; trigger: Trigger }
  | { allowed: false; until: number; reason: string; code: "paused" | "closed" | "major-disabled" };

/**
 * Whether a job may start now. Watch tasks need the watch calendar, a grant, or (for major-event
 * detection) the major-event exception; an explicit pause blocks everything, exceptions included.
 * `deadline`: when the task must be interrupted (window end + the agent's grace), null for none.
 */
export function admit(job: Pick<Job, "kind" | "payload">, agent: WatchAgent | undefined, grants: Map<string, Grant>, now: number): Admission {
  if (!agent) return { allowed: true, deadline: null, trigger: jobTrigger(job) };
  if (agent.watch.policy.paused) {
    const resumeAt = agent.pause?.resumeAt ? Date.parse(agent.pause.resumeAt) : null;
    return { allowed: false, code: "paused", reason: "ΞAgent en pause : tâche suspendue jusqu’à la reprise.", until: resumeAt && resumeAt > now ? resumeAt : now + 15 * MINUTE };
  }
  const trigger = jobTrigger(job);
  if (!(WATCH_KINDS as readonly string[]).includes(job.kind)) return { allowed: true, deadline: null, trigger };
  const schedule = agentSchedule(agent);
  const granted = grants.get(agent.id);
  if (granted) return { allowed: true, deadline: granted.until + schedule.graceMinutes * MINUTE, trigger: trigger === "calendar" ? granted.kind : trigger };
  // An explicit manual command is a one-off permission of its own (never a publication).
  if (trigger === "manual") return { allowed: true, deadline: null, trigger };
  if (trigger === "major-event") {
    return schedule.majorEvents.enabled ? { allowed: true, deadline: null, trigger }
      : { allowed: false, code: "major-disabled", reason: "Exception pour événement majeur désactivée : attente de la plage de veille.", until: nextWatchOpening(agent, now) ?? now + DAY };
  }
  // Drafting an accepted candidate prepares the next publication window: not bound to the watch
  // calendar. Pause (above), freshness (drafting), the inference limit and publication rules still apply.
  if (job.kind === "draft-candidate") return { allowed: true, deadline: null, trigger };
  const end = watchWindowEnd(agent, now);
  if (end !== null && watchOpen(agent, now)) return { allowed: true, deadline: end + schedule.graceMinutes * MINUTE, trigger };
  return { allowed: false, code: "closed", reason: "Hors de la plage de veille : tâche en attente de la prochaine ouverture.", until: nextWatchOpening(agent, now) ?? now + DAY };
}

// ---------------------------------------------------------------- execution history

export type RunStatus = "running" | "done" | "waiting" | "retrying" | "failed" | "interrupted" | "lost";
export type RunLog = { at: number; level: "info" | "warn" | "error"; message: string };
export type RunRecord = {
  id: string; jobId: string | null; agentId: string | null; owner: string; kind: string; trigger: Trigger; status: RunStatus;
  attempt: number; maxAttempts: number; startedAt: number; finishedAt: number | null; result: unknown; error: string | null; logs: RunLog[];
};
type RunRow = { id: string; job_id: string | null; agent_id: string | null; owner: string; kind: string; trigger: Trigger; status: RunStatus; attempt: number; max_attempts: number; started_at: number; finished_at: number | null; result: string | null; error: string | null; logs: string };
const toRun = (row: RunRow): RunRecord => ({
  id: row.id, jobId: row.job_id, agentId: row.agent_id, owner: row.owner, kind: row.kind, trigger: row.trigger, status: row.status,
  attempt: row.attempt, maxAttempts: row.max_attempts, startedAt: row.started_at, finishedAt: row.finished_at,
  result: row.result === null ? null : JSON.parse(row.result), error: row.error, logs: JSON.parse(row.logs),
});

export function startRun(db: Database.Database, input: { id: string; jobId?: string; agentId: string | null; owner: string; kind: string; trigger: Trigger; attempt?: number; maxAttempts?: number; log?: string }, now: number) {
  migrateOrchestrator(db);
  const logs: RunLog[] = [{ at: now, level: "info", message: input.log ?? "Démarrage." }];
  // An earlier attempt still marked running was cut short (crash, restart, expired lease): say so explicitly.
  if (input.jobId) db.prepare("UPDATE xiagent_run SET status = 'interrupted', finished_at = ?, logs = json_insert(logs, '$[#]', json(?)) WHERE job_id = ? AND status = 'running' AND id != ?")
    .run(now, JSON.stringify({ at: now, level: "warn", message: "Tentative interrompue (redémarrage ou bail expiré) : reprise par une nouvelle tentative." }), input.jobId, input.id);
  // The same attempt resumed after a stop that consumed no attempt (end of pass or of slot, wait): its row goes
  // on and keeps its logs, so the stop stays in the history; its steps describe the resumed run, as before.
  const resumed = db.prepare<[string], { status: string }>("SELECT status FROM xiagent_run WHERE id = ?").get(input.id);
  if (resumed && resumed.status !== "running") {
    db.prepare("UPDATE xiagent_run SET status = 'running', trigger = ?, started_at = ?, finished_at = NULL, error = NULL, result = NULL, logs = json_insert(logs, '$[#]', json(?)) WHERE id = ?")
      .run(input.trigger, now, JSON.stringify({ at: now, level: "info", message: `Reprise. ${input.log ?? ""}`.trim() }), input.id);
    resetSteps(db, input.id);
    return input.id;
  }
  db.prepare("INSERT OR REPLACE INTO xiagent_run (id, job_id, agent_id, owner, kind, trigger, status, attempt, max_attempts, started_at, logs) VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?)")
    .run(input.id, input.jobId ?? null, input.agentId, input.owner, input.kind, input.trigger, input.attempt ?? 1, input.maxAttempts ?? 1, now, JSON.stringify(logs));
  resetSteps(db, input.id);
  return input.id;
}
export function logRun(db: Database.Database, id: string, entry: RunLog) {
  db.prepare("UPDATE xiagent_run SET logs = json_insert(logs, '$[#]', json(?)) WHERE id = ?").run(JSON.stringify({ ...entry, message: entry.message.slice(0, 1_000) }), id);
}
/**
 * Expected duration of a new attempt of each kind: the 90th percentile of its last 30 finished
 * attempts that did real work (at least 1 s). Only kinds with 5 such attempts get one: without
 * history nothing is assumed. Used to start, near the end of a pass, only what can still finish.
 */
export function attemptEstimates(db: Database.Database, kinds: readonly string[]) {
  migrateOrchestrator(db);
  const estimates = new Map<string, number>();
  const recent = db.prepare<[string], { ms: number }>(`SELECT finished_at - started_at AS ms FROM xiagent_run
    WHERE kind = ? AND status IN ('done', 'waiting') AND finished_at - started_at >= 1000 ORDER BY finished_at DESC LIMIT 30`);
  for (const kind of kinds) {
    const durations = recent.all(kind).map(row => row.ms).sort((a, b) => a - b);
    if (durations.length >= 5) estimates.set(kind, durations[Math.ceil(0.9 * durations.length) - 1]);
  }
  return estimates;
}

/**
 * Kinds whose work has a checkpoint: a validated step after which the task may stop, keep what it validated and
 * finish in a later pass with a whole pass ahead. An evaluation stops after its relevance stage when the rest
 * (same-event check, novelty, extraction, verification) is not expected to end within the pass: the ends of
 * passes are then spent assessing the relevance of more stories instead of being left idle.
 */
export const CHECKPOINTS: Readonly<Record<string, string>> = { "evaluate-story": "relevance" };

/**
 * For kinds with a checkpoint, from their last 30 attempts that did each part (at least 5, at least 1 s each, the
 * 90th percentile as in attemptEstimates): `entry`, the time from the start of an attempt to its checkpoint step
 * done by the model; `rest`, the time from that step (or from the start of an attempt that reused it) to the end
 * of an attempt that went on with the model. `entry` decides whether such a task may still start near the end of
 * a pass, `rest` whether it goes on past its checkpoint.
 */
export function checkpointEstimates(db: Database.Database, kinds: readonly string[]) {
  migrateOrchestrator(db);
  migrateRunSteps(db);
  const entry = new Map<string, number>();
  const rest = new Map<string, number>();
  const p90 = (values: number[]) => { const sorted = values.filter(ms => ms >= 1000).sort((a, b) => a - b); return sorted.length >= 5 ? sorted[Math.ceil(0.9 * sorted.length) - 1] : undefined; };
  for (const kind of kinds) {
    const step = CHECKPOINTS[kind];
    if (!step) continue;
    const reached = db.prepare<[string, string], { ms: number }>(`SELECT s.finished_at - r.started_at AS ms FROM xiagent_run r JOIN xiagent_run_step s ON s.run_id = r.id
      WHERE r.kind = ? AND s.key = ? AND s.state = 'done' AND s.model IS NOT NULL AND s.finished_at IS NOT NULL ORDER BY s.finished_at DESC LIMIT 30`).all(kind, step).map(row => row.ms);
    const after = db.prepare<[string, string, string], { ms: number }>(`SELECT r.finished_at - coalesce(c.finished_at, r.started_at) AS ms FROM xiagent_run r
      LEFT JOIN xiagent_run_step c ON c.run_id = r.id AND c.key = ? AND c.state = 'done' AND c.model IS NOT NULL
      WHERE r.kind = ? AND r.status = 'done' AND r.finished_at IS NOT NULL
      AND EXISTS (SELECT 1 FROM xiagent_run_step s WHERE s.run_id = r.id AND s.key != ? AND s.model IS NOT NULL AND s.seq > coalesce(c.seq, -1))
      ORDER BY r.finished_at DESC LIMIT 30`).all(step, kind, step).map(row => row.ms);
    const a = p90(reached), b = p90(after);
    if (a !== undefined) entry.set(kind, a);
    if (b !== undefined) rest.set(kind, b);
  }
  return { entry, rest };
}

export function finishRun(db: Database.Database, id: string, status: Exclude<RunStatus, "running">, now: number, extra: { result?: unknown; error?: string; log?: string; level?: RunLog["level"] } = {}) {
  if (extra.log) logRun(db, id, { at: now, level: extra.level ?? (status === "failed" ? "error" : status === "done" ? "info" : "warn"), message: extra.log });
  db.prepare("UPDATE xiagent_run SET status = ?, finished_at = ?, result = coalesce(?, result), error = ? WHERE id = ?")
    .run(status, now, extra.result === undefined ? null : JSON.stringify(extra.result), extra.error?.slice(0, 500) ?? null, id);
  closeOpenSteps(db, id, status, now);
}

/** Why an attempt still marked running is not running any more (logged on the attempt). */
const ORPHAN_REASONS = {
  absent: "Tâche introuvable (purgée ou supprimée) : tentative close comme interrompue.",
  finished: "La tâche est terminée sans que cette tentative ait été close : tentative close comme interrompue.",
  superseded: "Une tentative plus récente de la même tâche a démarré : tentative close comme interrompue.",
  requeued: "La tâche est de nouveau en attente : tentative close comme interrompue.",
  expired: "Bail expiré sans clôture de la tentative (processus arrêté ou bloqué) : tentative close comme interrompue.",
} as const;

/**
 * Closes the attempts still marked `running` whose job no longer runs them: job absent, finished
 * (done, failed, cancelled), re-queued, taken over by a later attempt, or still running on an
 * expired lease. Such rows only come from paths that could not close them (crash, write contention,
 * expiry at the last attempt, purge); they would show as running forever and are never purged.
 * Nothing is deleted: the row becomes `interrupted` with the reason in its logs, its open steps are
 * closed, and its existing result and error are kept. The attempt actually running (job running,
 * same attempt, valid lease) is never touched, whichever process runs it. Idempotent.
 */
export function reconcileRuns(db: Database.Database, now: number) {
  migrateOrchestrator(db);
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='watch_job'").get()) return 0;
  const select = db.prepare<[number], { id: string; reason: keyof typeof ORPHAN_REASONS }>(`
    SELECT r.id, CASE
      WHEN j.id IS NULL THEN 'absent'
      WHEN j.state NOT IN ('pending', 'running') THEN 'finished'
      WHEN j.attempts > r.attempt THEN 'superseded'
      WHEN j.state = 'pending' THEN 'requeued'
      ELSE 'expired' END AS reason
    FROM xiagent_run r LEFT JOIN watch_job j ON j.id = r.job_id
    WHERE r.status = 'running' AND r.job_id IS NOT NULL
      AND (j.id IS NULL OR j.state != 'running' OR j.attempts > r.attempt OR coalesce(j.lease_until, 0) <= ?)`);
  // Read and written in one immediate transaction: a lease renewed meanwhile is seen as such.
  const close = db.transaction(() => {
    const orphans = select.all(now);
    let closed = 0;
    for (const orphan of orphans) {
      // Guarded on the status: an attempt that finished meanwhile keeps its own outcome.
      const changed = db.prepare("UPDATE xiagent_run SET status = 'interrupted', finished_at = ?, logs = json_insert(logs, '$[#]', json(?)) WHERE id = ? AND status = 'running'")
        .run(now, JSON.stringify({ at: now, level: "warn", message: ORPHAN_REASONS[orphan.reason] }), orphan.id).changes;
      if (changed) { closeOpenSteps(db, orphan.id, "interrupted", now); closed++; }
    }
    return closed;
  });
  return close.immediate();
}

/** The owner's runs, optionally of one agent (owner-level collection runs included). Owner-scoped: never another user's. */
export function listRuns(db: Database.Database, owner: string, { agentId, limit = 50, before }: { agentId?: string; limit?: number; before?: number } = {}) {
  migrateOrchestrator(db);
  const rows = db.prepare<unknown[], RunRow>(`SELECT * FROM xiagent_run WHERE owner = ? ${agentId ? "AND (agent_id = ? OR agent_id IS NULL)" : ""} AND started_at < ? ORDER BY started_at DESC LIMIT ?`)
    .all(...[owner, ...(agentId ? [agentId] : []), before ?? Number.MAX_SAFE_INTEGER, Math.min(limit, 200)]);
  return rows.map(toRun);
}
/** The attempts of one job, for the owner only (oldest first). */
export function jobRuns(db: Database.Database, owner: string, jobId: string) {
  migrateOrchestrator(db);
  return db.prepare<[string, string], RunRow>("SELECT * FROM xiagent_run WHERE job_id = ? AND owner = ? ORDER BY started_at, attempt").all(jobId, owner).map(toRun);
}
export function getRun(db: Database.Database, owner: string, id: string) {
  migrateOrchestrator(db);
  const row = db.prepare<[string, string], RunRow>("SELECT * FROM xiagent_run WHERE id = ? AND owner = ?").get(id, owner);
  return row ? toRun(row) : null;
}

/**
 * Detailed execution logs are retained for at most 30 days after an attempt
 * finishes. Existing shorter agent/installation settings remain effective.
 * An active job and its attempts are kept until it resolves.
 */
export function purgeRuns(db: Database.Database, agents: readonly WatchAgent[], now: number, globalDays = DEFAULT_RETENTION_DAYS) {
  migrateOrchestrator(db);
  let purged = 0;
  const maxDays = Math.min(DEFAULT_RETENTION_DAYS, globalDays);
  const hasJobs = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='watch_job'").get();
  const inactive = hasJobs ? " AND NOT EXISTS (SELECT 1 FROM watch_job j WHERE j.id = xiagent_run.job_id AND j.state IN ('pending','running'))" : "";
  const custom = agents.filter(agent => agentSchedule(agent).retentionDays !== null);
  for (const agent of custom) purged += db.prepare(`DELETE FROM xiagent_run WHERE agent_id = ? AND status != 'running' AND coalesce(finished_at,started_at) < ?${inactive}`).run(agent.id, now - Math.min(DEFAULT_RETENTION_DAYS, agentSchedule(agent).retentionDays!) * DAY).changes;
  const placeholders = custom.map(() => "?").join(", ");
  purged += db.prepare(`DELETE FROM xiagent_run WHERE status != 'running' AND coalesce(finished_at,started_at) < ? ${custom.length ? `AND (agent_id IS NULL OR agent_id NOT IN (${placeholders}))` : ""}${inactive}`).run(now - maxDays * DAY, ...custom.map(agent => agent.id)).changes;
  purged += db.prepare("DELETE FROM xiagent_grant WHERE until_at < ?").run(now - maxDays * DAY).changes;
  purgeOrphanSteps(db);
  return purged;
}
export const globalRetentionDays = (env: Record<string, string | undefined> = process.env) => {
  const days = Number(env.XI_RUN_RETENTION_DAYS);
  return Number.isInteger(days) && days >= 1 && days <= 365 ? Math.min(days, DEFAULT_RETENTION_DAYS) : DEFAULT_RETENTION_DAYS;
};
