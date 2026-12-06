import type Database from "better-sqlite3";
import type { AccountStore } from "../../accounts/store";
import { resolveSettings } from "../../config/resolver";
import { accountConfig } from "../../config/account-store";
import type { WatchAgent } from "../../accounts/types";
import { enrichmentDomain, type EnrichmentSettings } from "../../xiagents/enrichment-config";
import { createJobQueue, type Job, type JobQueue } from "../jobs";
import { taskSleep } from "../events";
import { FetchError, TaskAbortedError, type PoliteFetch } from "../net";
import { canonicalUrl } from "../stories";
import type { SourceStore } from "../sources";
import { step as track, stepOutcome } from "../steps";
import { usableText } from "../usable";
import { identify, planChain, privateUrl, targetFor } from "./identifiers";
import { enrichmentProviders } from "./providers";
import { enrichmentRecord, linkItem, migrateEnrichment, saveEnrichmentRecord, type EnrichmentRecord } from "./store";
import type { EnrichedField, ProviderId, ProviderOutcome, Target } from "./types";

const DAY = 86_400_000, RECENT = 72 * 3_600_000, MAX_ATTEMPTS = 3;
/**
 * A provider's spacing (polite fetch: 5 s or Crawl-delay per origin) shorter than this is waited for
 * inside the task, a few times at most: deferring the job instead only resumes it at the next worker
 * pass, about one article per pass. Longer waits (Retry-After, blocked host) still defer the job.
 * The wait ends at once if the worker stops the task (`taskSleep`).
 */
const SHORT_WAIT_MS = 15_000, SHORT_WAITS = 3;
const PROVIDERS = ["page", "crossref", "europepmc"] as const satisfies readonly ProviderId[];
const allActive = (env: Record<string, string | undefined>) => {
  const raw = env.XI_ENRICH_PROVIDERS;
  if (raw === undefined) return [...PROVIDERS];
  const allowed = new Set(raw.split(",").map(value => value.trim()).filter((v): v is ProviderId => (PROVIDERS as readonly string[]).includes(v)));
  return PROVIDERS.filter(provider => allowed.has(provider));
};
const providerEnabled = (settings: EnrichmentSettings, provider: ProviderId) => settings.providers[provider] !== false;
const sourceText = (summary: string, title: string) => usableText(title, summary).usable;
const hasUsableAbstract = (fields: EnrichedField[], title: string) => fields.some(field => ["abstract", "description"].includes(field.name) && usableText(title, field.value).usable);
const waitResult = (until: number, reason: string) => ({ status: "wait" as const, until: new Date(until), reason });

function terminalFresh(db: Database.Database, target: Target, providers: ProviderId[], now: number) {
  for (const provider of providers) {
    const cached = enrichmentRecord(db, target, provider, now);
    if (cached && ["done", "empty"].includes(cached.status) && now - cached.lastUsedAt < 30 * DAY) return true;
    if (cached?.status === "ineligible" && now - cached.lastUsedAt < (cached.reason === "robots" ? 7 * DAY : 30 * DAY)) return true;
    if (cached?.status === "failed" && cached.nextAttemptAt !== null && cached.nextAttemptAt > now) return true;
    if (cached?.status === "failed" && cached.attempts >= MAX_ATTEMPTS && now - cached.lastUsedAt < 30 * DAY) return true;
  }
  return false;
}

