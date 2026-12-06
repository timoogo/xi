import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { createJobQueue } from "../src/lib/watch/jobs";
import { finishRun, getRun, purgeRuns, reconcileRuns, startRun } from "../src/lib/watch/orchestrator";
import { migrateRunSteps } from "../src/lib/watch/steps";

/**
 * Attempts left "running" although their job no longer runs them are closed as interrupted, with the
 * reason in their logs; nothing is deleted and the attempt actually running is never touched.
 */
const MINUTE = 60_000, DAY = 86_400_000;
const T0 = Date.parse("2026-12-05T12:00:00Z");

function setup() {
  const db = new Database(":memory:");
  let clock = T0;
  const queue = createJobQueue(db, () => clock);
  migrateRunSteps(db);
  /** Claims the job of `key` (one attempt) and records its run like the worker does. */
  const attempt = (key: string, leaseMs = 10 * MINUTE) => {
    const job = queue.claim([key.split(":")[0]], leaseMs)!;
    assert.ok(job, `claimed ${key}`);
    const id = `${job.id}:${job.attempts}`;
    startRun(db, { id, jobId: job.id, agentId: "agent", owner: "alice", kind: job.kind, trigger: "calendar", attempt: job.attempts, maxAttempts: job.maxAttempts }, clock);
    // An open step, as left by a handler cut short.
    db.prepare("INSERT INTO xiagent_run_step (run_id, key, seq, label, state, attempt, started_at) VALUES (?, 'extraction', 1, 'Extraction', 'running', ?, ?)").run(id, job.attempts, clock);
    return { job, id };
  };
  const enqueue = (kind: string, maxAttempts = 3) => queue.enqueue({ kind, key: `${kind}:${kind}`, payload: {}, runAfter: clock, maxAttempts, owner: "alice" });
  const row = (id: string) => db.prepare<[string], { status: string; finished_at: number | null; logs: string; error: string | null; result: string | null }>("SELECT status, finished_at, logs, error, result FROM xiagent_run WHERE id = ?").get(id)!;
  const openSteps = (id: string) => (db.prepare<[string], { n: number }>("SELECT count(*) AS n FROM xiagent_run_step WHERE run_id = ? AND finished_at IS NULL").get(id)!).n;
  const lastLog = (id: string) => (JSON.parse(row(id).logs) as { message: string }[]).at(-1)!.message;
  return { db, queue, attempt, enqueue, row, openSteps, lastLog, set: (value: number) => { clock = value; }, now: () => clock };
}

test("reconcileRuns: job absent, finished, failed, re-queued, superseded and expired lease", () => {
  const s = setup();
  // Absent: the job was purged (or deleted) while its attempt stayed running.
  s.enqueue("absent");
  const absent = s.attempt("absent");
  s.db.prepare("DELETE FROM watch_job WHERE id = ?").run(absent.job.id);
  // Finished: the job completed by another path, its attempt never closed.
  s.enqueue("finished");
  const finished = s.attempt("finished");
  s.db.prepare("UPDATE watch_job SET state = 'done', lease_token = NULL, lease_until = NULL WHERE id = ?").run(finished.job.id);
  // Failed through the queue's own path: lease expired at the last attempt, then the claim fails it.
  s.enqueue("last", 1);
  const last = s.attempt("last", MINUTE);
  // Re-queued: the job waits again (e.g. an earlier crash), its old attempt still marked running.
  s.enqueue("requeued");
  const requeued = s.attempt("requeued");
  s.db.prepare("UPDATE watch_job SET state = 'pending', lease_token = NULL, lease_until = NULL WHERE id = ?").run(requeued.job.id);
  // Expired lease: still "running" in the queue, nobody renews it.
  s.enqueue("expired");
  const expired = s.attempt("expired", MINUTE);
  // Live: running, same attempt, valid lease — the one attempt that must stay untouched.
  s.enqueue("live");
  const live = s.attempt("live", 60 * MINUTE);

  s.set(T0 + 5 * MINUTE);
  assert.equal(s.queue.claim(["last"], MINUTE), null, "the expired last attempt fails the job without a new attempt");
  assert.equal(s.queue.get("last:last")!.state, "failed");
  assert.equal(s.row(last.id).status, "running", "the queue's expiry path leaves the attempt open: the defect reproduced");

  // Superseded: a later attempt of the same job started on another path without closing this one.
  s.enqueue("superseded");
  const older = s.attempt("superseded", MINUTE);
  s.db.prepare("UPDATE watch_job SET attempts = attempts + 1, lease_until = ? WHERE id = ?").run(T0 + 60 * MINUTE, older.job.id);

  const total = (s.db.prepare("SELECT count(*) AS n FROM xiagent_run").get() as { n: number }).n;
  assert.equal(reconcileRuns(s.db, s.now()), 6);
  const expected: [string, string][] = [[absent.id, "introuvable"], [finished.id, "terminée"], [last.id, "terminée"], [requeued.id, "de nouveau en attente"], [expired.id, "Bail expiré"], [older.id, "plus récente"]];
  for (const [id, reason] of expected) {
    assert.equal(s.row(id).status, "interrupted", id);
    assert.equal(s.row(id).finished_at, s.now(), id);
    assert.match(s.lastLog(id), new RegExp(reason), id);
    assert.equal(s.openSteps(id), 0, `${id}: open steps closed`);
  }
  assert.equal(s.row(live.id).status, "running");
  assert.equal(s.row(live.id).finished_at, null);
  assert.equal(s.openSteps(live.id), 1, "the live attempt keeps its open step");
  assert.equal((s.db.prepare("SELECT count(*) AS n FROM xiagent_run").get() as { n: number }).n, total, "no history deleted");
  assert.equal(s.db.prepare("SELECT state FROM xiagent_run_step WHERE run_id = ?").pluck().get(expired.id), "interrupted");

  // Idempotent: a second pass changes nothing.
  assert.equal(reconcileRuns(s.db, s.now() + MINUTE), 0);
  assert.equal(s.row(absent.id).finished_at, s.now());
});

