import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { DEFAULT_WATCH_POLICY, type WatchAgent } from "../src/lib/accounts/types";
import { createJobQueue } from "../src/lib/watch/jobs";
import { taskQueue } from "../src/lib/xiagents/tasks-view";
import { actOnTask } from "../src/lib/xiagents/tasks";

test("task supervision does not expose raw failure or outcome content", () => {
  const db = new Database(":memory:");
  const now = Date.now();
  const agent = { id: "agent", owner: "alice", handle: "agent", active: true, primaryTopicId: "topic", secondaryTopicIds: [], modelRef: null, watch: { policy: DEFAULT_WATCH_POLICY, valid: true, revision: null, publicConfirmedAt: null } } as WatchAgent;
  const queue = createJobQueue(db, () => now);
  const job = queue.enqueue({ kind: "evaluate-story", key: "private-failure", owner: "alice", payload: { agentId: agent.id } }).job;
  const foreign = queue.enqueue({ kind: "evaluate-story", key: "private-foreign", owner: "bob", payload: { title: "titre privé de Bob", agentId: "bob-agent" } }).job;
  db.prepare("UPDATE watch_job SET state='failed' WHERE id=?").run(foreign.id);
  // A foreign owned job must not become visible merely by naming Alice's agent.
  const forged = queue.enqueue({ kind: "evaluate-story", key: "forged-foreign", owner: "bob", payload: { title: "tâche étrangère forgée", agentId: agent.id } }).job;
  assert.throws(() => actOnTask(db, "alice", "alice", [agent], forged.id, { action: "cancel" }, now), { status: 404 });
  assert.equal(queue.get("forged-foreign")?.state, "pending");
  db.prepare("UPDATE watch_job SET state='failed' WHERE id=?").run(forged.id);
  db.prepare("UPDATE watch_job SET state='failed', last_error=?, result=? WHERE id=?").run("prompt privé et réponse brute", JSON.stringify({ outcome: "prompt privé et réponse brute" }), job.id);
  const view = taskQueue(db, "alice", [agent], { now });
  assert.equal(view.finished[0].status, "failed");
  assert.ok(view.finished[0].lastError, "an error is still indicated");
  assert.equal(view.finished[0].result.state, "failed");
  assert.ok(view.finished[0].result.attention);
  assert.doesNotMatch(JSON.stringify(view), /prompt privé|réponse brute|titre privé de Bob/);
  assert.equal(view.finished.some(item => item.id === foreign.id || item.id === forged.id), false);
  db.prepare("UPDATE watch_job SET last_error=? WHERE id=?").run("Annulé par l’utilisateur.", job.id);
  const cancelled = taskQueue(db, "alice", [agent], { now }).finished[0];
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.lastError, null, "cancellation is not presented as an error");
  assert.equal(cancelled.result.state, "cancelled");
  assert.equal(cancelled.result.attention, false);
  db.close();
});