/** Enrichment is shared by public article targets; every owner/item relationship remains scoped. */
export async function planEnrichment(db: Database.Database, queue: JobQueue, accounts: AccountStore, sources: SourceStore, agents: WatchAgent[], now: number, env: Record<string, string | undefined> = process.env) {
  migrateEnrichment(db);
  const installationProviders = allActive(env);
  if (!installationProviders.length || enrichmentDomain.installation?.(env).problems?.length) return 0;
  let planned = 0;
  for (const agent of agents.filter(item => item.active && item.watch.valid && item.watch.policy.enabled && !item.watch.policy.paused
    && (!item.autonomy || item.autonomy.ok && item.autonomy.values.level !== "manual" && item.autonomy.values.evaluationStrategy !== "manual"))) {
    const resolved = await resolveSettings(enrichmentDomain, { env, account: accountConfig(db, agent.owner, enrichmentDomain), agent: await accounts.agentConfig(agent.owner, agent.id, enrichmentDomain) });
    if (!resolved.ok || resolved.values.strategy === "never") continue;
    const providers = installationProviders.filter(provider => providerEnabled(resolved.values, provider));
    if (!providers.length) continue;
    const topicIds = new Set([agent.primaryTopicId, ...agent.secondaryTopicIds]);
    const items = db.prepare<[string, number], { id: string; url: string; original_url: string; guid: string | null; links: string; title: string; summary: string; source_id: string; topic_ids: string }>("SELECT id,url,original_url,guid,links,title,summary,source_id,topic_ids FROM watch_item WHERE owner=? AND fetched_at>=?")
      .all(agent.owner, now - RECENT).filter(item => (JSON.parse(item.topic_ids) as string[]).some(id => topicIds.has(id)));
    for (const item of items) {
      if (resolved.values.strategy === "fallback" && sourceText(item.summary, item.title)) continue;
      let feedPrivate = false;
      try {
        const source = await sources.get(agent.owner, item.source_id);
        if (!["approved", "proposed"].includes(source.status)) continue;
        feedPrivate = privateUrl(source.url);
      } catch { feedPrivate = true; }
      let base: ReturnType<typeof targetFor>;
      try { base = targetFor({ url: item.url, original_url: item.original_url, guid: item.guid, links: JSON.parse(item.links) as string[] }); } catch { continue; }
      const articlePrivate = privateUrl(item.url) || !!item.original_url && privateUrl(item.original_url);
      if (feedPrivate || articlePrivate) {
        // Private-feed items may use public identifiers only; page requests are never shared.
        const ids = identify([item.url, item.original_url, item.guid, ...(JSON.parse(item.links) as string[])]);
        const chain = planChain(ids, providers.filter(id => id !== "page"));
        if (!chain.length) continue;
        base = { ...base, identifiers: ids };
      }
      const page = feedPrivate || articlePrivate ? undefined : base.target;
      const chain = planChain(base.identifiers, providers, page).map(target => target.kind === "url" ? target : { ...target, ...(!feedPrivate && !articlePrivate ? { url: base.target.url } : {}) });
      const target = chain[0];
      if (!target) continue;
      const targetProviders = target.kind === "doi" ? ["crossref", "europepmc"] as ProviderId[] : target.kind === "pmid" || target.kind === "pmcid" ? ["europepmc"] as ProviderId[] : providers;
      const selected = targetProviders.filter(id => providers.includes(id));
      for (const linked of chain) linkItem(db, item.id, linked, linked.kind === "url" ? "self" : base.identifiers[linked.kind] ? "identifier" : "discovered", now);
      if (!selected.length || terminalFresh(db, target, selected, now)) continue;
      const keyProviders = selected.slice().sort().join(",");
      if (queue.enqueue({ kind: "enrich-item", key: `enrich-item:${target.kind}:${target.key}:${keyProviders}`, owner: agent.owner, payload: { agentId: agent.id, owner: agent.owner, target, providers: selected }, runAfter: now, maxAttempts: 3 }).created) planned++;
    }
  }
  return planned;
}

function chainFrom(target: Target, providers: ProviderId[], discovered: { kind: "doi" | "pmid" | "pmcid"; key: string }[] = []): Target[] {
  const ids = target.kind === "doi" ? { doi: target.key } : target.kind === "pmid" ? { pmid: target.key } : target.kind === "pmcid" ? { pmcid: target.key } : discovered.reduce((result, entry) => ({ ...result, [entry.kind]: entry.key }), {} as ReturnType<typeof identify>);
  const page = target.url ? { kind: "url" as const, key: canonicalUrl(target.url).key, url: target.url } : target.kind === "url" ? target : undefined;
  return planChain(ids, providers, page);
}

function saveOutcome(db: Database.Database, target: Target, provider: ProviderId, version: string, outcome: ProviderOutcome, attempts: number, now: number) {
  return saveEnrichmentRecord(db, { target: { kind: target.kind, key: target.key }, provider, version, status: outcome.status, reason: outcome.status === "ineligible" ? outcome.reason : null, fields: outcome.status === "done" ? outcome.fields : [], sourceUrl: outcome.status === "ineligible" ? null : outcome.sourceUrl, retrievedAt: outcome.status === "ineligible" ? null : now, attempts, nextAttemptAt: null }, now);
}

