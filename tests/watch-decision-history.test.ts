import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { migrateWatchDecisions, purgeDecisions } from "../src/lib/watch/publisher";
import { parseDocument } from "yaml";
import { serializeSource, splitFrontmatter } from "../src/lib/publications/markdown";

test("decision history survives the technical retention purge and migration is idempotent", () => {
  const db = new Database(":memory:");
  try {
    migrateWatchDecisions(db);
    db.prepare("INSERT INTO watch_decision VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run("old", "agent", "owner", "story", "publication", "night", "published", "approved", "private", 1);
    migrateWatchDecisions(db);
    migrateWatchDecisions(db);
    purgeDecisions(db, 200 * 86_400_000);
    assert.equal((db.prepare("SELECT count(*) AS n FROM watch_decision").get() as { n: number }).n, 0);
    assert.deepEqual(db.prepare("SELECT agent_id, owner, draft_id, reason FROM watch_decision_history").get(),
      { agent_id: "agent", owner: "owner", draft_id: "publication", reason: "approved" });
  } finally { db.close(); }
});

test("source note keeps enrichment provenance alongside the original source", () => {
  const provenance = { nature: "registry", provider: "crossref", url: "https://api.crossref.org/example", retrievedAt: "2026-11-27T00:00:00Z" };
  const text = serializeSource({ url: "https://article.example/1", title: "Source", publisher: "Journal", facts: ["Citation exacte"], reservations: [], provenance: [provenance] }, "2026-11-27");
  const frontmatter = parseDocument(splitFrontmatter(text).yaml!).toJS() as { url: string; provenance: unknown[] };
  assert.equal(frontmatter.url, "https://article.example/1");
  assert.deepEqual(frontmatter.provenance, [provenance]);
  assert.match(text, /Citation exacte/);
});
