"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { ArrowLeft, ChevronRight, RotateCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { duration } from "@/components/konstruktor/pipeline-status";
import { HELD_REASONS, isHeldCode, RUN_STATUS_READING } from "@/lib/xiagents/outcomes";
import { ACTIVITY_RESULT, TASK_KIND_LABELS, TASK_RESULT_LABELS, type ActivityState, type TaskResultStateValue } from "@/lib/xiagents/supervision-shared";
import type { ExecutionStep } from "@/lib/xiagents/task-execution";
import type { TaskView } from "@/lib/xiagents/tasks-view";
import { cn } from "@/lib/utils";
import { TaskStatusBadge, taskResultState } from "./task-status-badge";

const formatDate = (at: number) => new Intl.DateTimeFormat("fr-FR", { dateStyle: "short", timeStyle: "short" }).format(at);
const formatInstant = (at: number | null) => at === null ? "—" : new Intl.DateTimeFormat("fr-FR", { dateStyle: "short", timeStyle: "medium" }).format(at);
const tabs = ["Détails", "Journaux", "Résultat"] as const;
type Tab = typeof tabs[number];
type StepValue = string | number | boolean | null;
type Log = { at: number; level: string; message: string };
type Attempt = { id: string; status: string; statusLabel?: string; attempt: number; maxAttempts: number; startedAt: number; finishedAt: number | null; trigger: string; logs: Log[]; result: Record<string, StepValue> | null; steps?: ExecutionStep[]; detailHref: string | null };
type History = "available" | "partial" | "no-steps" | "unavailable" | "not-started";
/** GET /api/xiagents/tasks/[id]/execution (task-execution.ts). */
type Execution = { steps: ExecutionStep[] | null; stepsSource?: "recorded" | "legacy-log" | "none"; history?: History; pipelineLinks: { href: string; label: string }[]; attempts: Attempt[] };
const LIVE = ["running", "pending", "scheduled"];

/** Persisted attempt statuses (xiagent_run), read as in outcomes.ts: a retried attempt is not the task's outcome. */
export function attemptBadge(attempt: Pick<Attempt, "status" | "statusLabel">): { state: TaskResultStateValue; label: string } {
  const reading = (RUN_STATUS_READING as Record<string, { activity: ActivityState; label: string } | undefined>)[attempt.status];
  return { state: reading ? ACTIVITY_RESULT[reading.activity] : "pending", label: attempt.statusLabel ?? reading?.label ?? attempt.status };
}

/** Why no step is shown: never reconstructed, only explained. */
export const HISTORY_MESSAGES: Record<Exclude<History, "available" | "partial">, string> = {
  "no-steps": "Cette exécution est antérieure au suivi détaillé des étapes (ou ce type de tâche n’en expose pas) : seules la tentative et son résultat global sont disponibles.",
  unavailable: "Historique détaillé indisponible : les tentatives ont été purgées après la durée de rétention (30 jours) ou n’ont pas été conservées.",
  "not-started": "La tâche n’a pas encore démarré.",
};
const PARTIAL_MESSAGE = "Certaines tentatives antérieures n’ont pas de détail par étape : seul leur résultat global est conservé.";

// ---------------------------------------------------------------- step results

