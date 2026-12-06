import { diagnoseError, emitIndexSlow, editorialDecision, emit, observeBinding, taskScope, type WatchObserver } from "./events";
import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import type { ArbitrationService } from "../arbiter/arbitration";
import { hasReady, syncEditorialQueue } from "./queue";
import type { AccountStore } from "../accounts/store";
import type { PublicationStore } from "../publications/store";
import { createJobQueue, retryDelay, PRIORITY, type ConcurrencyLimit, type Job, type JobQueue } from "./jobs";
import { DIFFUSION_KIND, SYSTEM_TASK_KIND } from "./orchestrator";
import { activeGrants, admit, attemptEstimates, catchUp, checkpointEstimates, classifyError, drainLimits, finishRun, globalRetentionDays, INFERENCE_KINDS, jobAgent, jobTrigger, OUTAGE_MS, purgeRuns, reconcileRuns, startRun, type Admission } from "./orchestrator";
import { inferenceProgress, withSteps } from "./steps";
import { isInference } from "./scheduling";
import { agentSchedule, publishOpen, watchOpen } from "../xiagents/schedule";
export { PRIORITY };
import { collectHandler, discoverHandler, planDiscovery } from "./collect";
import { planAgentCycles } from "./cycles";
import { draftHandler, planDrafting } from "./drafting";
import { evaluateHandler, planEvaluation, purgeCandidates } from "./evaluate";
import type { BindLLM } from "./llm-binding";
import type { PoliteFetch } from "./net";
import type { TopicStore } from "../topics/store";
import type { WatchAgent } from "../accounts/types";
import { planAgentJobs } from "./schedule";
import type { SourceStore } from "./sources";
import { purgeItems } from "./stories";
import { createPublisher, planAlerts, purgeDecisions, type PublishSettings } from "./publisher";
import { TopicError } from "../topics/types";
import { control as ownerCommand } from "../xiagents/control";
import { enrichItemHandler, planEnrichment } from "./enrichment/service";
import { purgeEnrichment } from "./enrichment/store";

/** `ready` (wait): the awaited event, rechecked atomically with the wait so a wake-up during the run is never lost. */
/**
 * `wait` with `fullPass`: stopped at its checkpoint because the rest did not fit in the pass (events.ts
 * `taskRestFits`): it goes on from its validated steps at the start of a later pass, in its owner's whole-pass turn.
 * `priority`: the job's new priority, from what its own work found (e.g. the relevance of a story).
 */
export type HandlerResult = { status: "done"; result?: unknown } | { status: "wait"; until: Date; reason: string; ready?: () => boolean; fullPass?: boolean; priority?: number };
export type Handler = (job: Job) => Promise<HandlerResult>;
const SLOW_INDEX_MS = 2_000;
/**
 * `unsettled`: stopped tasks still running SETTLE_MS after the stop (left under lease). `stopMs`: the longest
 * time a stopped task took to really stop, after the end of the pass or the shutdown: beyond the pass itself.
 */
export type DrainSummary = { done: number; waiting: number; retried: number; failed: number; lost: number; interrupted: number; deferred: number; unsettled: number; stopMs: number };

/** Orchestration hooks of a drain: start admission, interruption deadline, history and owners. */
export type DrainControl = {
  admit: (job: Job) => Promise<Admission>;
  /** Owner recorded on the run (agents' owner, or the payload's). Jobs without one are not recorded. */
  owner: (job: Job) => Promise<string | null>;
  db: Database.Database;
};

/** `cut`: stopped by the end of the worker pass (as opposed to the end of a watch slot or a pause). */
class Interrupted extends Error { constructor(readonly until: number, message: string, readonly cut = false) { super(message); } }
/** How long a stopped task may take to really stop (its cancelled requests reject at once) before the queue moves on. */
const SETTLE_MS = 15_000;
const settled = (work: Promise<unknown>) => new Promise<boolean>(resolve => {
  const timer = setTimeout(() => resolve(false), SETTLE_MS);
  timer.unref();
  work.then(() => { clearTimeout(timer); resolve(true); }, () => { clearTimeout(timer); resolve(true); });
});

