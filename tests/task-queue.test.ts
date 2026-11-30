import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { DEFAULT_WATCH_POLICY, type WatchAgent } from "../src/lib/accounts/types";
import { createJobQueue } from "../src/lib/watch/jobs";
import { migrateWatchCandidates } from "../src/lib/watch/evaluate";
import { everyDay } from "../src/lib/xiagents/calendar";
import { defaultSchedule } from "../src/lib/xiagents/schedule";
import { actOnTask, restoreTaskOverrides } from "../src/lib/xiagents/tasks";
import { SYSTEM_AGENTS } from "../src/lib/system-agents/registry";
import { taskQueue, type TaskView } from "../src/lib/xiagents/tasks-view";
import { finishRun, startRun } from "../src/lib/watch/orchestrator";

const NOW = Date.parse("2026-11-28T12:00:00Z");
function agent(id: string, owner: string): WatchAgent {
  return { id, owner, handle: id, active: true, primaryTopicId: "topic", secondaryTopicIds: [], modelRef: null,
    watch: { policy: { ...DEFAULT_WATCH_POLICY, enabled: true }, valid: true, revision: null, publicConfirmedAt: null },
    schedule: { ...defaultSchedule("UTC"), watch: everyDay([{ start: 0, end: 1440 }]), publish: everyDay([]), explicit: true, valid: true, revision: "r" } };
}
function fixture() {
  const db = new Database(":memory:");
  const queue = createJobQueue(db, () => NOW);
  const alice = agent("11111111-1111-4111-8111-111111111111", "alice");
  const bob = agent("22222222-2222-4222-8222-222222222222", "bob");
  function enqueue(owner: string, agentId: string, key: string, kind = "evaluate-story", payload: Record<string, unknown> = {}) {
    return queue.enqueue({ kind, key, owner, payload: { agentId, trigger: "manual", ...payload } }).job;
  }
  return { db, queue, alice, bob, enqueue };
}

test("only own agent tasks are visible; legacy owner is proven through owned agent", () => {
  const { db, queue, alice, bob, enqueue } = fixture();
  enqueue("alice", alice.id, "a"); enqueue("bob", bob.id, "b");
  const old = enqueue("alice", alice.id, "legacy");
  db.prepare("UPDATE watch_job SET owner=NULL WHERE id=?").run(old.id);
  const view = taskQueue(db, "alice", [alice, bob], { now: NOW });
  assert.deepEqual(view.pending.map(row => row.id).sort(), [queue.get("a")!.id, old.id].sort());
  assert.ok(!JSON.stringify(view).includes("bob"));
  assert.throws(() => actOnTask(db, "alice", "alice", [alice, bob], queue.get("b")!.id, { action: "hold" }, NOW), { status: 404 });
  db.close();
});

test("actions are transactionally audited; pause, priority, cancel, restore and evaluation recovery", () => {
  const { db, queue, alice, enqueue } = fixture();
  migrateWatchCandidates(db);
  const job = enqueue("alice", alice.id, "evaluate", "evaluate-story", { storyId: "story" });
  db.prepare("INSERT INTO watch_candidate(agent_id,story_id,owner,story_version,status,stage,reason,data,prompt_version,created_at,updated_at) VALUES(?,?,?,1,'evaluating','analysis',NULL,'{}','v1',?,?)").run(alice.id, "story", "alice", NOW, NOW);
  actOnTask(db, "alice", "alice", [alice], job.id, { action: "priority", value: "high" }, NOW);
  actOnTask(db, "alice", "alice", [alice], job.id, { action: "hold" }, NOW + 1);
  assert.equal(taskQueue(db, "alice", [alice], { now: NOW + 2 }).held.length, 1);
  actOnTask(db, "alice", "alice", [alice], job.id, { action: "release" }, NOW + 2);
  const cancelled = actOnTask(db, "alice", "alice", [alice], job.id, { action: "cancel" }, NOW + 3);
  assert.equal(cancelled.status, "cancelled");
  assert.equal((db.prepare("SELECT status,reason FROM watch_candidate WHERE agent_id=? AND story_id=?").get(alice.id, "story") as { status: string; reason: string }).reason, "Analyse annulée");
  assert.equal((db.prepare("SELECT count(*) AS n FROM watch_job_override_log WHERE job_id=?").get(job.id) as { n: number }).n, 4);
  assert.equal(queue.get("evaluate")!.state, "failed");
  db.close();
});

