import type { EnrichedField, EnrichmentProvider, ProviderOutcome } from "../types";

export const europePmcProvider: EnrichmentProvider = {
  id: "europepmc", version: "1", accepts: target => ["doi", "pmid", "pmcid"].includes(target.kind),
  async enrich(target, { fetch }): Promise<ProviderOutcome> {
    const id = target.key;
    const query = target.kind === "doi" ? `DOI:${id}` : `EXT_ID:${id}`;
    const url = new URL("https://www.ebi.ac.uk/europepmc/webservices/rest/search");
    url.searchParams.set("query", query);
    url.searchParams.set("resultType", "core");
    url.searchParams.set("format", "json");
    url.searchParams.set("pageSize", "1");
    const response = await fetch(url.href, { maxBytes: 512_000, timeoutMs: 10_000, headers: { Accept: "application/json" } });
    if (response.status < 200 || response.status >= 300) return { status: "ineligible", reason: response.status === 404 ? "not-found" : "blocked" };
    if (!/^application\/(?:json|[^;]+\+json)(?:\s*;|$)/i.test(response.headers["content-type"] ?? "")) return { status: "ineligible", reason: "content-type" };
    try {
      const payload = JSON.parse(response.body.toString("utf8")) as { resultList?: { result?: Record<string, unknown>[] } };
      const record = payload.resultList?.result?.[0];
      if (!record) return { status: "empty", sourceUrl: target.kind === "doi" ? `https://doi.org/${target.key}` : `https://europepmc.org/article/MED/${target.key}` };
      const fields: EnrichedField[] = [];
      const abstract = typeof record.abstractText === "string" ? record.abstractText.slice(0, 4_000) : "";
      if (abstract) fields.push({ name: "abstract", value: abstract, contentKind: "abstract", selector: "europepmc:abstractText" });
      const title = typeof record.title === "string" ? record.title.slice(0, 500) : "";
      if (title) fields.push({ name: "title", value: title, contentKind: "title", selector: "europepmc:title" });
      const authors = typeof record.authorString === "string" ? record.authorString.slice(0, 2_000) : "";
      if (authors) fields.push({ name: "authors", value: authors, contentKind: "authors", selector: "europepmc:authorString" });
      const year = typeof record.firstPublicationDate === "string" ? record.firstPublicationDate : typeof record.pubYear === "string" ? record.pubYear : "";
      if (year) fields.push({ name: "publishedAt", value: year.slice(0, 100), contentKind: "publishedAt", selector: "europepmc:pubYear" });
      const ids: EnrichedField[] = [];
      for (const name of ["doi", "pmid", "pmcid"] as const) if (typeof record[name] === "string") ids.push({ name, value: String(record[name]).slice(0, 200), contentKind: name, selector: `europepmc:${name}` });
      fields.push(...ids);
      const sourceUrl = typeof record.pmid === "string" ? `https://europepmc.org/article/MED/${record.pmid}` : typeof record.pmcid === "string" ? `https://europepmc.org/article/PMC/${record.pmcid}` : `https://doi.org/${target.key}`;
      return fields.length ? { status: "done", fields, sourceUrl } : { status: "empty", sourceUrl };
    } catch { return { status: "empty", sourceUrl: `https://europepmc.org/article/${target.key}` }; }
  },
};