/**
 * Runs due jobs until none is left, `maxJobs` is reached or `deadline` passes, with up to
 * `concurrency` jobs at once in this process and `limits` across processes (local model).
 * The lease is renewed while a handler runs; a lost lease is never overwritten. With `control`,
 * each job is admitted when it starts (calendars, pause), interrupted at its deadline or on pause
 * (its stages are persisted by the handlers; it resumes at the next opening without consuming an
 * attempt), classified on failure (permanent errors are not retried) and recorded in the history.
 *
 * With `passEnd` (the time the worker pass must be over), no task outlives the pass:
 * - near the end, only kinds whose expected duration still fits are claimed (`attemptEstimates`);
 * - a task still running at `passEnd` is stopped and its inference call cancelled, so the model
 *   server stops generating. Handlers keep what they validated (evaluation stages, enrichment
 *   records): the next attempt resumes from there. The task is not counted as an attempt and is
 *   flagged to be claimed first at the start of a later pass, with the whole pass ahead;
 * - a task cut although it had the whole pass resumes the same way as long as it progresses (it
 *   validated an inference step in this pass). Without any progress in a whole pass it cannot fit in
 *   one: the cut then counts as a failed attempt, so it ends visibly (failed after its last attempt)
 *   instead of being pushed back forever.
 * The first claim of each lane is made with the whole pass ahead and never filtered by estimate.
 */
