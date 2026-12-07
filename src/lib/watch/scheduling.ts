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

/** A job's base priority: its own (or its override), plus its stage bonus; overrides never reach the major band. */
function baseOf(candidate: Candidate) {
  const bonus = STAGE_BONUS[candidate.kind] ?? 0;
  return candidate.override?.priority == null ? candidate.priority + bonus : Math.min(candidate.override.priority + bonus, PRIORITY.major - 1);
}
const agingOf = (since: number, now: number) => Math.min(Math.max(0, Math.floor((now - since) / AGING_MS)), MAX_AGING);

/** A job's rank among its own fair key's jobs: base priority aged since its creation. */
export function scoreOf(candidate: Candidate, now: number) {
  const score = baseOf(candidate) + agingOf(candidate.createdAt, now);
  return { score, band: Math.floor(score / BAND_WIDTH) };
}

/** Within one fair key: the highest aged score, then the oldest. */
function better(a: Candidate, b: Candidate, now: number) {
  const x = scoreOf(a, now).score, y = scoreOf(b, now).score;
  return x > y || (x === y && (a.createdAt < b.createdAt || (a.createdAt === b.createdAt && a.rowid < b.rowid)));
}

/**
 * Next job. First the fair key whose turn it is: the highest band of its best base priority (urgent and manual
 * work first) plus one point per AGING_MS since that key was last served (a key never served counts as having
 * waited the longest), then the least recently served. Then that key's own job, ranked by base priority aged since
 * its creation. The age of a key's backlog thus never puts it ahead of other keys: aging orders a key's own jobs,
 * and the wait since a key's last turn bounds how long urgent or manual work of others can keep it waiting.
 */
export function nextJob(candidates: readonly Candidate[], served: Served, now: number): Pick | null {
  const best = new Map<string, Candidate>(), top = new Map<string, number>();
  for (const candidate of candidates) {
    const current = best.get(candidate.fairKey);
    if (!current || better(candidate, current, now)) best.set(candidate.fairKey, candidate);
    top.set(candidate.fairKey, Math.max(top.get(candidate.fairKey) ?? -Infinity, baseOf(candidate)));
  }
  const slotOf = (key: string) => {
    const lastServed = served.get(key) ?? 0;
    const score = top.get(key)! + (lastServed ? agingOf(lastServed, now) : MAX_AGING);
    return { score, band: Math.floor(score / BAND_WIDTH), lastServed };
  };
  let winner: Candidate | undefined, slot: ReturnType<typeof slotOf> | undefined;
  for (const [key, candidate] of best) {
    const next = slotOf(key);
    if (!winner || !slot || next.band > slot.band || (next.band === slot.band && (next.lastServed < slot.lastServed || (next.lastServed === slot.lastServed &&
      (next.score > slot.score || (next.score === slot.score && better(candidate, winner, now))))))) { winner = candidate; slot = next; }
  }
  if (!winner) return null;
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
  return { job, slot: { fairKey: winner.fairKey, score: slot!.score, band: slot!.band }, reasons };
}
