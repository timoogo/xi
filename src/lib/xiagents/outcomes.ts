/**
 * One reading of persisted results, shared by the "Tâches" projection (tasks-view.ts), the
 * "Exécutions" projection (supervision.ts) and the execution detail (task-execution.ts).
 * Client-safe and pure. Only fixed sentences come out of here.
 *
 * Persisted semantics (watch/jobs.ts, watch/worker.ts):
 * - a handler may finish (`done`) after handling an error itself: only `result.outcome` says so;
 * - refusals (skipped, held, rejected…) are normal pipeline decisions, not errors;
 * - a `held` draft carries a stable code (drafting.ts `HeldCode`): some are normal editorial
 *   refusals, others are blocks that need someone (configuration, non-compliant drafting).
 */
export type OutcomeClass = "success" | "refusal" | "warning";
export type ResultReading = { kind: OutcomeClass; reason: string | null; attention: boolean };

/** Reasons of a held draft (drafting.ts). `attention`: a block that needs an intervention. */
export const HELD_REASONS = {
  "limits-invalid": { label: "Rédaction bloquée : limites de publication incohérentes dans la configuration du ΞAgent.", attention: true },
  "threads-disabled": { label: "Rédaction bloquée : le format thread est demandé mais désactivé pour ce ΞAgent.", attention: true },
  "non-compliant": { label: "Rédaction bloquée : brouillon non conforme après les corrections autorisées.", attention: true },
  "out-of-limits": { label: "Rédaction bloquée : le brouillon dépasse les limites de publication actuelles.", attention: true },
  "no-established-claim": { label: "Sans suite : aucune affirmation établie à rédiger.", attention: false },
  "thread-too-short": { label: "Sans suite : pas assez d’affirmations vérifiées distinctes pour un thread.", attention: false },
  declined: { label: "Sans suite : la rédaction a été déclinée (information insuffisante, redondante ou non pertinente).", attention: false },
  "model-declined": { label: "Sans suite : le modèle juge l’information insuffisante, redondante ou non pertinente.", attention: false },
  "evidence-expired": { label: "Sans suite : une preuve n’a plus de source disponible (actualité expirée).", attention: false },
  obsolete: { label: "Sans suite : le candidat a changé depuis la demande.", attention: false },
} as const;
export type HeldCode = keyof typeof HELD_REASONS;
export const isHeldCode = (value: unknown): value is HeldCode => typeof value === "string" && Object.hasOwn(HELD_REASONS, value);

const ERROR_OUTCOMES: Record<string, { reason: string; attention: boolean }> = {
  error: { reason: "Collecte terminée en erreur : la source n’a pas répondu correctement ou son flux est illisible.", attention: true },
  robots: { reason: "Collecte refusée par le fichier robots.txt de la source.", attention: true },
  "invalid-payload": { reason: "Terminée sans traitement : les données de la tâche sont invalides.", attention: true },
  // Enrichment is best effort: the evaluation goes on without it.
  empty: { reason: "Enrichissement terminé sans résultat : aucun fournisseur n’a répondu.", attention: false },
};
const REFUSAL_OUTCOMES = new Set(["skipped", "held", "rejected", "no-candidates", "no-ready", "no-material", "nothing-published", "deferred", "obsolete", "not-public", "ineligible", "already", "already-evaluated", "already-drafted", "merged", "queued", "abandoned"]);

/** What a finished (`done`) result amounts to. `kind`: the job kind, when known (a held code exists for drafts only). */
export function readResult(result: unknown, kind?: string): ResultReading {
  const value = result && typeof result === "object" && !Array.isArray(result) ? result as Record<string, unknown> : {};
  const outcome = value.outcome;
  if (outcome === "held" && isHeldCode(value.reason)) {
    const held = HELD_REASONS[value.reason];
    return { kind: held.attention ? "warning" : "refusal", reason: held.label, attention: held.attention };
  }
  // An evaluation's `held` never carries a code: an ordinary decision, its reason is on its steps.
  if (outcome === "held" && kind !== "evaluate-story") return { kind: "refusal", reason: "Sans suite : rédaction mise en attente (motif non conservé pour cette ancienne tâche).", attention: false };
  if (typeof outcome === "string" && Object.hasOwn(ERROR_OUTCOMES, outcome)) return { kind: "warning", reason: ERROR_OUTCOMES[outcome].reason, attention: ERROR_OUTCOMES[outcome].attention };
  if (typeof outcome === "string" && REFUSAL_OUTCOMES.has(outcome)) return { kind: "refusal", reason: null, attention: false };
  // A collection or discovery that found nothing new is a normal empty pass.
  if (value.new === 0 || value.proposed === 0) return { kind: "refusal", reason: null, attention: false };
  return { kind: "success", reason: null, attention: false };
}

/**
 * What one attempt (`xiagent_run.status`) amounts to. An interrupted attempt resumes later and a
 * lost lease is taken over elsewhere: neither is a failure of the task.
 */
export const RUN_STATUS_READING = {
  running: { activity: "running", label: "En cours" },
  done: { activity: "done", label: "Réussie" },
  waiting: { activity: "waiting", label: "Reportée" },
  retrying: { activity: "retrying", label: "Échec temporaire, nouvel essai prévu" },
  failed: { activity: "error", label: "Échec définitif" },
  interrupted: { activity: "waiting", label: "Interrompue, reprise prévue" },
  lost: { activity: "retrying", label: "Bail perdu, reprise ailleurs" },
} as const;

/** Badge of a recorded step (watch/steps.ts `StepState`), in the task vocabulary. */
export const STEP_STATE_READING = {
  running: { result: "running", label: "En cours" },
  done: { result: "success", label: "Réussie" },
  refused: { result: "success", label: "Sans suite" },
  warning: { result: "warning", label: "Terminée avec erreur" },
  waiting: { result: "pending", label: "Reportée" },
  failed: { result: "failed", label: "Échouée" },
  interrupted: { result: "pending", label: "Interrompue" },
  skipped: { result: "cancelled", label: "Non exécutée" },
} as const;