export async function drainJobs({ queue, handlers, leaseMs = 5 * 60_000, maxJobs = 50, deadline = Infinity, passEnd, shutdown, clock = Date.now, concurrency = 1, limits = [], control, observer }: {
  queue: JobQueue; handlers: Record<string, Handler>; leaseMs?: number; maxJobs?: number; deadline?: number; passEnd?: number; clock?: () => number;
  /** Aborted when the worker process is asked to stop (SIGTERM, SIGINT): running tasks are stopped as at the end of the pass, never failed. */
  shutdown?: AbortSignal;
  concurrency?: number; limits?: readonly ConcurrencyLimit[]; control?: DrainControl; observer?: WatchObserver;
}): Promise<DrainSummary> {
  const summary: DrainSummary = { done: 0, waiting: 0, retried: 0, failed: 0, lost: 0, interrupted: 0, deferred: 0, unsettled: 0, stopMs: 0 };
  /** When running tasks were asked to stop (end of pass or shutdown), to measure how long stopping took. */
  let stopAskedAt: number | null = null;
  let started = 0;
  const kinds = Object.keys(handlers);
  const estimates = passEnd !== undefined && control ? attemptEstimates(control.db, kinds) : new Map<string, number>();
  // A kind with a checkpoint may start as long as its checkpoint can be reached; it goes past it only if the rest fits.
  const checkpoints = passEnd !== undefined && control ? checkpointEstimates(control.db, kinds) : { entry: new Map<string, number>(), rest: new Map<string, number>() };
  for (const [kind, ms] of checkpoints.entry) estimates.set(kind, ms);
  /** `wholePass`: claimed with the whole pass ahead. Returns false when the job was not admitted (not started). */
  async function runOne(job: Job, wholePass: boolean): Promise<boolean> {
    const abort = new AbortController();
    const rest = checkpoints.rest.get(job.kind);
    const scope = taskScope(job, observer, abort.signal, passEnd === undefined || rest === undefined ? undefined : () => clock() + rest <= passEnd);
    let ran = true;
    const startedAt = performance.now();
    await scope.run(async () => {
      try {
        const owner = control ? await control.owner(job) : null;
        const runId = control && owner ? `${job.id}:${job.attempts}` : null;
        const record = (status: Parameters<typeof finishRun>[2], extra: Parameters<typeof finishRun>[4] = {}) => { if (runId) finishRun(control!.db, runId, status, clock(), extra); };
        const admission = control ? await control.admit(job) : null;
        if (admission && !admission.allowed) {
          // Not started: no attempt consumed, no history row (the job did not run).
          const status = queue.wait(job, admission.until, admission.reason) ? "deferred" : "lost";
          if (status === "deferred") queue.restoreTurn(job.turn);
          summary[status]++;
          scope.emit({ event: "task.end", status, durationMs: Math.round(performance.now() - startedAt), level: "debug" });
          ran = false;
          return;
        }
        scope.emit({ event: "task.start" });
        if (runId) startRun(control!.db, { id: runId, jobId: job.id, agentId: jobAgent(job), owner: owner!, kind: job.kind, trigger: admission?.allowed ? admission.trigger : jobTrigger(job), attempt: job.attempts, maxAttempts: job.maxAttempts, log: `Tentative ${job.attempts}/${job.maxAttempts}${admission?.allowed && admission.deadline ? `, à terminer avant ${new Date(admission.deadline).toISOString()}` : ""}.` }, clock());
        let stop: (error: Interrupted) => void = () => {};
        // Stopping rejects the race and cancels the task's requests (an inference call ends on the server too).
        const interrupted = new Promise<never>((_, reject) => { stop = error => { reject(error); abort.abort(); }; });
        interrupted.catch(() => {});
        const renew = setInterval(() => {
          queue.heartbeat(job, leaseMs);
          // An explicit pause stops running work too.
          if (control) void control.admit(job).then(next => { if (!next.allowed && next.code === "paused") stop(new Interrupted(next.until, next.reason)); }).catch(() => {});
        }, Math.max(1_000, leaseMs / 3));
        renew.unref();
        const timer = admission?.allowed && admission.deadline !== null ? setTimeout(() => stop(new Interrupted(admission.deadline!, "Fin de plage de veille et tolérance dépassées : tâche interrompue proprement, reprise à la prochaine ouverture.")), Math.max(0, admission.deadline - clock())) : null;
        timer?.unref();
        const segmentStart = clock();
        const cut = (message: string) => { stopAskedAt ??= clock(); stop(new Interrupted(clock(), message, true)); };
        const cutTimer = passEnd !== undefined ? setTimeout(() => cut("Fin de la passe du worker : tâche interrompue proprement, reprise au début d’une prochaine passe à partir des étapes validées."), Math.max(0, passEnd - clock())) : null;
        cutTimer?.unref();
        // A stop requested for the process is not the task's fault: stopped like a cut, never counted as an attempt.
        let shutDown = false;
        const onShutdown = () => { shutDown = true; cut("Arrêt du worker demandé : tâche interrompue proprement, reprise au début d’une prochaine passe à partir des étapes validées."); };
        if (shutdown?.aborted) onShutdown(); else shutdown?.addEventListener("abort", onShutdown, { once: true });
        let applied = false;
        let outcome = "lost" as keyof DrainSummary;
        // Codes only on task.end (type, code, kind, cause): a handler's message may carry private text.
        let failure: Pick<ReturnType<typeof diagnoseError>, "errorType" | "errorCode" | "errorKind" | "cause"> | undefined;
        let work: Promise<unknown> = Promise.resolve();
        /** True while a stopped task that did not stop in time keeps its lease. */
        let leased = false;
        try {
          const running = Promise.resolve().then(() => runId ? withSteps(control!.db, runId, job.attempts, clock, () => handlers[job.kind](job)) : handlers[job.kind](job));
          running.catch(() => {});
          work = running;
          const result = await Promise.race([running, interrupted]);
          if (result.status === "done" && ["evaluate-story", "draft-candidate"].includes(job.kind)) editorialDecision((result.result as { outcome?: string } | undefined)?.outcome ?? "");
          if (result.status === "wait") { applied = queue.wait(job, result.until.getTime(), result.reason, result.ready, { fullPass: result.fullPass, priority: result.priority }); outcome = "waiting"; record("waiting", { log: result.reason }); }
          else { applied = queue.complete(job, result.result ?? null); outcome = "done"; record("done", { result: result.result ?? null, log: "Terminée." }); }
        } catch (error) {
          // Nothing is written for a stopped task until it has really stopped: no late write after its job moved on.
          const stopped = error instanceof Interrupted ? await settled(work) : true;
          if (error instanceof Interrupted && stopAskedAt !== null) summary.stopMs = Math.max(summary.stopMs, clock() - stopAskedAt);
          // The outcome is written once the task has really stopped.
          const conclude = () => {
            if (error instanceof Interrupted && error.cut && wholePass && !shutDown && !(runId && inferenceProgress(control!.db, runId, segmentStart))) {
              // Longer than a whole pass: a failed attempt, so it cannot be pushed back forever; still first at the next pass.
              const final = job.attempts >= job.maxAttempts;
              const message = "Tâche plus longue que la durée maximale d’une passe du worker : aucune étape validée en disposant de toute la passe.";
              failure = { errorType: "Interrupted", errorCode: "pass-exceeded", errorKind: "timeout", cause: "pass-exceeded" };
              applied = queue.fail(job, new Error(message), { fullPass: true }); outcome = final ? "failed" : "retried";
              record(final ? "failed" : "retrying", { error: message, log: final ? `Échec définitif après la dernière tentative : ${message}` : `${message} Nouvel essai au début d’une prochaine passe, à partir des étapes validées.` });
            } else if (error instanceof Interrupted && error.cut) {
              applied = queue.wait(job, clock(), error.message, undefined, { fullPass: true }); outcome = "interrupted";
              record("interrupted", { log: error.message });
            } else if (error instanceof Interrupted) {
              // Resumes at the next opening (the admission then decides), without consuming an attempt.
              applied = queue.wait(job, Math.max(clock() + 60_000, error.until), error.message); outcome = "interrupted";
              record("interrupted", { log: error.message });
            } else {
              const { errorType, errorCode, errorKind, cause } = diagnoseError(error);
              failure = { errorType, errorCode, errorKind, cause };
              const kind = classifyError(error);
              if (kind === "unavailable") {
                const until = (error as { retryAt?: number | null }).retryAt ?? clock() + 15 * 60_000;
                applied = queue.wait(job, until, error instanceof Error ? error.message : "Service indisponible."); outcome = "waiting";
                record("waiting", { log: `Service indisponible, nouvel essai à ${new Date(until).toISOString()} sans consommer de tentative.` });
              } else {
                const final = kind === "permanent" || job.attempts >= job.maxAttempts;
                applied = queue.fail(job, error, { permanent: kind === "permanent" }); outcome = final ? "failed" : "retried";
                const message = (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).slice(0, 500);
                record(final ? "failed" : "retrying", { error: message, log: final ? `Échec définitif${kind === "permanent" ? " (erreur permanente, non réessayée)" : " après la dernière tentative"} : ${message}` : `Échec, nouvel essai dans ${Math.round(retryDelay(job.attempts) / 60_000)} min : ${message}` });
              }
            }
          };
          if (stopped) conclude();
          else {
            // Still running SETTLE_MS after the stop: its job stays leased (renewed) while it runs, never handed to
            // another run that could write at the same time, and the outcome is written when it really stops. A
            // worker process ends with its pass, which stops it for good (its lease then expires).
            applied = true; outcome = "unsettled"; leased = true;
            void work.finally(() => { clearInterval(renew); conclude(); }).catch(() => {});
          }
        } finally { if (!leased) clearInterval(renew); if (timer) clearTimeout(timer); if (cutTimer) clearTimeout(cutTimer); shutdown?.removeEventListener("abort", onShutdown); }
        if (!applied && runId) record("lost", { log: "Bail perdu : un autre processus a repris la tâche." });
        // A task of an inference kind that did not call the model gives its turn at the model back (scheduling.ts `ledgerKey`).
        if (applied && isInference(job.kind) && !scope.inferred()) queue.restoreTurn(job.turn);
        summary[applied ? outcome : "lost"]++;
        scope.emit({ event: "task.end", status: applied ? outcome : "lost", durationMs: Math.round(performance.now() - startedAt), level: outcome === "failed" ? "error" : outcome === "done" ? "info" : "warn", ...failure });
      } finally { scope.close(); }
    });
    return ran;
  }
  async function lane() {
    let wholePass = true;
    while (started < maxJobs && clock() < deadline && (passEnd === undefined || clock() < passEnd) && !shutdown?.aborted) {
      const remaining = passEnd === undefined ? Infinity : passEnd - clock();
      const fitting = wholePass ? kinds : kinds.filter(kind => (estimates.get(kind) ?? 0) <= remaining);
      const job = queue.claim(fitting, leaseMs, limits, { fullPass: wholePass });
      if (!job) return;
      started++;
      if (await runOne(job, wholePass && passEnd !== undefined)) wholePass = false;
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, lane));
  return summary;
}

