import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { OptionsFields } from "../src/components/llm/options-fields";
import { mergeInferenceOptions, resolveInferenceOptionsDetailed } from "../src/lib/llm/types";
import { DEFAULT_FORMAT, resolveFormat, resolveFormatDetailed } from "../src/lib/watch/format";

test("detailed LLM resolution matches existing merging and identifies each source", () => {
  const instance = { maxTokens: 4096 };
  const agent = { temperature: 0.4 };
  const result = resolveInferenceOptionsDetailed({ instance, instanceKey: "local", agent });
  assert.deepEqual(result.values, mergeInferenceOptions(instance, agent));
  assert.equal(result.fields.temperature.origin, "agent");
  assert.equal(result.fields.maxTokens.origin, "account");
  assert.equal(result.fields.maxTokens.via, "instance:local");
  assert.equal(result.fields.contextSize.origin, "native");
  assert.equal(resolveInferenceOptionsDetailed({ installationTimeoutMs: 2000 }).fields.timeoutMs.origin, "installation");
  assert.equal(resolveInferenceOptionsDetailed({ installationTimeoutMs: 2000 }).values.timeoutMs, 2000);
});

test("detailed format resolution preserves merge and consistency errors", () => {
  const global = { ...DEFAULT_FORMAT, maxPostChars: 400 };
  const overrides = { maxThreadMessages: 6 };
  const old = resolveFormat(global, overrides);
  assert.equal(old.ok, true);
  const detailed = resolveFormatDetailed(global, overrides);
  if (old.ok) assert.deepEqual(detailed.values, old.format);
  assert.equal(detailed.fields.maxPostChars.origin, "account");
  assert.equal(detailed.fields.maxThreadMessages.origin, "agent");
  assert.equal(resolveFormatDetailed(null, null).fields.maxPostChars.origin, "native");
  assert.equal(resolveFormatDetailed(global, { targetPostMin: 500 }).ok, false);
});

test("options fields expose per-field origin while retaining accessible inherited inputs", () => {
  const value = { temperature: 0.3 };
  const details = resolveInferenceOptionsDetailed({ instance: { maxTokens: 4096 }, agent: value });
  const html = renderToStaticMarkup(<OptionsFields value={value} onChange={() => {}} details={details} />);
  assert.match(html, /Température<span[^>]*>\(Agent\)<\/span>/);
  assert.match(html, /Limite de génération \(tokens\)<span[^>]*>\(Compte\)<\/span>/);
  assert.match(html, /Délai maximal \(secondes\)<span[^>]*>\(Natif\)<\/span>/);
  assert.match(html, /aria-describedby=/);
});
