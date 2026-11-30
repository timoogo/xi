import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { z } from "zod";
import { TopicError } from "../topics/types";
import type { ConfigDomain, Env } from "./types";

type Attribution = { by: string; at: string };
export type AccountConfig<T> = {
  values: Partial<T>;
  revision: string | null;
  valid: boolean;
  setBy: Record<string, Attribution>;
  updatedAt: string | null;
  updatedBy: string | null;
};

type Row = { settings: string; set_by: string; revision: string; updated_at: string; updated_by: string };

/** Additive and safe to run more than once, including against an older database. */
export function migrateAccountConfig(db: Database.Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS account_config (
    owner TEXT NOT NULL, namespace TEXT NOT NULL, settings TEXT NOT NULL,
    set_by TEXT NOT NULL DEFAULT '{}', revision TEXT NOT NULL,
    updated_at TEXT NOT NULL, updated_by TEXT NOT NULL,
    PRIMARY KEY (owner, namespace)
  )`);
}

function objectJson(value: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch { return null; }
}

const attributionSchema = z.object({ by: z.string(), at: z.string() }).passthrough();
const patchSchema = z.object({ revision: z.uuid().nullable(), set: z.record(z.string(), z.unknown()).optional(), unset: z.array(z.string()).optional() }).strict();

/** Unknown fields survive a read and subsequent writes, for forward compatibility. */
export function accountConfig<T extends Record<string, unknown>>(db: Database.Database, owner: string, domain: ConfigDomain<T>): AccountConfig<T> {
  migrateAccountConfig(db);
  const row = db.prepare<[string, string], Row>("SELECT settings, set_by, revision, updated_at, updated_by FROM account_config WHERE owner = ? AND namespace = ?").get(owner, domain.namespace);
  if (!row) return { values: {}, revision: null, valid: true, setBy: {}, updatedAt: null, updatedBy: null };
  const settings = objectJson(row.settings), attribution = objectJson(row.set_by);
  const values: Partial<T> = {};
  const setBy: Record<string, Attribution> = {};
  let valid = settings !== null && attribution !== null;
  if (settings) for (const key of Object.keys(domain.fields) as (keyof T & string)[]) {
    if (!Object.hasOwn(settings, key)) continue;
    const result = domain.fields[key].safeParse(settings[key]);
    if (result.success) values[key] = result.data;
    else valid = false;
  }
  if (attribution) for (const [key, value] of Object.entries(attribution)) {
    if (!Object.hasOwn(domain.fields, key)) continue;
    const parsed = attributionSchema.safeParse(value);
    if (parsed.success) setBy[key] = parsed.data;
    else valid = false;
  }
  return { values, revision: row.revision, valid, setBy, updatedAt: row.updated_at, updatedBy: row.updated_by };
}

/** Optimistic, per-owner patch. The caller selects an allowed, registered domain and supplies the actor. */
export function patchAccountConfig<T extends Record<string, unknown>>(
  db: Database.Database, owner: string, domain: ConfigDomain<T>, input: unknown,
  options: { actor?: string; env?: Env; now?: () => Date } = {},
): AccountConfig<T> {
  if (!domain.levels.includes("account")) throw new TopicError("Configuration introuvable.", 404);
  const patch = patchSchema.parse(input);
  const set = patch.set ?? {}, unset = patch.unset ?? [];
  if (new Set(unset).size !== unset.length) throw new TopicError("Champ à rétablir en double.");
  for (const [key, value] of Object.entries(set)) {
    if (!Object.hasOwn(domain.fields, key) || unset.includes(key)) throw new TopicError("Champ de configuration inconnu ou répété.");
    domain.fields[key].parse(value);
    const guard = domain.installation?.(options.env ?? {}).guards?.[key];
    if (guard && ((guard.kind === "min" && typeof value === "number" && value < guard.value)
      || (guard.kind === "max" && typeof value === "number" && value > guard.value)
      || (guard.kind === "allow" && !guard.values.includes(value as never)))) {
      throw new TopicError(`Valeur interdite par ${guard.source}.`);
    }
  }
  for (const key of unset) if (!Object.hasOwn(domain.fields, key)) throw new TopicError("Champ de configuration inconnu.");
  migrateAccountConfig(db);
  return db.transaction(() => {
    const current = accountConfig(db, owner, domain);
    if (current.revision !== patch.revision) throw new TopicError("La configuration a été modifiée depuis votre lecture. Rechargez.", 409);
    if (!Object.keys(set).length && !unset.length) return current;
    const row = db.prepare<[string, string], Row>("SELECT settings, set_by, revision, updated_at, updated_by FROM account_config WHERE owner = ? AND namespace = ?").get(owner, domain.namespace);
    const values = row ? objectJson(row.settings) : {};
    const setBy = row ? objectJson(row.set_by) : {};
    if (!values || !setBy) throw new TopicError("Configuration illisible : écriture refusée pour préserver les données.", 409);
    const actor = options.actor ?? owner, at = (options.now?.() ?? new Date()).toISOString();
    for (const key of unset) { delete values[key]; delete setBy[key]; }
    for (const [key, value] of Object.entries(set)) { values[key] = value; setBy[key] = { by: actor, at }; }
    db.prepare(`INSERT INTO account_config (owner, namespace, settings, set_by, revision, updated_at, updated_by)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(owner, namespace) DO UPDATE SET
      settings = excluded.settings, set_by = excluded.set_by, revision = excluded.revision,
      updated_at = excluded.updated_at, updated_by = excluded.updated_by`)
      .run(owner, domain.namespace, JSON.stringify(values), JSON.stringify(setBy), randomUUID(), at, actor);
    return accountConfig(db, owner, domain);
  }).immediate();
}
