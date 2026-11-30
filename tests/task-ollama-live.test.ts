import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { test } from "node:test";
import Database from "better-sqlite3";
import { chromium } from "playwright-core";
import { createTestServer } from "./helpers/next-server";

type LiveExecution = { steps: { key: string; state: string; label: string }[] | null; attempts: { status: string; logs: { message: string }[] }[] };

// Explicit opt-in: this test consumes real local inference; no model double or fabricated job state.
test("supervision: a real Ollama plan-idea remains observable after restart", { timeout: 900_000, skip: process.env.XI_REAL_OLLAMA !== "1" }, async t => {
  const app = await createTestServer({ XI_INFERENCE_URL: "http://127.0.0.1:11434", XI_INFERENCE_MODEL: "qwen3:1.7b", XI_INFERENCE_TIMEOUT_MS: "600000", XI_WATCH_DISABLED: "false" });
  let closeBrowser = async () => {};
  t.after(async () => { await closeBrowser(); await app.dispose(); });
  await app.migrate(); await app.start();
  const browser = await chromium.launch({ executablePath: process.env.XI_E2E_CHROME ?? "/usr/bin/google-chrome-stable", headless: true });
  closeBrowser = () => browser.close();
  const context = await browser.newContext({ viewport: { width: 1200, height: 900 } });
  const headers = { Origin: app.origin };
  const signup = await context.request.post(`${app.origin}/api/auth/sign-up/email`, { headers, data: { name: "Validation locale", email: "ollama-validation@xi.test", password: "test-ollama-validation-password" } });
  assert.equal(signup.status(), 200);
  const owner = (await signup.json()).user.id as string;
  const post = async (path: string, data: unknown) => { const response = await context.request.post(app.origin + path, { headers, data }); assert.equal(response.status(), 200, await response.text()); return response.json(); };
  // A real editorial agent makes supervision accessible; all writes are in the temporary test vault.
  const { run: topic } = await post("/api/topics/runs", { intent: "Veille scientifique locale" });
  await post(`/api/topics/runs/${topic.id}`, { action: "resume" });
  const { run: readyTopic } = await post(`/api/topics/runs/${topic.id}`, { action: "confirm", relationsConfirmed: true, draft: { tag: "veille-locale", name: "Veille locale", description: "Test", scope: "Sciences", parentId: null, relatedIds: [] } });
  const { run: allocation } = await post("/api/accounts/runs", { topicId: readyTopic.topicId });
  const { run: readyAgent } = await post(`/api/accounts/runs/${allocation.id}`, { action: "resume" });
  await post(`/api/accounts/runs/${allocation.id}`, { action: "confirm", draft: readyAgent.draft, confirmed: true });
  const agent = await (await context.request.get(`${app.origin}/api/system-agents/konstruktor`)).json();
  if (!agent.agent.enabled) {
    const enabled = await context.request.patch(`${app.origin}/api/system-agents/konstruktor`, { headers, data: { revision: agent.agent.revision, enabled: true } });
    assert.equal(enabled.status(), 200, await enabled.text());
  }
  const requestId = randomUUID();
  const prompt = "Observer les découvertes en astronomie amateur et les nouveaux instruments pour photographier le ciel.";
  await post("/api/system-agents/konstruktor/tasks", { requestId, task: "plan-idea", input: { text: prompt } });
  const db = new Database(app.databasePath, { readonly: true }); t.after(() => db.close());
  const job = db.prepare<[string, string], { id: string }>("SELECT id FROM watch_job WHERE owner=? AND json_extract(payload, '$.requestId')=?").get(owner, requestId);
  assert.ok(job);
  const endpoint = `${app.origin}/api/xiagents/tasks/${job.id}/execution`;
  const page = await context.newPage();
  await page.goto(`${app.origin}/dashboard/supervision?view=tasks`);
  await page.getByRole("heading", { name: "Tâches de mes ΞAgents" }).waitFor();
  const title = page.getByRole("button", { name: "Préparer un plan à partir d’une idée", exact: true }).first();
  await title.waitFor(); await title.click();
  const dialog = page.getByRole("dialog"); await dialog.waitFor();
  await mkdir("artifacts/supervision-ollama", { recursive: true });
  // Hold a second genuine request behind the inference already running, then cancel it through the task API.
  const cancelledRequest = randomUUID();
  await post("/api/system-agents/konstruktor/tasks", { requestId: cancelledRequest, task: "plan-idea", input: { text: "Observer les instruments astronomiques." } });
  const cancelledJob = db.prepare<[string, string], { id: string }>("SELECT id FROM watch_job WHERE owner=? AND json_extract(payload, '$.requestId')=?").get(owner, cancelledRequest);
  assert.ok(cancelledJob);
  const cancellation = await context.request.post(`${app.origin}/api/xiagents/tasks/${cancelledJob.id}`, { headers, data: { action: "cancel" } });
  console.log(`OLLAMA_CANCEL_HTTP ${cancellation.status()}`);
  assert.equal(cancellation.status(), 200, await cancellation.text());
  const cancelledState = (await (await context.request.get(`${app.origin}/api/system-agents/konstruktor/tasks/${cancelledRequest}`)).json()).request;
  assert.equal(cancelledState.state, "failed"); assert.match(cancelledState.message, /Annulé/);
  const cancelledProjection = await (await context.request.get(`${app.origin}/api/xiagents/tasks/${cancelledJob.id}/execution`)).json();
  assert.equal(cancelledProjection.attempts.length, 0);
  assert.ok(cancelledProjection.steps.every((step: { state: string }) => step.state === "cancelled"), "every unstarted step is cancelled");
  // This request is really queued; disabling only the temporary test instance causes a real handler failure.
  const failingRequest = randomUUID();
  await post("/api/system-agents/konstruktor/tasks", { requestId: failingRequest, task: "plan-idea", input: { text: "Suivre la recherche sur la Lune." } });
  const currentAgent = (await (await context.request.get(`${app.origin}/api/system-agents/konstruktor`)).json()).agent;
  const disabled = await context.request.patch(`${app.origin}/api/system-agents/konstruktor`, { headers, data: { revision: currentAgent.revision, enabled: false } });
  assert.equal(disabled.status(), 200, await disabled.text());
  const deadline = Date.now() + 720_000;
  let observedRunning = false;
  let last = "", changes = 0, final: LiveExecution | null = null;
  while (Date.now() < deadline) {
    const response = await context.request.get(endpoint); assert.equal(response.status(), 200);
    const raw = await response.text(); assert.ok(!raw.includes(prompt), "API must not expose prompt");
    const current = JSON.parse(raw) as LiveExecution;
    const generating = dialog.getByRole("button", { name: /Génération locale des topics et regroupement/ });
    if (await generating.count() && (await generating.innerText()).includes("En cours")) observedRunning = true;
    const snapshot = JSON.stringify(current.steps);
    if (snapshot !== last) {
      changes++; last = snapshot;
      console.log(`OLLAMA_STEPS ${snapshot}`);
      await page.screenshot({ path: `artifacts/supervision-ollama/progression-${changes}.png` });
    }
    const taskResponse = await context.request.get(`${app.origin}/api/system-agents/konstruktor/tasks/${requestId}`);
    const task = (await taskResponse.json()).request as { state: string; result: unknown };
    if (task.result !== null && task.result !== undefined) {
      const responseText = JSON.stringify(task.result);
      assert.ok(!raw.includes(responseText), "API must not expose raw LLM result");
      const strings = (value: unknown): string[] => typeof value === "string" ? [value] : Array.isArray(value) ? value.flatMap(strings) : value && typeof value === "object" ? Object.values(value).flatMap(strings) : [];
      for (const fragment of strings(task.result).filter(item => item.length >= 40)) assert.ok(!raw.includes(fragment), "API must not expose a raw result fragment");
    }
    if (task.state === "done" || task.state === "failed") { final = current; console.log(`OLLAMA_FINAL ${task.state} changes=${changes} attempts=${current.attempts.length}`); break; }
    await page.waitForTimeout(2000);
  }
  assert.ok(final, "real inference must terminate within the allotted time");
  assert.ok(observedRunning, "a running step was displayed during the real inference");
  assert.ok(final.attempts.length > 0, "real attempts are persisted");
  const persisted = db.prepare<[string, string], { status: string; logs: string }>("SELECT status, logs FROM xiagent_run WHERE owner=? AND job_id=? ORDER BY started_at DESC LIMIT 1").get(owner, job.id);
  assert.ok(persisted); assert.equal(final.attempts.at(-1)?.status, persisted.status);
  assert.ok(JSON.parse(persisted.logs).length > 0);
  await page.waitForTimeout(11000);
  const labels = { waiting: "En attente", running: "En cours", done: "Terminée", error: "Échouée" } as const;
  for (const step of final.steps ?? []) {
    const button = dialog.getByRole("button", { name: new RegExp(step.label) });
    assert.equal(await button.count(), 1, `displayed step: ${step.label}`);
    assert.ok((await button.innerText()).includes(labels[step.state as keyof typeof labels]), `displayed state agrees with persisted step ${step.key}`);
  }
  await page.screenshot({ path: "artifacts/supervision-ollama/final.png" });
  await app.stop(); await app.start();
  const restored = await (await context.request.get(endpoint)).json();
  assert.deepEqual(restored, final, "execution remains identical after server restart");
  console.log("OLLAMA_PERSISTENCE_OK");
  // Wait for the actual queued request to fail its normal enabled-agent check.
  let failingState = "";
  while (Date.now() < deadline) {
    const response = await context.request.get(`${app.origin}/api/system-agents/konstruktor/tasks/${failingRequest}`);
    const failed = (await response.json()).request; failingState = failed.state;
    if (failingState === "failed") { assert.match(failed.message, /désactivé/); break; }
    await page.waitForTimeout(1000);
  }
  console.log(`OLLAMA_DISABLED_FAILURE ${failingState}`); assert.equal(failingState, "failed");
  const failedJob = db.prepare<[string, string], { id: string }>("SELECT id FROM watch_job WHERE owner=? AND json_extract(payload, '$.requestId')=?").get(owner, failingRequest);
  assert.ok(failedJob);
  const failedProjection = await (await context.request.get(`${app.origin}/api/xiagents/tasks/${failedJob.id}/execution`)).json();
  assert.equal(failedProjection.attempts.at(-1).status, "failed");
  assert.equal(failedProjection.steps[0].state, "error");
  await page.keyboard.press("Escape"); await page.reload();
  await page.getByRole("button", { name: "Attention", exact: true }).click();
  await page.getByRole("button", { name: "Préparer un plan à partir d’une idée", exact: true }).click();
  const failedDialog = page.getByRole("dialog");
  await failedDialog.getByRole("button", { name: /Analyse de l’intention.*Échouée/ }).waitFor();
  await page.waitForTimeout(500);
  await page.screenshot({ path: "artifacts/supervision-ollama/failure.png" });
  await page.keyboard.press("Escape");
  const disabledAgent = (await (await context.request.get(`${app.origin}/api/system-agents/konstruktor`)).json()).agent;
  const enabled = await context.request.patch(`${app.origin}/api/system-agents/konstruktor`, { headers, data: { revision: disabledAgent.revision, enabled: true } });
  assert.equal(enabled.status(), 200, await enabled.text());
  // Cancellation is terminal; retry means a new request and a distinct durable job.
  const retryRequest = randomUUID();
  await post("/api/system-agents/konstruktor/tasks", { requestId: retryRequest, task: "plan-idea", input: { text: "Observer les instruments astronomiques." } });
  const retryJob = db.prepare<[string, string], { id: string }>("SELECT id FROM watch_job WHERE owner=? AND json_extract(payload, '$.requestId')=?").get(owner, retryRequest);
  assert.ok(retryJob); assert.notEqual(retryJob.id, cancelledJob.id);
  let retryState = "";
  while (Date.now() < deadline) {
    const reply = await context.request.get(`${app.origin}/api/system-agents/konstruktor/tasks/${retryRequest}`);
    retryState = (await reply.json()).request.state;
    if (retryState === "done" || retryState === "failed") break;
    await page.waitForTimeout(2000);
  }
  console.log(`OLLAMA_RETRY_FINAL ${retryState}`);
  assert.equal(retryState, "done", "new request after cancellation must complete with the real model");
});
