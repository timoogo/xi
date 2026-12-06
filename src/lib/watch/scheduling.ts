/** Pure queue policy, also used to preview the order without changing scheduler state. */
export const PRIORITY = { ordinary: 0, manual: 5, major: 10 } as const;
export const AGING_MS = 6 * 60_000;
export const MAX_AGING = 20;
export const BAND_WIDTH = 5;
/** Jobs that call the local model ("system-task" is orchestrator.ts `SYSTEM_TASK_KIND`). */
export const INFERENCE_KINDS = ["evaluate-story", "draft-candidate", "enrich-publication", "system-task"] as const;
const inference = new Set<string>(INFERENCE_KINDS);
export const isInference = (kind: string) => inference.has(kind);
/**
 * Fairness ledger a claim of this kind rotates on: turns at the model (`llm:<key>`) are kept apart from other work, so
 * an agent's tasks that do not infer never spend its turn at the model; a claim made with a whole pass ahead has its
 * own (`pass:<key>`, see jobs.ts `claim`).
 */
export function ledgerKey(fairKey: string, kind: string, wholePass = false) {
  return isInference(kind) ? `${wholePass ? "pass" : "llm"}:${fairKey}` : fairKey;
}
export const STAGE_BONUS: Record<string, number> = { "draft-candidate": PRIORITY.major - 1 };
export type Candidate = {
  id: string; kind: string; rowid: number; fairKey: string; owner: string | null;
  priority: number; createdAt: number;
  override: { rank: number | null; priority: number | null } | null;
};
export type Served = ReadonlyMap<string, number>;
export type Reason = "major" | "aged" | "stage" | "manual" | "fair-turn" | "manual-order" | "priority-override" | "order";
export type Pick = { job: Candidate; slot: { fairKey: string; band: number; score: number }; reasons: Reason[] };

export function scoreOf(candidate: Candidate, now: number) {
  const bonus = STAGE_BONUS[candidate.kind] ?? 0;
  const base = candidate.override?.priority == null ? candidate.priority + bonus : Math.min(candidate.override.priority + bonus, PRIORITY.major - 1);
  const aging = Math.min(Math.max(0, Math.floor((now - candidate.createdAt) / AGING_MS)), MAX_AGING);
  const score = base + aging;
  return { score, band: Math.floor(score / BAND_WIDTH) };
}

export function nextJob(candidates: readonly Candidate[], served: Served, now: number): Pick | null {
  let winner: Candidate | undefined;
  for (const candidate of candidates) {
    if (!winner) { winner = candidate; continue; }
    const a = scoreOf(candidate, now), b = scoreOf(winner, now);
    const aServed = served.get(candidate.fairKey) ?? 0, bServed = served.get(winner.fairKey) ?? 0;
    if (a.band > b.band || (a.band === b.band && (aServed < bServed || (aServed === bServed &&
      (a.score > b.score || (a.score === b.score && (candidate.createdAt < winner.createdAt || (candidate.createdAt === winner.createdAt && candidate.rowid < winner.rowid)))))))) winner = candidate;
  }
  if (!winner) return null;
  const slotScore = scoreOf(winner, now);
  let job = winner;
  // Explicit ranking of the winning major job expresses consent to substitution.
  const protectedMajor = winner.priority >= PRIORITY.major && winner.override?.rank == null && winner.override?.priority == null;
  if (winner.owner !== null && !protectedMajor) {
    for (const candidate of candidates) {
      if (candidate.owner !== winner.owner || candidate.override?.rank == null) continue;
      if (job === winner && winner.override?.rank == null || (job.override?.rank != null && candidate.override.rank < job.override.rank)) job = candidate;
    }
  }
  const reasons: Reason[] = [];
  if (job !== winner) reasons.push("manual-order");
  if (job.override?.priority != null) reasons.push("priority-override");
  if (job.priority >= PRIORITY.major && job.override?.priority == null) reasons.push("major");
  if (now - job.createdAt >= AGING_MS) reasons.push("aged");
  if (STAGE_BONUS[job.kind]) reasons.push("stage");
  if (job.priority === PRIORITY.manual) reasons.push("manual");
  reasons.push("fair-turn");
  return { job, slot: { fairKey: winner.fairKey, ...slotScore }, reasons };
}
