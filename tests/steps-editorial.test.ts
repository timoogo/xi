import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { createAccountStore } from "../src/lib/accounts/store";
import { DEFAULT_WATCH_POLICY } from "../src/lib/accounts/types";
import { createPublicationStore } from "../src/lib/publications/store";
import { openVault } from "../src/lib/publications/vault";
import { createTopicStore } from "../src/lib/topics/store";
import { draftHandler } from "../src/lib/watch/drafting";
import { evaluateHandler, migrateWatchCandidates } from "../src/lib/watch/evaluate";
import { InferenceOutputError, type ChatRequest } from "../src/lib/watch/inference";
import { finishRun, migrateOrchestrator, startRun } from "../src/lib/watch/orchestrator";
import { createSourceStore } from "../src/lib/watch/sources";
import { runSteps, withSteps } from "../src/lib/watch/steps";
import { recordEntries } from "../src/lib/watch/stories";
import type { Handler } from "../src/lib/watch/worker";
import { HELD_REASONS } from "../src/lib/xiagents/outcomes";
import { bindTo } from "./helpers/llm";

/** Recognizable model text: it must never reach a recorded step. */
const SECRET = "JUSTIFICATION-SECRETE-ZORGLUB";
const CLOCK = Date.parse("2026-01-15T12:00:00Z");
const completeSummary = (summary: string) => `${summary} ${Array.from({ length: 6 }, (_, index) => `dossier ${createHash("sha1").update(summary).digest("hex")} repère ${index}`).join(" ")}`;
const label = (prompt: string, publisher: string) => new RegExp(`\\[(I\\d+)\\] ${publisher}`).exec(prompt)?.[1] ?? "I99";

function fake(script: (stage: string, prompt: string) => unknown) {
  const stages: string[] = [];
  return { stages, inference: { async complete({ prompt, stage }: ChatRequest) { stages.push(String(stage)); return JSON.stringify(script(String(stage), prompt)); } } };
}

async function world(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "xi-steps-editorial-"));
  const db = new Database(join(root, "app.sqlite"));
  t.after(async () => { db.close(); await rm(root, { recursive: true, force: true }); });
  const vault = await openVault(root);
  const topics = createTopicStore({ vault, db });
  const accounts = createAccountStore({ vault, db, topics });
  const sources = createSourceStore({ vault, topics });
  const publications = createPublicationStore({ vault, db });
  const run = await topics.propose("alice", "Politique");
  await topics.confirm("alice", run.id, { tag: "politiks", name: "Politiks", description: "Test", scope: "Vie politique française.", parentId: null, relatedIds: [] }, true);
  const topicId = run.topicId;
  const proposed = await accounts.propose("alice", topicId);
  const ready = await accounts.resume("alice", proposed.id);
  await accounts.confirm("alice", ready.id, { ...ready.draft!, modelRef: "modele-local" }, true);
  const agentId = ready.accountId;
  await accounts.setWatchPolicy("alice", agentId, { revision: null, policy: { ...DEFAULT_WATCH_POLICY, enabled: true } });
  migrateWatchCandidates(db);
  migrateOrchestrator(db);
  const approved = async (url: string, publisher: string) => {
    const { source } = await sources.propose("alice", { url, kind: "feed", site: null, publisher, topicIds: [topicId], reliability: { level: "inconnue", reasons: [], estimated: true } }, "alice");
    return sources.decide("alice", source.id, { action: "approve", revision: source.revision });
  };
  /** One story told by two independent sources (fictitious news). */
  const story = async () => {
    const quotidien = await approved("https://quotidien.example/rss", "Le Quotidien");
    const journal = await approved("https://journal.example/rss", "Le Journal");
    const add = (source: { id: string; publisher: string; topicIds: string[] }, title: string, summary: string) =>
      recordEntries(db, { owner: "alice", source: { ...source, ownerGroup: null }, entries: [{ url: `https://example.org/${randomUUID()}`, guid: null, title, summary: completeSummary(summary), publishedAt: new Date(CLOCK).toISOString(), author: null, credits: [], links: [] }], now: CLOCK });
    add(quotidien, "Le Parlement adopte la réforme des retraites", "Le Parlement a définitivement adopté jeudi la réforme des retraites.");
    add(journal, "Réforme des retraites : vote définitif du Parlement", "Les parlementaires ont définitivement adopté jeudi la réforme des retraites.");
    const row = db.prepare("SELECT id, item_count FROM watch_story ORDER BY item_count DESC LIMIT 1").get() as { id: string; item_count: number };
    return { storyId: row.id, version: row.item_count };
  };
  const job = (kind: string, payload: Record<string, unknown>) => ({ id: randomUUID(), kind, key: "k", payload: { agentId, ...payload }, state: "running" as const, runAfter: 0, attempts: 1, maxAttempts: 3, leaseToken: "t", leaseUntil: 0, lastError: null, result: null, createdAt: 0, updatedAt: 0 });
  /** One worker attempt with history: the handler runs with its steps bound to the attempt. */
  const attempt = async (handler: Handler, value: ReturnType<typeof job>) => {
    const runId = startRun(db, { id: `${value.id}:1`, jobId: value.id, agentId, owner: "alice", kind: value.kind, trigger: "manual", attempt: 1, maxAttempts: 3 }, CLOCK);
    try {
      const result = await withSteps(db, runId, 1, () => CLOCK, () => handler(value));
      finishRun(db, runId, "done", CLOCK, { result: result.status === "done" ? result.result : undefined });
      return { result, error: null, steps: runSteps(db, [runId]).get(runId) ?? [] };
    } catch (error) {
      finishRun(db, runId, "failed", CLOCK, { error: "x" });
      return { result: null, error, steps: runSteps(db, [runId]).get(runId) ?? [] };
    }
  };
  const evaluate = (model: ReturnType<typeof fake>) => evaluateHandler({ db, accounts, topics, publications, sources, llm: bindTo(model.inference), now: () => CLOCK });
  const draft = (model: ReturnType<typeof fake>) => draftHandler({ db, accounts, topics, publications, llm: bindTo(model.inference), now: () => CLOCK });
  return { db, topicId, agentId, story, job, attempt, evaluate, draft };
}

