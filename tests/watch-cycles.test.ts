import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { DEFAULT_WATCH_POLICY, type WatchAgent } from "../src/lib/accounts/types";
import { resolveSettings } from "../src/lib/config/resolver";
import { autonomyDomain } from "../src/lib/xiagents/autonomy";
import { migrateAgentCycles, planAgentCycles, requestCycle } from "../src/lib/watch/cycles";
import { migrateWatchCollection } from "../src/lib/watch/collect";
import { migrateWatchCandidates } from "../src/lib/watch/evaluate";
import { planDrafting } from "../src/lib/watch/drafting";
import { createJobQueue } from "../src/lib/watch/jobs";
import type { Source } from "../src/lib/watch/sources";

function agent(id: string, owner = "alice", limit = 1): WatchAgent {
  return { id, owner, handle: id, active: true, primaryTopicId: "topic", secondaryTopicIds: [], modelRef: null,
    watch: { policy: { ...DEFAULT_WATCH_POLICY, enabled: true }, revision: null, valid: true, publicConfirmedAt: null },
    autonomy: resolveSettings(autonomyDomain, { agent: { valid: true, baseline: ["autonomy-level"], values: { collectLimit: limit } } }) };
}
const source = (id: string, owner: string): Source => ({ id, owner, status: "approved", topicIds: ["topic"] }) as Source;
const cycle = (db: Database.Database, id: string, kind: string) => db.prepare("SELECT * FROM xiagent_cycle WHERE agent_id=? AND kind=?").get(id, kind) as { state: string; watermark: number; remaining: number; requested_at: number | null };

test("shared collection is scoped to owner, cursors and limits remain independent across restart", () => {
  const db = new Database(":memory:"); let now = 2_000_000;
  const queue = createJobQueue(db, () => now), agents = [agent("a"), agent("b", "alice", 2), agent("c", "bob")];
  const sources = [source("shared", "alice"), source("other", "bob")];
  const plan = () => planAgentCycles(db, queue, sources, agents, [], () => true, now, { collect: true, evaluate: false });
  assert.equal(plan(), 2);
  assert.equal((db.prepare("SELECT count(*) AS n FROM watch_job").get() as { n: number }).n, 2);
  assert.equal(cycle(db, "a", "collect").state, "fetching");
  for (let i = 1; i <= 3; i++) db.prepare(`INSERT INTO watch_item (id,owner,url_key,url,original_url,source_id,publisher,title,summary,fetched_at,credits,links,topic_ids,story_id)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(`i${i}`, "alice", `key${i}`, "https://example.org", "https://example.org", "shared", "pub", "title", "body", now, "[]", "[]", '["topic"]', `s${i}`);
  let job; while ((job = queue.claim(["collect-source"], 1000))) queue.complete(job);
  now += 60_000; plan();
  assert.equal(cycle(db, "a", "collect").watermark, 1);
  assert.equal(cycle(db, "a", "collect").remaining, 2);
  assert.equal(cycle(db, "b", "collect").watermark, 2);
  assert.equal(cycle(db, "c", "collect").watermark, 0);
  // A new queue instance uses the same persistent cycle and does not repeat a not-yet-due pass.
  assert.equal(planAgentCycles(db, createJobQueue(db, () => now), sources, agents, [], () => true, now, { collect: true, evaluate: false }), 0);
  assert.equal(cycle(db, "a", "collect").watermark, 1);
  db.close();
});

test("manual strategy waits for a deduplicated request and invalid settings never plan", () => {
  const db = new Database(":memory:"), now = 2_000_000, queue = createJobQueue(db, () => now);
  const a = agent("a"); a.autonomy = resolveSettings(autonomyDomain, { agent: { valid: true, baseline: ["autonomy-level"], values: { collectStrategy: "manual" } } });
  const bad = agent("bad"); bad.autonomy = resolveSettings(autonomyDomain, { agent: { valid: false, baseline: [], values: {} } });
  const run = () => planAgentCycles(db, queue, [source("source", "alice")], [a, bad], [], () => true, now, { collect: true, evaluate: false });
  assert.equal(run(), 0);
  requestCycle(db, a, "collect", now, "run");
  assert.throws(() => requestCycle(db, a, "collect", now, "again"), /déjà en cours/);
  assert.equal(run(), 1);
  assert.equal(cycle(db, "a", "collect").requested_at, null);
  assert.equal(db.prepare("SELECT 1 FROM xiagent_cycle WHERE agent_id = 'bad'").get(), undefined);
  db.close();
});

test("evaluation respects the agent watermark and outstanding work limit", () => {
  const db = new Database(":memory:"), now = 2_000_000, queue = createJobQueue(db, () => now), a = agent("a");
  a.autonomy = resolveSettings(autonomyDomain, { agent: { valid: true, baseline: ["autonomy-level"], values: { evaluationLimit: 1 } } });
  migrateAgentCycles(db); migrateWatchCollection(db);
  db.prepare("INSERT INTO xiagent_cycle(agent_id,kind,owner,watermark,updated_at) VALUES ('a','collect','alice',1,?)").run(now);
  for (let i = 1; i <= 2; i++) {
    db.prepare("INSERT INTO watch_story VALUES (?,?,?,?,?,?,?,?,?,?,?)").run(`s${i}`, "alice", "Story", now, now, null, 1, 1, 1, '["topic"]', now);
    db.prepare(`INSERT INTO watch_item (id,owner,url_key,url,original_url,source_id,publisher,title,summary,fetched_at,credits,links,topic_ids,story_id)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(`i${i}`, "alice", `key${i}`, "https://example.org", "https://example.org", "shared", "pub", "title", "body", now, "[]", "[]", '["topic"]', `s${i}`);
  }
  const plan = (at: number) => planAgentCycles(db, queue, [], [a], [], () => true, at, { collect: false, evaluate: true });
  assert.equal(plan(now), 1);
  assert.ok(queue.get("evaluate-story:a:s1:1"));
  assert.equal(queue.get("evaluate-story:a:s2:1"), null);
  db.prepare("UPDATE xiagent_cycle SET watermark=2 WHERE agent_id='a' AND kind='collect'").run();
  assert.equal(plan(now + 600_000), 0, "queued evaluation uses the budget");
  const job = queue.claim(["evaluate-story"], 60_000); assert.ok(job); queue.complete(job);
  assert.equal(plan(now + 1_200_000), 1);
  assert.ok(queue.get("evaluate-story:a:s2:1"));
  db.close();
});

