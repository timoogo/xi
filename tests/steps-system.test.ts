import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { BUILTIN_PRESETS } from "../src/lib/accounts/types";
import { DEFAULT_BLOUB_CONFIG } from "../src/lib/bloub/config";
import { KNOWLEDGE_TASK } from "../src/lib/konstruktor/knowledge";
import { IDEA_STEPS, stepMessage } from "../src/lib/konstruktor/idea-steps";
import { openVault } from "../src/lib/publications/vault";
import { createTopicStore } from "../src/lib/topics/store";
import { createTopicRelationStore } from "../src/lib/topics/relations";
import { observeBinding } from "../src/lib/watch/events";
import type { LLMBinding } from "../src/lib/watch/llm-binding";
import { finishRun, migrateOrchestrator, startRun } from "../src/lib/watch/orchestrator";
import { runSteps, withSteps, type RunStep } from "../src/lib/watch/steps";
import { json, model, seed, setup } from "./helpers/konstruktor";
import { world } from "./helpers/publish-world";

const shape = (steps: RunStep[]) => steps.map(item => [item.key, item.state, item.dependsOn]);
const byKey = (steps: RunStep[]) => new Map(steps.map(item => [item.key, item]));
/** Steps of every attempt of the system tasks named `task`, in order. */
function taskSteps(db: Database.Database, task: string) {
  const ids = (db.prepare("SELECT r.id FROM xiagent_run r JOIN watch_job j ON j.id = r.job_id WHERE json_extract(j.payload, '$.task') = ? ORDER BY r.started_at, r.attempt").all(task) as { id: string }[]).map(row => row.id);
  const steps = runSteps(db, ids);
  return ids.flatMap(id => steps.get(id) ?? []);
}
const noText = (steps: RunStep[], texts: string[]) => { const raw = JSON.stringify(steps); for (const value of texts) assert.ok(!raw.includes(value), `« ${value} » is not in the steps`); };

// ---------------------------------------------------------------- publication-knowledge

async function knowledgeWorld(t: import("node:test").TestContext) {
  const path = await mkdtemp(join(tmpdir(), "xi-steps-knowledge-"));
  const db = new Database(":memory:");
  t.after(async () => { db.close(); await rm(path, { recursive: true, force: true }); });
  migrateOrchestrator(db);
  const vault = await openVault(path);
  const topics = createTopicStore({ vault, db });
  const id = randomUUID(), agent = randomUUID();
  const quote = "La mission Perseverance observe la région Tinga.";
  const publication = { id, authorId: agent, status: "published", revision: "revision-1", contentRevision: "revision-1", summary: "", messages: [{ body: quote }], sources: [] };
  const publications = { ensureIndexed: async () => {}, agentPublications: () => [{ id, test: false }], get: async () => publication };
  const accounts = { watchAgents: async () => [{ id: agent, owner: "alice" }] };
  const relations = createTopicRelationStore({ vault, db, topics, readable: async viewer => viewer === "alice" ? new Set([id]) : new Set() });
  const answer = { concepts: [{ name: "Perseverance" }, { name: "Tinga" }, { name: "Imaginaire" }], relations: [{ from: "Perseverance", link: "observe la région", to: "Tinga", type: "related_to", confidence: 0.8 }] };
  const fake = (name: string): LLMBinding => ({ ok: true, resolved: { model: name, options: { timeoutMs: 60_000 } }, inference: { complete: async () => JSON.stringify(answer) } } as never);
  let attempt = 0;
  const run = async (services: Record<string, unknown>, llm: () => LLMBinding) => {
    const runId = startRun(db, { id: `knowledge:${++attempt}`, jobId: "knowledge", agentId: null, owner: "alice", kind: "system-task", trigger: "manual", attempt: 1, maxAttempts: 3 }, Date.now());
    const result = await withSteps(db, runId, 1, Date.now, () => KNOWLEDGE_TASK.run({ owner: "alice", input: { publication: id, agent, revision: "revision-1" }, services: { db, topics, accounts, publications, relations, ...services }, llm, log: () => {}, jobId: runId, now: Date.now } as never));
    finishRun(db, runId, "done", Date.now());
    return { result, steps: runSteps(db, [runId]).get(runId) ?? [] };
  };
  return { db, publication, fake, run, publications };
}

