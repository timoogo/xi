import type { z } from "zod";

export type ConfigOrigin = "native" | "installation" | "account" | "agent";
export type Env = Record<string, string | undefined>;
export type Layer<T> = Partial<T>;

export type Guard<V> =
  | { kind: "min"; value: number; source: string }
  | { kind: "max"; value: number; source: string }
  | { kind: "allow"; values: readonly V[]; fallback: V; source: string };

export type ConfigDomain<T extends Record<string, unknown>> = {
  namespace: string;
  fields: { [K in keyof T]: z.ZodType<T[K]> };
  native: T;
  levels: readonly ("account" | "agent")[];
  installation?: (env: Env) => {
    defaults?: Layer<T>;
    guards?: { [K in keyof T]?: Guard<T[K]> };
    problems?: string[];
  };
  check?: (values: T) => string[];
  compat?: { id: string; value: Layer<T> };
};

export function defineDomain<T extends Record<string, unknown>>(domain: ConfigDomain<T>): ConfigDomain<T> {
  return domain;
}

export type EffectiveField<V> = {
  value: V;
  origin: ConfigOrigin;
  via?: string;
  inherited: { value: V; origin: ConfigOrigin } | null;
  bounded: { requested: V; requestedOrigin: ConfigOrigin; guard: Guard<V> } | null;
  compat?: "pending";
};

export type Effective<T> = {
  values: T;
  fields: { [K in keyof T]: EffectiveField<T[K]> };
  ok: boolean;
  problems: string[];
};

export type ConfigPatch<T> = { revision: string | null; set?: Layer<T>; unset?: (keyof T)[] };
