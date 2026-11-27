import type { ConfigDomain, ConfigOrigin, Effective, EffectiveField, Env, Layer } from "./types";

export type ResolveInput<T> = {
  env?: Env;
  account?: { values: Layer<T>; valid: boolean; via?: string };
  agent?: { values: Layer<T>; valid: boolean; baseline: readonly string[] };
};

/** Resolve stored overrides without mutating them. Invalid layers fail closed. */
export function resolveSettings<T extends Record<string, unknown>>(
  domain: ConfigDomain<T>, input: ResolveInput<T> = {},
): Effective<T> {
  const installation = domain.installation?.(input.env ?? {}) ?? {};
  const problems = [...(installation.problems ?? [])];
  let ok = true;
  const validate = (name: string, layer: Layer<T> | undefined, valid: boolean): Layer<T> => {
    if (!valid) {
      ok = false;
      problems.push(`${name}: invalid configuration`);
      return {};
    }
    const values: Layer<T> = {};
    let layerValid = true;
    for (const key of Object.keys(domain.fields) as (keyof T)[]) {
      const value = layer?.[key];
      if (value === undefined) continue;
      const parsed = domain.fields[key].safeParse(value);
      if (!parsed.success) {
        ok = false;
        layerValid = false;
        problems.push(`${name}.${String(key)}: invalid value`);
      } else {
        values[key] = parsed.data;
      }
    }
    // A malformed layer must never partially drive automatic actions.
    return layerValid ? values : {};
  };
  const defaults = validate("installation", installation.defaults, true);
  const account = validate("account", input.account?.values, input.account?.valid ?? true);
  const agent = validate("agent", input.agent?.values, input.agent?.valid ?? true);
  const compatPending = !!input.agent && !!domain.compat && !input.agent.baseline.includes(domain.compat.id);
  const fields = {} as Effective<T>["fields"];
  const values = {} as T;
  for (const key of Object.keys(domain.fields) as (keyof T)[]) {
    let value = domain.native[key];
    let origin: ConfigOrigin = "native";
    let inherited: EffectiveField<T[typeof key]>["inherited"] = null;
    let via: string | undefined;
    let compat: "pending" | undefined;
    const apply = (next: T[typeof key] | undefined, nextOrigin: ConfigOrigin, nextVia?: string) => {
      if (next === undefined) return;
      inherited = { value, origin };
      value = next;
      origin = nextOrigin;
      via = nextVia;
      compat = undefined;
    };
    apply(defaults[key], "installation");
    apply(account[key], "account", input.account?.via);
    if (compatPending && agent[key] === undefined) {
      apply(domain.compat?.value[key], "agent");
      if (domain.compat?.value[key] !== undefined) compat = "pending";
    }
    apply(agent[key], "agent");
    const guard = installation.guards?.[key];
    let bounded: EffectiveField<T[typeof key]>["bounded"] = null;
    if (guard) {
      let next = value;
      if (guard.kind === "min" && typeof value === "number" && value < guard.value) next = guard.value as T[typeof key];
      if (guard.kind === "max" && typeof value === "number" && value > guard.value) next = guard.value as T[typeof key];
      if (guard.kind === "allow" && !guard.values.includes(value)) next = guard.fallback;
      if (next !== value) {
        bounded = { requested: value, requestedOrigin: origin, guard };
        value = next;
      }
    }
    values[key] = value;
    fields[key] = { value, origin, inherited, bounded, ...(via ? { via } : {}), ...(compat ? { compat } : {}) };
  }
  const checks = domain.check?.(values) ?? [];
  if (checks.length) ok = false;
  problems.push(...checks);
  return { values, fields, ok, problems };
}
