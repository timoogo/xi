import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { createJobQueue, fairKeyOf, migrateWatchJobs } from "../src/lib/watch/jobs";
import { nextJob, scoreOf, type Candidate } from "../src/lib/watch/scheduling";

const candidate = (id: string, fairKey: string, owner: string | null, priority = 0, rank: number | null = null): Candidate => ({ id, kind: "evaluate-story", fairKey, owner, priority, createdAt: 1, rowid: Number(id.replace(/\D/g, "")) || 1, override: rank === null ? null : { rank, priority: null } });

test("round robin keeps each priority band fair and preserves the slot on manual substitution", () => {
  const jobs = [candidate("a1", "a", "one"), candidate("b2", "b", "two"), candidate("a3", "c", "one", 0, 1)];
  const pick = nextJob(jobs, new Map(), 1)!;
  assert.equal(pick.slot.fairKey, "a");
  assert.equal(pick.job.id, "a3");
  assert.equal(nextJob(jobs, new Map([["a", 1]]), 1)!.job.id, "b2");
  assert.equal(nextJob([candidate("a1", "a", "one", 10), jobs[2]], new Map(), 1)!.job.id, "a1");
  assert.equal(nextJob([candidate("a1", "a", "one", 10, 2), jobs[2]], new Map(), 1)!.job.id, "a3");
  const high = { ...jobs[0], kind: "draft-candidate", override: { rank: null, priority: 5 } };
  assert.equal(scoreOf(high, 1).score, 9);
});

test("SQLite claims alternate, preserve leases and obey paused overrides", () => {
  const db = new Database(":memory:"); let clock = 100_000;
  const queue = createJobQueue(db, () => clock);
  for (const agent of ["a", "a", "a", "b", "b", "b", "c", "c", "c"]) queue.enqueue({ kind: "evaluate-story", key: `${agent}-${Math.random()}`, payload: { agentId: agent }, owner: agent });
  const seen: string[] = [];
  for (let i = 0; i < 9; i++) { const job = queue.claim(["evaluate-story"], 1000)!; seen.push(job.fairKey!); assert.equal(queue.complete(job), true); }
  assert.deepEqual(seen, ["agent:a", "agent:b", "agent:c", "agent:a", "agent:b", "agent:c", "agent:a", "agent:b", "agent:c"]);
  const held = queue.enqueue({ kind: "evaluate-story", key: "held", payload: { agentId: "a" }, owner: "a" }).job;
  db.prepare("INSERT INTO watch_job_override (job_id, owner, held_at, updated_by, updated_at) VALUES (?, ?, ?, ?, ?)").run(held.id, "a", clock, "a", clock);
  assert.equal(queue.claim(["evaluate-story"], 1000), null);
  db.prepare("UPDATE watch_job_override SET held_at = NULL WHERE job_id = ?").run(held.id);
  const first = queue.claim(["evaluate-story"], 1000)!;
  clock += 1001;
  const retry = queue.claim(["evaluate-story"], 1000)!;
  assert.equal(queue.complete(first), false, "fencing rejects old lease");
  assert.equal(queue.complete(retry), true);
  db.close();
});

test("legacy migration is idempotent and retains payloads", () => {
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE watch_job(id TEXT PRIMARY KEY, kind TEXT NOT NULL, key TEXT UNIQUE NOT NULL, payload TEXT NOT NULL, state TEXT NOT NULL, run_after INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL, lease_token TEXT, lease_until INTEGER, last_error TEXT, result TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    INSERT INTO watch_job VALUES('1', 'evaluate-story', 'x', '{"agentId":"a","owner":"o"}', 'pending', 0, 0, 5, NULL, NULL, NULL, NULL, 0, 0);`);
  migrateWatchJobs(db); migrateWatchJobs(db);
  assert.deepEqual(db.prepare("SELECT fair_key, owner FROM watch_job WHERE id = '1'").get(), { fair_key: "agent:a", owner: "o" });
  assert.equal(fairKeyOf("system-task", { kind: "k", owner: "o" }), "system:k:o");
  db.close();
});

test("refused turns restore only if no later claim has consumed that turn", () => {
  const db = new Database(":memory:");
  const q = createJobQueue(db, () => 100);
  q.enqueue({ kind: "a", key: "a", payload: { agentId: "one" } });
  const first = q.claim(["a"], 10)!;
  assert.equal(q.restoreTurn(first.turn), true);
  assert.equal(q.restoreTurn(first.turn), false);
  db.close();
});

test("purge removes only expired technical overrides and logs, preserving active jobs", () => {
  const db = new Database(":memory:"); let clock = 100 * 86_400_000;
  const q = createJobQueue(db, () => clock);
  const done = q.enqueue({ kind: "x", key: "done", payload: { owner: "a" } }).job;
  const job = q.claim(["x"], 100)!; q.complete(job);
  const active = q.enqueue({ kind: "x", key: "active", payload: { owner: "a" } }).job;
  const put = db.prepare("INSERT INTO watch_job_override (job_id, owner, updated_by, updated_at) VALUES (?, 'a', 'a', ?)");
  put.run(done.id, clock); put.run(active.id, clock);
  db.prepare("INSERT INTO watch_job_override_log VALUES ('old', ?, 'a', 'a', 'move', '{}', ?)").run(done.id, clock);
  clock += 31 * 86_400_000;
  assert.equal(q.purge(30 * 86_400_000), 1);
  assert.equal(db.prepare<[], { n: number }>("SELECT count(*) AS n FROM watch_job_override").get()!.n, 1);
  assert.equal(db.prepare<[], { n: number }>("SELECT count(*) AS n FROM watch_job_override_log").get()!.n, 0);
  assert.equal(q.get("active")?.state, "pending");
  db.close();
});
