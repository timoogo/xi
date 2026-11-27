import { z } from "zod";
import { defineDomain, type Env } from "../config/types";

export const autonomyFields = {
  level: z.enum(["manual", "proactive", "autonomous"]),
  collectStrategy: z.enum(["auto", "manual"]),
  collectInterval: z.number().int().min(60).max(86400),
  collectLimit: z.number().int().min(1).max(1000),
  evaluationStrategy: z.enum(["auto", "manual"]),
  evaluationInterval: z.number().int().min(60).max(86400),
  evaluationLimit: z.number().int().min(1).max(200),
};

export const autonomySchema = z.object(autonomyFields).partial().strict();
export type AgentAutonomy = z.infer<typeof autonomySchema>;
export type AutonomySettings = z.infer<ReturnType<typeof fullAutonomySchema>>;
function fullAutonomySchema() { return z.object(autonomyFields); }

function envSeconds(env: Env, key: string, fallback: number, min: number, max: number, problems?: string[]): number {
  const raw = env[key];
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw)) {
    problems?.push(`${key}: invalid value; using ${fallback}`);
    return fallback;
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    problems?.push(`${key}: invalid value; using ${fallback}`);
    return fallback;
  }
  return n;
}

export function workerCadenceSeconds(env: Env = {}): number {
  return envSeconds(env, "XI_WORKER_CADENCE_SECONDS", 600, 30, 3600);
}

export const autonomyDomain = defineDomain<AutonomySettings>({
  namespace: "autonomy",
  fields: autonomyFields,
  native: {
    level: "proactive", collectStrategy: "auto", collectInterval: 900, collectLimit: 200,
    evaluationStrategy: "auto", evaluationInterval: 600, evaluationLimit: 30,
  },
  levels: ["account", "agent"],
  compat: { id: "autonomy-level", value: { level: "autonomous" } },
  installation: (env) => {
    const problems: string[] = [];
    const cadence = envSeconds(env, "XI_WORKER_CADENCE_SECONDS", 600, 30, 3600, problems);
    const collect = envSeconds(env, "XI_AUTONOMY_MIN_COLLECT_SECONDS", 900, 60, 86400, problems);
    const evaluation = envSeconds(env, "XI_AUTONOMY_MIN_EVALUATION_SECONDS", 600, 60, 86400, problems);
    return {
      guards: {
        collectInterval: { kind: "min", value: Math.max(collect, cadence), source: cadence > collect ? "XI_WORKER_CADENCE_SECONDS" : "XI_AUTONOMY_MIN_COLLECT_SECONDS" },
        evaluationInterval: { kind: "min", value: Math.max(evaluation, cadence), source: cadence > evaluation ? "XI_WORKER_CADENCE_SECONDS" : "XI_AUTONOMY_MIN_EVALUATION_SECONDS" },
      },
      problems,
    };
  },
});