test("purging the highest SQLite rowid never puts a new item behind an agent cursor", () => {
  const db = new Database(":memory:"), now = 2_000_000, queue = createJobQueue(db, () => now), a = agent("a");
  migrateAgentCycles(db);
  const insert = db.prepare(`INSERT INTO watch_item (id,owner,url_key,url,original_url,source_id,publisher,title,summary,fetched_at,credits,links,topic_ids,story_id)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const add = (id: string) => insert.run(id, "alice", id, "https://example.org", "https://example.org", "source", "pub", "title", "body", now, "[]", "[]", '["topic"]', id);
  add("first");
  const plan = (at: number) => planAgentCycles(db, queue, [], [a], [], () => false, at, { collect: true, evaluate: false });
  plan(now); assert.equal(cycle(db, "a", "collect").watermark, 1);
  db.prepare("DELETE FROM watch_item WHERE id='first'").run();
  add("second");
  assert.equal((db.prepare("SELECT rowid FROM watch_item WHERE id='second'").get() as { rowid: number }).rowid, 1, "SQLite reused its rowid");
  plan(now + 900_000);
  assert.equal(cycle(db, "a", "collect").watermark, 2, "the independent sequence advanced");
  db.close();
});

test("default proactive drafts major news only and autoPublish does not change autonomy", () => {
  const db = new Database(":memory:"), now = Date.parse("2026-01-15T12:00:00Z"), queue = createJobQueue(db, () => now), a = agent("a");
  migrateWatchCandidates(db);
  for (const [id, importance] of [["ordinary", 0.7], ["major", 0.9]] as const) {
    db.prepare("INSERT INTO watch_story VALUES (?,?,?,?,?,?,?,?,?,?,?)").run(id, "alice", "Story", now, now, null, 1, 1, 1, '["topic"]', now);
    db.prepare("INSERT INTO watch_candidate (agent_id,story_id,owner,story_version,status,stage,lane,importance,data,prompt_version,created_at,updated_at) VALUES (?,?,?,1,'accepted','done','night',?,'{}','v',?,?)")
      .run("a", id, "alice", importance, now, now);
  }
  assert.equal(a.autonomy?.values.level, "proactive");
  assert.equal(a.watch.policy.autoPublish, false);
  assert.equal(planDrafting(db, queue, [a], () => true, now), 1);
  assert.ok(queue.get("draft-candidate:a:major:1"));
  assert.equal(queue.get("draft-candidate:a:ordinary:1"), null);
  a.autonomy = resolveSettings(autonomyDomain, { agent: { values: { level: "manual" }, valid: true, baseline: ["autonomy-level"] } });
  a.watch.policy.autoPublish = true;
  assert.equal(planDrafting(db, queue, [a], () => true, now), 0);
  db.close();
});