function wakeEvaluations(db: Database.Database, queue: JobQueue, target: Target, now: number) {
  const items = db.prepare<[Target["kind"], string], { item_id: string; owner: string; story_id: string }>(`SELECT i.id AS item_id,i.owner,i.story_id FROM watch_item_enrichment l JOIN watch_item i ON i.id=l.item_id WHERE l.target_kind=? AND l.target_key=?`).all(target.kind, target.key);
  const touched = new Map<string, { owner: string; storyIds: Set<string> }>();
  for (const item of items) { const row = touched.get(item.owner) ?? { owner: item.owner, storyIds: new Set<string>() }; row.storyIds.add(item.story_id); touched.set(item.owner, row); }
  for (const { owner, storyIds } of touched.values()) for (const storyId of storyIds) {
    db.prepare("UPDATE watch_job SET run_after=? WHERE kind='evaluate-story' AND state='pending' AND json_extract(payload,'$.storyId')=? AND json_extract(payload,'$.agentId') IN (SELECT agent_id FROM watch_candidate WHERE owner=? AND story_id=?)").run(now, storyId, owner, storyId);
    const candidates = db.prepare<[string, string], { agent_id: string; story_version: number; data: string }>("SELECT agent_id,story_version,data FROM watch_candidate WHERE owner=? AND story_id=? AND status='held'").all(owner, storyId);
    for (const candidate of candidates) {
      try {
        const data = JSON.parse(candidate.data) as Record<string, unknown>;
        if (!data.contentGate || data.draft || data.extraction) continue;
        const key = `evaluate-story:${candidate.agent_id}:${storyId}:${candidate.story_version}:enriched`;
        queue.enqueue({ kind: "evaluate-story", key, owner, payload: { agentId: candidate.agent_id, storyId, version: candidate.story_version, recheck: true }, runAfter: now, maxAttempts: 3 });
      } catch { /* Invalid candidate data is not reopened. */ }
    }
  }
}

