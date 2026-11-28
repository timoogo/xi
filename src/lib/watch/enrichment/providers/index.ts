import type { EnrichmentProvider, ProviderId } from "../types";
import { crossrefProvider } from "./crossref";
import { europePmcProvider } from "./europepmc";
import { pageProvider } from "./page";

export const enrichmentProviders: Record<ProviderId, EnrichmentProvider> = { page: pageProvider, crossref: crossrefProvider, europepmc: europePmcProvider };
