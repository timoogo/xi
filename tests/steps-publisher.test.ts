import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type Database from "better-sqlite3";
import { finishRun, startRun } from "../src/lib/watch/orchestrator";
import { runSteps, withSteps, type RunStep } from "../src/lib/watch/steps";
import { MIN, world } from "./helpers/publish-world";

type W = Awaited<ReturnType<typeof world>>;
/** Model text and web content (justifications, titles, URLs) never reach the steps. */
const PRIVATE = /https?:\/\/|\.example|Conséquences immédiates|rien ne presse|Sénat|budget|Premier ministre/;
const job = (kind: string, payload: unknown) => ({ id: randomUUID(), kind, key: `${kind}:${randomUUID()}`, payload, state: "running" as const, runAfter: 0, attempts: 1, maxAttempts: 3, leaseToken: "t", leaseUntil: 0, lastError: null, result: null, createdAt: 0, updatedAt: 0 });
const shape = (steps: RunStep[]) => steps.map(item => [item.key, item.state, item.dependsOn]);

/** One handler call inside a recorded attempt. */
async function recorded(w: W, kind: string, payload: unknown) {
  const run = startRun(w.db, { id: `${kind}:${randomUUID()}`, jobId: kind, agentId: w.agentId, owner: "alice", kind, trigger: "manual", attempt: 1, maxAttempts: 3 }, w.clock.now);
  const value = await withSteps(w.db, run, 1, () => w.clock.now, () => w.handlers()[kind](job(kind, payload)));
  finishRun(w.db, run, "done", w.clock.now);
  const steps = runSteps(w.db, [run]).get(run) ?? [];
  assert.doesNotMatch(JSON.stringify(steps), PRIVATE);
  return { value, steps };
}
/** Steps of the worker's own attempts of one job kind, oldest first. */
function workerSteps(db: Database.Database, kind: string) {
  const runs = db.prepare<[string], { id: string }>("SELECT id FROM xiagent_run WHERE kind = ? ORDER BY started_at, attempt").all(kind).map(row => row.id);
  const steps = runSteps(db, runs);
  const all = runs.map(id => steps.get(id) ?? []);
  assert.doesNotMatch(JSON.stringify(all), PRIVATE);
  return all;
}

test("publication-window: eligibility, candidates, one checked publication per draft", { timeout: 60_000 }, async t => {
  const w = await world(t);
  await w.policy({ maxPerDay: 2, minIntervalMinutes: 30 });
  await w.drafted({ title: "Le Sénat adopte la loi sur l'eau", fact: "Le Sénat a adopté mardi la loi sur la gestion de l'eau", importance: 0.9 });
  await w.drafted({ title: "Le budget de la culture augmente", fact: "Le ministère de la Culture disposera de crédits accrus en 2027", importance: 0.7 });
  w.clock.now = w.slot(new Date(w.clock.now));

  w.settings.autoPublish = false;
  const off = await recorded(w, "publication-window", { agentId: w.agentId });
  assert.deepEqual(shape(off.steps), [["eligibility", "refused", []]]);
  assert.deepEqual(off.steps[0].result, { code: "agent-blocked" });
  w.settings.autoPublish = true;

  // The first one goes out; the second waits for the interval inside the window.
  const window = await recorded(w, "publication-window", { agentId: w.agentId });
  assert.equal(window.value.status, "wait");
  assert.deepEqual(shape(window.steps), [["eligibility", "done", []], ["candidates", "done", ["eligibility"]], ["publish-1", "done", ["candidates"]], ["publish-2", "waiting", ["candidates"]]]);
  assert.equal(window.steps[0].label, "Conditions de publication");
  assert.deepEqual(window.steps[1].result, { candidates: 2 });
  assert.deepEqual(window.steps[2].result, { outcome: "published", check: null, publication: "published" });
  assert.deepEqual(window.steps[3].result, { outcome: "deferred", check: "publication", publication: "blocked" });

  // Nothing left in the window (the second one still waits): an empty pass is refused at the candidates.
  w.db.prepare("UPDATE watch_candidate SET status = 'accepted' WHERE status = 'drafted'").run();
  const empty = await recorded(w, "publication-window", { agentId: w.agentId });
  assert.deepEqual(shape(empty.steps), [["eligibility", "done", []], ["candidates", "refused", ["eligibility"]]]);
});

