import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import Database from "better-sqlite3";
import { bindInference } from "../src/lib/llm/inference";
import { BUILTIN_INFERENCE_OPTIONS, type ResolvedLLM } from "../src/lib/llm/types";
import { observeBinding, taskSleep } from "../src/lib/watch/events";
import { createJobQueue, type Job } from "../src/lib/watch/jobs";
import { TaskAbortedError } from "../src/lib/watch/net";
import { startRun, finishRun } from "../src/lib/watch/orchestrator";
import { migrateRunSteps, step } from "../src/lib/watch/steps";
import { drainJobs, type DrainControl, type Handler } from "../src/lib/watch/worker";

/**
 * A worker pass never outlives `passEnd`: a task still running is stopped, its inference call
 * cancelled on the model server, and resumed later from its validated stages. Long tasks are not
 * pushed back forever, not cut again for lack of time, never lost and never run twice at once.
 * Real timers, short passes.
 */
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function setup() {
  const db = new Database(":memory:");
  const queue = createJobQueue(db);
  migrateRunSteps(db);
  const control: DrainControl = { db, admit: async () => ({ allowed: true, deadline: null, trigger: "calendar" }), owner: async () => "alice" };
  const enqueue = (kind: string, key = kind, priority?: number, maxAttempts = 3) => queue.enqueue({ kind, key, payload: { agentId: "agent" }, owner: "alice", runAfter: Date.now(), maxAttempts, priority });
  const job = (key: string) => queue.get(key)!;
  const runs = (key: string) => db.prepare<[string], { status: string; logs: string; error: string | null }>("SELECT status, logs, error FROM xiagent_run WHERE job_id = ? ORDER BY attempt, started_at").all(job(key).id);
  return { db, queue, control, enqueue, job, runs };
}

/** An Ollama-like server holding each chat answer for `holdMs`; records whether the client left first. */
async function slowOllama(t: TestContext, holdMs: number) {
  const calls: { closedEarly: boolean }[] = [];
  const server = http.createServer((req, res) => {
    const call = { closedEarly: false };
    calls.push(call);
    req.resume();
    const timer = setTimeout(() => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ message: { content: "{\"ok\":true}" }, done: true, done_reason: "stop" })); }, holdMs);
    res.on("close", () => { if (!res.writableEnded) { call.closedEarly = true; clearTimeout(timer); } });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  t.after(() => new Promise<void>(done => { server.closeAllConnections(); server.close(() => done()); }));
  const resolved = { model: "qwen3:1.7b", options: BUILTIN_INFERENCE_OPTIONS } as unknown as ResolvedLLM;
  const inference = bindInference({ type: "ollama", baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, policy: { allow: [], hosts: null }, options: BUILTIN_INFERENCE_OPTIONS });
  return { calls, binding: observeBinding({ ok: true, inference, resolved }) };
}

test("a task running at the end of the pass is stopped and its inference call cancelled on the server", async t => {
  const s = setup();
  const ollama = await slowOllama(t, 5_000);
  assert.ok(ollama.binding.ok);
  const binding = ollama.binding;
  let seen: unknown;
  // Claimed second (not with the whole pass): cut for free, flagged for a whole pass.
  const handlers: Record<string, Handler> = {
    quick: async () => { await sleep(50); return { status: "done" }; },
    infer: async () => {
      try { await step("relevance", "Pertinence", () => binding.inference.complete({ model: "qwen3:1.7b", system: "s", prompt: "p", stage: "relevance" })); }
      catch (error) { seen = error; throw error; }
      return { status: "done" };
    },
  };
  s.enqueue("quick", "quick", 10);
  s.enqueue("infer");
  const started = Date.now();
  const summary = await drainJobs({ queue: s.queue, handlers, control: s.control, passEnd: Date.now() + 400 });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1_500, `the pass ended at its end, not at the model's (${elapsed} ms)`);
  assert.ok(seen instanceof TaskAbortedError, "the handler saw a cancellation, not an unavailable server");
  await sleep(50);
  assert.equal(ollama.calls.length, 1);
  assert.equal(ollama.calls[0].closedEarly, true, "the model server saw the client leave: it stops generating");
  assert.equal(summary.done, 1);
  assert.equal(summary.interrupted, 1);
  const job = s.job("infer");
  assert.equal(job.state, "pending");
  assert.equal(job.attempts, 0, "no attempt consumed");
  assert.equal(job.fullPass, true);
  assert.ok(job.runAfter <= Date.now());
  assert.deepEqual(s.runs("infer").map(run => run.status), ["interrupted"]);
  assert.equal(s.db.prepare("SELECT state FROM xiagent_run_step WHERE key = 'relevance'").pluck().get(), "interrupted");
});

