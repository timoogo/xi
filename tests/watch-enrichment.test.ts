import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import Database from "better-sqlite3";
import { identify, planChain, privateUrl } from "../src/lib/watch/enrichment/identifiers";
import { crossrefProvider } from "../src/lib/watch/enrichment/providers/crossref";
import { europePmcProvider } from "../src/lib/watch/enrichment/providers/europepmc";
import { pageProvider } from "../src/lib/watch/enrichment/providers/page";
import { enrichmentRecord, linkItem, migrateEnrichment, purgeEnrichment, saveEnrichmentRecord, targetPending } from "../src/lib/watch/enrichment/store";
import { createPoliteFetch, createSafeFetch, type PoliteFetch } from "../src/lib/watch/net";
import { usableText } from "../src/lib/watch/usable";
import { verifyClaims, type EvidenceSource } from "../src/lib/watch/evaluate";

const fakeFetch = (body: string, contentType = "application/json") => (async (url: string) => ({
  status: 200, url, headers: { "content-type": contentType }, body: Buffer.from(body),
})) as unknown as PoliteFetch;

test("identifier extraction and provider chain stay deterministic", () => {
  assert.deepEqual(identify(["https://doi.org/10.1234/ABC.55.", "https://pubmed.ncbi.nlm.nih.gov/12345/"]), { doi: "10.1234/abc.55", pmid: "12345" });
  assert.deepEqual(identify(["PMC98765"]), { pmcid: "PMC98765" });
  assert.deepEqual(planChain({ doi: "10.1234/a" }, ["crossref", "europepmc", "page"], { kind: "url", key: "example.org/paper", url: "https://example.org/paper" }), [
    { kind: "doi", key: "10.1234/a" }, { kind: "url", key: "example.org/paper", url: "https://example.org/paper" },
  ]);
  assert.equal(privateUrl("https://example.org/paper?X-Amz-Signature=abc"), true);
  assert.equal(privateUrl("https://example.org/paper?Expires=123"), true);
  assert.equal(privateUrl("https://example.org/paper?id=42"), false);
});

test("usable text removes title-only and truncation boilerplate", () => {
  assert.deepEqual(usableText("Étude", "étude"), { usable: false, code: "title-only" });
  const body = `Étude — ${Array.from({ length: 30 }, () => "Un résultat scientifique important est présenté ici.").join(" ")} Lire la suite`;
  const result = usableText("Étude", body);
  assert.equal(result.usable, true);
  if (result.usable) assert.doesNotMatch(result.text, /Lire la suite/);
});

test("claims quoted from enriched text retain source provenance", () => {
  const source: EvidenceSource = {
    label: "I1", itemId: "item-1", publisher: "Journal", lineage: 1, official: false, trust: "approved",
    url: "https://journal.example/article", title: "Paper", text: "Résumé — crossref (registre) :\nLes chercheurs ont observé un résultat scientifique important.",
    enrichedText: "Les chercheurs ont observé un résultat scientifique important.",
    enrichedOrigin: { provider: "crossref", targetKind: "doi", targetKey: "10.1234/paper", recordId: "cache-1", sourceUrl: "https://doi.org/10.1234/paper", retrievedAt: 1_800_000_000_000 },
  };
  const verified = verifyClaims({ claims: [{ text: "Les chercheurs ont observé un résultat.", kind: "fact", attribution: null, evidence: [{ item: "I1", quote: "Les chercheurs ont observé un résultat scientifique important." }] }], contradictions: [], impact: { score: 0.2, reasons: [] } }, [source]);
  assert.equal(verified.claims[0].evidence[0].provenance && (verified.claims[0].evidence[0].provenance as { provider: string }).provider, "crossref");
});

test("page provider extracts only metadata from eligible HTML", async () => {
  const html = '<html><head><meta name="citation_title" content="Titre"><meta name="citation_abstract" content="Résumé déterministe suffisamment long pour être évalué."><meta name="citation_doi" content="10.1234/example"></head></html>';
  const outcome = await pageProvider.enrich({ kind: "url", key: "https://example.org/", url: "https://example.org/" }, { fetch: fakeFetch(html, "text/html; charset=utf-8"), contact: null, now: Date.now });
  assert.equal(outcome.status, "done");
  if (outcome.status === "done") {
    assert.equal(outcome.fields.find(field => field.name === "title")?.value, "Titre");
    assert.deepEqual(outcome.discovered, [{ kind: "doi", key: "10.1234/example" }]);
  }
  const rejected = await pageProvider.enrich({ kind: "url", key: "http://user:pass@example.org/", url: "http://user:pass@example.org/" }, { fetch: fakeFetch(html), contact: null, now: Date.now });
  assert.deepEqual(rejected, { status: "ineligible", reason: "private-url" });
});

