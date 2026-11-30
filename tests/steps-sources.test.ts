import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import type { WatchAgent } from "../src/lib/accounts/types";
import { collectHandler, discoverHandler, migrateWatchCollection } from "../src/lib/watch/collect";
import { enrichItemHandler } from "../src/lib/watch/enrichment/service";
import { migrateWatchJobs, type Job } from "../src/lib/watch/jobs";
import { FetchError, type PoliteFetch } from "../src/lib/watch/net";
import { finishRun, migrateOrchestrator, startRun } from "../src/lib/watch/orchestrator";
import type { Source, SourceStore } from "../src/lib/watch/sources";
import { runSteps, withSteps, type RunStep } from "../src/lib/watch/steps";

const NOW = Date.parse("2026-11-28T12:00:00Z");
const SECRET = /secret-host|https?:\/\/|boom-secret/;

function world() {
  const db = new Database(":memory:");
  migrateOrchestrator(db);
  migrateWatchCollection(db);
  migrateWatchJobs(db);
  return db;
}
const job = (kind: string, payload: unknown): Job => ({
  id: `${kind}-1`, kind, key: `${kind}:1`, payload, state: "running", runAfter: NOW, attempts: 1, maxAttempts: 3,
  leaseToken: null, leaseUntil: null, lastError: null, result: null, createdAt: NOW, updatedAt: NOW, owner: "alice",
});
/** Runs one handler inside a recorded attempt and returns its result with its steps. */
async function recorded<T>(db: Database.Database, kind: string, work: () => Promise<T>) {
  const run = startRun(db, { id: `${kind}:${Math.random()}`, jobId: kind, agentId: null, owner: "alice", kind, trigger: "manual", attempt: 1, maxAttempts: 3 }, NOW);
  const value = await withSteps(db, run, 1, () => NOW, work);
  finishRun(db, run, "done", NOW);
  const steps = runSteps(db, [run]).get(run) ?? [];
  assert.doesNotMatch(JSON.stringify(steps), SECRET, "no URL, host or raw error message in steps");
  return { value, steps };
}
const shape = (steps: RunStep[]) => steps.map(item => [item.key, item.state, item.dependsOn]);

const source = (id: string, status: Source["status"] = "approved"): Source => ({
  id, owner: "alice", url: `https://${id}.secret-host.test/rss`, kind: "feed", status, publisher: `Pub ${id}`, ownerGroup: null,
  topicIds: ["topic-1"], pollMinutes: 30, site: null, api: null,
} as unknown as Source);
const store = (catalog: Source[]): SourceStore => ({
  get: async (_owner: string, id: string) => { const found = catalog.find(item => item.id === id); if (!found) throw new Error("absent"); return found; },
  list: async () => ({ sources: catalog, invalid: 0 }),
  propose: async (_owner: string, proposal: { url: string }) => {
    const created = { ...source(`p${catalog.length}`, "proposed"), url: proposal.url };
    catalog.push(created);
    return { source: created, created: true };
  },
} as unknown as SourceStore);
const rss = (links: string[]) => `<?xml version="1.0"?><rss version="2.0"><channel><title>Flux</title><link>https://secret-host.test/</link>${links.map((link, index) =>
  `<item><title>Article ${index}</title><link>https://secret-host.test/a/${index}?n=${Math.random()}</link><description>&lt;a href="${link}"&gt;lien&lt;/a&gt; texte</description></item>`).join("")}</channel></rss>`;
const respond = (body: string, status = 200) => (async (url: string) => ({ status, url, headers: { "content-type": "application/rss+xml" }, body: Buffer.from(body) })) as unknown as PoliteFetch;
const failing = (error: Error) => (async () => { throw error; }) as unknown as PoliteFetch;

