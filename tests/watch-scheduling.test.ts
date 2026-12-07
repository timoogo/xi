import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { createJobQueue, fairKeyOf, migrateWatchJobs, PRIORITY } from "../src/lib/watch/jobs";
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

/** Agents sharing one simulated model: each claim holds it for `costMs`, then completes. */
function sharedModel(clock: { at: number }, db = new Database(":memory:")) {
  const queue = createJobQueue(db, () => clock.at);
  let seq = 0;
  const add = (agent: string, { priority = PRIORITY.ordinary as number, createdAgo = 0 } = {}) => {
    const key = `${agent}-${seq++}`;
    queue.enqueue({ kind: "evaluate-story", key, payload: { agentId: agent }, owner: "alice", priority, runAfter: clock.at - createdAgo });
    if (createdAgo) db.prepare("UPDATE watch_job SET created_at = ? WHERE key = ?").run(clock.at - createdAgo, key);
    return key;
  };
  const run = (costMs: number) => {
    const job = queue.claim(["evaluate-story"], 60 * 60_000, [], { fullPass: false });
    if (!job) return null;
    clock.at += costMs;
    assert.ok(queue.complete(job));
    return { agent: (job.payload as { agentId: string }).agentId, key: job.key };
  };
  return { db, queue, add, run };
}

test("fairness: an agent's old backlog never puts it ahead of an agent with fresh work", () => {
  const clock = { at: 10 * 3_600_000 };
  const s = sharedModel(clock);
  for (let i = 0; i < 6; i++) s.add("old", { createdAgo: 5 * 3_600_000 });
  for (let i = 0; i < 6; i++) s.add("fresh");
  const order = Array.from({ length: 8 }, () => s.run(5 * 60_000)!.agent);
  assert.deepEqual(order, ["old", "fresh", "old", "fresh", "old", "fresh", "old", "fresh"]);
});

test("fairness: ten agents share one model in turn, whatever their backlog and job length", () => {
  const clock = { at: 10 * 3_600_000 };
  const s = sharedModel(clock);
  const agents = Array.from({ length: 10 }, (_, i) => `agent-${i}`);
  // Uneven backlogs: agent-0 has 30 jobs from 8 h ago, the others 3 recent ones each.
  agents.forEach((agent, i) => { for (let j = 0; j < (i === 0 ? 30 : 3); j++) s.add(agent, { createdAgo: i === 0 ? 8 * 3_600_000 : j * 60_000 }); });
  const lastAccess = new Map<string, number>(), longestWait = new Map<string, number>(), turns = new Map<string, number>();
  const start = clock.at;
  for (let i = 0; i < 30; i++) {
    const before = clock.at;
    // Job length differs per agent (from 30 s to 5 min), as relevance screenings and deep analyses do.
    const served = s.run((30 + (i % 10) * 30) * 1000)!;
    longestWait.set(served.agent, Math.max(longestWait.get(served.agent) ?? 0, before - (lastAccess.get(served.agent) ?? start)));
    lastAccess.set(served.agent, clock.at);
    turns.set(served.agent, (turns.get(served.agent) ?? 0) + 1);
  }
  for (const agent of agents) assert.equal(turns.get(agent), 3, `${agent} had one turn in each round of ten`);
  const cycle = Array.from({ length: 10 }, (_, i) => (30 + i * 30) * 1000).reduce((a, b) => a + b);
  for (const agent of agents) assert.ok(longestWait.get(agent)! <= cycle, `${agent} waited at most one round of the others`);
});

test("fairness: an agent producing new work continuously neither starves the others nor its own oldest task", () => {
  const clock = { at: 10 * 3_600_000 };
  const s = sharedModel(clock);
  const first = s.add("busy");
  s.add("quiet"); s.add("quiet"); s.add("quiet");
  const order: string[] = [];
  for (let i = 0; i < 6; i++) { s.add("busy"); s.add("busy"); order.push(s.run(60_000)!.key); }
  assert.equal(order.filter(key => key.startsWith("quiet")).length, 3, "the quiet agent kept its turns");
  assert.equal(order[0], first, "within an agent, its oldest task first at equal priority");
  // Within the busy agent, a fresh urgent stream never starves its ordinary task: aging lifts it within 30 minutes.
  const t = sharedModel(clock);
  const ordinary = t.add("busy");
  let servedAt = -1;
  for (let minute = 0; minute < 60 && servedAt < 0; minute++) {
    t.add("busy", { priority: PRIORITY.manual });
    if (t.run(60_000)!.key === ordinary) servedAt = minute;
  }
  assert.ok(servedAt >= 0 && servedAt <= 31, `ordinary task served after ${servedAt} min of manual work`);
});

test("fairness: urgent and manual work goes first, and its stream cannot keep other agents waiting for good", () => {
  const clock = { at: 10 * 3_600_000 };
  const s = sharedModel(clock);
  s.add("other"); s.add("other");
  s.add("urgent", { priority: PRIORITY.major });
  assert.equal(s.run(60_000)!.agent, "urgent", "a major event first");
  s.add("manual", { priority: PRIORITY.manual });
  assert.equal(s.run(60_000)!.agent, "manual", "then manual work, ahead of ordinary work waiting as long");
  assert.equal(s.run(60_000)!.agent, "other");
  // A continuous stream of major events from one agent: the other agent still gets the model within about an hour.
  const t = sharedModel(clock);
  t.add("other");
  t.add("urgent", { priority: PRIORITY.major });
  assert.equal(t.run(60_000)!.agent, "urgent");
  assert.equal(t.run(60_000)!.agent, "other", "never served: the longest wait");
  t.add("other");
  let waited = -1;
  for (let minute = 1; minute <= 120 && waited < 0; minute++) {
    t.add("urgent", { priority: PRIORITY.major });
    if (t.run(60_000)!.agent === "other") waited = minute;
  }
  assert.ok(waited > 1 && waited <= 61, `other agent served after ${waited} min of major events`);
  // Manual work of one agent likewise delays the others by about half an hour at most.
  const m = sharedModel(clock);
  m.add("other"); m.add("manual", { priority: PRIORITY.manual });
  m.run(60_000); m.run(60_000);
  m.add("other");
  let delayed = -1;
  for (let minute = 1; minute <= 60 && delayed < 0; minute++) {
    m.add("manual", { priority: PRIORITY.manual });
    if (m.run(60_000)!.agent === "other") delayed = minute;
  }
  assert.ok(delayed > 1 && delayed <= 31, `other agent served after ${delayed} min of manual work`);
});

test("fairness: turns survive a restart of the worker (a new queue on the same database)", () => {
  const clock = { at: 10 * 3_600_000 };
  const db = new Database(":memory:");
  const before = sharedModel(clock, db);
  for (const agent of ["a", "b", "c"]) for (let i = 0; i < 3; i++) before.add(agent);
  const order = [before.run(60_000)!.agent, before.run(60_000)!.agent];
  // Restart: a new process opens the same database; the ledger it reads decides the next turn.
  const after = sharedModel(clock, db);
  order.push(after.run(60_000)!.agent, after.run(60_000)!.agent, after.run(60_000)!.agent);
  assert.deepEqual(order, ["a", "b", "c", "a", "b"]);
  db.close();
});
