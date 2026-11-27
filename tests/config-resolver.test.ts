import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { resolveSettings } from "../src/lib/config/resolver";
import { defineDomain } from "../src/lib/config/types";
import { autonomyDomain, autonomySchema, workerCadenceSeconds } from "../src/lib/xiagents/autonomy";

test("configuration resolves four layers, provenance and guard after merging", () => {
  const domain = defineDomain({
    namespace: "example", fields: { limit: z.number() }, native: { limit: 2 }, levels: ["account", "agent"],
    installation: () => ({ defaults: { limit: 4 }, guards: { limit: { kind: "max" as const, value: 8, source: "LIMIT" } } }),
  });
  const result = resolveSettings(domain, { account: { values: { limit: 6 }, valid: true }, agent: { values: { limit: 10 }, valid: true, baseline: [] } });
  assert.equal(result.values.limit, 8);
  assert.equal(result.fields.limit.origin, "agent");
  assert.deepEqual(result.fields.limit.inherited, { value: 6, origin: "account" });
  assert.deepEqual(result.fields.limit.bounded, { requested: 10, requestedOrigin: "agent", guard: { kind: "max", value: 8, source: "LIMIT" } });
  assert.equal(result.ok, true);
});

test("legacy agents retain autonomous behavior, new agents inherit proactive", () => {
  const old = resolveSettings(autonomyDomain, { agent: { values: {}, valid: true, baseline: [] } });
  assert.equal(old.values.level, "autonomous");
  assert.equal(old.fields.level.compat, "pending");
  const fresh = resolveSettings(autonomyDomain, { agent: { values: {}, valid: true, baseline: ["autonomy-level"] } });
  assert.equal(fresh.values.level, "proactive");
  const explicit = resolveSettings(autonomyDomain, { agent: { values: { level: "manual" }, valid: true, baseline: [] } });
  assert.equal(explicit.values.level, "manual");
  assert.equal(explicit.fields.level.compat, undefined);
});

test("invalid stored layer fails closed; cadence and local minimum apply after inheritance", () => {
  const invalid = resolveSettings(autonomyDomain, { account: { values: { level: "other" } as never, valid: true }, agent: { values: { collectLimit: 10 }, valid: true, baseline: ["autonomy-level"] } });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.values.level, "proactive");
  assert.equal(invalid.values.collectLimit, 10);
  const result = resolveSettings(autonomyDomain, { env: { XI_WORKER_CADENCE_SECONDS: "1200", XI_AUTONOMY_MIN_COLLECT_SECONDS: "bad" }, agent: { values: { collectInterval: 60 }, valid: true, baseline: ["autonomy-level"] } });
  assert.equal(result.values.collectInterval, 1200);
  assert.equal(result.fields.collectInterval.bounded?.guard.source, "XI_WORKER_CADENCE_SECONDS");
  assert.equal(result.problems.length, 1);
  assert.equal(workerCadenceSeconds({ XI_WORKER_CADENCE_SECONDS: "1" }), 600);
});

test("autonomy accepts only known valid explicit overrides", () => {
  assert.equal(autonomySchema.safeParse({ level: "manual", collectInterval: 60 }).success, true);
  assert.equal(autonomySchema.safeParse({ level: "independent" }).success, false);
  assert.equal(autonomySchema.safeParse({ collectInterval: 59 }).success, false);
  assert.equal(autonomySchema.safeParse({ autoPublish: true }).success, false);
});

test("read-only adapters match existing format and LLM merge behavior", async () => {
  const { formatDomain, llmOptionsDomain } = await import("../src/lib/config/domains");
  const { DEFAULT_FORMAT, resolveFormat } = await import("../src/lib/watch/format");
  const { mergeInferenceOptions } = await import("../src/lib/llm/types");
  const format = { ...DEFAULT_FORMAT, maxPostChars: 400 };
  const overrides = { maxThreadMessages: 6 };
  const oldFormat = resolveFormat(format, overrides);
  assert.equal(oldFormat.ok, true);
  if (!oldFormat.ok) return;
  const resolved = resolveSettings(formatDomain, { account: { values: format, valid: true }, agent: { values: overrides, valid: true, baseline: [] } });
  assert.deepEqual(resolved.values, oldFormat.format);
  assert.equal(resolved.fields.maxPostChars.origin, "account");
  const instance = { temperature: 0.5, maxTokens: 4096 };
  const agent = { temperature: 0.3 };
  const options = resolveSettings(llmOptionsDomain, { account: { values: instance, valid: true, via: "instance:test" }, agent: { values: agent, valid: true, baseline: [] } });
  assert.deepEqual(options.values, mergeInferenceOptions(instance, agent));
  assert.equal(options.fields.maxTokens.via, "instance:test");
  assert.equal(options.fields.temperature.origin, "agent");
});