test("reconcileRuns: terminal attempts keep their status, result and error; the live attempt keeps running through renewals", () => {
  const s = setup();
  s.enqueue("work");
  const first = s.attempt("work", MINUTE);
  finishRun(s.db, first.id, "retrying", s.now(), { error: "InferenceOutputError: format", log: "Échec, nouvel essai." });
  s.enqueue("done");
  const done = s.attempt("done");
  finishRun(s.db, done.id, "done", s.now(), { result: { outcome: "accepted" } });
  s.db.prepare("DELETE FROM watch_job WHERE id = ?").run(done.job.id);
  const before = [s.row(first.id), s.row(done.id)];
  s.set(T0 + 30 * MINUTE);
  assert.equal(reconcileRuns(s.db, s.now()), 0, "only running attempts are reconciled");
  assert.deepEqual([s.row(first.id), s.row(done.id)], before);
  // A renewed lease keeps the attempt current.
  s.enqueue("long");
  const long = s.attempt("long", MINUTE);
  for (let i = 1; i <= 5; i++) {
    s.set(T0 + 30 * MINUTE + i * 40_000);
    assert.ok(s.queue.heartbeat(long.job, MINUTE));
    assert.equal(reconcileRuns(s.db, s.now()), 0);
  }
  assert.equal(s.row(long.id).status, "running");
  // A run without job id (none written today) is left alone: nothing tells whether it still runs.
  s.db.prepare("INSERT INTO xiagent_run (id, job_id, agent_id, owner, kind, trigger, status, attempt, max_attempts, started_at, logs) VALUES ('free', NULL, NULL, 'alice', 'x', 'manual', 'running', 1, 1, ?, '[]')").run(T0);
  assert.equal(reconcileRuns(s.db, s.now()), 0);
  assert.equal(getRun(s.db, "alice", "free")!.status, "running");
});

test("reconcileRuns: a late finish of the attempt keeps its own outcome; reconciled rows stay through retention", () => {
  const s = setup();
  s.enqueue("late");
  const late = s.attempt("late", MINUTE);
  s.set(T0 + 2 * MINUTE);
  assert.equal(reconcileRuns(s.db, s.now()), 1);
  // The handler of an attempt whose lease expired may still finish and record its real outcome.
  finishRun(s.db, late.id, "done", s.now() + 1_000, { result: { outcome: "accepted" } });
  assert.equal(s.row(late.id).status, "done");
  assert.equal(reconcileRuns(s.db, s.now() + 2_000), 0);

  // Old phantom (started 40 days ago): closed now, so the retention policy counts from the closing
  // date and does not delete it in the same pass.
  s.set(T0 - 40 * DAY);
  s.enqueue("old");
  const old = s.attempt("old");
  s.db.prepare("DELETE FROM watch_job WHERE id = ?").run(old.job.id);
  s.set(T0);
  assert.equal(reconcileRuns(s.db, s.now()), 1);
  purgeRuns(s.db, [], s.now());
  assert.equal(s.row(old.id).status, "interrupted");
});
