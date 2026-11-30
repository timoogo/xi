import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { createJobQueue } from "../src/lib/watch/jobs";
import { finishRun, migrateOrchestrator, startRun } from "../src/lib/watch/orchestrator";
import { step, stepOutcome, withSteps } from "../src/lib/watch/steps";
import { taskExecution } from "../src/lib/xiagents/task-execution";

const NOW = Date.parse("2026-11-28T12:00:00Z");

test("execution projection exposes recorded steps per attempt, flags missing history and isolates owners", async () => {
  const db = new Database(":memory:");
  migrateOrchestrator(db);
  const queue = createJobQueue(db, () => NOW);
  const mine = queue.enqueue({ kind: "collect-source", key: "mine", owner: "alice", payload: { sourceId: "s" } }).job;
  const theirs = queue.enqueue({ kind: "collect-source", key: "theirs", owner: "bob", payload: { sourceId: "s" } }).job;
  const legacy = queue.enqueue({ kind: "evaluate-story", key: "legacy", owner: "alice", payload: {} }).job;
  const fresh = queue.enqueue({ kind: "evaluate-story", key: "fresh", owner: "alice", payload: {} }).job;
  const now = () => NOW;

  // Attempt 1: failed during fetch. Attempt 2: complete pipeline with a refusal-free result.
  const first = startRun(db, { id: `${mine.id}:1`, jobId: mine.id, agentId: null, owner: "alice", kind: "collect-source", trigger: "calendar", attempt: 1, maxAttempts: 5 }, NOW);
  await withSteps(db, first, 1, now, async () => {
    await step("source", "Chargement de la source", () => 1);
    await assert.rejects(step("fetch", "Requête HTTP", () => { throw Object.assign(new Error("https://secret-host.test/feed?token=abc"), { name: "FetchError", code: "timeout" }); }, { dependsOn: ["source"] }));
  });
  finishRun(db, first, "retrying", NOW + 1, { error: "FetchError: https://secret-host.test/feed?token=abc" });
  const second = startRun(db, { id: `${mine.id}:2`, jobId: mine.id, agentId: null, owner: "alice", kind: "collect-source", trigger: "calendar", attempt: 2, maxAttempts: 5 }, NOW + 2);
  await withSteps(db, second, 2, now, async () => {
    await step("source", "Chargement de la source", () => 1);
    await step("fetch", "Requête HTTP", () => stepOutcome({ result: { httpStatus: 200 } }), { dependsOn: ["source"] });
    await step("record", "Analyse et enregistrement", () => stepOutcome({ result: { new: 3, seen: 1 } }), { dependsOn: ["fetch"] });
  });
  finishRun(db, second, "done", NOW + 3, { result: { outcome: "ok", new: 3, seen: 1 } });
  // A legacy attempt (before instrumentation): history without steps.
  startRun(db, { id: `${legacy.id}:1`, jobId: legacy.id, agentId: null, owner: "alice", kind: "evaluate-story", trigger: "manual", attempt: 1, maxAttempts: 5 }, NOW);
  finishRun(db, `${legacy.id}:1`, "done", NOW + 1, { result: { outcome: "accepted" } });

  const view = taskExecution(db, "alice", [], mine.id);
  assert.equal(view.stepsSource, "recorded");
  assert.equal(view.history, "available");
  assert.deepEqual(view.steps!.map(item => [item.key, item.resultState]), [["source", "success"], ["fetch", "success"], ["record", "success"]]);
  assert.deepEqual(view.steps![2].result, { new: 3, seen: 1 });
  assert.deepEqual(view.steps![2].dependsOn, ["fetch"]);
  assert.equal(view.attempts[0].statusLabel, "Échec temporaire, nouvel essai prévu");
  assert.deepEqual(view.attempts[0].steps.map(item => [item.key, item.state]), [["source", "done"], ["fetch", "failed"]]);
  assert.equal(view.attempts[0].steps[1].reason, "Erreur réseau pendant cette étape (timeout).");
  assert.doesNotMatch(JSON.stringify(view), /secret-host|token=abc/);

  const old = taskExecution(db, "alice", [], legacy.id);
  assert.equal(old.steps, null);
  assert.equal(old.history, "no-steps");
  assert.equal(old.attempts.length, 1);
  assert.equal(taskExecution(db, "alice", [], fresh.id).history, "not-started");
  // Purged history of a finished task: attempts gone.
  db.prepare("DELETE FROM xiagent_run WHERE job_id = ?").run(legacy.id);
  db.prepare("UPDATE watch_job SET state = 'done', attempts = 1 WHERE id = ?").run(legacy.id);
  assert.equal(taskExecution(db, "alice", [], legacy.id).history, "unavailable");

  // Owner isolation: Bob's job is not found for Alice, and Alice's steps never show for Bob.
  assert.throws(() => taskExecution(db, "alice", [], theirs.id), { status: 404 });
  assert.throws(() => taskExecution(db, "bob", [], mine.id), { status: 404 });
  db.close();
});