test("a cut task is claimed first at the next pass, with the whole pass, and resumes from its validated stages", async () => {
  const s = setup();
  // Two stages of 250 ms each, the first one persisted when validated (like evaluation stages).
  const validated = new Set<string>();
  const order: string[] = [];
  const handlers: Record<string, Handler> = {
    long: async () => {
      for (const stage of ["a", "b"]) {
        if (validated.has(stage)) continue;
        await taskSleep(250);
        validated.add(stage);
      }
      order.push("long");
      return { status: "done" };
    },
    other: async () => { order.push("other"); await sleep(10); return { status: "done" }; },
  };
  s.enqueue("other", "other-1", 50);
  s.enqueue("long");
  // Pass 1: "other" first (higher priority), "long" started late and cut after stage a.
  await drainJobs({ queue: s.queue, handlers, control: s.control, passEnd: Date.now() + 350 });
  assert.deepEqual([...validated], ["a"]);
  assert.equal(s.job("long").fullPass, true);
  // Pass 2: a new higher-priority job is waiting, yet the cut task goes first and finishes.
  s.enqueue("other", "other-2", 50);
  await drainJobs({ queue: s.queue, handlers, control: s.control, passEnd: Date.now() + 1_000 });
  assert.deepEqual(order, ["other", "long", "other"]);
  assert.equal(s.job("long").state, "done");
  assert.equal(s.job("long").fullPass, false, "the flag ends with the task");
  // One attempt, resumed: its row keeps the stop in its logs.
  const [run] = s.runs("long");
  assert.equal(run.status, "done");
  assert.match(run.logs, /Fin de la passe du worker/);
  assert.match(run.logs, /Reprise/);
});

test("a cut task is never claimed late in a pass, only with a whole pass ahead", () => {
  const s = setup();
  s.enqueue("long");
  const first = s.queue.claim(["long"], 60_000);
  assert.ok(first && s.queue.wait(first, Date.now(), "cut", undefined, { fullPass: true }));
  assert.equal(s.queue.claim(["long"], 60_000, [], { fullPass: false }), null);
  assert.equal(s.queue.claim(["long"], 60_000, [], { fullPass: true })?.key, "long");
});

test("a task that validates nothing in a whole pass fails visibly after its attempts instead of being pushed back forever", async () => {
  const s = setup();
  const handlers: Record<string, Handler> = { endless: async () => { await taskSleep(10_000); return { status: "done" }; } };
  s.enqueue("endless", "endless", undefined, 2);
  for (let pass = 1; pass <= 2; pass++) {
    // The retry delay of a failed attempt is skipped here to replay the next pass at once.
    s.db.prepare("UPDATE watch_job SET run_after = 0 WHERE key = 'endless'").run();
    const summary = await drainJobs({ queue: s.queue, handlers, control: s.control, passEnd: Date.now() + 150 });
    assert.equal(pass === 1 ? summary.retried : summary.failed, 1, `pass ${pass}`);
  }
  const job = s.job("endless");
  assert.equal(job.state, "failed");
  assert.match(job.lastError ?? "", /plus longue que la durée maximale d’une passe/);
  assert.deepEqual(s.runs("endless").map(run => run.status), ["retrying", "failed"]);
});