/**
 * Publication handlers (see publisher.ts); kept as one entry point for tests and the worker. With
 * `diffusion: "queue"` the central diffuser is included, and its presence is what makes a pass plan it
 * instead of per-agent window jobs (one setting, one publishing path).
 */
export function windowHandlers(options: Parameters<typeof createPublisher>[0]): Record<string, Handler> {
  const { handlers } = createPublisher(options);
  return {
    "publication-window": measured(options.publications, handlers["publication-window"]), "weekly-review": handlers["weekly-review"], "publish-alert": handlers["publish-alert"],
    ...(options.settings.diffusion === "queue" ? { [DIFFUSION_KIND]: handlers[DIFFUSION_KIND] } : {}),
  };
}

/** The full index reread stays for now; its duration is kept to spot slowdowns as the vault grows. */
function measured(publications: PublicationStore, handler: Handler): Handler {
  return async job => {
    const started = performance.now();
    await publications.ensureIndexed();
    const indexMs = Math.round(performance.now() - started);
    if (indexMs > SLOW_INDEX_MS) emitIndexSlow(indexMs);
    const result = await handler(job);
    return result.status === "done" ? { ...result, result: { ...(result.result as object), indexMs } } : result;
  };
}

/**
 * Every handler of the engine. `fetch` is the polite, SSRF-protected fetcher; `llm` binds each
 * agent to its resolved model (agent → owner's global configuration → explicit problem, never a
 * fallback to another instance or model; see llm-binding.ts and docs/llm.md).
 */
