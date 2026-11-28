import { htmlToText } from "../../feeds";
import { identify, privateUrl } from "../identifiers";
import type { EnrichedField, EnrichmentProvider, ProviderOutcome } from "../types";

const MAX_PAGE_BYTES = 1_000_000;
const clean = (value: unknown, max: number) => typeof value === "string" ? htmlToText(value).text.trim().slice(0, max) : "";
function attrs(tag: string) {
  const out: Record<string, string> = {};
  for (const match of tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) out[match[1].toLowerCase()] = (match[2] ?? match[3] ?? match[4] ?? "").replace(/&amp;/g, "&").trim();
  return out;
}

export const pageProvider: EnrichmentProvider = {
  id: "page", version: "1", accepts: target => target.kind === "url",
  async enrich(target, { fetch }): Promise<ProviderOutcome> {
    if (!target.url || privateUrl(target.url)) return { status: "ineligible", reason: "private-url" };
    const response = await fetch(target.url, { maxBytes: MAX_PAGE_BYTES, timeoutMs: 10_000, headers: { Accept: "text/html,application/xhtml+xml" } });
    if (response.status === 404 || response.status === 410) return { status: "ineligible", reason: "not-found" };
    if (response.status < 200 || response.status >= 300) return { status: "ineligible", reason: "blocked" };
    if (!/^(?:text\/html|application\/xhtml\+xml)(?:\s*;|$)/i.test(response.headers["content-type"] ?? "")) return { status: "ineligible", reason: "content-type" };
    const html = response.body.toString("utf8");
    const meta = new Map<string, string[]>();
    for (const match of html.matchAll(/<meta\b[^>]*>/gi)) {
      const attr = attrs(match[0]);
      const key = (attr.name ?? attr.property ?? "").toLowerCase();
      const content = attr.content;
      if (key && content) meta.set(key, [...(meta.get(key) ?? []), content]);
    }
    const get = (...keys: string[]) => keys.map(key => meta.get(key)?.[0]).find(Boolean) ?? "";
    let title = get("citation_title", "og:title", "dc.title", "dcterms.title");
    let abstract = get("citation_abstract", "description", "og:description", "dc.description", "dcterms.abstract");
    const fields: EnrichedField[] = [];
    let restricted = false;
    const jsonIdentifiers: string[] = [];
    const jsonBlocks = [...html.matchAll(/<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)].slice(0, 10);
    for (const block of jsonBlocks) {
      if (Buffer.byteLength(block[1]) > 256_000) continue;
      try {
        const parsed: unknown = JSON.parse(block[1]);
        const graph = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>)["@graph"] : undefined;
        const nodes = Array.isArray(parsed) ? parsed : Array.isArray(graph) ? graph : [parsed];
        const article = nodes.find(node => node && typeof node === "object" && /Article|ScholarlyArticle/i.test(JSON.stringify((node as Record<string, unknown>)["@type"] ?? ""))) as Record<string, unknown> | undefined;
        if (article) {
          title ||= clean(article.headline ?? article.name, 500);
          abstract ||= clean(article.description ?? article.abstract, 4_000);
          if (article.isAccessibleForFree === false) restricted = true;
          for (const value of [article.identifier, article.sameAs, article.url, article["@id"]]) {
            if (typeof value === "string") jsonIdentifiers.push(value);
            else if (Array.isArray(value)) jsonIdentifiers.push(...value.flatMap(item => typeof item === "string" ? [item] : item && typeof item === "object" ? Object.values(item as Record<string, unknown>).filter((part): part is string => typeof part === "string") : []));
            else if (value && typeof value === "object") jsonIdentifiers.push(...Object.values(value as Record<string, unknown>).filter((part): part is string => typeof part === "string"));
          }
        }
      } catch { /* Invalid JSON-LD is ignored as page data. */ }
    }
    if (!title) title = get("og:title");
    if (restricted) {
      fields.push({ name: "accessRestricted", value: "true", contentKind: "accessRestricted", selector: "jsonld:isAccessibleForFree" });
      abstract = get("description", "og:description");
    }
    if (title) fields.push({ name: "title", value: clean(title, 500), contentKind: "title", selector: "meta/citation/JSON-LD" });
    if (abstract) fields.push({ name: restricted ? "description" : "abstract", value: clean(abstract, 4_000), contentKind: restricted ? "description" : "abstract", selector: "meta/citation/JSON-LD" });
    const authors = get("citation_author", "dc.creator", "dcterms.creator");
    if (authors) fields.push({ name: "authors", value: clean(authors, 2_000), contentKind: "authors", selector: "meta[name=citation_author]" });
    const published = get("citation_publication_date", "citation_date", "article:published_time", "dc.date", "dcterms.issued");
    if (published) fields.push({ name: "publishedAt", value: clean(published, 100), contentKind: "publishedAt", selector: "meta" });
    const identifiers = identify([get("citation_doi", "dc.identifier", "prism.doi"), ...html.matchAll(/<meta\b[^>]*>/gi).map(m => attrs(m[0]).content), ...jsonIdentifiers]);
    const discovered: { kind: "doi" | "pmid" | "pmcid"; key: string }[] = [];
    if (identifiers.doi) discovered.push({ kind: "doi", key: identifiers.doi });
    if (identifiers.pmid) discovered.push({ kind: "pmid", key: identifiers.pmid });
    if (identifiers.pmcid) discovered.push({ kind: "pmcid", key: identifiers.pmcid });
    return fields.length ? { status: "done", fields, sourceUrl: response.url, discovered } : { status: "empty", sourceUrl: response.url };
  },
};