test("publication-knowledge: real stages with counts, the observed model on the extraction, no concept name", { timeout: 20_000 }, async t => {
  const w = await knowledgeWorld(t);
  const { result, steps } = await w.run({}, () => observeBinding(w.fake("qwen-knowledge")));
  assert.equal((result as { outcome: string }).outcome, "done");
  assert.deepEqual(shape(steps), [
    ["load", "done", []], ["binding", "done", ["load"]], ["concepts", "done", ["load", "binding"]], ["screening", "done", ["load", "concepts"]],
    ["recheck", "done", ["load"]], ["resolve", "done", ["screening", "recheck"]], ["relations", "done", ["load", "screening", "resolve"]],
    ["retract", "done", ["relations"]], ["persist", "done", ["load", "resolve", "relations"]],
  ]);
  const step = byKey(steps);
  assert.equal(step.get("concepts")!.model, "qwen-knowledge");
  assert.equal(step.get("load")!.model, null);
  assert.deepEqual(step.get("concepts")!.result, { concepts: 3, relations: 1 });
  assert.deepEqual(step.get("screening")!.result, { concepts: 2, relations: 1, rejected: 1 });
  assert.deepEqual(step.get("resolve")!.result, { concepts: 2, reused: 0, created: 2 });
  assert.deepEqual(step.get("relations")!.result, { proposed: 0, validated: 1, kept: 0 });
  assert.deepEqual(step.get("retract")!.result, { withdrawn: 0 });
  assert.deepEqual(step.get("persist")!.result, { reportSaved: true, concepts: 2 });
  noText(steps, ["Perseverance", "Tinga", "Imaginaire", "observe la région"]);

  // The agent's own binding (services.agentLLM, not observed by the caller) also attaches its model.
  const again = await w.run({ agentLLM: () => w.fake("agent-model") }, () => { throw new Error("default binding unused"); });
  assert.equal(byKey(again.steps).get("concepts")!.model, "agent-model");
  assert.deepEqual(byKey(again.steps).get("resolve")!.result, { concepts: 2, reused: 2, created: 0 });
});

test("publication-knowledge: an outdated publication is refused before or after the inference", { timeout: 20_000 }, async t => {
  const w = await knowledgeWorld(t);
  const changed = { ...w.publication, contentRevision: "revision-2" };
  const before = await w.run({ publications: { ...w.publications, get: async () => changed } }, () => observeBinding(w.fake("qwen-knowledge")));
  assert.deepEqual(before.result, { outcome: "obsolete" });
  assert.deepEqual(shape(before.steps), [["load", "refused", []]]);
  assert.equal(before.steps[0].reason, "Publication modifiée ou retirée depuis la planification : ignorée.");

  let reads = 0;
  const during = await w.run({ publications: { ...w.publications, get: async () => ++reads === 1 ? w.publication : changed } }, () => observeBinding(w.fake("qwen-knowledge")));
  assert.deepEqual(during.result, { outcome: "obsolete" });
  assert.deepEqual(during.steps.map(item => [item.key, item.state]), [["load", "done"], ["binding", "done"], ["concepts", "done"], ["screening", "done"], ["recheck", "refused"]]);
  assert.equal(during.steps.at(-1)!.reason, "Publication modifiée pendant l’analyse : rien n’est enregistré.");
});

// ---------------------------------------------------------------- plan-idea

test("plan-idea: the recorded steps carry IDEA_STEPS keys and labels, the legacy log lines stay", { timeout: 30_000 }, async t => {
  const answer = {
    topics: [
      { name: "Exosquelettes pour la mobilité", scope: "Actualité : exosquelettes.", domain: "Autonomie et handicap" },
      { name: "Robotique d’assistance aux personnes handicapées", scope: "Actualité : robotique.", domain: "Autonomie et handicap" },
      { name: "Interfaces cerveau-machine pour la rééducation motrice", scope: "Actualité : interfaces.", domain: "Neurotechnologies médicales" },
    ],
    domains: [{ name: "Autonomie et handicap", agent: "Libravie", description: "Veille autonomie." }, { name: "Neurotechnologies médicales", agent: "Neurolys", description: "Veille neurotechnologies." }],
  };
  const { binding } = model(() => json(answer));
  const app = await setup(t, binding);
  await seed(app);
  const requestId = randomUUID();
  await app.tasks.request("alice", "konstruktor", { requestId, task: "plan-idea", input: { text: "Robotique et neurotechnologies pour l’autonomie." } });
  await app.tasks.close();
  const request = app.tasks.get("alice", "konstruktor", requestId);
  assert.equal(request.state, "done", request.message ?? "");
  const steps = taskSteps(app.db, "plan-idea");
  assert.deepEqual(shape(steps), [["intent", "done", []], ["generate", "done", ["intent"]], ["match", "done", ["intent", "generate"]], ["check", "done", ["intent", "generate", "match"]]]);
  for (const item of steps) assert.equal(item.label, IDEA_STEPS.find(entry => entry.key === item.key)!.label);
  const step = byKey(steps);
  assert.equal(step.get("generate")!.model, "qwen-test");
  assert.equal(step.get("match")!.model, null, "no placement call: no model");
  assert.deepEqual(step.get("generate")!.result, { domains: 2, topics: 3, calls: 1 });
  assert.equal(step.get("check")!.result!.groups, 2);
  assert.equal(step.get("check")!.result!.newAgents, 2);
  noText(steps, ["Libravie", "Neurolys", "Exosquelettes", "Robotique", "neurotechnologies"]);
  // The legacy projection (idea-steps.ts) still reads its boundaries from the run logs.
  const messages = request.runs.at(-1)!.logs.map(log => log.message);
  for (const key of ["intent", "generate", "match", "check"] as const) {
    assert.ok(messages.indexOf(stepMessage(key, "en cours")) >= 0 && messages.indexOf(stepMessage(key, "en cours")) < messages.indexOf(stepMessage(key, "terminée")), key);
  }
});