test("near the end of a pass, only kinds whose expected duration still fits are started", async () => {
  const s = setup();
  // History: "slow" attempts take 10 min, "fast" ones 2 s.
  const at = Date.now() - 86_400_000;
  for (let i = 0; i < 5; i++) for (const [kind, ms] of [["slow", 600_000], ["fast", 2_000]] as const) {
    startRun(s.db, { id: `${kind}-${i}`, agentId: "agent", owner: "alice", kind, trigger: "calendar" }, at + i);
    finishRun(s.db, `${kind}-${i}`, "done", at + i + ms);
  }
  const ran: string[] = [];
  const handlers: Record<string, Handler> = Object.fromEntries(["slow", "fast", "warmup"].map(kind => [kind, async () => { ran.push(kind); await sleep(5); return { status: "done" } as const; }]));
  s.enqueue("warmup", "warmup", 100);
  s.enqueue("slow", "slow", 50);
  s.enqueue("fast", "fast", 10);
  // 60 s left after the first job: the 10-minute kind waits for a pass that can hold it.
  await drainJobs({ queue: s.queue, handlers, control: s.control, passEnd: Date.now() + 60_000 });
  assert.deepEqual(ran, ["warmup", "fast"]);
  assert.equal(s.job("slow").state, "pending");
  assert.equal(s.job("slow").attempts, 0);
  // The next pass starts with it (first claim, whole pass), whatever its estimate.
  await drainJobs({ queue: s.queue, handlers, control: s.control, passEnd: Date.now() + 60_000 });
  assert.deepEqual(ran, ["warmup", "fast", "slow"]);
});

test("a stopped task that ignores cancellation is waited for before its job moves on: no late write, no second run", async () => {
  const s = setup();
  const events: string[] = [];
  let concurrent = 0, peak = 0;
  const handlers: Record<string, Handler> = {
    stubborn: async () => {
      concurrent++; peak = Math.max(peak, concurrent);
      await sleep(400); // not cancellable (e.g. a synchronous write sequence)
      events.push("handler wrote");
      concurrent--;
      return { status: "done" };
    },
  };
  s.enqueue("stubborn");
  // Claimed with the whole pass: the cut is a failed attempt (fail); either way the queue moves on after the handler.
  const [wait, fail] = [s.queue.wait, s.queue.fail];
  s.queue.wait = (...args) => { events.push("queue moved on"); return wait(...args); };
  s.queue.fail = (...args) => { events.push("queue moved on"); return fail(...args); };
  await drainJobs({ queue: s.queue, handlers, control: s.control, passEnd: Date.now() + 100, concurrency: 2 });
  assert.deepEqual(events, ["handler wrote", "queue moved on"]);
  assert.equal(peak, 1);
  const job: Job = s.job("stubborn");
  assert.equal(job.state, "pending", "its result after the cut is not taken: the next attempt resumes from what it validated");
  assert.equal(job.fullPass, true);
});

test("a task that progresses (an inference step validated) is never failed for its cuts, even with the whole pass", async t => {
  const s = setup();
  const ollama = await slowOllama(t, 150);
  assert.ok(ollama.binding.ok);
  const binding = ollama.binding;
  const validated = new Set<string>();
  const handlers: Record<string, Handler> = {
    stages: async () => {
      for (const stage of ["relevance", "extraction"] as const) {
        if (validated.has(stage)) continue;
        await step(stage, stage, () => binding.inference.complete({ model: "qwen3:1.7b", system: "s", prompt: "p", stage }));
        validated.add(stage);
      }
      return { status: "done" };
    },
  };
  s.enqueue("stages", "stages", undefined, 1);
  // Whole pass of 250 ms: relevance (150 ms) validated, extraction cut.
  const first = await drainJobs({ queue: s.queue, handlers, control: s.control, passEnd: Date.now() + 250 });
  assert.equal(first.interrupted, 1);
  assert.deepEqual([...validated], ["relevance"]);
  assert.equal(s.job("stages").state, "pending");
  assert.equal(s.job("stages").attempts, 0, "a single allowed attempt is still there");
  await drainJobs({ queue: s.queue, handlers, control: s.control, passEnd: Date.now() + 250 });
  assert.equal(s.job("stages").state, "done");
});

