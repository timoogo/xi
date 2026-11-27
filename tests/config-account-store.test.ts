import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { z } from "zod";
import { accountConfig, migrateAccountConfig, patchAccountConfig } from "../src/lib/config/account-store";
import type { ConfigDomain } from "../src/lib/config/types";
import { TopicError } from "../src/lib/topics/types";

type Settings = { interval: number; enabled: boolean };
const domain: ConfigDomain<Settings> = {
  namespace: "autonomy", fields: { interval: z.number().int().min(1), enabled: z.boolean() },
  native: { interval: 10, enabled: true }, levels: ["account", "agent"],
  installation: () => ({ guards: { interval: { kind: "min", value: 5, source: "XI_MIN" } } }),
};

test("account overrides are isolated, versioned, attributed and restored field by field", () => {
  const db = new Database(":memory:");
  migrateAccountConfig(db); migrateAccountConfig(db);
  const initial = accountConfig(db, "alice", domain);
  assert.deepEqual(initial.values, {}); assert.equal(initial.revision, null);
  const first = patchAccountConfig(db, "alice", domain, { revision: null, set: { interval: 8, enabled: false } }, { now: () => new Date("2026-01-01T00:00:00Z") });
  assert.deepEqual(first.values, { interval: 8, enabled: false });
  assert.deepEqual(first.setBy.interval, { by: "alice", at: "2026-01-01T00:00:00.000Z" });
  assert.deepEqual(accountConfig(db, "bob", domain).values, {});
  assert.throws(() => patchAccountConfig(db, "alice", domain, { revision: null, set: { enabled: true } }), (error: TopicError) => error.status === 409);
  const emptyPatch = patchAccountConfig(db, "alice", domain, { revision: first.revision });
  assert.equal(emptyPatch.revision, first.revision);
  assert.throws(() => patchAccountConfig(db, "alice", domain, { revision: first.revision, set: { interval: 4 } }), /XI_MIN/);
  assert.throws(() => patchAccountConfig(db, "alice", domain, { revision: first.revision, set: { missing: 1 } }), /inconnu/);
  assert.throws(() => patchAccountConfig(db, "alice", domain, { revision: first.revision, set: { interval: 5 }, unset: ["interval"] }), /répété/);
  const second = patchAccountConfig(db, "alice", domain, { revision: first.revision, unset: ["interval", "enabled"] });
  assert.deepEqual(second.values, {}); assert.deepEqual(second.setBy, {}); assert.ok(second.revision);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM account_config").get() as { n: number }).n, 1);
  db.close();
});

test("unrecognized future fields survive updates; malformed rows are never overwritten", () => {
  const db = new Database(":memory:");
  const first = patchAccountConfig(db, "alice", domain, { revision: null, set: { enabled: true } });
  db.prepare("UPDATE account_config SET settings = ?, set_by = ?").run('{"enabled":true,"future":{"x":1}}', '{"future":{"by":"newer","at":"later"}}');
  const next = patchAccountConfig(db, "alice", domain, { revision: first.revision, set: { interval: 6 } });
  assert.equal(next.valid, true);
  const row = db.prepare("SELECT settings, set_by FROM account_config").get() as { settings: string; set_by: string };
  assert.deepEqual(JSON.parse(row.settings).future, { x: 1 });
  assert.equal(JSON.parse(row.set_by).future.by, "newer");
  db.prepare("UPDATE account_config SET settings = ?").run("not json");
  assert.equal(accountConfig(db, "alice", domain).valid, false);
  assert.throws(() => patchAccountConfig(db, "alice", domain, { revision: next.revision, set: { enabled: false } }), /préserver les données/);
  assert.equal((db.prepare("SELECT settings FROM account_config").get() as { settings: string }).settings, "not json");
  db.close();
});