export function engineHandlers({ db, accounts, topics, publications, sources, fetch, llm, settings, arbitration, now }: {
  db: Database.Database; accounts: AccountStore; topics: TopicStore; publications: PublicationStore; sources: SourceStore; fetch: PoliteFetch;
  llm: BindLLM; settings: PublishSettings; arbitration?: ArbitrationService; now: () => Date;
}): Record<string, Handler> {
  const clock = () => now().getTime();
  const observedLLM: BindLLM = agent => observeBinding(llm(agent));
  return {
    ...windowHandlers({ db, accounts, sources, publications, settings, arbitration, now: clock }),
    "collect-source": collectHandler({ db, sources, fetch, now: clock }),
    "discover-sources": discoverHandler({ db, sources, agents: () => accounts.watchAgents(), fetch, now: clock }),
    "enrich-item": enrichItemHandler({ db, fetch, now: clock }),
    "evaluate-story": evaluateHandler({ db, accounts, topics, publications, sources, llm: observedLLM, now: clock }),
    "draft-candidate": draftHandler({ db, accounts, topics, publications, llm: observedLLM, now: clock }),
  };
}

/** Admission (calendars, grants, pause) and history owner of each job, from agents re-read at most every 30 s. */
export function drainControl(db: Database.Database, accounts: AccountStore, initial: WatchAgent[], clock: () => number): DrainControl {
  const byId = (agents: WatchAgent[]) => new Map(agents.map(agent => [agent.id, agent]));
  let index = byId(initial);
  let readAt = clock();
  // A pause or calendar change applies to jobs not yet started.
  const fresh = async () => { if (clock() - readAt > 30_000) { index = byId(await accounts.watchAgents()); readAt = clock(); } return index; };
  return {
    db,
    admit: async job => { const agentId = jobAgent(job); return admit(job, agentId ? (await fresh()).get(agentId) : undefined, activeGrants(db, clock()), clock()); },
    owner: async job => { const agentId = jobAgent(job); return (agentId ? (await fresh()).get(agentId)?.owner : null) ?? ((job.payload as { owner?: unknown } | null)?.owner as string | undefined) ?? null; },
  };
}