test("the priority of cut tasks does not starve other agents: each pass still serves them in turn", async t => {
  const s = setup();
  const ollama = await slowOllama(t, 150);
  assert.ok(ollama.binding.ok);
  const binding = ollama.binding;
  // Agent A: long tasks of two model stages (150 ms each), longer than a 250 ms pass. Agent B: quick tasks.
  const validated = new Map<string, Set<string>>();
  const served: { pass: number; agent: string }[] = [];
  let pass = 0;
  const handlers: Record<string, Handler> = {
    long: async job => {
      served.push({ pass, agent: "A" });
      const done = validated.get(job.key) ?? new Set<string>();
      validated.set(job.key, done);
      for (const stage of ["relevance", "extraction"] as const) {
        if (done.has(stage)) continue;
        await step(stage, stage, () => binding.inference.complete({ model: "qwen3:1.7b", system: "s", prompt: "p", stage }));
        done.add(stage);
      }
      return { status: "done" };
    },
    quick: async () => { served.push({ pass, agent: "B" }); await sleep(10); return { status: "done" }; },
  };
  const enqueue = (kind: string, key: string, agentId: string) => s.queue.enqueue({ kind, key, payload: { agentId }, owner: "alice", runAfter: Date.now(), maxAttempts: 3 });
  for (let i = 0; i < 4; i++) enqueue("long", `long-${i}`, "agent-a");
  for (let i = 0; i < 4; i++) enqueue("quick", `quick-${i}`, "agent-b");
  for (pass = 1; pass <= 12 && s.db.prepare("SELECT count(*) FROM watch_job WHERE state != 'done'").pluck().get() as number > 0; pass++) {
    await drainJobs({ queue: s.queue, handlers, control: s.control, passEnd: Date.now() + 250 });
  }
  const bPasses = served.filter(item => item.agent === "B").map(item => item.pass);
  // Whole passes alternate between agents, and so do the ends of passes: however large A's backlog of tasks
  // needing more than a pass, B is served in every pass from its first turn on.
  assert.equal(bPasses.length, 4);
  assert.ok(bPasses[0] <= 2 && bPasses.every((at, i) => i === 0 || at - bPasses[i - 1] <= 1), `B served at passes ${bPasses}`);
  assert.equal(s.db.prepare("SELECT count(*) FROM watch_job WHERE state != 'done'").pluck().get(), 0, "A's long tasks all finish too");
  assert.equal(s.db.prepare("SELECT max(attempts) FROM watch_job").pluck().get(), 1, "no attempt lost to the cuts");
});

test("among cut tasks of several agents, fairness still decides who goes first", () => {
  const s = setup();
  const enqueue = (key: string, agentId: string) => s.queue.enqueue({ kind: "long", key, payload: { agentId }, owner: "alice", runAfter: Date.now(), maxAttempts: 3 });
  enqueue("a-1", "agent-a");
  enqueue("a-2", "agent-a");
  enqueue("b-1", "agent-b");
  const first = s.queue.claim(["long"], 60_000)!;
  const second = s.queue.claim(["long"], 60_000)!;
  assert.deepEqual([first.key, second.key], ["a-1", "b-1"], "round robin between agents");
  for (const job of [first, second]) assert.ok(s.queue.wait(job, Date.now(), "cut", undefined, { fullPass: true }));
  // Both cut: the least recently served agent (A) goes first, then B, and only then A's other job.
  assert.equal(s.queue.claim(["long"], 60_000)?.key, "a-1");
  assert.equal(s.queue.claim(["long"], 60_000)?.key, "b-1");
  assert.equal(s.queue.claim(["long"], 60_000)?.key, "a-2", "unflagged jobs once the cut ones are claimed");
});

test("whole passes rotate between agents: a stubborn cut task of one agent never starves the others", () => {
  const s = setup();
  const enqueue = (key: string, agentId: string) => s.queue.enqueue({ kind: "evaluate-story", key, payload: { agentId }, owner: "alice", runAfter: Date.now(), maxAttempts: 9 });
  enqueue("a-1", "agent-a");
  for (const key of ["b-1", "b-2", "b-3"]) enqueue(key, "agent-b");
  // A's task is cut at the end of every pass (as the stubborn extraction on the Pi was): each pass starts with a
  // whole-pass claim, which goes to the agent least recently given a whole pass.
  const order: string[] = [];
  for (let pass = 0; pass < 5; pass++) {
    const job = s.queue.claim(["evaluate-story"], 60_000)!;
    order.push(job.key);
    if (job.key === "a-1") assert.ok(s.queue.wait(job, Date.now(), "cut", undefined, { fullPass: true }));
    else assert.ok(s.queue.complete(job));
  }
  assert.deepEqual(order, ["a-1", "b-1", "a-1", "b-2", "a-1"]);
});

