import assert from "node:assert/strict";
import { test } from "node:test";
import { Document } from "yaml";
import { patchAgentConfigDocument } from "../src/lib/config/agent-store";
import { resolveSettings } from "../src/lib/config/resolver";
import { enrichmentDomain } from "../src/lib/xiagents/enrichment-config";

test("new enrichment is disabled for every agent unless explicitly enabled", () => {
  for (const baseline of [[], ["autonomy-level"]]) {
    const agent = { values: {}, valid: true, baseline };
    assert.equal(resolveSettings(enrichmentDomain, { agent }).values.strategy, "never");
  }
  const doc = new Document({ configBaseline: ["autonomy-level"] });
  const agent = patchAgentConfigDocument(doc, enrichmentDomain, { revision: null, set: { strategy: "fallback" } }, "alice");
  assert.equal(resolveSettings(enrichmentDomain, { agent }).values.strategy, "fallback");
  assert.equal(resolveSettings(enrichmentDomain, { env: { XI_ENRICH_MAX_STRATEGY: "never" }, agent }).values.strategy, "never");
  const bounded = resolveSettings(enrichmentDomain, { env: { XI_ENRICH_MAX_STRATEGY: "invalid" }, agent });
  assert.equal(bounded.values.strategy, "never"); assert.ok(bounded.problems.length);
  assert.throws(() => patchAgentConfigDocument(doc, enrichmentDomain, { revision: agent.revision, set: { strategy: "always" } }, "alice", { XI_ENRICH_MAX_STRATEGY: "fallback" }), /XI_ENRICH_MAX_STRATEGY/);
});
