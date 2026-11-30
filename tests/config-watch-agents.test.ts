import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { Document } from "yaml";
import { createAccountStore } from "../src/lib/accounts/store";
import { BUILTIN_PRESETS } from "../src/lib/accounts/types";
import { patchAccountConfig } from "../src/lib/config/account-store";
import { serializeGenerator } from "../src/lib/graph/format";
import { openVault, writeAtomic } from "../src/lib/publications/vault";
import { createTopicStore } from "../src/lib/topics/store";
import { autonomyDomain } from "../src/lib/xiagents/autonomy";

test("worker agents resolve account and agent autonomy with legacy compatibility and invalid layers signalled", async () => {
  const root = await mkdtemp(join(tmpdir(), "xi-watch-config-"));
  const db = new Database(":memory:");
  try {
    const vault = await openVault(root), topics = createTopicStore({ vault, db });
    const store = createAccountStore({ vault, db, topics });
    const at = new Date().toISOString();
    async function add(handle: string, owner: string, extra: Record<string, unknown>) {
      const id = randomUUID(), dir = join(root, "generators", handle); await mkdir(dir, { recursive: true });
      const editorial = { primaryTopicId: randomUUID(), secondaryTopicIds: [], presetId: BUILTIN_PRESETS[0].id, presetVersion: 1,
        settings: BUILTIN_PRESETS[0].settings, active: true, modelRef: null, validationMode: "human", revision: randomUUID(), updatedAt: at, updatedBy: owner };
      await writeAtomic(join(dir, "index.md"), serializeGenerator({ id, slug: handle, title: handle, ownerId: owner, visibility: "private", createdAt: at }, "", new Document({ editorial, ...extra })));
      return id;
    }
    const legacy = await add("legacy", "alice", {});
    const fresh = await add("fresh", "alice", { configBaseline: ["autonomy-level"] });
    const custom = await add("custom", "alice", { configBaseline: ["autonomy-level"], autonomy: { level: "manual", revision: randomUUID(), updatedAt: at, updatedBy: "alice" } });
    const invalid = await add("invalid", "bob", { autonomy: { level: "broken", revision: randomUUID(), updatedAt: at, updatedBy: "bob" } });
    patchAccountConfig(db, "alice", autonomyDomain, { revision: null, set: { level: "autonomous", evaluationLimit: 7 } });
    const agents = await store.watchAgents();
    const find = (id: string) => agents.find(a => a.id === id)!;
    assert.equal(find(legacy).autonomy?.values.level, "autonomous");
    assert.equal(find(legacy).autonomy?.fields.level.compat, "pending");
    assert.equal(find(fresh).autonomy?.values.level, "autonomous");
    assert.equal(find(fresh).autonomy?.fields.level.origin, "account");
    assert.equal(find(custom).autonomy?.values.level, "manual");
    assert.equal(find(custom).autonomy?.values.evaluationLimit, 7);
    assert.equal(find(invalid).autonomy?.ok, false);
    assert.equal(find(invalid).watch.policy.enabled, false, "autonomy never changes watch policy");
    db.prepare("UPDATE account_config SET settings = ? WHERE owner = ?").run("broken", "alice");
    assert.equal((await store.watchAgents()).find(a => a.id === fresh)?.autonomy?.ok, false);
  } finally { db.close(); await rm(root, { recursive: true, force: true }); }
});
