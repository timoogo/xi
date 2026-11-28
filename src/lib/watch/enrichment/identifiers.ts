import { canonicalUrl } from "../stories";
import type { Target } from "./types";

export type Identifiers = { doi?: string; pmid?: string; pmcid?: string };
const DOI = /\b(10\.\d{4,9}\/[\w.()/:;-]+)\b/ig;
const PMID_PATH = /pubmed\.ncbi\.nlm\.nih\.gov\/(\d+)/i;
const PMC_PATH = /(?:europepmc\.org\/article\/(?:MED|PMC)\/|ncbi\.nlm\.nih\.gov\/pmc\/articles\/(PMC\d+))/i;
const SENSITIVE = /^(?:token|key|apikey|api_key|access_token|auth|sig|signature|session|sid|password|x-amz-.+|expires)$/i;

export function privateUrl(value: string) {
  try {
    const url = new URL(value);
    return !!url.username || !!url.password || [...url.searchParams.keys()].some(key => SENSITIVE.test(key));
  } catch { return true; }
}

export function identify(values: Array<string | null | undefined>): Identifiers {
  const text = values.filter(Boolean).join(" ");
  const doi = text.match(DOI)?.[0]?.replace(/[.,;]+$/, "").toLowerCase();
  const pmid = text.match(PMID_PATH)?.[1] ?? text.match(/\bPMID\s*[:=]\s*(\d+)\b/i)?.[1];
  const pmcidMatch = text.match(/\bPMC\d+\b/i) ?? text.match(PMC_PATH);
  const pmcid = pmcidMatch?.[1]?.toUpperCase() ?? pmcidMatch?.[0]?.match(/PMC\d+/i)?.[0]?.toUpperCase();
  return { ...(doi ? { doi } : {}), ...(pmid ? { pmid } : {}), ...(pmcid ? { pmcid } : {}) };
}

export function targetFor(item: { url: string; original_url?: string; guid?: string | null; links?: string[] }): { target: Target; identifiers: Identifiers } {
  const identifiers = identify([item.url, item.original_url, item.guid, ...(item.links ?? [])]);
  const canonical = canonicalUrl(item.url);
  return { target: { kind: "url", key: canonical.key, url: canonical.url }, identifiers };
}

export function planChain(ids: Identifiers, active: readonly string[], page?: Target): Target[] {
  const targets: Target[] = [];
  const add = (kind: Target["kind"], key: string) => { if (!targets.some(t => t.kind === kind && t.key === key)) targets.push({ kind, key }); };
  if (active.includes("europepmc")) {
    if (ids.pmid) add("pmid", ids.pmid);
    else if (ids.pmcid) add("pmcid", ids.pmcid);
  }
  if (ids.doi && active.includes("crossref")) add("doi", ids.doi);
  if (ids.doi && active.includes("europepmc")) add("doi", ids.doi);
  if (page && active.includes("page") && !targets.some(target => target.kind === "url" && target.key === page.key)) targets.push(page);
  return targets;
}
