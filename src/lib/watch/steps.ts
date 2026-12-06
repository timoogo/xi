import { AsyncLocalStorage } from "node:async_hooks";
import type Database from "better-sqlite3";

/**
 * Steps of one attempt (`xiagent_run` row), written as they happen: a step is shown only once its
 * code really started, done only once it really ended. Nothing is estimated or reconstructed.
 *
 * Handlers wrap their real stages in `step(key, label, work)`. The worker binds the recorder to
 * the attempt (`withSteps`); outside an attempt with history (tests, manual calls) every call is a
 * transparent no-op. Inference calls made inside a step attach their model automatically
 * (events.ts `observeBinding`).
 *
 * Privacy: `result` holds counts, flags, ids and short codes only; `reason` and log messages are
 * fixed sentences written in Ξ's code. Never pass prompts, model output, URLs or exception text:
 * the recorder truncates and type-checks, it cannot tell private text from public text.
 * Retention follows the attempt: steps are deleted with their `xiagent_run` row (purgeRuns).
 */
export const STEP_STATES = ["running", "done", "refused", "warning", "waiting", "failed", "interrupted", "skipped"] as const;
export type StepState = typeof STEP_STATES[number];
export type StepValue = string | number | boolean | null;
export type StepResult = Record<string, StepValue>;
export type StepLog = { at: number; level: "info" | "warn" | "error"; message: string };
export type RunStep = {
  runId: string; key: string; label: string; state: StepState; dependsOn: string[]; attempt: number;
  startedAt: number; finishedAt: number | null; durationMs: number | null; model: string | null;
  result: StepResult | null; reason: string | null; logs: StepLog[];
};
/** What a step's work may say about itself before it returns (refusal, partial result…). */
export type StepOutcome = { state?: Exclude<StepState, "running" | "failed" | "interrupted">; reason?: string | null; result?: StepResult | null };

