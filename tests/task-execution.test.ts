import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { DEFAULT_WATCH_POLICY, type WatchAgent } from "../src/lib/accounts/types";
import { CANCELLED_REASON, createJobQueue } from "../src/lib/watch/jobs";
import { finishRun, logRun, startRun } from "../src/lib/watch/orchestrator";
import { taskExecution } from "../src/lib/xiagents/task-execution";

const agent = (id: string, owner: string) => ({ id, owner, handle: id, active: true, primaryTopicId: "topic", secondaryTopicIds: [], modelRef: null, watch: { policy: DEFAULT_WATCH_POLICY, valid: true, revision: null, publicConfirmedAt: null } }) as WatchAgent;

test("task execution isolates owners and exposes only safe persisted attempt data", () => {
  const db = new Database(":memory:");
  const queue = createJobQueue(db, () => 1000);
  const alice = agent("alice-agent", "alice"), bob = agent("bob-agent", "bob");
  const a = queue.enqueue({ kind: "evaluate-story", key: "a", owner: "alice", payload: { agentId: alice.id } }).job;
  const b = queue.enqueue({ kind: "evaluate-story", key: "b", owner: "bob", payload: { agentId: bob.id } }).job;
  startRun(db, { id: "attempt-1", jobId: a.id, owner: "alice", agentId: alice.id, kind: a.kind, trigger: "manual", attempt: 1, maxAttempts: 2, log: "Tentative 1/2." }, 1100);
  logRun(db, "attempt-1", { at: 1200, level: "error", message: "secret prompt and raw answer" });
  finishRun(db, "attempt-1", "failed", 1300, { error: "secret", result: { outcome: "held", prompt: "secret", seen: 2 } });
  startRun(db, { id: "attempt-2", jobId: a.id, owner: "alice", agentId: alice.id, kind: a.kind, trigger: "manual", attempt: 2, maxAttempts: 2 }, 1400);
  startRun(db, { id: "foreign", jobId: a.id, owner: "bob", agentId: bob.id, kind: a.kind, trigger: "manual" }, 1500);
  const result = taskExecution(db, "alice", [alice, bob], a.id);
  assert.deepEqual(result.attempts.map(run => run.id), ["attempt-1", "attempt-2"]);
  assert.deepEqual(result.attempts[0].result, { outcome: "held", seen: 2 });
  assert.equal(result.attempts[0].logs[1].message, "La tentative a échoué.");
  assert.ok(result.attempts[0].detailHref?.includes("attempt-1"));
  assert.ok(!JSON.stringify(result).includes("secret"));
  assert.throws(() => taskExecution(db, "alice", [alice, bob], b.id), { status: 404 });
  db.prepare("UPDATE watch_job SET owner=NULL WHERE id=?").run(a.id);
  assert.equal(taskExecution(db, "alice", [alice, bob], a.id).attempts.length, 2);
  assert.throws(() => taskExecution(db, "bob", [alice, bob], a.id), { status: 404 });
  db.close();
});


test("Konstruktor steps and related knowledge pipelines use persisted facts", () => {
  const db = new Database(":memory:");
  const queue = createJobQueue(db, () => 1000);
  const task = queue.enqueue({ kind: "system-task", key: "idea", owner: "alice", payload: { kind: "konstruktor", task: "plan-idea" } }).job;
  startRun(db, { id: "idea:1", jobId: task.id, owner: "alice", agentId: null, kind: task.kind, trigger: "manual" }, 1100);
  logRun(db, "idea:1", { at: 1200, level: "info", message: "Analyse de l’intention — en cours." });
  logRun(db, "idea:1", { at: 1300, level: "info", message: "Analyse de l’intention — terminée." });
  const view = taskExecution(db, "alice", [], task.id);
  assert.equal(view.steps?.[0].state, "done");
  assert.equal(view.steps?.[1].state, "waiting");
  assert.equal(view.attempts[0].logs[1].message, "Analyse de l’intention — en cours.");
  db.exec(`CREATE TABLE konstruktor_pipeline_run(id TEXT, owner TEXT, number INTEGER);
    CREATE TABLE konstruktor_pipeline_job(run_id TEXT, job_key TEXT, previous_keys TEXT);
    INSERT INTO konstruktor_pipeline_run VALUES('own','alice',1),('foreign','bob',2);
    INSERT INTO konstruktor_pipeline_job VALUES('own','current','["idea"]'),('foreign','idea','[]');`);
  assert.deepEqual(taskExecution(db, "alice", [], task.id).pipelineLinks, [{ href: "/dashboard/konstruktor/pipelines/own", label: "Pipeline de connaissances #1" }]);
  db.close();
});

test("cancelled idea distinguishes cancellation from failure and preserves a failed prior attempt", () => {
  const db = new Database(":memory:");
  const queue = createJobQueue(db, () => 1000);
  const first = queue.enqueue({ kind: "system-task", key: "cancel-before-start", owner: "alice", payload: { kind: "konstruktor", task: "plan-idea" } }).job;
  db.prepare("UPDATE watch_job SET state='failed', last_error=? WHERE id=?").run(CANCELLED_REASON, first.id);
  assert.deepEqual(taskExecution(db, "alice", [], first.id).steps?.map(step => step.state), ["cancelled", "cancelled", "cancelled", "cancelled", "cancelled"]);

  const retried = queue.enqueue({ kind: "system-task", key: "cancel-after-failure", owner: "alice", payload: { kind: "konstruktor", task: "plan-idea" } }).job;
  startRun(db, { id: "retry:1", jobId: retried.id, owner: "alice", agentId: null, kind: retried.kind, trigger: "manual" }, 1100);
  logRun(db, "retry:1", { at: 1200, level: "info", message: "Analyse de l’intention — en cours." });
  finishRun(db, "retry:1", "failed", 1300);
  db.prepare("UPDATE watch_job SET state='failed', last_error=? WHERE id=?").run(CANCELLED_REASON, retried.id);
  assert.deepEqual(taskExecution(db, "alice", [], retried.id).steps?.map(step => step.state), ["error", "cancelled", "cancelled", "cancelled", "cancelled"]);
  db.close();
});
