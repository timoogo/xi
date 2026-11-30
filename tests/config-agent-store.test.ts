import assert from "node:assert/strict";
import { test } from "node:test";
import { Document } from "yaml";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { materializeAgentCompat, patchAgentConfigDocument, readAgentConfig } from "../src/lib/config/agent-store";
import { applyCompat, planCompat } from "../src/lib/config/compat-migration";
import { parseGenerator, serializeGenerator } from "../src/lib/graph/format";
import { autonomyDomain } from "../src/lib/xiagents/autonomy";
import { TopicError } from "../src/lib/topics/types";

test("legacy compatibility is idempotent and keeps explicit values and unknown fields", () => {
  const at = "2026-01-01T00:00:00.000Z";
  const doc = new Document({ autonomy: { collectLimit: 12, future: "keep", revision: "00000000-0000-4000-8000-000000000001", updatedAt: at, updatedBy: "alice" } });
  assert.equal(materializeAgentCompat(doc, autonomyDomain, at), true);
  const next = readAgentConfig(doc, autonomyDomain);
  assert.equal(next.values.level, "autonomous");
  assert.equal(next.values.collectLimit, 12);
  assert.equal(next.setBy.level.by, "system:migration");
  assert.equal(materializeAgentCompat(doc, autonomyDomain, at), false);
  assert.equal((doc.toJS().autonomy as { future: string }).future, "keep");
});

test("first edit materializes compatibility, unset restores inheritance, guards and revisions apply", () => {
  const doc = new Document({});
  const edit = patchAgentConfigDocument(doc, autonomyDomain, { revision: null, set: { collectLimit: 4 } }, "alice");
  assert.deepEqual(edit.values, { level: "autonomous", collectLimit: 4 });
  assert.deepEqual(edit.baseline, ["autonomy-level"]);
  assert.throws(() => patchAgentConfigDocument(doc, autonomyDomain, { revision: null, set: { level: "manual" } }, "alice"), (error: TopicError) => error.status === 409);
  assert.throws(() => patchAgentConfigDocument(doc, autonomyDomain, { revision: edit.revision, set: { collectInterval: 60 } }, "alice"), /XI_AUTONOMY_MIN_COLLECT_SECONDS/);
  const next = patchAgentConfigDocument(doc, autonomyDomain, { revision: edit.revision, unset: ["level", "collectLimit"] }, "alice");
  assert.deepEqual(next.values, {}); assert.equal(next.revision, null);
  assert.deepEqual(next.baseline, ["autonomy-level"]);
  assert.equal(doc.has("autonomy"), false);
});

test("unreadable domains and baselines fail closed without data loss", () => {
  for (const value of [{ autonomy: "garbled" }, { configBaseline: "garbled" }]) {
    const doc = new Document(value);
    assert.equal(readAgentConfig(doc, autonomyDomain).valid, false);
    assert.throws(() => patchAgentConfigDocument(doc, autonomyDomain, { revision: null, set: { level: "manual" } }, "alice"), /préserver les données/);
    assert.deepEqual(doc.toJS(), value);
  }
});

test("vault migration plans without edits, backs up before applying and is idempotent", async () => {
  const base = await mkdtemp(join(tmpdir(), "xi-compat-"));
  try {
    const root = join(base, "vault"), folder = join(root, "generators", "agent"), backup = join(base, "backup");
    await mkdir(folder, { recursive: true });
    const original = serializeGenerator({ id: "00000000-0000-4000-8000-000000000001", slug: "agent", title: "Agent", ownerId: "u_alice", visibility: "private", createdAt: null }, "Description", new Document({ editorial: { example: true }, custom: "preserve" }));
    const path = join(folder, "index.md"); await writeFile(path, original);
    assert.equal((await planCompat(root)).agents.length, 1);
    assert.equal(await readFile(path, "utf8"), original);
    await assert.rejects(applyCompat(root, join(root, "backup")), /hors du vault/);
    await applyCompat(root, backup);
    assert.equal(await readFile(join(backup, "generators", "agent", "index.md"), "utf8"), original);
    const parsed = parseGenerator(await readFile(path, "utf8")); assert.ok(parsed);
    assert.equal(readAgentConfig(parsed.doc, autonomyDomain).values.level, "autonomous");
    assert.equal((parsed.doc.toJS() as { custom: string }).custom, "preserve");
    assert.equal((await planCompat(root)).agents.length, 0);
    await assert.rejects(applyCompat(root, backup));
  } finally { await rm(base, { recursive: true, force: true }); }
});