// ---------------------------------------------------------------- review

async function reviewApp(t: import("node:test").TestContext, answer: () => string) {
  const { binding } = model(answer);
  const app = await setup(t, binding);
  await seed(app);
  const preset = BUILTIN_PRESETS[0];
  const { topic } = await app.topics.create("alice", randomUUID(), { tag: "nuit", name: "Nuit", description: "", scope: "Ciel nocturne", parentId: null, relatedIds: [] });
  await app.accounts.createAgent("alice", randomUUID(), {
    draft: { handle: "astro-nuit", name: "astro-nuit", description: "", primaryTopicId: topic.id, secondaryTopicIds: [], presetId: preset.id, presetVersion: preset.version, settings: preset.settings, active: true, modelRef: null, validationMode: "human" },
    profile: { perimeter: "Astronomie.", charter: "" }, bloub: DEFAULT_BLOUB_CONFIG, llm: { instanceId: randomUUID(), model: null, options: {} },
  });
  const request = await app.konstruktor.review("alice");
  await app.tasks.close();
  assert.equal(app.tasks.get("alice", "konstruktor", request.requestId).state, "done");
  return taskSteps(app.db, "review");
}

test("review: findings, recording, one step per model proposal with its outcome code only", { timeout: 30_000 }, async t => {
  const steps = await reviewApp(t, () => json({ reply: "Voici des sources-secrètes fiables.", proposal: { summary: "Ajouter des sources", sources: [{ url: "https://astro.example.org/feed.xml", rationale: "Flux spécialisé." }] } }));
  assert.deepEqual(shape(steps), [["findings", "done", []], ["record", "done", ["findings"]], ["suggestion-1", "done", ["record"]]]);
  const step = byKey(steps);
  assert.deepEqual(step.get("findings")!.result, { findings: 2 });
  assert.deepEqual(step.get("record")!.result, { created: 2, obsolete: 0 });
  assert.deepEqual(step.get("suggestion-1")!.result, { outcome: "proposal", kind: "no-sources" });
  assert.equal(step.get("suggestion-1")!.model, "qwen-test");
  noText(steps, ["sources-secrètes", "astro.example.org", "Ajouter des sources", "astro-nuit"]);
});

test("review: an unusable model answer is a warning with a fixed reason, the suggestion keeps its finding", { timeout: 30_000 }, async t => {
  const steps = await reviewApp(t, () => "pas du JSON secret-answer");
  const last = steps.at(-1)!;
  assert.deepEqual([last.key, last.state, last.result], ["suggestion-1", "warning", { outcome: "no-proposal", kind: "no-sources" }]);
  assert.match(last.reason!, /^Proposition non obtenue/);
  noText(steps, ["secret-answer"]);
});

// ---------------------------------------------------------------- converse

test("converse: context, model answer, stored reply", { timeout: 20_000 }, async t => {
  const { binding } = model(() => json({ reply: "Réponse-privée-du-modèle.", proposal: null }));
  const app = await setup(t, binding);
  const { agentId } = await seed(app);
  const sessionId = randomUUID();
  await app.konstruktor.open("alice", { id: sessionId, target: { type: "agent", id: agentId } });
  await app.konstruktor.send("alice", sessionId, { requestId: randomUUID(), text: "Message-privé-utilisateur" });
  await app.tasks.close();
  const steps = taskSteps(app.db, "converse");
  assert.deepEqual(shape(steps), [["context", "done", []], ["answer", "done", ["context"]], ["reply", "done", ["answer"]]]);
  assert.equal(byKey(steps).get("answer")!.model, "qwen-test");
  assert.deepEqual(byKey(steps).get("answer")!.result, { proposals: 0, questions: 0 });
  noText(steps, ["Réponse-privée", "Message-privé"]);
});

// ---------------------------------------------------------------- priority-arbiter decide

test("arbiter decide: request, freshness, binding, decision (priority only), stored decision", { timeout: 60_000 }, async t => {
  const w = await world(t);
  await w.drafted({ title: "Le Premier ministre démissionne", fact: "Le Premier ministre a présenté jeudi la démission de son gouvernement", importance: 0.95, lane: "immediate" });
  w.clock.now = Date.parse("2026-01-15T14:00:00Z");
  await w.run();
  const steps = taskSteps(w.db, "decide");
  assert.deepEqual(shape(steps), [["request", "done", []], ["freshness", "done", ["request"]], ["binding", "done", []], ["decision", "done", ["request", "binding"]], ["store", "done", ["request", "decision"]]]);
  const step = byKey(steps);
  assert.equal(step.get("decision")!.model, "qwen-test");
  assert.deepEqual(step.get("decision")!.result, { priority: true });
  assert.deepEqual(step.get("store")!.result, { priority: true, promptVersion: "arbitre-1.0" });
  noText(steps, ["Conséquences immédiates", "Portée nationale", "Premier ministre"]);
});