test("collect-source: source, conditional fetch, parse and state steps", async () => {
  const db = world();
  const sources = store([source("s1"), source("gone", "rejected")]);
  const ok = await recorded(db, "collect-source", () => collectHandler({ db, sources, fetch: respond(rss(["https://cited.secret-host.test/x"])), now: () => NOW })(job("collect-source", { sourceId: "s1", owner: "alice" })));
  assert.equal((ok.value as { status: string }).status, "done");
  assert.deepEqual(shape(ok.steps), [["source", "done", []], ["fetch", "done", ["source"]], ["parse", "done", ["fetch"]], ["state", "done", ["fetch", "parse"]]]);
  assert.deepEqual(ok.steps[1].result, { httpStatus: 200, notModified: false });
  assert.deepEqual(ok.steps[2].result, { new: 1, seen: 0 });
  assert.deepEqual(ok.steps[3].result, { outcome: "ok", nextFetchMinutes: 30, consecutiveErrors: 0 });

  // Not collectable: refused, nothing else.
  const refused = await recorded(db, "collect-source", () => collectHandler({ db, sources, fetch: respond(""), now: () => NOW })(job("collect-source", { sourceId: "gone", owner: "alice" })));
  assert.deepEqual(shape(refused.steps), [["source", "refused", []]]);

  // HTTP error: a warning with a fixed reason, the state counts the error.
  const http = await recorded(db, "collect-source", () => collectHandler({ db, sources, fetch: respond("boom-secret", 500), now: () => NOW })(job("collect-source", { sourceId: "s1", owner: "alice" })));
  assert.deepEqual(shape(http.steps), [["source", "done", []], ["fetch", "warning", ["source"]], ["state", "done", ["fetch"]]]);
  assert.equal(http.steps[1].reason, "Réponse HTTP en erreur (statut 500).");
  assert.equal(http.steps[2].result?.consecutiveErrors, 1);

  // Network error: the FetchError code only, never its message.
  const network = await recorded(db, "collect-source", () => collectHandler({ db, sources, fetch: failing(new FetchError("timeout", "boom-secret https://secret-host.test/rss")), now: () => NOW })(job("collect-source", { sourceId: "s1", owner: "alice" })));
  assert.equal(network.steps[1].state, "warning");
  assert.equal(network.steps[1].reason, "Erreur réseau pendant la collecte (timeout).");

  // Unreadable feed: the parse step warns.
  const feed = await recorded(db, "collect-source", () => collectHandler({ db, sources, fetch: respond("<html>boom-secret</html>"), now: () => NOW })(job("collect-source", { sourceId: "s1", owner: "alice" })));
  assert.deepEqual(shape(feed.steps).map(([key, state]) => [key, state]), [["source", "done"], ["fetch", "done"], ["parse", "warning"], ["state", "done"]]);

  // Throttled: the fetch step waits, the job waits, no state step.
  const throttled = await recorded(db, "collect-source", () => collectHandler({ db, sources, fetch: failing(new FetchError("throttled", "boom-secret", 429, NOW + 60_000)), now: () => NOW })(job("collect-source", { sourceId: "s1", owner: "alice" })));
  assert.equal((throttled.value as { status: string }).status, "wait");
  assert.deepEqual(shape(throttled.steps), [["source", "done", []], ["fetch", "waiting", ["source"]]]);
  db.close();
});

test("discover-sources: agent, catalog, cap, approved sources, scan and one step per proposal", async () => {
  const db = world();
  const catalog = [source("a1"), source("a2")];
  const sources = store(catalog);
  const cited = "https://cited.secret-host.test/report";
  for (const id of ["a1", "a2"]) await collectHandler({ db, sources, fetch: respond(rss([cited])), now: () => NOW })(job("collect-source", { sourceId: id, owner: "alice" }));
  const agent = { id: "agent-1", owner: "alice", active: true, watch: { valid: true, policy: { enabled: true, paused: false } }, primaryTopicId: "topic-1", secondaryTopicIds: [] } as unknown as WatchAgent;
  const discover = (agents: WatchAgent[], fetch: PoliteFetch) => discoverHandler({ db, sources, agents: async () => agents, fetch, now: () => NOW })(job("discover-sources", { agentId: "agent-1" }));

  const none = await recorded(db, "discover-sources", () => discover([], respond("")));
  assert.deepEqual(shape(none.steps), [["agent", "refused", []]]);

  // The cited domain does not answer: refused proposal, no domain name in the step.
  const unusable = await recorded(db, "discover-sources", () => discover([agent], failing(new FetchError("network", "boom-secret"))));
  assert.deepEqual(shape(unusable.steps), [["agent", "done", []], ["catalog", "done", ["agent"]], ["cap", "done", ["catalog"]], ["approved", "done", ["catalog"]], ["scan", "done", ["catalog", "approved"]], ["propose-1", "refused", ["scan"]]]);
  assert.deepEqual(unusable.steps[4].result, { items: 2, domains: 1, candidates: 1 });
  assert.equal(unusable.steps[5].result?.outcome, "unusable");

  const ok = await recorded(db, "discover-sources", () => discover([agent], respond(rss(["https://other.secret-host.test/"]))));
  assert.deepEqual((ok.value as { result: unknown }).result, { outcome: "ok", examined: 1, proposed: 1, skipped: 0 });
  assert.deepEqual(ok.steps.at(-1)!.result, { proposed: true, outcome: "created", citedBy: 2 });
  assert.equal(ok.steps.at(-1)!.state, "done");
  db.close();
});

