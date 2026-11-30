/** Client-safe part of the supervision (supervision.ts): views, states, labels and URLs. */
export const SUPERVISION_VIEWS = ["calendar", "queue", "activity", "tasks"] as const;
export type SupervisionView = typeof SUPERVISION_VIEWS[number];
export const SUPERVISION_VIEW_LABELS: Record<SupervisionView, string> = { calendar: "Calendrier", queue: "Queue éditoriale", activity: "Exécutions", tasks: "Tâches" };
/** What an execution amounted to: "empty" (nothing relevant to do) is not an error. */
export const ACTIVITY_STATES = ["done", "empty", "warning", "waiting", "retrying", "running", "error"] as const;
export type ActivityState = typeof ACTIVITY_STATES[number];
export const ACTIVITY_STATE_LABELS: Record<ActivityState, string> = {
  done: "Réussie", empty: "Sans suite", warning: "Terminée avec erreur", waiting: "En attente", retrying: "Nouvel essai prévu", running: "En cours", error: "Échouée",
};
export const QUEUE_STATES = ["ready", "published", "withdrawn", "expired"] as const;
export type QueueStateValue = typeof QUEUE_STATES[number];
export const QUEUE_STATE_LABELS: Record<QueueStateValue, string> = { ready: "Prêt", published: "Publié", withdrawn: "Retiré", expired: "Expiré" };
export const TASK_STATES = ["running", "pending", "scheduled", "held", "done", "failed", "cancelled"] as const;
export const TASK_STATE_LABELS: Record<typeof TASK_STATES[number], string> = { running: "En cours", pending: "À venir", scheduled: "Planifiées plus tard", held: "En pause", done: "Terminées", failed: "Échouées", cancelled: "Annulées" };
/** Execution result of a task (tasks-view.ts `TaskResultState`), named as in CI pipelines. */
export const TASK_RESULT_LABELS = {
  success: "Réussie", warning: "Terminée avec erreur", failed: "Échouée", running: "En cours", pending: "En attente", held: "En pause", cancelled: "Annulée",
} as const;
export type TaskResultStateValue = keyof typeof TASK_RESULT_LABELS;
/** The same badge vocabulary for executions (activity) as for tasks. */
export const ACTIVITY_RESULT: Record<ActivityState, TaskResultStateValue> = { done: "success", empty: "success", warning: "warning", waiting: "pending", retrying: "warning", running: "running", error: "failed" };
export const TASK_KINDS = ["evaluate-story", "draft-candidate", "discover-sources", "collect-source", "publish-alert", "weekly-review", "enrich-item", "system-task", "publication-window", "editorial-diffusion"] as const;
export const TASK_KIND_LABELS: Record<typeof TASK_KINDS[number], string> = { "evaluate-story": "Évaluation", "draft-candidate": "Préparation", "discover-sources": "Découverte", "collect-source": "Collecte", "publish-alert": "Alerte", "weekly-review": "Bilan hebdomadaire", "enrich-item": "Enrichissement", "system-task": "Tâche système", "publication-window": "Fenêtre de publication", "editorial-diffusion": "Diffusion éditoriale" };

export type SupervisionParams = Partial<Record<"view" | "agent" | "topic" | "story" | "month" | "date" | "tz" | "from" | "to" | "state" | "kind" | "before", string>>;
/** The page URL with `changes` applied (undefined removes a parameter; changing a filter drops the page cursor). */
export function supervisionHref(current: SupervisionParams, changes: SupervisionParams) {
  const next = { ...current, ...("before" in changes ? {} : { before: undefined }), ...changes };
  const params = new URLSearchParams(Object.entries(next).filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1] !== ""));
  const search = params.toString();
  return `/dashboard/supervision${search ? `?${search}` : ""}`;
}