export function migrateRunSteps(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS xiagent_run_step (
      run_id TEXT NOT NULL,
      key TEXT NOT NULL,
      seq INTEGER NOT NULL,
      label TEXT NOT NULL,
      state TEXT NOT NULL,
      depends_on TEXT NOT NULL DEFAULT '[]',
      attempt INTEGER NOT NULL,
      started_at INTEGER NOT NULL,
      finished_at INTEGER,
      model TEXT,
      result TEXT,
      reason TEXT,
      logs TEXT NOT NULL DEFAULT '[]',
      PRIMARY KEY (run_id, key)
    );
  `);
}

type Recorder = { db: Database.Database; runId: string; attempt: number; now: () => number; seq: { value: number } };
type Context = { recorder: Recorder; key: string | null };
const contexts = new AsyncLocalStorage<Context>();

const MAX_TEXT = 300;
/** Later facts of a step add to earlier ones (a held code keeps the counts already recorded). */
const MERGE_RESULT = "CASE WHEN @result IS NULL THEN result WHEN result IS NULL THEN @result ELSE json_patch(result, @result) END";
const MAX_LOGS = 50;
const text = (value: string, max = MAX_TEXT) => value.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "[url]").slice(0, max);
function safeResult(value: StepResult | null | undefined): string | null {
  if (!value) return null;
  const out: StepResult = {};
  for (const [key, item] of Object.entries(value).slice(0, 30)) {
    if (!/^[a-zA-Z][a-zA-Z0-9]{0,40}$/.test(key)) continue;
    if (typeof item === "number") { if (Number.isFinite(item)) out[key] = item; }
    else if (typeof item === "boolean" || item === null) out[key] = item;
    else if (typeof item === "string") out[key] = text(item, 120);
  }
  return Object.keys(out).length ? JSON.stringify(out) : null;
}

/** Binds steps to an attempt for `work` (worker.ts). Steps of an earlier use of the same id are cleared by startRun. */
export function withSteps<T>(db: Database.Database, runId: string, attempt: number, now: () => number, work: () => T): T {
  migrateRunSteps(db);
  const seq = db.prepare<[string], { n: number | null }>("SELECT max(seq) AS n FROM xiagent_run_step WHERE run_id = ?").get(runId)?.n ?? 0;
  return contexts.run({ recorder: { db, runId, attempt, now, seq: { value: seq } }, key: null }, work);
}

/** Writes never change a job's outcome: instrumentation is best effort. */
function write(recorder: Recorder, sql: string, ...params: unknown[]) {
  try { return recorder.db.prepare(sql).run(...params).changes; } catch { return 0; }
}

/** Fixed description of an error (its class and code only, never its message). */
export function stepFailure(error: unknown): string {
  const value = error as { name?: unknown; code?: unknown } | null;
  const name = typeof value?.name === "string" ? value.name : "";
  const code = typeof value?.code === "string" && /^[a-z0-9-]{1,40}$/i.test(value.code) ? value.code : "";
  if (name === "InferenceUnavailableError") return "Modèle local indisponible : étape reportée sans consommer de tentative.";
  if (name === "InferenceOutputError") return "Réponse du modèle refusée (format ou schéma invalide).";
  if (name === "InferenceConfigError") return "Configuration du modèle invalide ou adresse refusée : étape reportée.";
  if (name === "FetchError") return `Erreur réseau pendant cette étape${code ? ` (${code})` : ""}.`;
  if (name === "FeedError") return "Flux illisible.";
  if (name === "ZodError") return "Données invalides.";
  if (name === "Interrupted") return "Étape interrompue (fin de plage ou pause).";
  return "Erreur pendant cette étape.";
}

/**
 * Runs `work` as step `key`. Its state is `done` unless `work` (through `stepOutcome`) or
 * `options.outcome` says otherwise; an exception marks it `failed` and is rethrown unchanged.
 */
export async function step<T>(key: string, label: string, work: () => T | Promise<T>, options: { dependsOn?: readonly string[]; outcome?: (value: Awaited<T>) => StepOutcome | null | undefined } = {}): Promise<Awaited<T>> {
  const context = contexts.getStore();
  if (!context) return await work();
  const { recorder } = context;
  const started = recorder.now();
  // An attempt that is no longer running (interrupted, lease lost) does not get new steps.
  const inserted = write(recorder, `INSERT INTO xiagent_run_step (run_id, key, seq, label, state, depends_on, attempt, started_at)
    SELECT ?, ?, ?, ?, 'running', ?, ?, ? WHERE EXISTS (SELECT 1 FROM xiagent_run WHERE id = ? AND status = 'running')
    ON CONFLICT(run_id, key) DO UPDATE SET state = 'running', started_at = excluded.started_at, finished_at = NULL, result = NULL, reason = NULL`,
  recorder.runId, key, ++recorder.seq.value, text(label, 160), JSON.stringify([...(options.dependsOn ?? [])].slice(0, 20)), recorder.attempt, started, recorder.runId);
  if (!inserted) return await work();
  const inner: Context = { recorder, key };
  try {
    const value = await contexts.run(inner, work);
    const outcome = options.outcome?.(value) ?? null;
    finish(recorder, key, outcome?.state ?? null, outcome?.reason, outcome?.result);
    return value;
  } catch (error) {
    // An unavailable model or an interruption postpones the task without failing it (worker.ts).
    const name = (error as { name?: unknown } | null)?.name;
    finish(recorder, key, name === "InferenceUnavailableError" || name === "InferenceConfigError" ? "waiting" : name === "Interrupted" || name === "TaskAbortedError" ? "interrupted" : "failed", stepFailure(error), undefined);
    throw error;
  }
}

function finish(recorder: Recorder, key: string, state: StepState | null, reason: string | null | undefined, result: StepResult | null | undefined) {
  // A state already set by stepOutcome (refused, warning…) is kept unless the end says otherwise.
  write(recorder, `UPDATE xiagent_run_step SET state = coalesce(@state, CASE WHEN state = 'running' THEN 'done' ELSE state END), finished_at = @at,
    reason = coalesce(@reason, reason), result = ${MERGE_RESULT} WHERE run_id = @run AND key = @key AND finished_at IS NULL`,
  { state, at: recorder.now(), reason: reason === undefined || reason === null ? null : text(reason), result: safeResult(result), run: recorder.runId, key });
}

/** Inside a step: its functional result, a refusal or a partial outcome. */
export function stepOutcome(outcome: StepOutcome) {
  const context = contexts.getStore();
  if (!context?.key) return;
  write(context.recorder, `UPDATE xiagent_run_step SET state = coalesce(@state, state), reason = coalesce(@reason, reason), result = ${MERGE_RESULT} WHERE run_id = @run AND key = @key AND finished_at IS NULL`,
    { state: outcome.state ?? null, reason: outcome.reason ? text(outcome.reason) : null, result: safeResult(outcome.result), run: context.recorder.runId, key: context.key });
}

/** Inside a step: one event of its journal (a fixed sentence). */
export function stepLog(message: string, level: StepLog["level"] = "info") {
  const context = contexts.getStore();
  if (!context?.key) return;
  write(context.recorder, `UPDATE xiagent_run_step SET logs = json_insert(logs, '$[#]', json(?)) WHERE run_id = ? AND key = ? AND json_array_length(logs) < ${MAX_LOGS}`,
    JSON.stringify({ at: context.recorder.now(), level, message: text(message) }), context.recorder.runId, context.key);
}

/** Called for each inference (events.ts): the model name of the current step and a journal line. */
export function stepInference(model: string, stage: string | undefined, durationMs: number, status: string) {
  const context = contexts.getStore();
  if (!context?.key) return;
  write(context.recorder, "UPDATE xiagent_run_step SET model = ? WHERE run_id = ? AND key = ?", text(model, 80), context.recorder.runId, context.key);
  stepLog(`Inférence ${stage ? `« ${text(stage, 40)} » ` : ""}${status === "success" ? "terminée" : `en échec (${text(status, 20)})`} en ${Math.round(durationMs / 100) / 10} s.`, status === "success" ? "info" : "warn");
}

/** When an attempt ends: steps still running did not finish (failure, interruption, lost lease). */
export function closeOpenSteps(db: Database.Database, runId: string, status: string, now: number) {
  migrateRunSteps(db);
  const state: StepState = status === "failed" || status === "retrying" ? "failed" : "interrupted";
  const reason = state === "failed" ? "La tentative a échoué pendant cette étape." : status === "lost" ? "Bail perdu : la tâche a été reprise ailleurs." : "Tentative arrêtée avant la fin de cette étape.";
  db.prepare("UPDATE xiagent_run_step SET state = ?, finished_at = ?, reason = coalesce(reason, ?) WHERE run_id = ? AND finished_at IS NULL").run(state, now, reason, runId);
}

/** A new use of an attempt id (startRun replaces the row): its old steps go with it. */
/**
 * Whether the attempt validated an inference step (a model answer kept) since `since`: real progress,
 * which its next run will not redo (handlers persist what a step validated).
 */
export function inferenceProgress(db: Database.Database, runId: string, since: number) {
  migrateRunSteps(db);
  return !!db.prepare("SELECT 1 FROM xiagent_run_step WHERE run_id = ? AND state = 'done' AND model IS NOT NULL AND finished_at >= ? LIMIT 1").get(runId, since);
}

export function resetSteps(db: Database.Database, runId: string) {
  migrateRunSteps(db);
  db.prepare("DELETE FROM xiagent_run_step WHERE run_id = ?").run(runId);
}

/** Steps without their attempt are removed with it (retention of `xiagent_run`). */
export function purgeOrphanSteps(db: Database.Database) {
  migrateRunSteps(db);
  return db.prepare("DELETE FROM xiagent_run_step WHERE run_id NOT IN (SELECT id FROM xiagent_run)").run().changes;
}

type StepRow = { run_id: string; key: string; seq: number; label: string; state: StepState; depends_on: string; attempt: number; started_at: number; finished_at: number | null; model: string | null; result: string | null; reason: string | null; logs: string };
const parse = <T>(raw: string | null, fallback: T): T => { try { return raw === null ? fallback : JSON.parse(raw) as T; } catch { return fallback; } };

/** Steps of the given attempts, in execution order. Callers must have checked the attempts' owner. */
export function runSteps(db: Database.Database, runIds: readonly string[]): Map<string, RunStep[]> {
  migrateRunSteps(db);
  const byRun = new Map<string, RunStep[]>();
  if (!runIds.length) return byRun;
  const rows = db.prepare<string[], StepRow>(`SELECT * FROM xiagent_run_step WHERE run_id IN (${runIds.map(() => "?").join(",")}) ORDER BY run_id, seq`).all(...runIds);
  for (const row of rows) {
    const steps = byRun.get(row.run_id) ?? [];
    steps.push({
      runId: row.run_id, key: row.key, label: row.label, state: STEP_STATES.includes(row.state) ? row.state : "done", dependsOn: parse(row.depends_on, []), attempt: row.attempt,
      startedAt: row.started_at, finishedAt: row.finished_at, durationMs: row.finished_at === null ? null : Math.max(0, row.finished_at - row.started_at),
      model: row.model, result: parse(row.result, null), reason: row.reason, logs: parse(row.logs, []),
    });
    byRun.set(row.run_id, steps);
  }
  return byRun;
}
