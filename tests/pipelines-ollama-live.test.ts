import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { test } from "node:test";
import Database from "better-sqlite3";
import { chromium, type Page } from "playwright-core";
import { createAccountStore } from "../src/lib/accounts/store";
import type { WatchAgent } from "../src/lib/accounts/types";
import { createLLMRuntime } from "../src/lib/llm/server";
import { createPublicationStore } from "../src/lib/publications/store";
import { openVault } from "../src/lib/publications/vault";
import { createTopicStore } from "../src/lib/topics/store";
import { agentLLMSettings, bindSafely, shouldPlanInference } from "../src/lib/watch/llm-binding";
import { createPoliteFetch, createSafeFetch } from "../src/lib/watch/net";
import type { PublishSettings } from "../src/lib/watch/publisher";
import { createSourceStore } from "../src/lib/watch/sources";
import { engineHandlers, tick } from "../src/lib/watch/worker";
import { createTestServer } from "./helpers/next-server";

/**
 * Real end-to-end validation of the instrumented editorial pipelines: a production build, a temporary
 * SQLite base and vault, a real public RSS feed through the polite SSRF-protected fetcher, and the real
 * local model (no inference double, no fabricated job state). The engine passes (`tick`, which drains
 * with `drainControl`: attempts get run rows and recorded steps) run in this process on the same
 * database file as the Next server, like scripts/watch-worker.ts does.
 *
 * Opt-in: XI_REAL_OLLAMA=1. Build first: NEXT_DIST_DIR=.next-pipelines-live npx next build.
 * XI_OLLAMA_URL defaults to the IPv4 address of homelab.local: the name itself also resolves to public
 * (global) IPv6 addresses, which the provider destination policy refuses (used below as the real block).
 */
const OLLAMA = process.env.XI_OLLAMA_URL ?? "http://192.168.1.188:11434";
const BLOCKED_OLLAMA = "http://homelab.local:11434";
const MODEL = process.env.XI_OLLAMA_MODEL ?? "qwen3:1.7b";
const FEED = process.env.XI_LIVE_FEED ?? "https://www.lemonde.fr/sciences/rss_full.xml";
/** A real host answering 404 for this path (checked with curl before writing the test). */
const MISSING_FEED = "https://www.france24.com/fr/sciences/rss";
const OUT = "artifacts/supervision-pipelines";
const DIST = process.env.NEXT_DIST_DIR ?? ".next-pipelines-live";

type Step = { key: string; label: string; state: string; resultState: string; stateLabel: string; dependsOn: string[]; model: string | null; result: Record<string, unknown> | null; reason: string | null; logs: { message: string }[]; durationMs: number | null };
type Execution = { steps: Step[] | null; stepsSource: string; history: string; attempts: { id: string; status: string; attempt: number; steps: Step[]; result: unknown; logs: { message: string }[] }[] };
const brief = (steps: Step[] | null) => (steps ?? []).map(step => `${step.key}:${step.state}${step.model ? `[${step.model}]` : ""}${step.result ? JSON.stringify(step.result) : ""}${step.reason ? ` «${step.reason}»` : ""}`).join(" → ");