test("owner-wide and agent-wide restoration removes only that owner’s overrides", () => {
  const { db, queue, alice, bob, enqueue } = fixture();
  const a = enqueue("alice", alice.id, "a"), b = enqueue("bob", bob.id, "b");
  actOnTask(db, "alice", "alice", [alice, bob], a.id, { action: "priority", value: "low" }, NOW);
  actOnTask(db, "bob", "bob", [alice, bob], b.id, { action: "priority", value: "high" }, NOW);
  assert.deepEqual(restoreTaskOverrides(db, "alice", "alice", [alice, bob], { scope: "agent", agentId: alice.id }, NOW + 1), { restored: 1 });
  assert.equal((db.prepare("SELECT count(*) AS n FROM watch_job_override WHERE owner='bob'").get() as { n: number }).n, 1);
  assert.throws(() => restoreTaskOverrides(db, "alice", "alice", [alice, bob], { scope: "agent", agentId: bob.id }, NOW), { status: 404 });
  assert.equal(queue.get("a")!.state, "pending");
  db.close();
});


test("system task identity is shown only for the requesting owner and a known registry identity", () => {
  const { db, alice, bob, queue } = fixture();
  const definition = SYSTEM_AGENTS[0];
  const own = queue.enqueue({ kind: "system-task", key: "system-own", owner: "alice", payload: { agentId: definition.id, kind: definition.kind, trigger: "manual" } }).job;
  const foreign = queue.enqueue({ kind: "system-task", key: "system-foreign", owner: "bob", payload: { agentId: definition.id, kind: definition.kind } }).job;
  const forged = queue.enqueue({ kind: "system-task", key: "system-forged", owner: "alice", payload: { agentId: definition.id, kind: "unknown" } }).job;
  const view = taskQueue(db, "alice", [alice, bob], { now: NOW });
  assert.equal(view.pending.find(item => item.id === own.id)?.agentId, definition.id);
  assert.equal(view.pending.find(item => item.id === forged.id)?.agentId, null);
  assert.equal(view.pending.some(item => item.id === foreign.id), false);
  db.close();
});

test("tasks scheduled in the future do not advertise actions rejected by the API", () => {
  const { db, alice, enqueue } = fixture();
  const job = enqueue("alice", alice.id, "future");
  db.prepare("UPDATE watch_job SET run_after=? WHERE id=?").run(NOW + 60_000, job.id);
  const row = taskQueue(db, "alice", [alice], { now: NOW }).scheduled.find(item => item.id === job.id);
  assert.deepEqual(row?.actions, []);
  assert.throws(() => actOnTask(db, "alice", "alice", [alice], job.id, { action: "cancel" }, NOW), { status: 409 });
  assert.ok(taskQueue(db, "alice", [alice], { now: NOW + 60_000 }).pending.find(item => item.id === job.id)?.actions.includes("cancel"));
  db.close();
});

test("Konstruktor idea task uses a fixed title without exposing its input", () => {
  const { db, alice, queue } = fixture();
  const job = queue.enqueue({ kind: "system-task", key: "private-idea", owner: "alice", payload: { agentId: SYSTEM_AGENTS[0].id, kind: "konstruktor", task: "plan-idea", trigger: "manual", title: "secret title", input: { text: "secret prompt" } } }).job;
  const row = taskQueue(db, "alice", [alice], { now: NOW }).pending.find(item => item.id === job.id);
  assert.equal(row?.title, "Préparer un plan à partir d’une idée");
  assert.ok(!JSON.stringify(row).includes("secret"));
  db.close();
});