const relevant = { relevant: true, score: 0.9, topic: "T1", justification: SECRET, outOfScope: [] };
const extraction = (prompt: string) => ({
  claims: [{ text: `Le Parlement a adopté la réforme. ${SECRET}`, kind: "fact", attribution: null, evidence: [
    { item: label(prompt, "Le Quotidien"), quote: "Le Parlement a définitivement adopté jeudi la réforme des retraites" },
    { item: label(prompt, "Le Journal"), quote: "Les parlementaires ont définitivement adopté jeudi la réforme des retraites" },
  ] }],
  contradictions: [], impact: { score: 0.8, reasons: [SECRET] },
});
const shape = (steps: { key: string; state: string }[]) => steps.map(item => [item.key, item.state]);

test("evaluation steps: accepted path with real dependencies, safe results only", { timeout: 30_000 }, async t => {
  const w = await world(t);
  const { storyId, version } = await w.story();
  const model = fake((stage, prompt) => stage === "relevance" ? relevant : extraction(prompt));
  const { result, steps } = await w.attempt(w.evaluate(model), w.job("evaluate-story", { storyId, version }));
  assert.equal((result as { result: { outcome: string } }).result.outcome, "accepted");
  // No near story (merge decided without the model), no earlier publication (novelty too).
  assert.deepEqual(shape(steps), [["guards", "done"], ["binding", "done"], ["evidence", "done"], ["relevance", "done"], ["merge", "done"], ["novelty", "done"], ["topic-evidence", "done"], ["extraction", "done"], ["verification", "done"], ["importance", "done"], ["rivals", "done"]]);
  assert.deepEqual(model.stages, ["relevance", "extraction"]);
  const byKey = new Map(steps.map(item => [item.key, item]));
  assert.deepEqual(byKey.get("extraction")!.dependsOn, ["topic-evidence"]);
  assert.deepEqual(byKey.get("verification")!.dependsOn, ["extraction", "topic-evidence"]);
  assert.deepEqual(byKey.get("relevance")!.result, { score: 0.9, relevant: true, topicId: w.topicId, topics: 1 });
  assert.deepEqual(byKey.get("extraction")!.result, { claims: 1, contradictions: 0, impact: 0.8 });
  assert.deepEqual(byKey.get("merge")!.result, { near: 0, merged: false });
  assert.deepEqual(byKey.get("novelty")!.result, { references: 0, kind: "new", score: 1, related: false });
  assert.equal(byKey.get("verification")!.result!.corroborated, 1);
  assert.equal(byKey.get("verification")!.result!.level, "verified");
  assert.equal(typeof byKey.get("importance")!.result!.lane, "string");
  assert.doesNotMatch(JSON.stringify(steps), new RegExp(SECRET));
  assert.doesNotMatch(JSON.stringify(steps), /https?:\/\//);
});

test("evaluation steps: an out-of-scope story is refused with a fixed reason; a guard refusal stops early", { timeout: 30_000 }, async t => {
  const w = await world(t);
  const { storyId, version } = await w.story();
  const model = fake(() => ({ relevant: false, score: 0.1, topic: null, justification: SECRET, outOfScope: [SECRET] }));
  const { result, steps } = await w.attempt(w.evaluate(model), w.job("evaluate-story", { storyId, version }));
  assert.equal((result as { result: { outcome: string } }).result.outcome, "rejected");
  assert.deepEqual(shape(steps), [["guards", "done"], ["binding", "done"], ["evidence", "done"], ["relevance", "refused"]]);
  assert.match(steps.at(-1)!.reason!, /^Hors périmètre du ΞAgent \(pertinence 0\.1/);
  assert.doesNotMatch(JSON.stringify(steps), new RegExp(SECRET));
  // The same version again: refused by the guards, nothing else runs.
  const again = await w.attempt(w.evaluate(model), w.job("evaluate-story", { storyId, version }));
  assert.deepEqual(shape(again.steps), [["guards", "refused"]]);
  assert.equal(again.steps[0].result!.code, "already-evaluated");
  const outdated = await w.attempt(w.evaluate(model), w.job("evaluate-story", { storyId, version: version + 5 }));
  assert.deepEqual([shape(outdated.steps), outdated.steps[0].result], [[["guards", "refused"]], { code: "outdated" }]);
});

test("evaluation steps: a failure inside an inference step marks it failed and is rethrown", { timeout: 30_000 }, async t => {
  const w = await world(t);
  const { storyId, version } = await w.story();
  const model = fake(stage => {
    if (stage === "relevance") return relevant;
    throw new InferenceOutputError(`Réponse invalide : ${SECRET}`, "schema");
  });
  const { error, steps } = await w.attempt(w.evaluate(model), w.job("evaluate-story", { storyId, version }));
  assert.ok(error instanceof InferenceOutputError);
  assert.deepEqual(shape(steps).at(-1), ["extraction", "failed"]);
  assert.equal(steps.at(-1)!.reason, "Réponse du modèle refusée (format ou schéma invalide).");
  assert.doesNotMatch(JSON.stringify(steps), new RegExp(SECRET));
  // The next attempt reuses the stored relevance.
  const model2 = fake((stage, prompt) => stage === "relevance" ? relevant : extraction(prompt));
  const resumed = await w.attempt(w.evaluate(model2), w.job("evaluate-story", { storyId, version }));
  const relevance = resumed.steps.find(item => item.key === "relevance")!;
  assert.deepEqual([relevance.state, relevance.reason], ["skipped", "Résultat de pertinence réutilisé (reprise)."]);
  assert.deepEqual(model2.stages, ["extraction"]);
});

/** An accepted candidate with its claims, as evaluation leaves it. */
function candidate(w: Awaited<ReturnType<typeof world>>, storyId: string, version: number, status: string) {
  const items = w.db.prepare("SELECT id, publisher FROM watch_item WHERE story_id = ? ORDER BY publisher DESC").all(storyId) as { id: string; publisher: string }[];
  w.db.prepare("INSERT INTO watch_candidate (agent_id, story_id, owner, story_version, status, stage, lane, topic_id, relevance, novelty, novelty_kind, importance, reason, data, model, prompt_version, created_at, updated_at) VALUES (?, ?, 'alice', ?, 'accepted', 'done', 'night', ?, 0.9, 1, 'new', 0.7, 'Vérifié.', '{}', 'modele-local', 'veille-3.1', ?, ?)")
    .run(w.agentId, storyId, version, w.topicId, CLOCK, CLOCK);
  w.db.prepare("INSERT INTO watch_claim VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(randomUUID(), w.agentId, storyId, 0, "Le Parlement a définitivement adopté la réforme des retraites jeudi.", "fact", null, status, "Vérifié.",
    JSON.stringify({ quotes: [
      { itemId: items[0].id, label: "I1", publisher: items[0].publisher, quote: "Le Parlement a définitivement adopté jeudi la réforme des retraites", lineage: 0, official: false, url: "https://x.example" },
      { itemId: items[1].id, label: "I2", publisher: items[1].publisher, quote: "Les parlementaires ont définitivement adopté jeudi la réforme des retraites", lineage: 1, official: false, url: "https://y.example" },
    ], rejectedQuotes: 0 }), 2);
}

test("drafting steps: a saved draft, a normal held code and an attention held code", { timeout: 30_000 }, async t => {
  const w = await world(t);
  const { storyId, version } = await w.story();
  candidate(w, storyId, version, "corroborated");
  const good = fake(stage => stage === "consistency" ? { messages: [{ index: 1, supported: true, problems: [] }] }
    : { format: "post", summary: "Le Parlement a adopté la réforme des retraites.", messages: [{ text: "Le Parlement a définitivement adopté jeudi la réforme des retraites.", claims: ["A1"] }] });
  const drafted = await w.attempt(w.draft(good), w.job("draft-candidate", { storyId, version }));
  assert.equal((drafted.result as { result: { outcome: string } }).result.outcome, "drafted");
  assert.deepEqual(shape(drafted.steps), [["guards", "done"], ["binding", "done"], ["limits", "done"], ["claims", "done"], ["context", "done"], ["draft-1", "done"], ["final-checks", "done"], ["save", "done"]]);
  const save = drafted.steps.at(-1)!;
  assert.deepEqual([save.result!.format, save.result!.messages, typeof save.result!.draftId], ["post", 1, "string"]);
  assert.deepEqual(drafted.steps.find(item => item.key === "draft-1")!.result, { format: "post", messages: 1, problems: 0, forcePost: false, reviewed: true });

  // Normal refusal: no established claim (single voice).
  const { storyId: s2, version: v2 } = await (async () => {
    w.db.prepare("UPDATE watch_claim SET status = 'single-source' WHERE story_id = ?").run(storyId);
    w.db.prepare("UPDATE watch_candidate SET status = 'accepted', data = '{}' WHERE story_id = ?").run(storyId);
    return { storyId, version };
  })();
  const none = await w.attempt(w.draft(good), w.job("draft-candidate", { storyId: s2, version: v2 }));
  assert.deepEqual((none.result as { result: unknown }).result, { outcome: "held", reason: "no-established-claim", llm: { model: "modele-local", instance: "Instance de test", instanceSource: "global" } });
  const claims = none.steps.at(-1)!;
  assert.deepEqual([claims.key, claims.state, claims.reason, claims.result!.code], ["claims", "refused", HELD_REASONS["no-established-claim"].label, "no-established-claim"]);

  // Attention: the model never writes a compliant text (consistency problems are model text: counted, never copied).
  w.db.prepare("UPDATE watch_claim SET status = 'corroborated' WHERE story_id = ?").run(storyId);
  w.db.prepare("UPDATE watch_candidate SET status = 'accepted', data = '{}' WHERE story_id = ?").run(storyId);
  const bad = fake(stage => stage === "consistency" ? { messages: [{ index: 1, supported: false, problems: [SECRET] }] }
    : { format: "post", summary: "Le Parlement a adopté la réforme des retraites.", messages: [{ text: "Le Parlement a définitivement adopté jeudi la réforme des retraites.", claims: ["A1"] }] });
  const blocked = await w.attempt(w.draft(bad), w.job("draft-candidate", { storyId, version }));
  assert.equal((blocked.result as { result: { reason: string } }).result.reason, "non-compliant");
  assert.deepEqual(shape(blocked.steps), [["guards", "done"], ["binding", "done"], ["limits", "done"], ["claims", "done"], ["context", "done"], ["draft-1", "warning"], ["draft-2", "warning"], ["draft-3", "warning"], ["final-checks", "warning"]]);
  assert.deepEqual(blocked.steps.find(item => item.key === "draft-2")!.dependsOn, ["claims", "context", "draft-1"]);
  assert.equal(blocked.steps.find(item => item.key === "draft-1")!.result!.problems, 1);
  assert.deepEqual([blocked.steps.at(-1)!.reason, blocked.steps.at(-1)!.result], [HELD_REASONS["non-compliant"].label, { code: "non-compliant" }]);
  // The candidate keeps its detailed human reason.
  assert.match((w.db.prepare("SELECT reason FROM watch_candidate WHERE story_id = ?").get(storyId) as { reason: string }).reason, /^Rédaction non conforme après 3 essai/);
  assert.doesNotMatch(JSON.stringify([drafted.steps, none.steps, blocked.steps]), new RegExp(SECRET));
});