/**
 * One scheduler pass:
 * 1. scheduled resumptions of paused agents (with their recorded catch-up choice);
 * 2. outage detection: a gap since the previous pass longer than OUTAGE_MS grants each running
 *    agent a bounded catch-up of its missed watch time;
 * 3. planning (all idempotent; only kinds with a handler): publication windows from each agent's
 *    publish calendar; collection, discovery, evaluation and drafting for agents inside their watch
 *    calendar or a grant; light off-hours detection for agents allowing major events (collection,
 *    then only stories already carried by several independent voices, at high priority);
 * 4. draining what is due, each job admitted when it starts (system agents' tasks included: the web
 *    server starts them at once, a pass resumes those interrupted by a crash or a busy model);
 * 5. purges (finished jobs, collected items, execution logs by retention).
 */
export async function tick({ db, accounts, sources, handlers, enrichment, reviews, canEvaluate = () => false, now = () => new Date(), deadline, passEnd, shutdown, concurrency = 1, inferenceConcurrency = 1, retentionDays = globalRetentionDays(), observer }: {
  db: Database.Database; accounts: AccountStore; sources?: SourceStore; handlers: Record<string, Handler>;
  /** Topic discovery (topics/discovery.ts): plans enrichment of public publications; its handler is in `handlers`. */
  enrichment?: { plan(queue: JobQueue, at: number): Promise<number> };
  /** Konstruktor's proactive reviews (konstruktor/suggestions.ts), drained as system tasks; never a configuration change. */
  reviews?: { plan(queue: JobQueue, at: number): Promise<number> };
  /** Whether inference tasks are planned for the agent: a bound model, or a configuration problem to report (llm-binding.ts `shouldPlanInference`). */
  canEvaluate?: (agent: WatchAgent) => boolean; now?: () => Date; deadline?: number;
  /** When the pass must be over: tasks still running then are stopped and resumed later (see `drainJobs`). */
  passEnd?: number;
  /** Aborted on a stop request for the process: tasks are stopped as at the end of the pass (see `drainJobs`). */
  shutdown?: AbortSignal;
  /** Jobs run at once by this pass, and inference jobs at once across processes. */
  concurrency?: number; inferenceConcurrency?: number; retentionDays?: number; observer?: WatchObserver;
}) {
  const clock = () => now().getTime();
  const queue = createJobQueue(db, clock);
  emit(observer, { event: "worker.start", pending: queue.counts().pending ?? 0, concurrency, inferenceConcurrency, deadlineMs: deadline === undefined ? undefined : Math.max(0, deadline - clock()) });
  const startedAt = performance.now();
  migrateWatchWorker(db);
  const previous = (db.prepare("SELECT last_tick_at FROM watch_worker WHERE id = 'worker'").get() as { last_tick_at: number | null } | undefined)?.last_tick_at ?? null;

  const resumed = await accounts.resumeDue(now());
  const agents = await accounts.watchAgents();
  const running = () => agents.filter(agent => agent.active && agent.watch.valid && agent.watch.policy.enabled && !agent.watch.policy.paused);
  let caughtUp = 0;
  for (const { agentId, pause } of resumed) {
    const agent = agents.find(item => item.id === agentId);
    if (agent && pause.resumeWith === "catch-up" && catchUp(db, agent, Date.parse(pause.since), clock(), "Reprise programmée après pause, avec rattrapage.")) caughtUp++;
  }
  if (previous !== null && clock() - previous > OUTAGE_MS) {
    for (const agent of running()) if (catchUp(db, agent, previous, clock(), `Interruption du worker détectée (aucun passage pendant ${Math.round((clock() - previous) / 60_000)} min).`)) caughtUp++;
  }
  const grants = activeGrants(db, clock());
  const watching = running().filter(agent => grants.has(agent.id) || watchOpen(agent, clock()));
  const lightly = running().filter(agent => !watching.includes(agent) && agentSchedule(agent).majorEvents.enabled && (!agent.autonomy || (agent.autonomy.ok && agent.autonomy.values.level !== "manual" && agent.autonomy.values.evaluationStrategy !== "manual")));

  let planned = 0;
  const diffusion = !!handlers[DIFFUSION_KIND];
  for (const agent of agents) {
    for (const job of planAgentJobs(agent, now(), { queue: diffusion })) {
      if (handlers[job.kind] && queue.enqueue({ kind: job.kind, key: job.key, payload: job.payload, owner: agent.owner, runAfter: job.runAfter.getTime(), maxAttempts: 3 }).created) planned++;
    }
  }
  if (sources || handlers["evaluate-story"]) planned += planAgentCycles(db, queue, sources ? await sources.collectable() : [], watching, lightly, canEvaluate, clock(), { collect: true, fetch: !!sources && !!handlers["collect-source"], evaluate: !!handlers["evaluate-story"], grants, env: process.env });
  if (sources && handlers["enrich-item"]) planned += await planEnrichment(db, queue, accounts, sources, watching.filter(canEvaluate), clock(), process.env);
  if (handlers["discover-sources"]) planned += planDiscovery(queue, watching, clock());
  if (handlers["evaluate-story"]) {
    planned += planEvaluation(db, queue, lightly, canEvaluate, clock(), { major: true });
  }
  if (handlers["draft-candidate"]) {
    // Off-hours alerts first (high priority), then every accepted candidate of an active agent,
    // whatever its watch calendar: the night window publishes what was accepted late in the evening.
    planned += planDrafting(db, queue, lightly, canEvaluate, clock(), { major: true });
    planned += planDrafting(db, queue, running(), canEvaluate, clock());
  }
  if (enrichment && handlers["enrich-publication"]) planned += await enrichment.plan(queue, clock());
  if (reviews && handlers[SYSTEM_TASK_KIND]) {
    // A failed review planning never stops the editorial pass.
    try { planned += await reviews.plan(queue, clock()); } catch (error) { emit(observer, { event: "worker.error", level: "warn", kind: "konstruktor-review", status: error instanceof Error ? error.name : "unknown" }); }
  }
  if (handlers["publish-alert"]) planned += planAlerts(db, queue, agents.filter(agent => agentSchedule(agent).majorEvents.enabled || publishOpen(agent, clock())), clock());
  // The editorial queue follows the candidates in both modes (a rollback and a return find it current);
  // the diffuser is planned only while something is ready and none is already planned.
  if (handlers["publication-window"] || diffusion) {
    syncEditorialQueue(db, clock());
    if (diffusion && hasReady(db) && !db.prepare("SELECT 1 FROM watch_job WHERE kind = ? AND state IN ('pending', 'running')").get(DIFFUSION_KIND)
      && queue.enqueue({ kind: DIFFUSION_KIND, key: `${DIFFUSION_KIND}:${clock()}:${randomUUID()}`, payload: { trigger: "calendar" }, runAfter: clock(), maxAttempts: 3 }).created) planned++;
  }

  const control = drainControl(db, accounts, agents, clock);
  const drainStart = performance.now();
  const drained = await drainJobs({ queue, handlers, deadline, passEnd, shutdown, clock, concurrency, limits: drainLimits(inferenceConcurrency), control, observer });
  const cleanupStart = performance.now();
  // What this pass published or withdrew (alerts, windows) leaves the queue now, not at the next pass.
  if (handlers["publication-window"] || diffusion) syncEditorialQueue(db, clock());
  const purged = queue.purge(30 * 86_400_000);
  // After the queue purge, which can leave an attempt without its job.
  const reconciledRuns = reconcileRuns(db, clock());
  const purgedEnrichment = purgeEnrichment(db, clock());
  const purgedItems = sources ? purgeItems(db, clock()) + purgeCandidates(db, clock()) + purgeDecisions(db, clock()) : 0;
  const purgedRuns = purgeRuns(db, agents, clock(), retentionDays);
  // The pass's phases, measured separately: planning, running tasks (bounded by `passEnd`), stopping the tasks
  // still running then (`stopMs`, included in drainMs, bounded by SETTLE_MS), and the closing housekeeping.
  const timing = { planMs: Math.round(drainStart - startedAt), drainMs: Math.round(cleanupStart - drainStart), stopMs: drained.stopMs, cleanupMs: Math.round(performance.now() - cleanupStart) };
  const counts: Omit<DrainSummary, "stopMs"> & { stopMs?: number } = { ...drained };
  delete counts.stopMs;
  const summary = { planned, ...counts, resumed: resumed.length, caughtUp, purged, purgedEnrichment, purgedItems, purgedRuns, reconciledRuns, queue: queue.counts(), timing };
  recordWorker(db, { at: clock(), summary });
  emit(observer, { event: "worker.end", ...drained, durationMs: Math.round(performance.now() - startedAt) });
  return summary;
}

