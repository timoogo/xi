import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { DEFAULT_WATCH_POLICY, type WatchAgent } from "../src/lib/accounts/types";
import { createJobQueue } from "../src/lib/watch/jobs";
import { migrateWatchCandidates } from "../src/lib/watch/evaluate";
import { everyDay } from "../src/lib/xiagents/calendar";
import { defaultSchedule } from "../src/lib/xiagents/schedule";
import { actOnTask, restoreTaskOverrides } from "../src/lib/xiagents/tasks";
import { taskQueue } from "../src/lib/xiagents/tasks-view";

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
