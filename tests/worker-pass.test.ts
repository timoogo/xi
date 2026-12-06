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