/** French names of the scalar keys recorded by the engine steps (watch/steps.ts `stepOutcome`). Unknown keys stay raw. */
export const RESULT_LABELS: Record<string, string> = {
  outcome: "Décision", reason: "Motif", code: "Code", status: "Statut", kind: "Nature", level: "Niveau de vérification",
  new: "Nouveaux éléments", seen: "Déjà connus", items: "Éléments", httpStatus: "Statut HTTP", notModified: "Source inchangée (304)", collectable: "Collectable", readable: "Lisible",
  relevance: "Pertinence", relevant: "Pertinente", score: "Score", impact: "Impact", importance: "Importance", freshness: "Fraîcheur", independent: "Sources indépendantes", primary: "Source primaire",
  claims: "Affirmations extraites", contradictions: "Contradictions", contradictionsKept: "Contradictions retenues",
  established: "Preuves établies", corroborated: "Preuves corroborées", supported: "Preuves étayées", singleSource: "Preuves à source unique", unsupported: "Affirmations non étayées", contradicted: "Affirmations contredites",
  lane: "Voie éditoriale", draftId: "Brouillon", format: "Format", messages: "Messages", characters: "Caractères", problems: "Problèmes détectés", priority: "Priorité",
  providers: "Fournisseurs", cached: "Depuis le cache", strategy: "Stratégie", enriched: "Sources enrichies", sources: "Sources", usable: "Sources exploitables", references: "Références", extractionReset: "Extraction réinitialisée", contentGate: "Contrôle du contenu",
  proposed: "Propositions", validated: "Validées", kept: "Conservées", examined: "Examinés", published: "Publiés", selected: "Sélectionnés", skipped: "Ignorés", waiting: "En attente", withdrawn: "Retirés", approved: "Approuvés", rejected: "Rejetés", max: "Maximum", citedBy: "Cité par",
  concepts: "Concepts", relations: "Relations", created: "Créés", reused: "Réutilisés", domains: "Domaines", topics: "Topics", agents: "ΞAgents", candidates: "Candidats", calls: "Appels", groups: "Groupes", placed: "Placés",
  near: "Actualités proches", merged: "Fusionnée", absorbed: "Absorbée", related: "Liée à un contenu existant", rivals: "Concurrents", reassigned: "Réaffectés", obsolete: "Obsolète",
  version: "Version", resumed: "Reprise", reportSaved: "Rapport enregistré", modelCalled: "Modèle appelé", llm: "Modèle utilisé", running: "En cours", success: "Succès",
  durationMs: "Durée", missedMinutes: "Minutes manquées", pendingCollections: "Collectes en attente", from: "Depuis", to: "Jusqu’à", grantedUntil: "Accordé jusqu’au",
};
const VALUE_LABELS: Record<string, Record<string, string>> = {
  outcome: {
    ok: "Terminée", "not-modified": "Source inchangée", error: "Erreur gérée", robots: "Refusée par robots.txt", skipped: "Ignorée", "already-evaluated": "Déjà évaluée", merged: "Fusionnée",
    accepted: "Acceptée", rejected: "Rejetée", held: "Mise en attente", drafted: "Brouillon préparé", "already-drafted": "Déjà rédigée", published: "Publiée", "nothing-published": "Rien à publier",
    "no-candidates": "Aucun candidat", deferred: "Reportée", queued: "Mise en file", "no-ready": "Aucun contenu prêt", "no-material": "Aucune matière", selected: "Sélectionnée", empty: "Aucun résultat",
    done: "Terminée", complete: "Terminée", "invalid-payload": "Données invalides", ineligible: "Inéligible", obsolete: "Obsolète", model: "Par le modèle", deterministic: "Sans modèle",
    "not-public": "Non publique", already: "Déjà traitée", created: "Créée", "already-known": "Déjà connue", unusable: "Inexploitable", abandoned: "Abandonnée",
  },
  lane: { immediate: "Alerte immédiate", weekly: "Bilan hebdomadaire", night: "Créneau de nuit", normal: "Circuit normal" },
  priority: { low: "Basse", normal: "Normale", high: "Haute" },
  format: { thread: "Thread", single: "Message unique", post: "Message unique" },
};
const PERCENT_KEYS = new Set(["relevance", "importance", "freshness"]);
const DATE_KEYS = new Set(["from", "to", "grantedUntil"]);
const numberFormat = new Intl.NumberFormat("fr-FR", { maximumFractionDigits: 2 });

