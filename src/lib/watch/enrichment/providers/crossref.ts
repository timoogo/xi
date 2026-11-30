import { htmlToText } from "../../feeds";
import type { EnrichedField, EnrichmentProvider, ProviderOutcome } from "../types";

const text = (value: unknown, max: number) => typeof value === "string" ? htmlToText(value).text.trim().slice(0, max) : "";
export const crossrefProvider: EnrichmentProvider = {
  id: "crossref", version: "1", accepts: target => target.kind === "doi",
  async enrich(target, { fetch, contact }): Promise<ProviderOutcome> {
    const url = new URL(`https://api.crossref.org/works/${encodeURIComponent(target.key)}`);
    if (contact) url.searchParams.set("mailto", contact);
    const response = await fetch(url.href, { maxBytes: 512_000, timeoutMs: 10_000, headers: { Accept: "application/json" } });
    if (response.status === 404) return { status: "ineligible", reason: "not-found" };
    if (response.status < 200 || response.status >= 300) return { status: "ineligible", reason: "blocked" };
    if (!/^application\/(?:json|[^;]+\+json)(?:\s*;|$)/i.test(response.headers["content-type"] ?? "")) return { status: "ineligible", reason: "content-type" };
    let record: Record<string, unknown>;
    try { const json = JSON.parse(response.body.toString("utf8")) as { message?: unknown }; if (!json.message || typeof json.message !== "object") return { status: "empty", sourceUrl: `https://doi.org/${target.key}` }; record = json.message as Record<string, unknown>; }
    catch { return { status: "empty", sourceUrl: `https://doi.org/${target.key}` }; }
    const fields: EnrichedField[] = [];
    const abstract = text(record.abstract, 4_000);
    if (abstract) fields.push({ name: "abstract", value: abstract, contentKind: "abstract", selector: "crossref:abstract" });
    const title = Array.isArray(record.title) ? text(record.title[0], 500) : "";
    if (title) fields.push({ name: "title", value: title, contentKind: "title", selector: "crossref:title" });
    const authors = Array.isArray(record.author) ? record.author.slice(0, 50).map(author => {
      if (!author || typeof author !== "object") return "";
      const a = author as Record<string, unknown>;
      return [a.given, a.family].filter(v => typeof v === "string").join(" ");
    }).filter(Boolean).join("; ").slice(0, 2_000) : "";
    if (authors) fields.push({ name: "authors", value: authors, contentKind: "authors", selector: "crossref:author" });
    const date = record.issued && typeof record.issued === "object" ? (record.issued as { "date-parts"?: unknown[][] })["date-parts"]?.[0] : undefined;
    if (date?.length) fields.push({ name: "publishedAt", value: date.map(v => String(v).padStart(2, "0")).join("-"), contentKind: "publishedAt", selector: "crossref:issued" });
    const licenses = Array.isArray(record.license) ? record.license.slice(0, 5).map(x => x && typeof x === "object" ? (x as Record<string, unknown>).URL : null).filter((v): v is string => typeof v === "string") : [];
    if (licenses.length) fields.push({ name: "license", value: licenses.join(" ").slice(0, 1_000), contentKind: "license", selector: "crossref:license" });
    return fields.length ? { status: "done", fields, sourceUrl: `https://doi.org/${target.key}` } : { status: "empty", sourceUrl: `https://doi.org/${target.key}` };
  },
};