/**
 * Operator re-evaluation: one candidate (`storyId`) or every held candidate of an agent (id or
 * handle) is relaunched through the owner command (history row with the previous state), then only
 * the evaluation jobs run, admitted and recorded like in a pass. No drafting or publication handler
 * is loaded here; a job left waiting (model unavailable) resumes at the next passes.
 */
export async function reevaluate({ db, accounts, sources, evaluate, agent: ref, storyId, now = () => new Date(), deadline, inferenceConcurrency = 1, observer }: {
  db: Database.Database; accounts: AccountStore; sources: SourceStore; evaluate: Handler; agent: string; storyId?: string;
  now?: () => Date; deadline?: number; inferenceConcurrency?: number; observer?: WatchObserver;
}) {
  const agents = await accounts.watchAgents();
  const handle = ref.replace(/^@/, "").toLowerCase();
  const agent = agents.find(item => item.id === ref || item.handle.toLowerCase() === handle);
  if (!agent) throw new TopicError(`ΞAgent introuvable : ${ref}.`, 404);
  const command = await ownerCommand({ db, accounts, sources, now }, agent.owner, agent.id, storyId ? { action: "run", task: "reanalyze", storyId } : { action: "run", task: "reanalyze-held" });
  const relaunched = storyId ? [storyId] : "relaunched" in command ? command.relaunched?.map(entry => entry.storyId) ?? [] : [];
  const clock = () => now().getTime();
  const drained = relaunched.length ? await drainJobs({
    queue: createJobQueue(db, clock), handlers: { "evaluate-story": evaluate }, maxJobs: relaunched.length, deadline, clock,
    limits: [{ kinds: INFERENCE_KINDS, max: inferenceConcurrency }], control: drainControl(db, accounts, agents, clock), observer,
  }) : null;
  const read = db.prepare<[string, string], { status: string; stage: string; reason: string | null; prompt_version: string }>("SELECT status, stage, reason, prompt_version FROM watch_candidate WHERE agent_id = ? AND story_id = ?");
  return {
    agent: { id: agent.id, handle: agent.handle }, runId: command.runId, skipped: "skipped" in command ? command.skipped ?? [] : [], drained,
    candidates: relaunched.map(id => ({ storyId: id, ...read.get(agent.id, id) })),
  };
}

/** Last pass of the worker, shown on the agent pages (one row: a single worker host is expected). */
export function migrateWatchWorker(db: Database.Database) {
  db.exec("CREATE TABLE IF NOT EXISTS watch_worker (id TEXT PRIMARY KEY, last_tick_at INTEGER, summary TEXT, last_error TEXT, last_error_at INTEGER)");
}
export function recordWorker(db: Database.Database, entry: { at: number; summary?: unknown; error?: string }) {
  migrateWatchWorker(db);
  if (entry.error) db.prepare("INSERT INTO watch_worker (id, last_error, last_error_at) VALUES ('worker', ?, ?) ON CONFLICT(id) DO UPDATE SET last_error = excluded.last_error, last_error_at = excluded.last_error_at").run(entry.error.slice(0, 500), entry.at);
  else db.prepare("INSERT INTO watch_worker (id, last_tick_at, summary) VALUES ('worker', ?, ?) ON CONFLICT(id) DO UPDATE SET last_tick_at = excluded.last_tick_at, summary = excluded.summary").run(entry.at, JSON.stringify(entry.summary));
}