test("page enrichment uses the shared safe and polite fetch path", async t => {
  const server = http.createServer((req, res) => {
    if (req.url === "/robots.txt") { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end('<meta name="description" content="A useful article description from the local fixture server.">');
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const port = (server.address() as { port: number }).port;
  const db = new Database(":memory:");
  t.after(() => db.close());
  const safe = createSafeFetch({ allowAddress: address => address === "127.0.0.1", allowAnyPort: true, resolve: async () => [{ address: "127.0.0.1", family: 4 }] });
  const fetch = createPoliteFetch({ db, fetch: safe, minIntervalMs: 0 });
  const url = `http://article.test:${port}/paper`;
  const outcome = await pageProvider.enrich({ kind: "url", key: `article.test:${port}/paper`, url }, { fetch, contact: null, now: Date.now });
  assert.equal(outcome.status, "done");
  assert.equal(outcome.sourceUrl, url);
});

test("Crossref and Europe PMC normalize bounded abstract records", async () => {
  const crossref = await crossrefProvider.enrich({ kind: "doi", key: "10.1234/example" }, { fetch: fakeFetch(JSON.stringify({ message: { abstract: "<jats:p>Abstract content</jats:p>", title: ["Paper"], author: [{ given: "A", family: "Writer" }] } })), contact: null, now: Date.now });
  assert.equal(crossref.status, "done");
  if (crossref.status === "done") assert.equal(crossref.fields.find(field => field.name === "abstract")?.value, "Abstract content");
  const europe = await europePmcProvider.enrich({ kind: "pmid", key: "12345" }, { fetch: fakeFetch(JSON.stringify({ resultList: { result: [{ title: "Paper", abstractText: "Abstract", pmid: "12345" }] } })), contact: null, now: Date.now });
  assert.equal(europe.status, "done");
  if (europe.status === "done") assert.equal(europe.fields.find(field => field.name === "pmid")?.value, "12345");
});

test("enrichment cache persists provenance data and purges only after retention", () => {
  const db = new Database(":memory:");
  migrateEnrichment(db);
  db.exec("CREATE TABLE watch_item(id TEXT PRIMARY KEY)");
  db.prepare("INSERT INTO watch_item(id) VALUES (?)").run("item-1");
  const at = 1_800_000_000_000;
  const target = { kind: "doi" as const, key: "10.1234/example" };
  const saved = saveEnrichmentRecord(db, { target, provider: "crossref", version: "1", status: "done", reason: null, fields: [{ name: "abstract", value: "Persisted abstract", contentKind: "abstract", selector: "crossref:abstract" }], sourceUrl: "https://doi.org/10.1234/example", retrievedAt: at, attempts: 1, nextAttemptAt: null }, at);
  linkItem(db, "item-1", target, "identifier", at);
  assert.equal(enrichmentRecord(db, target, "crossref", at)?.id, saved.id);
  assert.equal(purgeEnrichment(db, at + 29 * 86_400_000), 0);
  assert.equal(purgeEnrichment(db, at + 31 * 86_400_000), 1);
  assert.equal(enrichmentRecord(db, target, "crossref"), null);
  db.close();
});

test("enrichment purge also works before the watch item schema is installed", () => {
  const db = new Database(":memory:");
  assert.equal(purgeEnrichment(db, 1_800_000_000_000), 0);
  db.close();
});

test("an evaluation can ask for pending enrichment on a database where enrichment never ran", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE watch_job (kind TEXT, state TEXT, payload TEXT)");
  assert.equal(targetPending(db, ["item-1"]), false);
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='watch_item_enrichment'").get());
  db.close();
});

test("enrich-item waits for a short provider spacing in the task, and defers a long one", async () => {
  const { enrichItemHandler } = await import("../src/lib/watch/enrichment/service");
  const { migrateWatchItems } = await import("../src/lib/watch/stories");
  const { migrateWatchCandidates } = await import("../src/lib/watch/evaluate");
  const { FetchError } = await import("../src/lib/watch/net");
  const html = '<meta name="citation_abstract" content="Machine learning models trained on clinical cohorts predicted the response to immunotherapy in two independent validation sets, with limits discussed by the authors and no clinical use yet.">';
  const run = async (retryIn: number[]) => {
    const db = new Database(":memory:");
    migrateWatchItems(db); migrateWatchCandidates(db); migrateEnrichment(db);
    let clock = 1_800_000_000_000;
    const slept: number[] = [];
    let calls = 0;
    const fetch = (async (url: string) => {
      calls++;
      const wait = retryIn.shift();
      if (wait !== undefined) throw new FetchError("throttled", "Fournisseur à ménager : nouvelle tentative plus tard.", null, clock + wait);
      return { status: 200, url, headers: { "content-type": "text/html" }, body: Buffer.from(html) };
    }) as unknown as PoliteFetch;
    const handler = enrichItemHandler({ db, fetch, now: () => clock, contact: null, sleep: async ms => { slept.push(ms); clock += ms; } });
    const job = { id: "j", kind: "enrich-item", key: "k", payload: { target: { kind: "url", key: "www.nature.com/articles/x", url: "https://www.nature.com/articles/x" }, providers: ["page"] }, attempts: 1, maxAttempts: 3 } as never;
    return { result: await handler(job), slept, calls, records: db.prepare("SELECT provider, status FROM enrichment_record").all() };
  };
  // Spacing of 5 s (the polite fetch default): waited inside the task, then enriched in the same pass.
  const short = await run([5_000]);
  assert.equal(short.result.status, "done");
  assert.deepEqual(short.slept, [5_000]);
  assert.equal(short.calls, 2);
  assert.deepEqual(short.records, [{ provider: "page", status: "done" }]);
  // Retry-After of an hour: never waited in the task, the job is deferred as before.
  const long = await run([3_600_000]);
  assert.equal(long.result.status, "wait");
  assert.deepEqual(long.slept, []);
  assert.deepEqual(long.records, []);
  // Slot taken again and again by another process: a few short waits, then deferred.
  const busy = await run([5_000, 5_000, 5_000, 5_000]);
  assert.equal(busy.result.status, "wait");
  assert.deepEqual(busy.slept, [5_000, 5_000, 5_000]);
});
