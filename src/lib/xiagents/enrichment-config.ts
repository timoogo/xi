import { z } from "zod";
import { defineDomain } from "../config/types";

export const enrichmentStrategySchema = z.enum(["never", "fallback", "always"]);
export const enrichmentProviderSchema = z.object({ page: z.boolean(), crossref: z.boolean(), europepmc: z.boolean() }).partial().strict();
export type EnrichmentSettings = { strategy: z.infer<typeof enrichmentStrategySchema>; providers: z.infer<typeof enrichmentProviderSchema> };

/** Configuration of the new source-enrichment pipeline only; existing discovery is independent. */
export const enrichmentDomain = defineDomain<EnrichmentSettings>({
  namespace: "enrichment",
  fields: { strategy: enrichmentStrategySchema, providers: enrichmentProviderSchema },
  native: { strategy: "never", providers: { page: true, crossref: true, europepmc: true } },
  levels: ["account", "agent"],
  installation: env => {
    const raw = env.XI_ENRICH_MAX_STRATEGY;
    if (raw === undefined) return {};
    const parsed = enrichmentStrategySchema.safeParse(raw);
    const max = parsed.success ? parsed.data : "never";
    const allowed: EnrichmentSettings["strategy"][] = max === "never" ? ["never"] : max === "fallback" ? ["never", "fallback"] : ["never", "fallback", "always"];
    return {
      guards: { strategy: { kind: "allow", values: allowed, fallback: max, source: "XI_ENRICH_MAX_STRATEGY" } },
      ...(parsed.success ? {} : { problems: ["XI_ENRICH_MAX_STRATEGY invalide : enrichissement désactivé."] }),
    };
  },
});
