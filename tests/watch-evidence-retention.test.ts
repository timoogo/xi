import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { migrateWatchCandidates, purgeCandidates } from "../src/lib/watch/evaluate";
import { purgeItems } from "../src/lib/watch/stories";

const DAY = 86_400_000;
test("retention preserves published, referenced and unreadable evidence but removes demonstrably unused records", () => {
  const db = new Database(":memory:"), now = 40 * DAY, old = now - 31 * DAY;
  migrateWatchCandidates(db);
  for (const id of ["published", "referenced", "unused", "old-item", "orphan", "unreadable"]) {
    db.prepare("INSERT INTO watch_story VALUES (?,?,?,?,?,?,?,?,?,?,?)").run(id, "alice", id, old, old, null, 1, 1, 1, '[]', old);
    db.prepare(`INSERT INTO watch_item (id,owner,url_key,url,original_url,source_id,publisher,title,summary,fetched_at,credits,links,topic_ids,story_id)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, "alice", id, "https://example.org", "https://example.org", "source", "pub", id, "body", old, "[]", "[]", "[]", id);
  }
  const candidate = db.prepare("INSERT INTO watch_candidate (agent_id,story_id,owner,story_version,status,stage,data,prompt_version,created_at,updated_at) VALUES ('agent',?,'alice',1,?,'done',?,'v',?,?)");
  candidate.run("published", "published", '{}', old, old);
  candidate.run("referenced", "rejected", '{}', old, old);
  candidate.run("unused", "rejected", '{}', old, old);
  candidate.run("unreadable", "held", '{', old, old);
  const claim = db.prepare("INSERT INTO watch_claim VALUES (?,?,?,0,?,'fact',NULL,'corroborated','',?,1)");
  claim.run("p", "agent", "published", "legacy published proof", JSON.stringify({ quotes: [{ itemId: "published", quote: "proof" }] }));
  claim.run("r", "agent", "referenced", "possibly referenced in a vault relation", JSON.stringify({ quotes: [{ itemId: "referenced", quote: "proof" }, { itemId: "orphan", quote: "proof" }] }));
  assert.equal(purgeCandidates(db, now), 1, "only empty rejected analysis is safely purgeable");
  assert.equal(purgeItems(db, now), 2, "only the two unreferenced items are removed");
  assert.deepEqual(db.prepare("SELECT id FROM watch_item ORDER BY id").all(), ["orphan", "published", "referenced", "unreadable"].map(id => ({ id })));
  assert.equal((db.prepare("SELECT count(*) n FROM watch_claim").get() as { n: number }).n, 2);
  assert.ok(db.prepare("SELECT 1 FROM watch_candidate WHERE story_id='published'").get());
  assert.ok(db.prepare("SELECT 1 FROM watch_candidate WHERE story_id='unreadable'").get());
  db.close();
});

test("malformed evidence fails closed rather than deleting a possible source", () => {
  const db = new Database(":memory:"), now = 40 * DAY, old = now - 31 * DAY;
  migrateWatchCandidates(db);
  db.prepare("INSERT INTO watch_story VALUES (?,?,?,?,?,?,?,?,?,?,?)").run("s", "alice", "s", old, old, null, 1, 1, 1, '[]', old);
  db.prepare(`INSERT INTO watch_item (id,owner,url_key,url,original_url,source_id,publisher,title,summary,fetched_at,credits,links,topic_ids,story_id)
    VALUES ('item','alice','key','https://example.org','https://example.org','source','pub','title','body',?,'[]','[]','[]','s')`).run(old);
  db.prepare("INSERT INTO watch_claim VALUES ('claim','agent','gone',0,'text','fact',NULL,'corroborated','','not json',1)").run();
  assert.equal(purgeItems(db, now), 0);
  assert.ok(db.prepare("SELECT 1 FROM watch_item WHERE id='item'").get());
  db.close();
});