export function enrichItemHandler({ db, fetch, now = Date.now, contact = process.env.XI_ENRICH_CONTACT ?? null, sleep = taskSleep }: { db: Database.Database; fetch: PoliteFetch; now?: () => number; contact?: string | null; sleep?: (ms: number) => Promise<void> }): (job: Job) => Promise<{ status: "done"; result: unknown } | { status: "wait"; until: Date; reason: string }> {
  const queue = createJobQueue(db, now);
  /** Retries after a short spacing wait; the polite fetch checks the origin's slot again each time. */
  async function politely<T>(work: () => Promise<T>): Promise<T> {
    for (let waits = 0; ; waits++) {
      try { return await work(); } catch (error) {
        const wait = error instanceof FetchError && error.code === "throttled" && error.retryAt !== null ? error.retryAt - now() : Infinity;
        if (waits >= SHORT_WAITS || wait > SHORT_WAIT_MS) throw error;
        await sleep(Math.max(0, wait));
      }
    }
  }
  return async job => {
    migrateEnrichment(db);
    const payload = job.payload as { target?: Target; providers?: ProviderId[] };
    const target = payload.target;
    const checked = await track("payload", "Validation de la tâche", () => {
      if (!target || !["url", "doi", "pmid", "pmcid"].includes(target.kind) || typeof target.key !== "string" || !Array.isArray(payload.providers)) {
        stepOutcome({ state: "warning", reason: "Données de la tâche invalides : enrichissement non traité.", result: { outcome: "invalid-payload" } });
        return { outcome: "invalid-payload" as const };
      }
      const providers = payload.providers.filter((id): id is ProviderId => (PROVIDERS as readonly string[]).includes(id));
      if (!providers.length || target.kind === "url" && privateUrl(target.url ?? "")) {
        stepOutcome({ state: "refused", reason: "Cible non éligible (aucun fournisseur actif ou adresse privée).", result: { outcome: "ineligible", providers: providers.length } });
        return { outcome: "ineligible" as const };
      }
      stepOutcome({ result: { kind: target.kind, providers: providers.length } });
      return { target, providers };
    });
    if ("outcome" in checked) return { status: "done", result: { outcome: checked.outcome } };
    const { providers } = checked;
    const valid = checked.target;
    const started = now();
    const outcomes: { provider: ProviderId; record: EnrichmentRecord }[] = [];
    const steps: { target: Target; provider: ProviderId }[] = [];
    const addSteps = (targets: Target[]) => {
      for (const step of targets) {
        const selected = step.kind === "doi" ? (["crossref", "europepmc"] as ProviderId[]).filter(id => providers.includes(id))
          : step.kind === "pmid" || step.kind === "pmcid" ? (["europepmc"] as ProviderId[]).filter(id => providers.includes(id))
            : (["page"] as ProviderId[]).filter(id => providers.includes(id));
        for (const provider of selected) if (!steps.some(existing => existing.provider === provider && existing.target.kind === step.kind && existing.target.key === step.key)) steps.push({ target: step, provider });
      }
    };
    const { sourceTarget, chain } = await track("chain", "Chaîne de fournisseurs", () => {
      const sourceTarget = valid.kind === "url" ? { ...valid, key: canonicalUrl(valid.url ?? "").key } : valid;
      const chain = chainFrom({ ...valid, key: sourceTarget.key }, providers);
      addSteps(chain);
      stepOutcome({ result: { providers: steps.length, targets: chain.length } });
      return { sourceTarget, chain };
    }, { dependsOn: ["payload"] });
    let discovered: { kind: "doi" | "pmid" | "pmcid"; key: string }[] = [];
    const tried: string[] = [];
    for (let index = 0; index < steps.length; index++) {
      const { target: step, provider: providerId } = steps[index];
      const key = `provider-${providerId}-${index + 1}`;
      tried.push(key);
      // The provider's attempt: "break" (enough material), "continue" (next provider) or the job's wait.
      const control = await track(key, `Fournisseur ${providerId}`, async (): Promise<"break" | "continue" | ReturnType<typeof waitResult>> => {
        const cached = enrichmentRecord(db, step, providerId, now());
        if (cached && ["done", "empty", "ineligible"].includes(cached.status) && (cached.status !== "ineligible" || now() - cached.lastUsedAt < (cached.reason === "robots" ? 7 * DAY : 30 * DAY))) {
          outcomes.push({ provider: providerId, record: cached });
          const storyItem = db.prepare<[Target["kind"], string], { title: string }>("SELECT i.title FROM watch_item_enrichment l JOIN watch_item i ON i.id=l.item_id WHERE l.target_kind=? AND l.target_key=? LIMIT 1").get(step.kind, step.key);
          const sufficient = !!storyItem && hasUsableAbstract(cached.fields, storyItem.title);
          stepOutcome({ result: { cached: true, status: cached.status, fields: cached.fields.length, sufficient } });
          return sufficient ? "break" : "continue";
        }
        if (cached?.status === "failed" && cached.nextAttemptAt !== null && cached.nextAttemptAt > now()) {
          stepOutcome({ state: "waiting", reason: "Nouvel essai différé après un échec récent de ce fournisseur.", result: { cached: true, status: "failed", attempts: cached.attempts } });
          return waitResult(cached.nextAttemptAt, "Nouvel essai d’enrichissement différé.");
        }
        const provider = enrichmentProviders[providerId];
        if (!provider.accepts(step)) {
          stepOutcome({ state: "refused", reason: "Fournisseur non applicable à cette cible.", result: { accepted: false } });
          return "continue";
        }
        try {
          const outcome = await politely(() => provider.enrich(step, { fetch, contact, now }));
          const attempts = (cached?.attempts ?? 0) + 1;
          const record = saveOutcome(db, step, providerId, provider.version, outcome, attempts, now());
          outcomes.push({ provider: providerId, record });
          if (outcome.status === "done" && outcome.discovered) discovered = [...discovered, ...outcome.discovered];
          const storyItem = db.prepare<[Target["kind"], string], { title: string }>("SELECT i.title FROM watch_item_enrichment l JOIN watch_item i ON i.id=l.item_id WHERE l.target_kind=? AND l.target_key=? LIMIT 1").get(step.kind, step.key);
          const sufficient = outcome.status === "done" && !!storyItem && hasUsableAbstract(outcome.fields, storyItem.title);
          stepOutcome({
            state: outcome.status === "ineligible" ? "refused" : undefined, reason: outcome.status === "ineligible" ? "Cible non éligible pour ce fournisseur." : undefined,
            result: { cached: false, status: outcome.status, fields: outcome.status === "done" ? outcome.fields.length : 0, discovered: outcome.status === "done" ? outcome.discovered?.length ?? 0 : 0, sufficient },
          });
          if (sufficient) return "break";
        } catch (error) {
          // A stopped task is not a provider failure: nothing is recorded, the next attempt asks again.
          if (error instanceof TaskAbortedError) throw error;
          if (error instanceof FetchError && error.code === "throttled") {
            stepOutcome({ state: "waiting", reason: "Fournisseur à ménager : enrichissement différé.", result: { code: error.code } });
            return waitResult(error.retryAt ?? now() + 60_000, "Fournisseur à ménager : enrichissement différé.");
          }
          if (error instanceof FetchError && error.code === "robots") {
            saveEnrichmentRecord(db, { target: step, provider: providerId, version: provider.version, status: "ineligible", reason: "robots", fields: [], sourceUrl: null, retrievedAt: null, attempts: (cached?.attempts ?? 0) + 1, nextAttemptAt: null }, now());
            stepOutcome({ state: "refused", reason: "Accès refusé par le fichier robots.txt : fournisseur ignoré.", result: { code: error.code } });
            return "continue";
          }
          const attempts = (cached?.attempts ?? 0) + 1;
          const delay = attempts === 1 ? 60 * 60_000 : attempts === 2 ? 6 * 60 * 60_000 : 24 * 60 * 60_000;
          const code = error instanceof FetchError ? error.code : "network";
          saveEnrichmentRecord(db, { target: step, provider: providerId, version: provider.version, status: "failed", reason: code, fields: [], sourceUrl: null, retrievedAt: null, attempts, nextAttemptAt: attempts < MAX_ATTEMPTS ? now() + delay : null }, now());
          stepOutcome({ state: "warning", reason: `Fournisseur en échec (${code})${attempts < MAX_ATTEMPTS ? " : nouvel essai différé" : " : abandonné après plusieurs essais"}.`, result: { code, attempts, retry: attempts < MAX_ATTEMPTS } });
          if (attempts < MAX_ATTEMPTS) return waitResult(now() + delay, "Nouvel essai d’enrichissement différé.");
        }
        if (step.kind === "url" && discovered.length) {
          const items = db.prepare<[string], { item_id: string }>("SELECT item_id FROM watch_item_enrichment WHERE target_kind='url' AND target_key=?").all(step.key);
          for (const item of items) for (const found of discovered) linkItem(db, item.item_id, { kind: found.kind, key: found.key, url: step.url }, "discovered", now());
          const follow = chainFrom({ kind: "url", key: step.key, url: step.url }, providers, discovered);
          for (const target of follow) if (!chain.some(item => item.kind === target.kind && item.key === target.key)) chain.push(target);
          addSteps(follow);
        }
        return "continue";
      }, { dependsOn: ["chain"] });
      if (control === "break") break;
      if (control !== "continue") return control;
    }
    const completed = outcomes.some(({ record }) => record.status !== "failed");
    const result = { outcome: completed ? "complete" : "empty", providers: outcomes.map(item => item.provider), durationMs: now() - started };
    const targets = [sourceTarget, ...chain].filter((item, index, all) => all.findIndex(other => other.kind === item.kind && other.key === item.key) === index);
    await track("wake", "Réveil des évaluations", () => {
      let woken = 0;
      db.transaction(() => {
        for (const linkedTarget of targets) {
          const records = outcomes.filter(({ record }) => record.target.kind === linkedTarget.kind && record.target.key === linkedTarget.key);
          if (!records.length) continue;
          wakeEvaluations(db, queue, linkedTarget, now());
          woken++;
        }
      }).immediate();
      stepOutcome({ result: { targets: woken, outcome: result.outcome } });
    }, { dependsOn: tried.length ? tried : ["chain"] });
    return { status: "done", result };
  };
}