test("publish-alert off-hours: candidate, checks, @arbitre solicited, verdict awaited, then the publication", { timeout: 60_000 }, async t => {
  const w = await world(t);
  const news = await w.drafted({ title: "Le Premier ministre démissionne", fact: "Le Premier ministre a présenté jeudi la démission de son gouvernement", importance: 0.95, lane: "immediate" });
  w.clock.now = Date.parse("2026-01-15T14:00:00Z");
  // First pass (called directly): the request is made, the verdict is awaited.
  const { value, steps: first } = await recorded(w, "publish-alert", { agentId: w.agentId, storyId: news.story });
  assert.equal(value.status, "wait");
  assert.deepEqual(shape(first), [["eligibility", "done", []], ["candidate", "done", ["eligibility"]], ["checks", "done", ["candidate"]], ["solicit", "done", ["checks"]], ["verdict", "waiting", ["solicit"]]]);
  assert.deepEqual(first[0].result, { circuit: "arbitration" });
  assert.deepEqual(first[2].result, { outcome: "ready", check: null, publication: null });
  // The worker: @arbitre decides, the alert (resumed under the same attempt id) publishes.
  await w.run();
  assert.equal(w.publications.agentPublications(w.agentId).filter(p => !p.test).length, 1);
  const second = workerSteps(w.db, "publish-alert").at(-1)!;
  assert.deepEqual(shape(second), [["eligibility", "done", []], ["candidate", "done", ["eligibility"]], ["verdict", "done", ["candidate"]], ["publish", "done", ["verdict"]]]);
  assert.equal(second[1].result?.existingRequest, true);
  assert.deepEqual(second[2].result, { verdict: "favorable" });
  assert.deepEqual(second[3].result, { outcome: "published", check: null, publication: "published" });
});

test("publish-alert refused by @arbitre: the verdict step is refused with the status code, never the justification", { timeout: 60_000 }, async t => {
  const w = await world(t);
  await w.drafted({ title: "Le Premier ministre démissionne", fact: "Le Premier ministre a présenté jeudi la démission de son gouvernement", importance: 0.95, lane: "immediate" });
  w.clock.now = Date.parse("2026-01-15T14:00:00Z");
  w.arbiter.answer = () => JSON.stringify({ priority: false, justification: "Important, mais rien ne presse avant la fenêtre habituelle.", criteria: ["Pas d’urgence datée"] });
  await w.run();
  const last = workerSteps(w.db, "publish-alert").at(-1)!;
  assert.deepEqual(shape(last).at(-1), ["verdict", "refused", ["candidate"]]);
  assert.deepEqual(last.at(-1)!.result, { verdict: "normal", status: "refused" });
  assert.equal(last.at(-1)!.reason, "Pas de décision favorable de @arbitre : circuit normal.");
});

test("publish-alert inside the calendar with the queue: refused at eligibility (queued)", { timeout: 60_000 }, async t => {
  const w = await world(t, "2026-01-15T12:00:00Z", { diffusion: "queue" });
  const news = await w.drafted({ title: "Le Premier ministre démissionne", fact: "Le Premier ministre a présenté jeudi la démission de son gouvernement", importance: 0.95, lane: "immediate" });
  w.clock.now = w.slot(new Date(w.clock.now)) + MIN;
  const queued = await recorded(w, "publish-alert", { agentId: w.agentId, storyId: news.story });
  assert.deepEqual(queued.value, { status: "done", result: { outcome: "queued", reason: "Dans le calendrier de publication : diffusée par la queue éditoriale." } });
  assert.deepEqual(shape(queued.steps), [["eligibility", "refused", []]]);
  assert.deepEqual(queued.steps[0].result, { code: "queued" });
});

test("weekly-review: eligibility, then the selection (refused without material)", { timeout: 60_000 }, async t => {
  const w = await world(t, "2026-01-11T03:30:00Z"); // Sunday 04:30 Paris
  const notAutonomous = await recorded(w, "weekly-review", { agentId: w.agentId });
  assert.deepEqual(shape(notAutonomous.steps), [["eligibility", "refused", []]]);
  assert.deepEqual(notAutonomous.steps[0].result, { code: "not-autonomous" });
  const { autonomyDomain } = await import("../src/lib/xiagents/autonomy");
  await w.accounts.patchAgentConfig("alice", w.agentId, autonomyDomain, { revision: null, set: { level: "autonomous" } });
  const empty = await recorded(w, "weekly-review", { agentId: w.agentId });
  assert.deepEqual(empty.value, { status: "done", result: { outcome: "no-material" } });
  assert.deepEqual(shape(empty.steps), [["eligibility", "done", []], ["selection", "refused", ["eligibility"]]]);
  const story = randomUUID();
  w.db.prepare("INSERT INTO watch_candidate (agent_id, story_id, owner, story_version, status, stage, lane, topic_id, relevance, novelty, novelty_kind, importance, reason, data, prompt_version, created_at, updated_at) VALUES (?, ?, 'alice', 2, 'accepted', 'done', 'weekly', ?, 0.8, 1, 'new', 0.4, 'Hebdo.', '{}', 'veille-3.1', ?, ?)")
    .run(w.agentId, story, w.topicId, w.clock.now - 60 * MIN, w.clock.now - 60 * MIN);
  const selected = await recorded(w, "weekly-review", { agentId: w.agentId });
  assert.deepEqual(selected.value, { status: "done", result: { outcome: "selected", selected: 1 } });
  assert.deepEqual(selected.steps[1].result, { selected: 1 });
  assert.equal(selected.steps[1].state, "done");
});
