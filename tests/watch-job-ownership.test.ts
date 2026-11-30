import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { DEFAULT_WATCH_POLICY, type WatchAgent } from "../src/lib/accounts/types";
import { planCollection, planDiscovery } from "../src/lib/watch/collect";
import { planDrafting, prepareDraft } from "../src/lib/watch/drafting";
import { migrateWatchCandidates, planEvaluation } from "../src/lib/watch/evaluate";
import { createJobQueue } from "../src/lib/watch/jobs";
import { planAlerts } from "../src/lib/watch/publisher";
import type { Source } from "../src/lib/watch/sources";

test("agent jobs carry their owning account into the persisted queue", () => {
  const db = new Database(":memory:"), now = Date.parse("2026-01-15T12:00:00Z"), queue = createJobQueue(db, () => now);
  const agent: WatchAgent = { id: "agent", handle: "agent", owner: "alice", active: true, primaryTopicId: "topic", secondaryTopicIds: [], modelRef: null,
    watch: { policy: { ...DEFAULT_WATCH_POLICY, enabled: true }, valid: true, revision: null, publicConfirmedAt: null } };
  const source = { id: "source", owner: "alice", status: "approved", topicIds: ["topic"] } as Source;
  migrateWatchCandidates(db);
  for (const id of ["evaluation", "draft", "alert"]) db.prepare("INSERT INTO watch_story VALUES (?,?,?,?,?,?,?,?,?,?,?)")
    .run(id, "alice", "Story", now, now, null, 1, 1, 1, '["topic"]', now);
  assert.equal(planCollection(db, queue, [source], [agent], now), 1);
  assert.equal(planDiscovery(queue, [agent], now), 1);
  assert.equal(planEvaluation(db, queue, [agent], () => true, now), 3);
  for (const [id, status, lane] of [["draft", "accepted", "night"], ["alert", "drafted", "immediate"]])
    db.prepare("INSERT INTO watch_candidate (agent_id,story_id,owner,story_version,status,stage,lane,importance,data,prompt_version,created_at,updated_at) VALUES (?,?,'alice',1,?,'done',?,0.9,'{}','v',?,?)")
      .run(agent.id, id, status, lane, now, now);
  assert.equal(planDrafting(db, queue, [agent], () => true, now), 1);
  prepareDraft(db, queue, agent, "draft", now, "run");
  assert.equal(planAlerts(db, queue, [agent], now), 1);
  const rows = db.prepare<[], { kind: string; owner: string | null }>("SELECT kind, owner FROM watch_job").all();
  assert.deepEqual(new Set(rows.map(row => row.kind)), new Set(["collect-source", "discover-sources", "evaluate-story", "draft-candidate", "publish-alert"]));
  assert.ok(rows.every(row => row.owner === "alice"));
  assert.equal((db.prepare("SELECT count(*) AS n FROM watch_job WHERE owner = 'bob'").get() as { n: number }).n, 0);
  db.close();
});