/** One result entry, labelled for a reader; never interprets free text (the projection holds none). */
export function formatResultEntry(key: string, value: StepValue): { key: string; label: string; text: string; href?: string } {
  const label = RESULT_LABELS[key] ?? key;
  if (value === null) return { key, label, text: "—" };
  if (typeof value === "boolean") return { key, label, text: value ? "Oui" : "Non" };
  if (typeof value === "number") {
    if (key === "durationMs") return { key, label, text: duration(value) };
    if (DATE_KEYS.has(key) && value > 1e11) return { key, label, text: formatInstant(value) };
    if (PERCENT_KEYS.has(key) && value >= 0 && value <= 1) return { key, label, text: `${Math.round(value * 100)} %` };
    return { key, label, text: numberFormat.format(value) };
  }
  if (key === "draftId") return { key, label, text: "Ouvrir le brouillon", href: `/dashboard/publications/${encodeURIComponent(value)}` };
  if (key === "reason" && isHeldCode(value)) return { key, label, text: HELD_REASONS[value].label };
  return { key, label, text: VALUE_LABELS[key]?.[value] ?? value };
}

function ResultList({ result }: { result: Record<string, StepValue> }) {
  return <dl className="mt-2 grid gap-x-4 gap-y-1 sm:grid-cols-2">{Object.entries(result).map(([key, value]) => {
    const entry = formatResultEntry(key, value);
    return <div key={key} data-result-key={key} className="flex min-w-0 flex-wrap gap-x-1 break-words [overflow-wrap:anywhere]"><dt className="text-muted-foreground">{entry.label} :</dt><dd className="font-medium">{entry.href ? <Link className="underline" href={entry.href}>{entry.text}</Link> : entry.text}</dd></div>;
  })}</dl>;
}

const LOG_LEVELS: Record<string, string> = { info: "Information", warn: "Avertissement", error: "Erreur" };
function LogList({ logs }: { logs: Log[] }) {
  return <ol className="mt-2 space-y-2">{logs.map((log, index) => <li key={`${log.at}-${index}`} data-level={log.level} className="break-words rounded-md bg-muted/40 p-2 text-xs [overflow-wrap:anywhere]"><span className="text-muted-foreground">{formatInstant(log.at)} · {LOG_LEVELS[log.level] ?? log.level}</span><p className="mt-1 whitespace-pre-wrap">{log.message}</p></li>)}</ol>;
}

// ---------------------------------------------------------------- step cards

/** Duration of a step; a running step counts live from its start. */
export const stepDuration = (step: Pick<ExecutionStep, "state" | "startedAt" | "durationMs">, now: number) =>
  step.durationMs ?? (step.state === "running" && step.startedAt !== null ? Math.max(0, now - step.startedAt) : null);
const dependencies = (step: ExecutionStep, labels: Map<string, string>) => step.dependsOn.map(key => labels.get(key) ?? key).join(", ");

/** One step of the pipeline (CI-style card): index, label, badge, duration, model, dependencies. */
export function StepCard({ step, index, labels, now, onSelect }: { step: ExecutionStep; index: number; labels: Map<string, string>; now: number; onSelect: () => void }) {
  const elapsed = stepDuration(step, now);
  return <button type="button" data-step={step.key} onClick={onSelect} className="flex w-full min-w-0 items-center gap-3 rounded-lg border p-4 text-left transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
    <span className="self-start text-xs tabular-nums text-muted-foreground">{String(index + 1).padStart(2, "0")}</span>
    <span className="min-w-0 flex-1">
      <span className="block break-words font-medium [overflow-wrap:anywhere]">{step.label}</span>
      <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
        <TaskStatusBadge state={taskResultState(step.resultState)} label={step.stateLabel} />
        {elapsed !== null && <span className="tabular-nums"><span className="sr-only">Durée : </span>{duration(elapsed)}</span>}
        {step.model && <span className="min-w-0 break-all"><span className="sr-only">Modèle : </span>{step.model}</span>}
      </span>
      {step.dependsOn.length > 0 && <span className="mt-1 block break-words text-xs text-muted-foreground [overflow-wrap:anywhere]">Dépend de : {dependencies(step, labels)}</span>}
    </span>
    <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground" />
  </button>;
}

