import { randomUUID } from "node:crypto";
import type { Document } from "yaml";
import { z } from "zod";
import { TopicError } from "../topics/types";
import type { ConfigDomain, Env } from "./types";

type Attribution = { by: string; at: string };
export type AgentConfig<T> = {
  values: Partial<T>; revision: string | null; valid: boolean; setBy: Record<string, Attribution>;
  baseline: string[]; updatedAt: string | null; updatedBy: string | null;
};
const metadata = new Set(["revision", "updatedAt", "updatedBy", "setBy"]);
const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const attrSchema = z.object({ by: z.string(), at: z.string() }).passthrough();
const patchSchema = z.object({ revision: z.uuid().nullable(), set: z.record(z.string(), z.unknown()).optional(), unset: z.array(z.string()).optional() }).strict();

/** Only registered domains should be passed by the caller. Unknown stored keys are retained. */
export function readAgentConfig<T extends Record<string, unknown>>(doc: Document, domain: ConfigDomain<T>): AgentConfig<T> {
  const raw = doc.toJS() as Record<string, unknown>;
  const hasDomain = raw[domain.namespace] !== undefined;
  const data = hasDomain ? record(raw[domain.namespace]) : {};
  const baseline = raw.configBaseline === undefined ? [] : z.array(z.string()).safeParse(raw.configBaseline);
  const base = Array.isArray(baseline) ? baseline : baseline.success ? baseline.data : [];
  const values: Partial<T> = {}, setBy: Record<string, Attribution> = {};
  let valid = !!data && (Array.isArray(baseline) || baseline.success);
  const revision = typeof data?.revision === "string" && z.uuid().safeParse(data.revision).success ? data.revision : null;
  if (hasDomain && (!revision || typeof data?.updatedAt !== "string" || typeof data?.updatedBy !== "string")) valid = false;
  if (data) for (const key of Object.keys(domain.fields) as (keyof T & string)[]) {
    if (!Object.hasOwn(data, key)) continue;
    const parsed = domain.fields[key].safeParse(data[key]);
    if (parsed.success) values[key] = parsed.data; else valid = false;
  }
  const attrs = data?.setBy === undefined ? {} : record(data.setBy);
  if (!attrs) valid = false;
  if (attrs) for (const [key, value] of Object.entries(attrs)) {
    if (!Object.hasOwn(domain.fields, key)) continue;
    const parsed = attrSchema.safeParse(value);
    if (parsed.success) setBy[key] = parsed.data; else valid = false;
  }
  return { values, revision, valid, setBy, baseline: base, updatedAt: typeof data?.updatedAt === "string" ? data.updatedAt : null, updatedBy: typeof data?.updatedBy === "string" ? data.updatedBy : null };
}

/** Materialize legacy behavior only when absent, preserving existing explicit overrides. */
export function materializeAgentCompat<T extends Record<string, unknown>>(doc: Document, domain: ConfigDomain<T>, at = new Date().toISOString()): boolean {
  const compat = domain.compat;
  if (!compat) return false;
  const current = readAgentConfig(doc, domain);
  if (!current.valid) throw new TopicError("Configuration illisible : migration refusée pour préserver les données.", 409);
  if (current.baseline.includes(compat.id)) return false;
  const raw = doc.toJS() as Record<string, unknown>;
  const stored = { ...(record(raw[domain.namespace]) ?? {}) };
  const attrs = { ...(record(stored.setBy) ?? {}) };
  let changed = false;
  for (const [key, value] of Object.entries(compat.value)) if (!Object.hasOwn(stored, key)) {
    stored[key] = value; attrs[key] = { by: "system:migration", at }; changed = true;
  }
  if (changed) doc.set(domain.namespace, { ...stored, setBy: attrs, revision: randomUUID(), updatedAt: at, updatedBy: "system:migration" });
  doc.set("configBaseline", [...current.baseline, compat.id]);
  return true;
}

/** Synchronous document change; caller holds the vault lock and writes atomically. */
export function patchAgentConfigDocument<T extends Record<string, unknown>>(
  doc: Document, domain: ConfigDomain<T>, input: unknown, actor: string, env: Env = {}, at = new Date().toISOString(),
): AgentConfig<T> {
  if (!domain.levels.includes("agent")) throw new TopicError("Configuration introuvable.", 404);
  const patch = patchSchema.parse(input), set = patch.set ?? {}, unset = patch.unset ?? [];
  if (new Set(unset).size !== unset.length) throw new TopicError("Champ à rétablir en double.");
  const guards = domain.installation?.(env).guards;
  for (const [key, value] of Object.entries(set)) {
    if (!Object.hasOwn(domain.fields, key) || unset.includes(key)) throw new TopicError("Champ de configuration inconnu ou répété.");
    domain.fields[key].parse(value);
    const guard = guards?.[key];
    if (guard && ((guard.kind === "min" && typeof value === "number" && value < guard.value)
      || (guard.kind === "max" && typeof value === "number" && value > guard.value)
      || (guard.kind === "allow" && !guard.values.includes(value as never)))) throw new TopicError(`Valeur interdite par ${guard.source}.`);
  }
  for (const key of unset) if (!Object.hasOwn(domain.fields, key)) throw new TopicError("Champ de configuration inconnu.");
  const current = readAgentConfig(doc, domain);
  if (current.revision !== patch.revision) throw new TopicError("La configuration a été modifiée depuis votre lecture. Rechargez.", 409);
  if (!current.valid) throw new TopicError("Configuration illisible : écriture refusée pour préserver les données.", 409);
  if (!Object.keys(set).length && !unset.length) return current;
  materializeAgentCompat(doc, domain, at);
  const raw = doc.toJS() as Record<string, unknown>, stored = { ...(record(raw[domain.namespace]) ?? {}) };
  const attrs = { ...(record(stored.setBy) ?? {}) };
  for (const key of unset) { delete stored[key]; delete attrs[key]; }
  for (const [key, value] of Object.entries(set)) { stored[key] = value; attrs[key] = { by: actor, at }; }
  if (!Object.keys(stored).some(key => !metadata.has(key))) doc.delete(domain.namespace);
  else doc.set(domain.namespace, { ...stored, setBy: attrs, revision: randomUUID(), updatedAt: at, updatedBy: actor });
  return readAgentConfig(doc, domain);
}
