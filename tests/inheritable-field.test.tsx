import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { InheritableField } from "../src/components/config/inheritable-field";

test("inherited field exposes label, origin and description to its control", () => {
  const html = renderToStaticMarkup(<InheritableField label="Autonomie" origin="account" inherited={{ value: "Manuelle", origin: "native" }} overridden={false} onRestore={() => {}}>{props => <select {...props}><option>Proactive</option></select>}</InheritableField>);
  const labelId = html.match(/<label for="([^"]+)"/)?.[1];
  assert.ok(labelId);
  assert.match(html, new RegExp(`<select id="${labelId}" aria-describedby="${labelId}-description"`));
  assert.match(html, /Compte/);
  assert.match(html, /Hérité : Manuelle \(Natif\)/);
  assert.doesNotMatch(html, /Rétablir l’héritage/);
});

test("overridden field reports installation bounds and offers a labelled restoration button", () => {
  const html = renderToStaticMarkup(<InheritableField label="Intervalle" origin="agent" inherited={{ value: "900 s", origin: "installation" }} bounded={{ value: "900 s", source: "XI_AUTONOMY_MIN_COLLECT_SECONDS" }} compatibility overridden disabled onRestore={() => {}}>{props => <input {...props} type="number" />}</InheritableField>);
  assert.match(html, /Agent/);
  assert.match(html, /Limité à 900 s par l’installation \(XI_AUTONOMY_MIN_COLLECT_SECONDS\)/);
  assert.match(html, /Comportement d’avant conservé/);
  assert.match(html, /<button type="button"[^>]*disabled=""[^>]*>Rétablir l’héritage<span class="sr-only"> pour Intervalle/);
});