test("the end of a pass serves other tasks, on its own turns, and never a task waiting for a whole pass", () => {
  const s = setup();
  const enqueue = (key: string, agentId: string) => s.queue.enqueue({ kind: "evaluate-story", key, payload: { agentId }, owner: "alice", runAfter: Date.now(), maxAttempts: 3 });
  for (const key of ["b-1", "a-1", "a-2", "b-2"]) enqueue(key, key.startsWith("a") ? "agent-a" : "agent-b");
  // Pass 1: the whole pass goes to B (created first); at its end, A's task starts, and is cut.
  const b1 = s.queue.claim(["evaluate-story"], 60_000)!;
  assert.equal(b1.key, "b-1");
  assert.ok(s.queue.complete(b1));
  const a1 = s.queue.claim(["evaluate-story"], 60_000, [], { fullPass: false })!;
  assert.equal(a1.key, "a-1");
  assert.ok(s.queue.wait(a1, Date.now(), "cut", undefined, { fullPass: true }));
  // Pass 2: A has not had a whole pass yet: it gets this one, for its cut task first.
  assert.equal(s.queue.claim(["evaluate-story"], 60_000)?.key, "a-1");
  // The rest of the pass rotates on its own turns (A was served there last), never on a task needing a whole pass.
  assert.equal(s.queue.claim(["evaluate-story"], 60_000, [], { fullPass: false })?.key, "b-2");
  assert.equal(s.queue.claim(["evaluate-story"], 60_000, [], { fullPass: false })?.key, "a-2");
});

test("an agent's work outside the model never spends its turn at the model", () => {
  const s = setup();
  const enqueue = (kind: string, key: string, agentId: string) => s.queue.enqueue({ kind, key, payload: { agentId }, owner: "alice", runAfter: Date.now(), maxAttempts: 3 });
  for (const key of ["a-1", "a-2"]) enqueue("evaluate-story", key, "agent-a");
  for (const key of ["b-1", "b-2"]) enqueue("evaluate-story", key, "agent-b");
  for (const key of ["c-1", "c-2", "c-3"]) enqueue("collect-source", key, "agent-b");
  const take = (kinds: string[]) => { const job = s.queue.claim(kinds, 60_000, [], { fullPass: false })!; assert.ok(s.queue.complete(job)); return job.key; };
  assert.equal(take(["evaluate-story"]), "a-1");
  // B collects while the model is busy (as a Pi pass does): those turns are not turns at the model.
  assert.deepEqual([take(["collect-source"]), take(["collect-source"]), take(["collect-source"])], ["c-1", "c-2", "c-3"]);
  assert.deepEqual([take(["evaluate-story"]), take(["evaluate-story"]), take(["evaluate-story"])], ["b-1", "a-2", "b-2"]);
});

test("a task of an inference kind that does not call the model gives its turn at the model back", async t => {
  const s = setup();
  const ollama = await slowOllama(t, 10);
  assert.ok(ollama.binding.ok);
  const binding = ollama.binding;
  const order: string[] = [];
  const handlers: Record<string, Handler> = {
    "evaluate-story": async job => {
      order.push(job.key);
      // As an evaluation stopped by its guards (no usable content) before any inference.
      if (!job.key.endsWith("guarded")) await binding.inference.complete({ model: "qwen3:1.7b", system: "s", prompt: "p", stage: "relevance" });
      return { status: "done" };
    },
  };
  handlers.quick = async job => { order.push(job.key); return { status: "done" }; };
  const enqueue = (key: string, agentId: string, kind = "evaluate-story") => s.queue.enqueue({ kind, key, payload: { agentId }, owner: "alice", runAfter: Date.now(), maxAttempts: 3 });
  // B was served at the model earlier; the pass starts with other work.
  enqueue("b-0", "agent-b");
  assert.ok(s.queue.complete(s.queue.claim(["evaluate-story"], 60_000, [], { fullPass: false })!));
  enqueue("quick", "agent-c", "quick"); enqueue("a-guarded", "agent-a"); enqueue("b-1", "agent-b"); enqueue("a-1", "agent-a");
  await drainJobs({ queue: s.queue, handlers, control: s.control });
  // Without the turn given back, B would come before A's second task.
  assert.deepEqual(order, ["quick", "a-guarded", "a-1", "b-1"]);
  const ledger = new Map(s.db.prepare<[], { fair_key: string; served: number }>("SELECT fair_key, served FROM watch_fairness").all().map(row => [row.fair_key, row.served]));
  assert.deepEqual([ledger.get("llm:agent:agent-a"), ledger.get("llm:agent:agent-b")], [1, 2], "the guarded task's turn was given back");
});

