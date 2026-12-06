import { createWatchLogger } from "../src/lib/watch/events";
import Database from "better-sqlite3";
import { resolve } from "node:path";
import { createAccountStore } from "../src/lib/accounts/store";
import type { WatchAgent } from "../src/lib/accounts/types";
import { createPublicationStore } from "../src/lib/publications/store";
import { openVault, vaultPathFromEnv } from "../src/lib/publications/vault";
import { createTopicDiscovery, DISCOVERY_JOB } from "../src/lib/topics/discovery";
import { createKnowledgePipelines } from "../src/lib/konstruktor/pipelines";
import { createTopicRelationStore } from "../src/lib/topics/relations";
import { createTopicStore } from "../src/lib/topics/store";
import { TopicError } from "../src/lib/topics/types";
import { createLLMRuntime } from "../src/lib/llm/server";
import { agentLLMSettings, bindSafely, shouldPlanInference } from "../src/lib/watch/llm-binding";
import { createPoliteFetch, createSafeFetch } from "../src/lib/watch/net";
import { watchDiagnostics } from "../src/lib/watch/diagnostics";
import { createSourceStore } from "../src/lib/watch/sources";
import { createArbitration } from "../src/lib/arbiter/arbitration";
import { publishSettingsFromEnv } from "../src/lib/watch/publisher";
import { engineHandlers, recordWorker, reevaluate, tick, type Handler } from "../src/lib/watch/worker";
import { inferenceConcurrency as inferenceConcurrencyFromEnv, SYSTEM_TASK_KIND } from "../src/lib/watch/orchestrator";
import { modelChoices } from "../src/lib/konstruktor/context";
import { planReviews } from "../src/lib/konstruktor/suggestions";
import { createSystemAgentStore } from "../src/lib/system-agents/store";
import type { JobQueue } from "../src/lib/watch/jobs";
import { systemTaskHandler } from "../src/lib/system-agents/tasks";

/**
 * One short, idempotent pass of the watch engine, run by a systemd timer (see docs/watch.md).
 * XI_WATCH_DISABLED=true stops it; automatic publication requires XI_WATCH_AUTOPUBLISH=true
 * and stays off until the engine's tests are complete.
 *
 * `reevaluate <agent> [storyId]`: relaunches one candidate, or every held candidate of the agent
 * (id or handle), and runs only their evaluation jobs: never a draft or a publication.
 * `explain <agent>`: read-only, where each recent candidate stops on the way to a publication.
 */
const logger = createWatchLogger();

