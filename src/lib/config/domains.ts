import { autonomyDomain } from "../xiagents/autonomy";
import { enrichmentDomain } from "../xiagents/enrichment-config";
import { TopicError } from "../topics/types";
import type { ConfigDomain } from "./types";

/** Only explicitly registered domains can be read or written by the config API. */
export function configDomain(namespace: string): ConfigDomain<Record<string, unknown>> {
  // A namespace from a URL is dynamic. Each registered domain still validates every field at runtime.
  if (namespace === autonomyDomain.namespace) return autonomyDomain as unknown as ConfigDomain<Record<string, unknown>>;
  if (namespace === enrichmentDomain.namespace) return enrichmentDomain as unknown as ConfigDomain<Record<string, unknown>>;
  throw new TopicError("Configuration introuvable.", 404);
}

// Adapters expose existing data only. Their dedicated routes remain the only writers.
export { llmOptionsDomain } from "../llm/types";
export { formatDomain } from "../watch/format";
