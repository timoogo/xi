import type { PoliteFetch } from "../net";

export type ProviderId = "page" | "crossref" | "europepmc";
export type Target = { kind: "url" | "doi" | "pmid" | "pmcid"; key: string; url?: string };
export type EnrichedField = { name: "abstract" | "description" | "title" | "authors" | "publishedAt" | "doi" | "pmid" | "pmcid" | "license" | "accessRestricted"; value: string; contentKind: string; selector: string };
export type ProviderOutcome = { status: "done"; fields: EnrichedField[]; sourceUrl: string; discovered?: { kind: "doi" | "pmid" | "pmcid"; key: string }[] } | { status: "empty"; sourceUrl: string } | { status: "ineligible"; reason: string };
export type EnrichmentProvider = { id: ProviderId; version: string; accepts(target: Target): boolean; enrich(target: Target, context: { fetch: PoliteFetch; contact: string | null; now: () => number }): Promise<ProviderOutcome> };