test("a task that fails for good no longer waits for a whole pass", () => {
  const s = setup();
  s.queue.enqueue({ kind: "long", key: "k", payload: { agentId: "agent-a" }, owner: "alice", runAfter: Date.now(), maxAttempts: 1 });
  const job = s.queue.claim(["long"], 60_000)!;
  assert.ok(s.queue.fail(job, new Error("too long"), { fullPass: true }));
  const row = s.queue.get("k")!;
  assert.deepEqual([row.state, row.fullPass], ["failed", false]);
});

test("a stop request for the worker process stops running tasks without consuming an attempt, even with the whole pass", async t => {
  const s = setup();
  const ollama = await slowOllama(t, 5_000);
  assert.ok(ollama.binding.ok);
  const binding = ollama.binding;
  const handlers: Record<string, Handler> = { infer: async () => { await step("relevance", "Pertinence", () => binding.inference.complete({ model: "qwen3:1.7b", system: "s", prompt: "p", stage: "relevance" })); return { status: "done" }; } };
  s.enqueue("infer", "infer", undefined, 1);
  s.enqueue("infer", "later", undefined, 1);
  const shutdown = new AbortController();
  setTimeout(() => shutdown.abort(), 200);
  const started = Date.now();
  const summary = await drainJobs({ queue: s.queue, handlers, control: s.control, passEnd: Date.now() + 60_000, shutdown: shutdown.signal });
  assert.ok(Date.now() - started < 1_500);
  assert.equal(summary.interrupted, 1);
  assert.ok(summary.stopMs < 1_000, `stopping took ${summary.stopMs} ms`);
  await sleep(50);
  assert.equal(ollama.calls[0].closedEarly, true);
  assert.equal(ollama.calls.length, 1, "nothing else started after the stop request");
  const job = s.job("infer");
  assert.deepEqual([job.state, job.attempts, job.fullPass], ["pending", 0, true]);
  assert.equal(s.job("later").attempts, 0);
});

test("after a crash of the worker process, the task resumes from its validated stages in a new process", async t => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "xi-restart-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "xi.sqlite");
  // Validated stages are persisted with the task's data (as evaluation stages are), not in the process.
  const open = () => {
    const db = new Database(file);
    db.exec("CREATE TABLE IF NOT EXISTS stage (job TEXT, name TEXT, PRIMARY KEY (job, name))");
    migrateRunSteps(db);
    const queue = createJobQueue(db);
    const control: DrainControl = { db, admit: async () => ({ allowed: true, deadline: null, trigger: "calendar" }), owner: async () => "alice" };
    return { db, queue, control };
  };
  const ran: string[] = [];
  const handler = (db: Database.Database, crashAfter?: string): Handler => async job => {
    for (const name of ["relevance", "extraction", "verification"]) {
      if (db.prepare("SELECT 1 FROM stage WHERE job = ? AND name = ?").get(job.id, name)) continue;
      ran.push(name);
      await sleep(20);
      db.prepare("INSERT INTO stage VALUES (?, ?)").run(job.id, name);
      if (name === crashAfter) await new Promise(() => {}); // the process dies here: nothing else happens
    }
    return { status: "done" };
  };
  // Process 1: relevance validated, then the process is killed (SIGKILL: no handler, no write, lease left).
  const p1 = open();
  p1.queue.enqueue({ kind: "evaluate", key: "story", payload: { agentId: "agent" }, owner: "alice", runAfter: Date.now(), maxAttempts: 3 });
  void drainJobs({ queue: p1.queue, handlers: { evaluate: handler(p1.db, "relevance") }, control: p1.control, leaseMs: 300 });
  await sleep(150);
  assert.equal(p1.queue.get("story")!.state, "running");
  p1.db.close();
  // Process 2, after the lease expired: the task resumes after relevance, under a new attempt.
  await sleep(300);
  const p2 = open();
  t.after(() => p2.db.close());
  await drainJobs({ queue: p2.queue, handlers: { evaluate: handler(p2.db) }, control: p2.control });
  assert.deepEqual(ran, ["relevance", "extraction", "verification"], "relevance is not redone");
  const job = p2.queue.get("story")!;
  assert.deepEqual([job.state, job.attempts], ["done", 2]);
  const runs = p2.db.prepare("SELECT status FROM xiagent_run WHERE job_id = ? ORDER BY attempt").pluck().all(job.id);
  assert.deepEqual(runs, ["interrupted", "done"], "the killed attempt is recorded as interrupted, not lost");
});
