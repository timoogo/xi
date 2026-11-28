"use client";

import { useCallback, useEffect, useState } from "react";
import { InheritableField } from "@/components/config/inheritable-field";

type Origin = "native" | "installation" | "account" | "agent";
type Strategy = "never" | "fallback" | "always";
type Provider = "page" | "crossref" | "europepmc";
type ConfigView = {
  effective: {
    values: { strategy: Strategy; providers: Partial<Record<Provider, boolean>> };
    fields: Record<string, { origin: Origin; inherited: { value: unknown; origin: Origin } | null; bounded: { guard: { source: string } } | null }>;
  };
  layers: { agent: { values: Record<string, unknown>; revision: string | null } };
};
const PROVIDERS: { id: Provider; label: string }[] = [
  { id: "page", label: "Page d’origine" }, { id: "crossref", label: "Crossref" }, { id: "europepmc", label: "Europe PMC" },
];

export function EnrichmentSettingsPanel({ agentId }: { agentId: string }) {
  const [view, setView] = useState<ConfigView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const load = useCallback(async () => {
    const response = await fetch(`/api/config/enrichment?agent=${encodeURIComponent(agentId)}`, { cache: "no-store" });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error ?? "Configuration d’enrichissement indisponible.");
    setView(result as ConfigView);
  }, [agentId]);
  useEffect(() => { load().catch(cause => setError(cause instanceof Error ? cause.message : "Configuration indisponible.")); }, [load]);

  async function patch(set: Record<string, unknown> = {}, unset: string[] = []) {
    if (!view) return;
    setBusy(true); setError(""); setNotice("");
    try {
      const response = await fetch(`/api/xiagents/${encodeURIComponent(agentId)}/config/enrichment`, {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ revision: view.layers.agent.revision, ...(Object.keys(set).length ? { set } : {}), ...(unset.length ? { unset } : {}) }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? "Enregistrement impossible.");
      setView(result as ConfigView); setNotice("Configuration enregistrée.");
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Enregistrement impossible."); }
    finally { setBusy(false); }
  }

  const description = (value: unknown) => typeof value === "string" ? value : JSON.stringify(value);
  if (!view) return <section aria-labelledby="enrichment-settings-title" className="space-y-2"><h3 id="enrichment-settings-title" className="font-semibold">Enrichissement des sources</h3><p role={error ? "alert" : undefined} className="text-sm text-muted-foreground">{error || "Chargement…"}</p></section>;
  const strategy = view.effective.fields.strategy;
  const providers = view.effective.fields.providers;
  return <section aria-labelledby="enrichment-settings-title" className="space-y-3 rounded-lg border p-3">
    <h3 id="enrichment-settings-title" className="font-semibold">Enrichissement des sources</h3>
    <p className="text-sm text-muted-foreground">Désactivé par défaut. L’enrichissement ne change jamais le texte du flux ni ne publie de contenu.</p>
    <InheritableField label="Stratégie" origin={strategy.origin} inherited={strategy.inherited ? { value: description(strategy.inherited.value), origin: strategy.inherited.origin } : null}
      bounded={strategy.bounded ? { value: String(view.effective.values.strategy), source: strategy.bounded.guard.source } : null}
      overridden={Object.hasOwn(view.layers.agent.values, "strategy")} disabled={busy} onRestore={() => void patch({}, ["strategy"])}>
      {props => <select {...props} className="w-fit rounded-md border bg-background px-3 py-2" value={view.effective.values.strategy} disabled={busy} onChange={event => void patch({ strategy: event.target.value })}>
        <option value="never">Désactivée</option><option value="fallback">Si le flux est trop court</option><option value="always">Toujours, en conservant le texte du flux</option>
      </select>}
    </InheritableField>
    <fieldset className="space-y-1" disabled={busy}>
      <legend className="text-sm font-medium">Fournisseurs autorisés <span className="rounded border px-1.5 py-0.5 text-xs">{providers.origin === "agent" ? "Agent" : providers.origin === "account" ? "Compte" : providers.origin === "installation" ? "Installation" : "Natif"}</span></legend>
      {PROVIDERS.map(provider => <label key={provider.id} className="flex items-center gap-2 text-sm"><input type="checkbox" checked={view.effective.values.providers[provider.id] !== false} onChange={event => void patch({ providers: { ...view.effective.values.providers, [provider.id]: event.target.checked } })} />{provider.label}</label>)}
      {providers.inherited && <p className="text-xs text-muted-foreground">Valeurs héritées : {description(providers.inherited.value)}.</p>}
      {Object.hasOwn(view.layers.agent.values, "providers") && <button type="button" className="w-fit text-sm underline focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50" onClick={() => void patch({}, ["providers"])}>Rétablir l’héritage<span className="sr-only"> des fournisseurs</span></button>}
    </fieldset>
    <p aria-live="polite" className="text-sm text-muted-foreground">{error || notice}</p>
  </section>;
}