test("pipelines: real collection, real qwen3 evaluations, supervision modal, restart and isolation", { timeout: 2_400_000, skip: process.env.XI_REAL_OLLAMA !== "1" }, async t => {
  const inferenceEnv = { XI_INFERENCE_URL: OLLAMA, XI_INFERENCE_MODEL: MODEL, XI_INFERENCE_TIMEOUT_MS: "600000" };
  const app = await createTestServer({ ...inferenceEnv, NEXT_DIST_DIR: DIST, XI_WATCH_DISABLED: "true" });
  let closeBrowser = async () => {};
  let closeDb = () => {};
  t.after(async () => { closeDb(); await closeBrowser(); await app.dispose(); });
  await app.migrate(); await app.start();
  await rm(OUT, { recursive: true, force: true }); await mkdir(OUT, { recursive: true });
  const save = (name: string, value: unknown) => writeFile(`${OUT}/${name}.json`, JSON.stringify(value, null, 2));
  const browser = await chromium.launch({ executablePath: process.env.XI_E2E_CHROME ?? "/usr/bin/google-chrome-stable", headless: true });
  closeBrowser = () => browser.close();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const headers = { Origin: app.origin };
  const signup = await context.request.post(`${app.origin}/api/auth/sign-up/email`, { headers, data: { name: "Veille spatiale", email: "pipelines-live@xi.test", password: "pipelines live validation password" } });
  assert.equal(signup.status(), 200, await signup.text());
  const owner = (await signup.json()).user.id as string;
  const send = async (method: "post" | "patch", path: string, data: unknown) => { const response = await context.request[method](app.origin + path, { headers, data }); assert.equal(response.status(), 200, `${path}: ${await response.text()}`); return response.json(); };
  const post = (path: string, data: unknown) => send("post", path, data);

  // 1. Topic and ΞAgent through the app's own flows (as tests/task-queue-browser.test.ts).
  const { run: topic } = await post("/api/topics/runs", { intent: "Astronomie et exploration spatiale" });
  await post(`/api/topics/runs/${topic.id}`, { action: "resume" });
  const { run: readyTopic } = await post(`/api/topics/runs/${topic.id}`, { action: "confirm", relationsConfirmed: true, draft: {
    tag: "espace-astronomie", name: "Astronomie et espace", description: "Astronomie, astéroïdes, planètes, missions spatiales, lanceurs et satellites.",
    scope: "Astronomie et exploration spatiale uniquement : missions, sondes, fusées, satellites, astéroïdes, planètes. Exclut la médecine, la biologie, l’histoire et l’économie.", parentId: null, relatedIds: [] } });
  const { run: allocation } = await post("/api/accounts/runs", { topicId: readyTopic.topicId });
  const { run: readyAgent } = await post(`/api/accounts/runs/${allocation.id}`, { action: "resume" });
  const { run: agentRun } = await post(`/api/accounts/runs/${allocation.id}`, { action: "confirm", draft: readyAgent.draft, confirmed: true });
  const agentId: string = agentRun.accountId;
  // A few real evaluations per pass (default 30) keep the run within the local model's throughput.
  await send("patch", `/api/xiagents/${agentId}/config/autonomy`, { revision: null, set: { evaluationLimit: 4 } });
  const watch = await (await context.request.get(`${app.origin}/api/xiagents/${agentId}/watch`)).json();
  await send("patch", `/api/xiagents/${agentId}/watch`, { revision: watch.revision, policy: { ...watch.policy, enabled: true } });
  // A real source proposed by the owner (the server fetches and parses the feed), then approved.
  const proposed = await post(`/api/xiagents/${agentId}/sources`, { url: FEED });
  const feedSource = proposed.source as { id: string; revision: string; url: string };
  await post(`/api/watch/sources/${feedSource.id}`, { action: "approve", revision: feedSource.revision });
  console.log(`LIVE_SETUP owner=${owner} agent=${agentId} source=${feedSource.id}`);

  // The engine, wired as scripts/watch-worker.ts, on the server's database file and vault.
  const db = new Database(app.databasePath, { fileMustExist: true });
  db.pragma("journal_mode = WAL"); db.pragma("foreign_keys = ON"); db.pragma("busy_timeout = 5000");
  closeDb = () => db.close();
  const vault = await openVault(app.vaultPath);
  const topics = createTopicStore({ vault, db });
  const accounts = createAccountStore({ vault, db, topics });
  const publications = createPublicationStore({ vault, db });
  const sources = createSourceStore({ vault, topics });
  const fetch = createPoliteFetch({ db, fetch: createSafeFetch() });
  const now = () => new Date();
  const settings: PublishSettings = { autoPublish: false, allowPublic: false, diffusion: "queue" };
  const engine = (env: Record<string, string>) => {
    const runtime = createLLMRuntime({ db, env });
    const llm = (agent: WatchAgent) => runtime.bind(agent.owner, agentLLMSettings(agent));
    return { llm, handlers: engineHandlers({ db, accounts, topics, publications, sources, fetch, llm, settings, now }) };
  };
  const live = engine(inferenceEnv);
  // A second real source on a real host whose feed path answers 404; proposed through the store (no
  // validation fetch, as discovery does), approved by the owner through the API.
  const missing = (await sources.propose(owner, { url: MISSING_FEED, kind: "feed", site: null, publisher: "France 24", topicIds: [readyTopic.topicId], reliability: { level: "inconnue", reasons: [], estimated: true }, api: null }, owner)).source;
  await post(`/api/watch/sources/${missing.id}`, { action: "approve", revision: missing.revision });

  const execution = async (id: string) => { const response = await context.request.get(`${app.origin}/api/xiagents/tasks/${id}/execution`); assert.equal(response.status(), 200); const raw = await response.text(); return { raw, value: JSON.parse(raw) as Execution }; };
  const jobsOf = (kind: string) => db.prepare<[string], { id: string; state: string; payload: string; result: string | null; attempts: number }>("SELECT id, state, payload, result, attempts FROM watch_job WHERE kind = ? ORDER BY created_at, id").all(kind);
  const raws: string[] = [];

  // 2. A real collection pass: only the collection handler, so nothing else is planned.
  const collectSummary = await tick({ db, accounts, sources, handlers: { "collect-source": live.handlers["collect-source"] }, now, deadline: Date.now() + 120_000 });
  console.log(`LIVE_COLLECT_TICK ${JSON.stringify({ planned: collectSummary.planned, done: collectSummary.done, failed: collectSummary.failed, waiting: collectSummary.waiting })}`);
  // The server fetched the feed to validate the proposal moments ago: the shared per-host politeness
  // makes the first collection wait (a real "waiting" step); passes follow until it is due and done.
  const firstCollect = await execution(jobsOf("collect-source").find(job => JSON.parse(job.payload).sourceId === feedSource.id)!.id);
  await save("collect-throttled-execution", firstCollect.value);
  console.log(`LIVE_COLLECT_FIRST ${brief(firstCollect.value.steps)}`);
  for (let pass = 0; pass < 10; pass++) {
    const row = db.prepare<[string], { state: string; run_after: number }>("SELECT state, run_after FROM watch_job WHERE kind = 'collect-source' AND json_extract(payload, '$.sourceId') = ? ORDER BY created_at DESC LIMIT 1").get(feedSource.id)!;
    if (row.state === "done" || row.state === "failed") break;
    await new Promise(resolve => setTimeout(resolve, Math.max(0, row.run_after - Date.now()) + 500));
    const again = await tick({ db, accounts, sources, handlers: { "collect-source": live.handlers["collect-source"] }, now, deadline: Date.now() + 120_000 });
    console.log(`LIVE_COLLECT_TICK ${JSON.stringify({ planned: again.planned, done: again.done, failed: again.failed, waiting: again.waiting })}`);
  }
  const collects = jobsOf("collect-source");
  const collectOf = (sourceId: string) => collects.find(job => JSON.parse(job.payload).sourceId === sourceId);
  const okJob = collectOf(feedSource.id), missingJob = collectOf(missing.id);
  assert.ok(okJob && missingJob, JSON.stringify(collects));
  const okExec = await execution(okJob.id), missingExec = await execution(missingJob.id);
  raws.push(okExec.raw, missingExec.raw);
  await save("collect-ok-execution", okExec.value); await save("collect-404-execution", missingExec.value);
  console.log(`LIVE_COLLECT_OK ${brief(okExec.value.steps)}`);
  console.log(`LIVE_COLLECT_404 ${brief(missingExec.value.steps)}`);
  assert.deepEqual(okExec.value.steps?.map(step => step.key), ["source", "fetch", "parse", "state"]);
  const parsed = okExec.value.steps!.find(step => step.key === "parse")!;
  assert.ok(Number(parsed.result?.new) > 0, "real articles recorded from the live feed");
  assert.equal(okExec.value.steps!.find(step => step.key === "fetch")!.result?.httpStatus, 200);
  const failedFetch = missingExec.value.steps!.find(step => step.key === "fetch")!;
  assert.equal(failedFetch.state, "warning", "a real HTTP error is a handled warning");
  assert.equal(missingExec.value.steps!.some(step => step.key === "parse"), false, "nothing parsed on an error");
  const items = db.prepare<[string], { url: string; title: string; summary: string }>("SELECT url, title, summary FROM watch_item WHERE owner = ?").all(owner);
  console.log(`LIVE_ITEMS ${items.length}`);

  // 3. Real evaluations with the local model, observed live through the execution endpoint and the modal.
  const canEvaluate = (agent: WatchAgent) => shouldPlanInference(bindSafely(live.llm, agent));
  const started = Date.now();
  let evaluationDone = false;
  const evaluationPass = tick({ db, accounts, sources, handlers: { "evaluate-story": live.handlers["evaluate-story"] }, canEvaluate, now, deadline: Date.now() + 1_500_000 })
    .finally(() => { evaluationDone = true; });
  evaluationPass.catch(() => {});
  const page = await context.newPage();
  await page.goto(`${app.origin}/dashboard/supervision?view=tasks`);
  await page.getByRole("heading", { name: "Tâches de mes ΞAgents" }).waitFor();
  const storyTitle = (jobId: string) => db.prepare<[string], { title: string }>("SELECT s.title FROM watch_job j JOIN watch_story s ON s.id = json_extract(j.payload, '$.storyId') WHERE j.id = ?").get(jobId)?.title ?? "";
  let first: { id: string } | undefined;
  while (!first && !evaluationDone) { first = jobsOf("evaluate-story").find(job => job.state === "running"); if (!first) await page.waitForTimeout(250); }
  assert.ok(first, "an evaluation started");
  console.log(`LIVE_EVAL_RUNNING ${first.id} after ${Date.now() - started} ms`);
  await page.reload();
  await page.getByRole("heading", { name: "Tâches de mes ΞAgents" }).waitFor();
  const firstTitle = storyTitle(first.id);
  await page.getByRole("button", { name: firstTitle, exact: true }).first().click();
  const dialog = page.getByRole("dialog"); await dialog.waitFor();
  const snapshots: { at: number; steps: string }[] = [];
  let last = "", shots = 0;
  while (true) {
    const { raw, value } = await execution(first.id);
    raws.push(raw);
    const current = brief(value.steps);
    if (current !== last) {
      last = current; snapshots.push({ at: Date.now() - started, steps: current });
      console.log(`LIVE_PROGRESS +${Math.round((Date.now() - started) / 1000)}s ${current}`);
      if (shots < 6) { shots++; await page.waitForTimeout(300); await page.screenshot({ path: `${OUT}/progress-${shots}.png` }); }
    }
    const state = db.prepare<[string], { state: string }>("SELECT state FROM watch_job WHERE id = ?").get(first.id)!.state;
    if (state !== "running") break;
    await page.waitForTimeout(1000);
  }
  await save("progress-snapshots", snapshots);
  assert.ok(snapshots.length >= 2, "steps observed appearing while the evaluation ran");
  assert.ok(snapshots.some(entry => entry.steps.includes(":running")), "a running step was observed live");
  await page.keyboard.press("Escape");
  const summary = await evaluationPass;
  console.log(`LIVE_EVAL_TICK ${JSON.stringify({ planned: summary.planned, done: summary.done, failed: summary.failed, waiting: summary.waiting, retried: summary.retried })} in ${Math.round((Date.now() - started) / 1000)}s`);
  const evaluations = jobsOf("evaluate-story");
  const evaluated: { id: string; title: string; outcome: string; exec: Execution }[] = [];
  for (const job of evaluations) {
    const { raw, value } = await execution(job.id); raws.push(raw);
    const outcome = (job.result ? JSON.parse(job.result).outcome : null) ?? job.state;
    evaluated.push({ id: job.id, title: storyTitle(job.id), outcome, exec: value });
    await save(`evaluate-${evaluated.length}-${outcome}`, value);
    console.log(`LIVE_EVAL ${job.state}/${outcome} «${storyTitle(job.id).slice(0, 70)}» ${brief(value.steps)}`);
  }
  const inference = evaluated.flatMap(entry => entry.exec.steps ?? []).filter(step => step.model);
  assert.ok(inference.length > 0 && inference.every(step => step.model === MODEL), "the model is attached to inference steps");
  assert.ok(evaluated.some(entry => entry.exec.steps?.some(step => step.key === "relevance" && step.model === MODEL)), "relevance ran on the local model");
  const sansSuite = evaluated.find(entry => ["rejected", "held", "merged"].includes(entry.outcome));
  console.log(`LIVE_SANS_SUITE ${sansSuite ? `${sansSuite.outcome} ${brief(sansSuite.exec.steps)}` : "none"}`);

  // 4. Consultation in the modal: each step card, its Détails / Journaux / Résultat, light and dark, desktop and 375 px.
  const capture = async (target: Page, entry: typeof evaluated[number], name: string) => {
    await target.goto(`${app.origin}/dashboard/supervision?view=tasks`);
    await target.getByRole("heading", { name: "Tâches de mes ΞAgents" }).waitFor();
    // Finished tasks without attention are listed under "Terminées" ("Toutes" = live work and attention).
    await target.getByRole("button", { name: "Terminées", exact: true }).click();
    await target.getByRole("button", { name: entry.title, exact: true }).first().click();
    const modal = target.getByRole("dialog"); await modal.waitFor();
    const list = modal.getByRole("list", { name: "Étapes de l’exécution" }); await list.waitFor();
    await target.waitForTimeout(500);
    const text = await modal.innerText();
    assert.ok(!/Impossible de charger|Chargement de l’exécution impossible|Erreur de chargement/.test(text), `no load error in the modal: ${text.slice(0, 300)}`);
    assert.equal(await list.locator("li").count(), entry.exec.steps!.length);
    // A held evaluation is an ordinary editorial decision: never described as a held draft of an old task.
    assert.ok(!/rédaction mise en attente|ancienne tâche/.test(text), `evaluation state reason: ${text.slice(0, 400)}`);
    await target.screenshot({ path: `${OUT}/${name}-pipeline.png` });
    for (const [index, step] of entry.exec.steps!.entries()) {
      await list.locator("li").nth(index).getByRole("button").first().click();
      const panel = modal.getByRole("tabpanel"); await panel.waitFor();
      if (step.model) await panel.getByText(step.model).first().waitFor();
      await modal.getByRole("tab", { name: "Journaux" }).click();
      await modal.getByRole("tab", { name: "Résultat" }).click();
      if (index === 0 || step.model || step.state !== "done") {
        await modal.getByRole("tab", { name: "Détails" }).click();
        await target.screenshot({ path: `${OUT}/${name}-step-${step.key}-details.png` });
        await modal.getByRole("tab", { name: "Résultat" }).click();
        await target.screenshot({ path: `${OUT}/${name}-step-${step.key}-result.png` });
        await modal.getByRole("tab", { name: "Journaux" }).click();
        await target.screenshot({ path: `${OUT}/${name}-step-${step.key}-logs.png` });
      }
      await modal.getByRole("tab", { name: "Détails" }).click();
      await modal.getByRole("button", { name: "Retour au pipeline" }).click();
      await list.waitFor();
    }
    await target.keyboard.press("Escape");
  };
  const successful = evaluated.find(entry => entry.exec.attempts.at(-1)?.status === "done" && entry.exec.steps?.length);
  assert.ok(successful);
  await capture(page, successful, "light-desktop");
  if (sansSuite && sansSuite !== successful) await capture(page, sansSuite, "light-desktop-sans-suite");
  const dark = await browser.newContext({ viewport: { width: 1280, height: 900 }, colorScheme: "dark", storageState: await context.storageState() });
  await capture(await dark.newPage(), successful, "dark-desktop");
  const mobile = await browser.newContext({ viewport: { width: 375, height: 812 }, colorScheme: "light", storageState: await context.storageState() });
  const mobilePage = await mobile.newPage();
  await capture(mobilePage, successful, "light-375");
  assert.equal(await mobilePage.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, "no horizontal overflow at 375 px");
  const mobileDark = await browser.newContext({ viewport: { width: 375, height: 812 }, colorScheme: "dark", storageState: await context.storageState() });
  await capture(await mobileDark.newPage(), successful, "dark-375");
  // Collection tasks in the modal too (the 404 warning).
  const collectPage = await context.newPage();
  await collectPage.goto(`${app.origin}/dashboard/supervision?view=tasks`);
  await collectPage.getByRole("heading", { name: "Tâches de mes ΞAgents" }).waitFor();
  await collectPage.getByRole("button", { name: "Terminées", exact: true }).click();
  const collectButtons = collectPage.getByRole("button", { name: "Collecter une source", exact: true });
  console.log(`LIVE_COLLECT_ROWS ${await collectButtons.count()}`);
  for (let i = 0; i < await collectButtons.count(); i++) {
    await collectButtons.nth(i).click();
    const modal = collectPage.getByRole("dialog"); await modal.getByRole("list", { name: "Étapes de l’exécution" }).waitFor();
    await collectPage.waitForTimeout(400);
    await collectPage.screenshot({ path: `${OUT}/collect-${i + 1}.png` });
    await collectPage.keyboard.press("Escape"); await modal.waitFor({ state: "hidden" });
  }

  // 5. A real block: the same model named by homelab.local, whose public IPv6 the destination policy refuses.
  const blocked = engine({ ...inferenceEnv, XI_INFERENCE_URL: BLOCKED_OLLAMA });
  const held = evaluated.find(entry => entry.outcome === "held" || entry.outcome === "accepted") ?? null;
  await post(`/api/xiagents/${agentId}/control`, { action: "run", task: "evaluate" });
  const blockedSummary = await tick({ db, accounts, sources, handlers: { "evaluate-story": blocked.handlers["evaluate-story"] }, canEvaluate: agent => shouldPlanInference(bindSafely(blocked.llm, agent)), now, deadline: Date.now() + 300_000 });
  console.log(`LIVE_BLOCKED_TICK ${JSON.stringify({ planned: blockedSummary.planned, done: blockedSummary.done, failed: blockedSummary.failed, waiting: blockedSummary.waiting, retried: blockedSummary.retried })} held=${held?.id ?? "-"}`);
  const blockedJobs = jobsOf("evaluate-story").filter(job => !evaluations.some(previous => previous.id === job.id));
  assert.ok(blockedJobs.length > 0, "evaluations planned with the blocked endpoint");
  for (const job of blockedJobs) {
    const { raw, value } = await execution(job.id); raws.push(raw);
    await save(`blocked-${job.id}`, value);
    console.log(`LIVE_BLOCKED ${job.state} ${value.attempts.map(attempt => attempt.status).join(",")} ${brief(value.steps)}`);
    assert.equal(job.state, "pending", "a blocked model leaves the evaluation waiting, never failed");
    assert.equal(value.attempts.at(-1)?.status, "waiting");
  }

  const blockedPage = await context.newPage();
  await blockedPage.goto(`${app.origin}/dashboard/supervision?view=tasks`);
  await blockedPage.getByRole("heading", { name: "Tâches de mes ΞAgents" }).waitFor();
  await blockedPage.getByRole("button", { name: "File d’attente", exact: true }).click();
  await blockedPage.getByRole("button", { name: storyTitle(blockedJobs[0].id), exact: true }).first().click();
  const blockedModal = blockedPage.getByRole("dialog");
  await blockedModal.getByRole("list", { name: "Étapes de l’exécution" }).waitFor();
  await blockedPage.waitForTimeout(400);
  console.log(`LIVE_BLOCKED_MODAL ${(await blockedModal.innerText()).replace(/\s+/g, " ").slice(0, 600)}`);
  await blockedPage.screenshot({ path: `${OUT}/blocked-model.png` });
  await blockedPage.close();

  // 6. Persistence across a server restart.
  const before = await execution(successful.id);
  await app.stop(); await app.start();
  const after = await execution(successful.id);
  assert.deepEqual(after.value, before.value, "execution identical after restart");
  console.log("LIVE_PERSISTENCE_OK");

  // 7. Owner isolation: another account sees neither the execution nor the tasks.
  const intruder = await browser.newContext();
  const other = await intruder.request.post(`${app.origin}/api/auth/sign-up/email`, { headers, data: { name: "Autre", email: "pipelines-other@xi.test", password: "pipelines other account password" } });
  assert.equal(other.status(), 200);
  for (const id of [successful.id, okJob.id, missingJob.id]) assert.equal((await intruder.request.get(`${app.origin}/api/xiagents/tasks/${id}/execution`)).status(), 404);
  const foreign = await (await intruder.request.get(`${app.origin}/api/xiagents/supervision?view=tasks`)).text();
  for (const id of [successful.id, okJob.id, agentId]) assert.ok(!foreign.includes(id), "no foreign task listed");
  console.log("LIVE_ISOLATION_OK");
  await intruder.close();

  // 8. Privacy: no feed URL, article URL, prompt text, model output or exception text in any execution JSON.
  const all = raws.join("\n");
  for (const url of [FEED, MISSING_FEED, feedSource.url, ...items.map(item => item.url)]) assert.ok(!all.includes(url), `URL exposed: ${url}`);
  for (const item of items) for (const text of [item.title, item.summary]) if (text.length >= 30) assert.ok(!all.includes(text.slice(0, 60)), "article text exposed");
  const modelText = (value: unknown): string[] => typeof value === "string" ? [value] : Array.isArray(value) ? value.flatMap(modelText) : value && typeof value === "object" ? Object.values(value).flatMap(modelText) : [];
  const candidateTexts = db.prepare<[], { data: string; reason: string | null }>("SELECT data, reason FROM watch_candidate").all()
    .flatMap(row => [...modelText(JSON.parse(row.data)), row.reason ?? ""]).filter(text => text.length >= 40 && !/^https?:/.test(text));
  const leaked = candidateTexts.filter(text => all.includes(text));
  const errors = db.prepare<[], { error: string | null }>("SELECT error FROM xiagent_run WHERE error IS NOT NULL").all().map(row => row.error!).filter(text => text.length > 10);
  console.log(`LIVE_PRIVACY candidateTexts=${candidateTexts.length} leaked=${JSON.stringify(leaked)} runErrors=${errors.length}`);
  for (const error of errors) assert.ok(!all.includes(error), "exception text exposed");
  // Stored reasons that are fixed sentences of the evaluation code may be shown; nothing else stored for a candidate may.
  const code = await readFile("src/lib/watch/evaluate.ts", "utf8");
  assert.deepEqual(leaked.filter(text => !code.includes(text)), [], "no model output in the execution JSON");
  console.log("LIVE_PRIVACY_OK");
  await dark.close(); await mobile.close(); await mobileDark.close();
});