test("task results separate historical errors, handled errors, refusals and definitive failures", () => {
  const { db, alice, enqueue } = fixture();
  migrateWatchCandidates(db);
  const set = (id: string, fields: { state: string; result?: unknown; lastError?: string | null; attempts?: number; at?: number }) =>
    db.prepare("UPDATE watch_job SET state=?,result=?,last_error=?,attempts=?,updated_at=? WHERE id=?")
      .run(fields.state, fields.result === undefined ? null : JSON.stringify(fields.result), fields.lastError ?? null, fields.attempts ?? 1, fields.at ?? NOW - 1000, id);
  const run = (jobId: string, attempt: number, status: "retrying" | "done" | "failed" | "waiting", at: number) => {
    startRun(db, { id: `${jobId}:${attempt}`, jobId, agentId: alice.id, owner: "alice", kind: "evaluate-story", trigger: "manual", attempt, maxAttempts: 3 }, at);
    finishRun(db, `${jobId}:${attempt}`, status, at + 1, status === "retrying" ? { error: "réponse brute du modèle" } : {});
  };
  // Retry succeeded: `complete` keeps the old last_error, which is history, not an error.
  const retried = enqueue("alice", alice.id, "retried", "evaluate-story", { storyId: "s1" });
  set(retried.id, { state: "done", result: { outcome: "accepted" }, lastError: "réponse brute du modèle", attempts: 2 });
  run(retried.id, 1, "retrying", NOW - 5000); run(retried.id, 2, "done", NOW - 2000);
  // Deferral reason stored by `wait`, then success.
  const deferredDone = enqueue("alice", alice.id, "deferred-done", "evaluate-story", { storyId: "s2" });
  set(deferredDone.id, { state: "done", result: { outcome: "accepted" }, lastError: "Hors de la plage de veille." });
  // Normal refusal of the pipeline.
  const refused = enqueue("alice", alice.id, "refused", "draft-candidate", { storyId: "s3" });
  set(refused.id, { state: "done", result: { outcome: "held" } });
  // Handled errors: a collection error needs a look, a best-effort enrichment miss does not.
  const collectError = enqueue("alice", alice.id, "collect-1", "collect-source", { sourceId: "src" });
  set(collectError.id, { state: "done", result: { outcome: "error", new: 0, seen: 0 }, at: NOW - 3000 });
  const enrichEmpty = enqueue("alice", alice.id, "enrich", "enrich-item", { target: { kind: "doi", key: "10.1/x" } });
  set(enrichEmpty.id, { state: "done", result: { outcome: "empty" } });
  // Definitive failures: permanent (attempts left) and exhausted.
  const permanent = enqueue("alice", alice.id, "permanent", "evaluate-story", { storyId: "s4" });
  set(permanent.id, { state: "failed", lastError: "prompt privé", attempts: 1 });
  const exhausted = enqueue("alice", alice.id, "exhausted", "discover-sources");
  set(exhausted.id, { state: "failed", lastError: "prompt privé", attempts: exhausted.maxAttempts });
  // Pending after a temporary failure.
  const retrying = enqueue("alice", alice.id, "retrying", "evaluate-story", { storyId: "s5" });
  db.prepare("UPDATE watch_job SET last_error=?, attempts=1 WHERE id=?").run("réponse brute du modèle", retrying.id);
  run(retrying.id, 1, "retrying", NOW - 4000);

  const all = (now = NOW) => { const view = taskQueue(db, "alice", [alice], { now }); return [...view.running, ...view.pending, ...view.held, ...view.scheduled, ...view.finished]; };
  const byId = (rows: TaskView[], id: string) => rows.find(row => row.id === id)!;
  let rows = all();
  assert.deepEqual({ ...byId(rows, retried.id).result, reason: undefined }, { state: "success", reason: undefined, attention: false });
  assert.match(byId(rows, retried.id).result.reason, /1 échec temporaire résolu/);
  assert.equal(byId(rows, retried.id).lastError, null, "a resolved error is not shown as current");
  assert.equal(byId(rows, deferredDone.id).result.state, "success");
  assert.equal(byId(rows, deferredDone.id).lastError, null);
  assert.equal(byId(rows, refused.id).result.state, "success");
  assert.match(byId(rows, refused.id).result.reason, /sans suite/i);
  assert.equal(byId(rows, collectError.id).result.state, "warning");
  assert.equal(byId(rows, collectError.id).result.attention, true);
  assert.equal(byId(rows, enrichEmpty.id).result.state, "warning");
  assert.equal(byId(rows, enrichEmpty.id).result.attention, false);
  assert.equal(byId(rows, permanent.id).result.state, "failed");
  assert.match(byId(rows, permanent.id).result.reason, /erreur permanente/);
  assert.equal(byId(rows, permanent.id).result.attention, true);
  assert.match(byId(rows, exhausted.id).result.reason, new RegExp(`${exhausted.maxAttempts}/${exhausted.maxAttempts} tentatives`));
  assert.equal(byId(rows, retrying.id).status, "pending");
  assert.equal(byId(rows, retrying.id).result.state, "pending");
  assert.match(byId(rows, retrying.id).result.reason, /Nouvel essai prévu/);
  assert.doesNotMatch(JSON.stringify(rows), /prompt privé|réponse brute|Hors de la plage/);

  // A later successful collection of the same source makes the earlier error obsolete.
  const collectOk = enqueue("alice", alice.id, "collect-2", "collect-source", { sourceId: "src" });
  set(collectOk.id, { state: "done", result: { outcome: "ok", new: 2, seen: 0 }, at: NOW - 500 });
  // …but a success on another source does not.
  const otherPermanent = enqueue("alice", alice.id, "permanent-other", "evaluate-story", { storyId: "s6" });
  set(otherPermanent.id, { state: "done", result: { outcome: "accepted" }, at: NOW - 100 });
  rows = all();
  assert.equal(byId(rows, collectError.id).result.state, "warning", "the fact is kept");
  assert.equal(byId(rows, collectError.id).result.attention, false);
  assert.match(byId(rows, collectError.id).result.reason, /ultérieure de la même tâche a réussi/);
  assert.equal(byId(rows, permanent.id).result.attention, true);
  db.close();
});