// ---------------------------------------------------------------- loading

class LoadError extends Error { constructor(readonly status: number) { super("execution unavailable"); } }
const loadMessage = (error: unknown) => error instanceof LoadError
  ? error.status === 401 ? "Session expirée : reconnectez-vous pour charger l’exécution."
    : error.status === 404 ? "Exécution introuvable : la tâche n’existe plus ou n’appartient pas à ce compte."
      : `Chargement de l’exécution impossible (erreur serveur ${error.status || "inattendue"}).`
  : "Chargement de l’exécution impossible (réseau ou serveur indisponible).";

/** A persistent task and the steps its attempts really recorded (task-execution.ts). */
export function TaskExecutionDialog({ task, open, onOpenChange, agentLabel, actions, onReturnFocus }: {
  task: TaskView | null; open: boolean; onOpenChange: (open: boolean) => void; agentLabel: string; actions?: ReactNode; onReturnFocus?: () => void;
}) {
  const [detail, setDetail] = useState(false);
  const [stepKey, setStepKey] = useState<string | null>(null);
  const [attemptId, setAttemptId] = useState<string | null>(null);
  const [loaded, setLoaded] = useState<{ taskId: string; execution: Execution } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [tab, setTab] = useState<Tab>("Détails");
  const [now, setNow] = useState(() => Date.now());
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const id = useId();
  const taskId = task?.id, taskStatus = task?.status;
  useEffect(() => { setDetail(false); setStepKey(null); setAttemptId(null); setTab("Détails"); setLoadError(null); }, [taskId, open]);
  // The data of the previous load stays shown while a status change reloads it: only another task clears it.
  const execution = loaded && loaded.taskId === taskId ? loaded.execution : null;
  useEffect(() => {
    if (!open || !taskId || !taskStatus) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    async function load() {
      let ok = false;
      try {
        const response = await fetch(`/api/xiagents/tasks/${encodeURIComponent(taskId!)}/execution`, { signal: controller.signal, cache: "no-store" });
        if (!response.ok) throw new LoadError(response.status);
        const result = await response.json() as Execution;
        if (!result || !Array.isArray(result.attempts)) throw new LoadError(0);
        if (!controller.signal.aborted) { setLoaded({ taskId: taskId!, execution: result }); setLoadError(null); setNow(Date.now()); ok = true; }
      } catch (error) {
        if (!controller.signal.aborted) { failures++; setLoadError(loadMessage(error)); }
      } finally {
        // Live tasks poll; a finished task retries a transient failure twice (e.g. the request made right when
        // the task finished, during a server restart), then waits for "Réessayer".
        if (!controller.signal.aborted) {
          if (LIVE.includes(taskStatus!)) timer = setTimeout(load, 10000);
          else if (!ok && failures <= 2) timer = setTimeout(load, 3000 * failures);
        }
      }
    }
    void load();
    return () => { controller.abort(); if (timer) clearTimeout(timer); };
  }, [open, taskId, taskStatus, reload]);
  const attempts = execution?.attempts ?? [];
  const chosen = attemptId ? attempts.find(attempt => attempt.id === attemptId && attempt.steps?.length) : undefined;
  const steps = chosen?.steps ?? execution?.steps ?? null;
  const legacy = !chosen && execution?.stepsSource === "legacy-log";
  const stepAttempts = attempts.filter(attempt => attempt.steps?.length);
  const shownAttempt = chosen ?? (legacy ? undefined : stepAttempts.at(-1));
  const anyRunning = !!steps?.some(step => step.state === "running");
  useEffect(() => {
    if (!open || !anyRunning) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [open, anyRunning]);
  if (!task) return null;
  const kind = TASK_KIND_LABELS[task.kind as keyof typeof TASK_KIND_LABELS] ?? task.kind;
  const state = TASK_RESULT_LABELS[task.result.state];
  const reason = <div className="rounded-lg border bg-muted/30 p-3 text-sm"><p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Raison de l’état</p><p className="mt-1 flex flex-wrap items-center gap-x-2"><TaskStatusBadge state={task.result.state} /><span className="break-words [overflow-wrap:anywhere]">{task.result.reason}</span></p>{!task.result.attention && ["failed", "warning"].includes(task.result.state) && <p className="mt-1 text-xs text-muted-foreground">Aucune intervention requise.</p>}</div>;
  const labels = new Map((steps ?? []).map(step => [step.key, step.label]));
  const selectedStep = steps?.find(step => step.key === stepKey);
  const stepLegacy = !!selectedStep && (legacy || selectedStep.attempt === null);
  const priority = task.override?.priority ? ({ low: "Basse", normal: "Normale", high: "Haute" } as const)[task.override.priority] : `Calculée (${task.computed.priority})`;
  const retry = <Button variant="outline" size="sm" onClick={() => setReload(value => value + 1)}><RotateCw />Réessayer</Button>;
  const errorBlock = (stale: boolean) => loadError && <div role="alert" className="flex flex-wrap items-center gap-2 rounded-lg border border-destructive/40 p-3 text-sm"><TaskStatusBadge state="failed" label={stale ? "Actualisation impossible" : "Erreur de chargement"} /><span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">{loadError}{stale ? " Les données affichées peuvent être anciennes." : ""}</span>{retry}</div>;
  const pending = (what: string) => loadError ? errorBlock(false) : <p className="text-muted-foreground">Chargement {what}…</p>;
  const showSteps = (attempt: string | null) => { setAttemptId(attempt); setStepKey(null); setDetail(false); };
  const taskLogs = () => attempts.some(attempt => attempt.logs.length) ? attempts.filter(attempt => attempt.logs.length).map(attempt => <div key={attempt.id}><p className="font-medium">Tentative {attempt.attempt}</p><LogList logs={attempt.logs} /></div>) : <p className="text-muted-foreground">Aucun journal disponible.</p>;
  const taskResults = () => attempts.some(attempt => attempt.result) ? attempts.filter(attempt => attempt.result).map(attempt => <div key={attempt.id}><p className="font-medium">Tentative {attempt.attempt}</p><ResultList result={attempt.result!} />{attempt.detailHref && <Link className="mt-2 inline-block underline" href={attempt.detailHref}>Voir le détail de l’exécution</Link>}</div>) : <p className="text-muted-foreground">Aucun résultat disponible.</p>;
  const noAttempts = execution?.history === "not-started" ? "Aucune tentative : la tâche n’a pas encore démarré." : "Aucune tentative enregistrée (historique purgé ou non conservé).";
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent onCloseAutoFocus={event => { if (onReturnFocus) { event.preventDefault(); onReturnFocus(); } }} className="flex max-h-[min(90dvh,52rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-4xl">
      <DialogHeader className="shrink-0 border-b px-5 py-5 pr-12 text-left sm:px-6">
        <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Exécution · {kind}</p>
        <DialogTitle className="break-words leading-snug [overflow-wrap:anywhere]">{task.title}</DialogTitle>
        <DialogDescription>{agentLabel} · {state}</DialogDescription>
      </DialogHeader>
      <dl className="grid shrink-0 grid-cols-2 gap-x-4 gap-y-3 border-b bg-muted/30 px-5 py-3 text-xs sm:grid-cols-4 sm:px-6">
        <div><dt className="text-muted-foreground">Créée</dt><dd className="mt-1 font-medium">{formatDate(task.createdAt)}</dd></div>
        <div><dt className="text-muted-foreground">Dernière mise à jour</dt><dd className="mt-1 font-medium">{formatDate(task.updatedAt)}</dd></div>
        <div><dt className="text-muted-foreground">Tentatives</dt><dd className="mt-1 font-medium">{task.attempts} / {task.maxAttempts}</dd></div>
        <div><dt className="text-muted-foreground">Priorité</dt><dd className="mt-1 font-medium">{priority}</dd></div>
      </dl>
      <div className="min-h-0 overflow-y-auto px-5 py-5 sm:px-6">
        {!detail ? <div className="space-y-4">
          {reason}
          <div><p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Chemin d’exécution</p><h3 className="mt-1 font-semibold">Tâche persistante</h3>{shownAttempt && <p className="mt-1 text-xs text-muted-foreground">Étapes de la tentative {shownAttempt.attempt} / {shownAttempt.maxAttempts}{chosen ? "" : " (dernière tentative détaillée)"}.</p>}</div>
          {execution && loadError && errorBlock(true)}
          {stepAttempts.length > 1 && <div role="group" aria-label="Tentative affichée" className="flex flex-wrap gap-1">{stepAttempts.map(attempt => {
            const pressed = attempt.id === shownAttempt?.id;
            return <Button key={attempt.id} type="button" size="sm" variant={pressed ? "secondary" : "outline"} aria-pressed={pressed} onClick={() => showSteps(attempt.id === stepAttempts.at(-1)?.id ? null : attempt.id)}>Tentative {attempt.attempt}</Button>;
          })}</div>}
          {!execution ? pending("du chemin d’exécution") : steps?.length ? <>
            <ol aria-label="Étapes de l’exécution" className="space-y-2">{steps.map((step, index) => <li key={step.key}><StepCard step={step} index={index} labels={labels} now={now} onSelect={() => { setStepKey(step.key); setDetail(true); }} /></li>)}</ol>
            {legacy && <p className="text-xs text-muted-foreground">Étapes issues des journaux historiques de cette tâche : dates, durées, modèle et résultat par étape non enregistrés.</p>}
            {execution.history === "partial" && !chosen && <p className="text-xs text-muted-foreground">{PARTIAL_MESSAGE}</p>}
          </> : <>
            <p data-history={execution.history ?? "no-steps"} className="text-sm text-muted-foreground">{HISTORY_MESSAGES[execution.history === "unavailable" || execution.history === "not-started" ? execution.history : "no-steps"]}</p>
            <button type="button" onClick={() => { setStepKey(null); setDetail(true); }} className="flex w-full min-w-0 items-center gap-3 rounded-lg border p-4 text-left transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
              <span className="min-w-0 flex-1"><span className="block break-words font-medium [overflow-wrap:anywhere]">{task.title}</span><span className="mt-1 flex flex-wrap items-center gap-x-1 text-xs text-muted-foreground"><TaskStatusBadge state={task.result.state} /> · {kind}</span></span>
              <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground" />
            </button>
          </>}
          {execution?.pipelineLinks?.length ? <div className="text-sm"><p className="font-medium">Exécutions associées</p><ul className="mt-1 space-y-1">{execution.pipelineLinks.map(link => <li key={link.href}><Link className="underline" href={link.href}>{link.label}</Link></li>)}</ul></div> : null}
          {task.reasons.length > 0 && <div className="text-sm"><p className="font-medium">Ordre et attente</p><ul className="mt-1 list-inside list-disc text-muted-foreground">{task.reasons.map(reason => <li key={reason.code}>{reason.label}</li>)}</ul></div>}
        </div> : <div className="space-y-5">
          <Button variant="outline" size="sm" onClick={() => setDetail(false)}><ArrowLeft />Retour au pipeline</Button>
          <div><p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{selectedStep ? "Étape sélectionnée" : "Tâche sélectionnée"}</p><h3 className="mt-1 break-words font-semibold [overflow-wrap:anywhere]">{selectedStep?.label ?? task.title}</h3>
            {selectedStep && <p className="mt-1 flex flex-wrap items-center gap-x-2 text-sm"><TaskStatusBadge state={taskResultState(selectedStep.resultState)} label={selectedStep.stateLabel} />{selectedStep.reason && <span className="break-words text-muted-foreground [overflow-wrap:anywhere]">{selectedStep.reason}</span>}</p>}</div>
          {!selectedStep && reason}
          <div role="tablist" aria-label={selectedStep ? "Informations de l’étape" : "Informations de la tâche"} className="flex flex-wrap gap-1 border-b">
            {tabs.map((name, index) => <button key={name} ref={element => { tabRefs.current[index] = element; }} type="button" role="tab" id={`${id}-tab-${index}`} aria-controls={`${id}-panel-${index}`} aria-selected={tab === name} tabIndex={tab === name ? 0 : -1} onClick={() => setTab(name)} onKeyDown={event => {
              const next = event.key === "ArrowRight" ? (index + 1) % tabs.length : event.key === "ArrowLeft" ? (index + tabs.length - 1) % tabs.length : event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : -1;
              if (next >= 0) { event.preventDefault(); setTab(tabs[next]); tabRefs.current[next]?.focus(); }
            }} className={cn("border-b-2 px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring", tab === name ? "border-primary font-medium text-primary" : "border-transparent text-muted-foreground hover:text-foreground")}>{name}</button>)}
          </div>
          {tabs.map((name, index) => tab === name && <div key={name} role="tabpanel" id={`${id}-panel-${index}`} aria-labelledby={`${id}-tab-${index}`} tabIndex={0} className="space-y-4 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            {name === "Détails" && <>
              {selectedStep && <dl className="grid gap-3 sm:grid-cols-2">
                <div className="sm:col-span-2"><dt className="text-xs text-muted-foreground">État</dt><dd className="flex flex-wrap items-center gap-x-2"><TaskStatusBadge state={taskResultState(selectedStep.resultState)} label={selectedStep.stateLabel} /><span className="break-words [overflow-wrap:anywhere]">{selectedStep.reason ?? (stepLegacy ? "" : "Aucun motif particulier enregistré.")}</span></dd></div>
                <div><dt className="text-xs text-muted-foreground">Début</dt><dd className="tabular-nums">{formatInstant(selectedStep.startedAt)}</dd></div>
                <div><dt className="text-xs text-muted-foreground">Fin</dt><dd className="tabular-nums">{selectedStep.state === "running" ? "En cours" : formatInstant(selectedStep.finishedAt)}</dd></div>
                <div><dt className="text-xs text-muted-foreground">Durée</dt><dd className="tabular-nums">{duration(stepDuration(selectedStep, now))}</dd></div>
                <div><dt className="text-xs text-muted-foreground">Tentative</dt><dd>{selectedStep.attempt ?? "—"}</dd></div>
                <div><dt className="text-xs text-muted-foreground">Modèle</dt><dd className="break-all">{selectedStep.model ?? (stepLegacy ? "—" : "Aucun appel de modèle enregistré")}</dd></div>
                <div><dt className="text-xs text-muted-foreground">Dépend de</dt><dd className="break-words [overflow-wrap:anywhere]">{selectedStep.dependsOn.length ? dependencies(selectedStep, labels) : stepLegacy ? "—" : "Aucune dépendance"}</dd></div>
              </dl>}
              {stepLegacy && <p className="text-muted-foreground">Étape issue des journaux historiques : dates, durée, modèle, dépendances et résultat de l’étape non enregistrés.</p>}
              <dl className="grid gap-3 sm:grid-cols-2"><div><dt className="text-xs text-muted-foreground">Nature</dt><dd>{kind}</dd></div><div><dt className="text-xs text-muted-foreground">Responsable</dt><dd>{agentLabel}</dd></div><div><dt className="text-xs text-muted-foreground">Tentatives de la tâche</dt><dd>{task.attempts} / {task.maxAttempts}</dd></div>{task.status === "scheduled" && <div><dt className="text-xs text-muted-foreground">Pas avant</dt><dd>{formatDate(task.runAfter)}</dd></div>}</dl>
              {task.reasons.length > 0 && <div><p className="font-medium">Raisons de l’ordre ou de l’attente</p><ul className="mt-1 list-inside list-disc text-muted-foreground">{task.reasons.map(reason => <li key={reason.code}>{reason.label}</li>)}</ul></div>}
              {!selectedStep && <p className="text-muted-foreground">Les dépendances et le modèle d’inférence sont suivis par étape ; aucune étape détaillée n’est disponible pour cette tâche.</p>}
              <div><p className="font-medium">Tentatives enregistrées</p>{execution ? attempts.length ? <ol className="mt-2 space-y-2">{attempts.map(attempt => <li key={attempt.id} className="rounded-md border p-3">
                <p className="flex flex-wrap items-center gap-x-2">Tentative {attempt.attempt} / {attempt.maxAttempts} <TaskStatusBadge {...attemptBadge(attempt)} /></p>
                <p className="mt-1 text-xs text-muted-foreground">Début : {formatDate(attempt.startedAt)}{attempt.finishedAt ? ` · Fin : ${formatDate(attempt.finishedAt)}` : ""}{attempt.steps?.length ? ` · ${attempt.steps.length} étape(s)` : " · sans détail par étape"}</p>
                <p className="mt-1 flex flex-wrap gap-x-3 text-xs">
                  {attempt.steps?.length && attempt.id !== shownAttempt?.id ? <button type="button" className="underline focus-visible:rounded focus-visible:outline-2 focus-visible:outline-ring" onClick={() => showSteps(attempt.id === stepAttempts.at(-1)?.id ? null : attempt.id)}>Afficher les étapes de cette tentative</button> : null}
                  {attempt.detailHref && <Link className="underline" href={attempt.detailHref}>Voir l’exécution</Link>}
                </p>
              </li>)}</ol> : <p className="mt-1 text-muted-foreground">{noAttempts}</p> : <div className="mt-1">{pending("des tentatives")}</div>}</div>
            </>}
            {name === "Journaux" && <>{!execution ? pending("des journaux") : selectedStep && !stepLegacy
              ? selectedStep.logs.length ? <div><p className="font-medium">Journal de l’étape</p><LogList logs={selectedStep.logs} /></div> : <p className="text-muted-foreground">Aucun journal enregistré pour cette étape.</p>
              : <>{stepLegacy && <p className="text-muted-foreground">Les journaux par étape ne sont pas disponibles pour cette exécution historique ; voici ceux de la tâche.</p>}{taskLogs()}{!selectedStep && ["failed", "warning"].includes(task.result.state) && <p className="text-muted-foreground">{task.result.reason}</p>}</>}</>}
            {name === "Résultat" && <>{!execution ? pending("du résultat") : selectedStep && !stepLegacy
              ? selectedStep.result && Object.keys(selectedStep.result).length ? <div><p className="font-medium">Résultat de l’étape</p><ResultList result={selectedStep.result} /></div> : <p className="text-muted-foreground">{selectedStep.state === "running" ? "Étape en cours : son résultat n’est pas encore disponible." : "Aucun résultat chiffré enregistré pour cette étape."}</p>
              : <>{stepLegacy && <p className="text-muted-foreground">Le résultat par étape n’est pas disponible pour cette exécution historique ; voici celui de la tâche.</p>}{taskResults()}</>}</>}
          </div>)}
        </div>}
      </div>
      {actions && <div className="flex shrink-0 flex-wrap justify-end gap-2 border-t px-5 py-3 sm:px-6">{actions}</div>}
    </DialogContent>
  </Dialog>;
}