async function main() {
  const [command, agentRef, storyId] = process.argv.slice(2);
  if (command !== "tick" && !((command === "reevaluate" || command === "explain") && agentRef)) {
    console.error("Usage: watch-worker tick | watch-worker reevaluate <agent> [storyId] | watch-worker explain <agent>");
    process.exitCode = 2;
    return;
  }
  if (process.env.XI_WATCH_DISABLED === "true") {
    console.log(JSON.stringify({ disabled: true }));
    return;
  }
  const db = new Database(resolve(process.env.AUTH_DATABASE_PATH || "./data/xi-auth.sqlite"), { fileMustExist: true });
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  try {
    const vault = await openVault(vaultPathFromEnv());
    const topics = createTopicStore({ vault, db });
    const accounts = createAccountStore({ vault, db, topics });
    const publications = createPublicationStore({ vault, db });
    const sources = createSourceStore({ vault, topics });
    const fetch = createPoliteFetch({ db, fetch: createSafeFetch() });
    const now = () => new Date();
    // Local inference only, resolved per agent: its own choice, else its owner's global
    // configuration (or the operator's XI_INFERENCE_URL server), else an explicit problem in the
    // run history. Never a fallback to another instance, model or provider; collection is unaffected.
    const runtime = createLLMRuntime({ db });
    const llm = (agent: WatchAgent) => runtime.bind(agent.owner, agentLLMSettings(agent));
    // Both flags are off unless the operator sets them; each agent must also enable its autonomous mode.
    // Diffusion: the common editorial queue and its central diffuser, unless the operator rolls back to per-agent windows.
    const settings = publishSettingsFromEnv();
    // Topic discovery: public publications only, the author's (or the ΞAgent owner's) local model, never a cloud one.
    const discovery = createTopicDiscovery({
      vault, topics, publications, relations: createTopicRelationStore({ vault, db, topics }), now,
      llm: owner => bindSafely(() => runtime.bind(owner, null), null),
      ownerOf: async ({ authorId, authorType }) => authorType === "human" ? authorId : (await accounts.watchAgents()).find(agent => agent.id === authorId)?.owner ?? null,
      autoAccept: process.env.XI_TOPIC_AUTOACCEPT === "true",
    });
    // System agents' tasks: started by the web server; a pass resumes those it could not finish.
    const systemAgents = createSystemAgentStore({ vault, db });
    const systemServices = { db, accounts, topics, publications, relations: createTopicRelationStore({ vault, db, topics, readable: publications.readableIds }), agentLLM: (agent: WatchAgent) => bindSafely(llm, agent), sources, models: (owner: string) => modelChoices(runtime.store, owner) };
    // Konstruktor's proactive reviews: rules each pass, a review job only when a finding changed.
    const reviews = { plan: async (queue: JobQueue, at: number) => await planReviews({ queue, systemAgents, services: systemServices, now: at }) + await createKnowledgePipelines({ db, accounts, publications, systemAgents, queue }).planAutomatic() };
    const systemTasks = systemTaskHandler({ store: systemAgents, services: systemServices, llm: owner => bindSafely(user => runtime.bind(user, null), owner) });
    // @arbitre decides priority publications outside the publish calendar; a decision never publishes by itself.
    const arbitration = createArbitration({ db, systemAgents, now: () => now().getTime() });
    const handlers: Record<string, Handler> = { ...engineHandlers({ db, accounts, topics, publications, sources, fetch, llm, settings, arbitration, now }), [DISCOVERY_JOB]: discovery.handler, [SYSTEM_TASK_KIND]: systemTasks };
    const inferenceConcurrency = inferenceConcurrencyFromEnv();
    if (command === "explain") {
      const handle = agentRef.replace(/^@/, "").toLowerCase();
      const agent = (await accounts.watchAgents()).find(item => item.id === agentRef || item.handle.toLowerCase() === handle);
      if (!agent) { console.error(`ΞAgent introuvable : ${agentRef}.`); process.exitCode = 1; return; }
      const report = await watchDiagnostics({ db, accounts, sources, publications, owner: agent.owner, agentId: agent.id, ...settings });
      console.log(JSON.stringify({
        agent: agent.handle, running: report.running, nextWindow: report.nextWindow, publishBlocks: report.publishBlocks,
        candidates: report.candidates.map(candidate => ({ title: candidate.title, status: candidate.status, lane: candidate.lane, importance: candidate.importance, updatedAt: candidate.updatedAt, blocker: candidate.blocker })),
      }, null, 2));
      return;
    }
    if (command === "reevaluate") {
      try {
        console.log(JSON.stringify(await reevaluate({ db, accounts, sources, evaluate: handlers["evaluate-story"], agent: agentRef, storyId, now, observer: logger, deadline: Date.now() + 8 * 60_000, inferenceConcurrency }), null, 2));
      } catch (error) {
        // A refused command (agent paused, unknown, candidate not relaunchable) is not a worker failure.
        if (!(error instanceof TopicError)) throw error;
        console.error(error.message);
        process.exitCode = 1;
      }
      return;
    }
    const canEvaluate = (agent: WatchAgent) => shouldPlanInference(bindSafely(llm, agent));
    // The pass is over after XI_WATCH_PASS_SECONDS (8 min by default, for a timer every 10 min): tasks still
    // running are stopped then (their inference call cancelled) and resumed at a later pass from their validated stages.
    const passSeconds = Number(process.env.XI_WATCH_PASS_SECONDS);
    const passEnd = Date.now() + (Number.isInteger(passSeconds) && passSeconds >= 60 && passSeconds <= 3_600 ? passSeconds : 480) * 1_000;
    // A stop request (systemd stop, Ctrl-C) ends the pass early the same way: running tasks stopped, their model
    // calls cancelled, resumed later from their validated stages; a second request exits at once.
    const shutdown = new AbortController();
    const onSignal = () => { if (shutdown.signal.aborted) process.exit(130); shutdown.abort(); };
    process.on("SIGTERM", onSignal);
    process.on("SIGINT", onSignal);
    console.log(JSON.stringify(await tick({ db, accounts, sources, handlers, enrichment: discovery, reviews, canEvaluate, now, observer: event => logger({ ...event, ...(event.event === "worker.start" ? settings : {}) }), deadline: passEnd, passEnd, shutdown: shutdown.signal, concurrency: positive(process.env.XI_WATCH_CONCURRENCY, 2), inferenceConcurrency })));
  } finally {
    db.close();
  }
}
main().catch((error) => {
  // Counts and error names only: no paths, content or credentials in the journal.
  console.error("[watch] Detailed error :", error); 
  const name = error instanceof Error ? error.name : "unknown";
  logger({ event: "worker.error", level: "error", status: "error" });
  // Shown on the agent pages; best effort when the database itself is the problem.
  try {
    const db = new Database(resolve(process.env.AUTH_DATABASE_PATH || "./data/xi-auth.sqlite"), { fileMustExist: true });
    try { recordWorker(db, { at: Date.now(), error: `Échec du passage : ${name}` }); } finally { db.close(); }
  } catch { /* nothing more to report */ }
  process.exitCode = 1;
});

/** Bounded positive integer from the environment (1–16), else the default. */
function positive(value: string | undefined, fallback: number) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 1 && number <= 16 ? number : fallback;
}