test("enrich-item: payload, provider chain, one step per provider attempt, wake", async () => {
  const db = world();
  const crossref = respond(JSON.stringify({ message: { abstract: "<jats:p>Un résumé scientifique.</jats:p>", title: ["Paper"] } }));

  const invalid = await recorded(db, "enrich-item", () => enrichItemHandler({ db, fetch: crossref, now: () => NOW })(job("enrich-item", { target: { kind: "doi" } })));
  assert.deepEqual((invalid.value as { result: unknown }).result, { outcome: "invalid-payload" });
  assert.deepEqual(shape(invalid.steps), [["payload", "warning", []]]);

  const ineligible = await recorded(db, "enrich-item", () => enrichItemHandler({ db, fetch: crossref, now: () => NOW })(job("enrich-item", { target: { kind: "url", key: "k", url: "https://secret-host.test/p?X-Amz-Signature=x" }, providers: ["page"] })));
  assert.deepEqual(shape(ineligible.steps), [["payload", "refused", []]]);

  // A failing provider: warning with its FetchError code only, then the job waits for the retry.
  const failed = await recorded(db, "enrich-item", () => enrichItemHandler({ db, fetch: failing(new FetchError("timeout", "boom-secret https://secret-host.test/")), now: () => NOW })(job("enrich-item", { target: { kind: "doi", key: "10.1/fail" }, providers: ["crossref"] })));
  assert.equal((failed.value as { status: string }).status, "wait");
  assert.deepEqual(shape(failed.steps), [["payload", "done", []], ["chain", "done", ["payload"]], ["provider-crossref-1", "warning", ["chain"]]]);
  assert.equal(failed.steps[2].reason, "Fournisseur en échec (timeout) : nouvel essai différé.");
  // Its backoff: the next attempt waits at once.
  const backoff = await recorded(db, "enrich-item", () => enrichItemHandler({ db, fetch: crossref, now: () => NOW })(job("enrich-item", { target: { kind: "doi", key: "10.1/fail" }, providers: ["crossref"] })));
  assert.equal(backoff.steps[2].state, "waiting");

  const ok = await recorded(db, "enrich-item", () => enrichItemHandler({ db, fetch: crossref, now: () => NOW })(job("enrich-item", { target: { kind: "doi", key: "10.1/ok", url: "https://secret-host.test/paper" }, providers: ["crossref", "page"] })));
  assert.equal(((ok.value as { result: { outcome: string } }).result).outcome, "complete");
  assert.deepEqual(ok.steps.map(item => item.key), ["payload", "chain", "provider-crossref-1", "provider-page-2", "wake"]);
  assert.deepEqual(ok.steps[1].result, { providers: 2, targets: 2 });
  assert.equal(ok.steps[2].result?.cached, false);
  assert.deepEqual(ok.steps[4].dependsOn, ["provider-crossref-1", "provider-page-2"]);
  assert.equal(ok.steps[4].result?.targets, 2, "the DOI and the page each got a record");

  // Again: the crossref record comes from the cache.
  const cached = await recorded(db, "enrich-item", () => enrichItemHandler({ db, fetch: crossref, now: () => NOW })(job("enrich-item", { target: { kind: "doi", key: "10.1/ok" }, providers: ["crossref"] })));
  assert.equal(cached.steps[2].state, "done");
  assert.equal(cached.steps[2].result?.cached, true);
  db.close();
});
