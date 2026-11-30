import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir } from "node:fs/promises";
import Database from "better-sqlite3";
import { chromium } from "playwright-core";
import { createJobQueue } from "../src/lib/watch/jobs";
import { finishRun, startRun } from "../src/lib/watch/orchestrator";
import { step, stepInference, stepLog, stepOutcome, withSteps } from "../src/lib/watch/steps";
import { createTestServer } from "./helpers/next-server";

test("task queue: keyboard ordering updates the forecast for the account only", { timeout: 180_000 }, async t => {
  const app = await createTestServer();
  let closeBrowser = async () => {};
  t.after(async () => { await closeBrowser(); await app.dispose(); });
  await app.migrate(); await app.start();
  const browser = await chromium.launch({ executablePath: process.env.XI_E2E_CHROME ?? "/usr/bin/google-chrome-stable", headless: true });
  closeBrowser = () => browser.close();
  const context = await browser.newContext();
  const headers = { Origin: app.origin };
  const signup = await context.request.post(`${app.origin}/api/auth/sign-up/email`, { headers, data: { name: "Queue", email: "queue@tasks.test", password: "queue task test password" } });
  assert.equal(signup.status(), 200);
  const userId = (await signup.json()).user.id as string;
  const post = async (path: string, data: unknown) => { const response = await context.request.post(app.origin + path, { headers, data }); assert.equal(response.status(), 200, await response.text()); return response.json(); };
  const { run: topic } = await post("/api/topics/runs", { intent: "Sujet de test file" });
  await post(`/api/topics/runs/${topic.id}`, { action: "resume" });
  const { run: readyTopic } = await post(`/api/topics/runs/${topic.id}`, { action: "confirm", relationsConfirmed: true, draft: { tag: "queue-topic", name: "Queue", description: "Test", scope: "Tests", parentId: null, relatedIds: [] } });
  const { run: allocation } = await post("/api/accounts/runs", { topicId: readyTopic.topicId });
  const { run: readyAgent } = await post(`/api/accounts/runs/${allocation.id}`, { action: "resume" });
  const { run: agentRun } = await post(`/api/accounts/runs/${allocation.id}`, { action: "confirm", draft: readyAgent.draft, confirmed: true });
  const agentId: string = agentRun.accountId;
  const db = new Database(app.databasePath); t.after(() => db.close());
  const queue = createJobQueue(db);
  queue.enqueue({ kind: "evaluate-story", key: "key-first", owner: userId, payload: { agentId, storyId: "story-one", trigger: "manual" }, priority: 0 });
  queue.enqueue({ kind: "evaluate-story", key: "key-second", owner: userId, payload: { agentId, storyId: "story-two", trigger: "manual" }, priority: 0 });
  // Evaluations of distinct stories, as the engine enqueues them: a success on one story never
  // makes another story's failure obsolete, whatever the clock between the two updates.
  const failed = queue.enqueue({ kind: "evaluate-story", key: "key-failed", owner: userId, payload: { agentId, storyId: "story-failed", title: "Analyse échouée", trigger: "manual" }, priority: 0 }).job;
  db.prepare("UPDATE watch_job SET state = 'failed', last_error = ?, updated_at = ? WHERE id = ?").run("Erreur de test", Date.now(), failed.id);
  // Retried then succeeded: the engine keeps the old last_error on a done job.
  const recovered = queue.enqueue({ kind: "evaluate-story", key: "key-recovered", owner: userId, payload: { agentId, storyId: "story-recovered", title: "Analyse rétablie", trigger: "manual" }, priority: 0 }).job;
  db.prepare("UPDATE watch_job SET state = 'done', attempts = 2, last_error = ?, result = ?, updated_at = ? WHERE id = ?").run("Erreur passée", JSON.stringify({ outcome: "accepted" }), Date.now(), recovered.id);
  // Recorded steps: a first attempt failed at its second step, the second one succeeded.
  let clock = Date.now() - 60_000;
  const tick = () => clock;
  const firstRun = startRun(db, { id: `${recovered.id}:1`, jobId: recovered.id, agentId, owner: userId, kind: "evaluate-story", trigger: "manual", attempt: 1, maxAttempts: 5 }, clock);
  await withSteps(db, firstRun, 1, tick, async () => {
    await step("load", "Chargement de l’actualité", () => { clock += 1000; });
    await assert.rejects(step("relevance", "Analyse de pertinence", () => { throw new Error("échec de test"); }, { dependsOn: ["load"] }));
  });
  finishRun(db, firstRun, "retrying", clock, { error: "échec de test" });
  const secondRun = startRun(db, { id: `${recovered.id}:2`, jobId: recovered.id, agentId, owner: userId, kind: "evaluate-story", trigger: "manual", attempt: 2, maxAttempts: 5 }, clock);
  await withSteps(db, secondRun, 2, tick, async () => {
    await step("load", "Chargement de l’actualité", () => { clock += 1200; });
    await step("relevance", "Analyse de pertinence", () => {
      stepInference("qwen3:1.7b", "relevance", 900, "success");
      stepLog("Pertinence calculée.");
      stepOutcome({ result: { relevance: 0.8, relevant: true } });
      clock += 2500;
    }, { dependsOn: ["load"] });
  });
  finishRun(db, secondRun, "done", clock, { result: { outcome: "accepted" } });
  // Handled error: the collection finished, with an error outcome.
  const collected = queue.enqueue({ kind: "collect-source", key: "key-collect", owner: userId, payload: { agentId, sourceId: "source-test", title: "Collecte en erreur" }, priority: 0 }).job;
  db.prepare("UPDATE watch_job SET state = 'done', result = ?, updated_at = ? WHERE id = ?").run(JSON.stringify({ outcome: "error", new: 0, seen: 0 }), Date.now(), collected.id);
  const api = () => context.request.get(`${app.origin}/api/xiagents/supervision?view=tasks&agent=${agentId}`);
  const before = await (await api()).json();
  assert.equal(before.pending.length, 2);
  const originalFirst = before.pending[0].id;
  const page = await context.newPage();
  await page.goto(`${app.origin}/dashboard/supervision?view=tasks&agent=${agentId}`);
  await page.getByRole("heading", { name: "Tâches de mes ΞAgents" }).waitFor({ timeout: 5000 }).catch(async error => { throw new Error(`${error}\n${await page.locator("body").innerText()}\n${app.output()}`); });
  for (const width of [320, 375, 480, 600]) {
    await page.setViewportSize({ width, height: 900 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, `no horizontal overflow at ${width}px`);
    const task = page.locator("li").filter({ has: page.getByRole("button", { name: /Descendre Évaluer une actualité/ }) }).first();
    assert.equal(await task.evaluate(element => element.scrollWidth <= element.clientWidth), true, `task fits at ${width}px`);
  }
  await page.setViewportSize({ width: 1200, height: 900 });
  const section = page.locator('section[aria-labelledby="supervision-tasks"]');
  for (const width of [320, 375, 480, 600]) {
    await section.evaluate((element, value) => { element.style.width = `${value}px`; }, width);
    assert.equal(await section.evaluate(element => element.scrollWidth <= element.clientWidth), true, `task container fits at ${width}px`);
  }
  await section.evaluate(element => { element.style.width = ""; });
  const summary = page.getByRole("button", { name: /^Attention\s*2/ });
  assert.match(await summary.innerText(), /1 échouée · 1 terminée avec erreur/);
  await page.getByRole("button", { name: "Attention", exact: true }).click();
  const activities = page.getByRole("list", { name: "Activités" });
  const rowOf = (name: string) => activities.locator("li").filter({ has: page.getByRole("button", { name, exact: true }) });
  assert.equal(await page.getByRole("button", { name: "Analyse échouée" }).count(), 1);
  assert.equal(await rowOf("Analyse échouée").locator('[data-result="failed"]').innerText(), "Échouée");
  assert.equal(await rowOf("Collecte en erreur").locator('[data-result="warning"]').innerText(), "Terminée avec erreur");
  assert.equal(await page.getByRole("button", { name: "Analyse rétablie" }).count(), 0, "a resolved error needs no attention");
  assert.equal(await page.getByRole("button", { name: /Descendre Évaluer une actualité/ }).count(), 0);
  await page.getByRole("button", { name: "Toutes", exact: true }).click();
  const search = page.getByRole("textbox", { name: "Rechercher une tâche" });
  await search.fill("Analyse échouée");
  assert.equal(await page.getByRole("button", { name: "Analyse échouée" }).count(), 1);
  assert.equal(await page.getByRole("button", { name: /Descendre Évaluer une actualité/ }).count(), 0);
  await search.fill("aucune-activité-correspondante");
  assert.equal(await page.getByText("Aucune tâche pour cette sélection.").count(), 1);
  await search.fill("");
  await page.getByRole("button", { name: "Terminées", exact: true }).click();
  assert.equal(await page.getByRole("button", { name: "Analyse échouée" }).count(), 1);
  assert.equal(await rowOf("Analyse rétablie").locator("[data-result]").innerText(), "Réussie");
  assert.equal(await rowOf("Analyse rétablie").getByText(/erreur/i).count(), 0, "no error message on a successful task");
  await page.getByRole("button", { name: "Collecte en erreur", exact: true }).click();
  const warningDialog = page.getByRole("dialog");
  await warningDialog.getByText("Raison de l’état").waitFor();
  assert.equal(await warningDialog.getByText(/Collecte terminée en erreur/).count() > 0, true);
  await page.keyboard.press("Escape");
  await warningDialog.waitFor({ state: "hidden" });
  // Recorded steps of the latest detailed attempt, with real per-step details.
  await page.getByRole("button", { name: "Analyse rétablie", exact: true }).click();
  const stepsDialog = page.getByRole("dialog");
  const stepList = stepsDialog.getByRole("list", { name: "Étapes de l’exécution" });
  await stepList.waitFor();
  assert.equal(await stepList.locator("li").count(), 2);
  assert.match(await stepList.locator("li").nth(1).innerText(), /Analyse de pertinence[\s\S]*Réussie[\s\S]*3 s[\s\S]*qwen3:1\.7b[\s\S]*Dépend de : Chargement de l’actualité/);
  assert.equal(await stepsDialog.getByRole("button", { name: "Tentative 2" }).getAttribute("aria-pressed"), "true");
  for (const width of [320, 375, 480, 600]) {
    await page.setViewportSize({ width, height: 900 });
    assert.equal(await stepsDialog.evaluate(element => element.scrollWidth <= element.clientWidth), true, `steps dialog fits at ${width}px`);
  }
  await page.setViewportSize({ width: 1200, height: 900 });
  await stepsDialog.getByRole("button", { name: "Tentative 1" }).click();
  await stepList.locator('[data-result="failed"]').waitFor();
  await stepsDialog.getByRole("button", { name: "Tentative 2" }).click();
  await stepList.getByRole("button", { name: /Analyse de pertinence/ }).click();
  const details = stepsDialog.getByRole("tabpanel");
  await details.getByText("qwen3:1.7b").waitFor();
  assert.match(await details.innerText(), /Dépend de\s*Chargement de l’actualité/);
  assert.match(await details.innerText(), /Échec temporaire, nouvel essai prévu/);
  await stepsDialog.getByRole("tab", { name: "Journaux" }).click();
  await stepsDialog.getByRole("tabpanel").getByText("Pertinence calculée.").waitFor();
  await stepsDialog.getByRole("tab", { name: "Résultat" }).click();
  assert.match(await stepsDialog.getByRole("tabpanel").innerText(), /Pertinence :\s*80 %[\s\S]*Pertinente :\s*Oui/);
  await stepsDialog.getByRole("tab", { name: "Détails" }).click();
  await stepsDialog.getByRole("button", { name: "Retour au pipeline" }).click();
  await page.keyboard.press("Escape");
  await stepsDialog.waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "Toutes", exact: true }).click();
  const taskTitle = page.getByRole("button", { name: "Évaluer une actualité", exact: true }).first();
  if (process.env.XI_CAPTURE_SUPERVISION) {
    await mkdir("artifacts/supervision-tasks", { recursive: true });
    await page.screenshot({ path: "artifacts/supervision-tasks/list-light.png", fullPage: true });
  }
  await taskTitle.focus(); await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog");
  await dialog.waitFor();
  assert.equal(await dialog.getByText("Tâche persistante").count(), 1);
  await dialog.getByText("La tâche n’a pas encore démarré.").waitFor();
  for (const width of [320, 375, 480, 600]) {
    await page.setViewportSize({ width, height: 900 });
    assert.equal(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth), true, `dialog fits at ${width}px`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, `dialog causes no page overflow at ${width}px`);
  }
  await page.setViewportSize({ width: 1200, height: 900 });
  if (process.env.XI_CAPTURE_SUPERVISION) {
    await page.screenshot({ path: "artifacts/supervision-tasks/pipeline-light.png" });
    await page.evaluate(() => { document.documentElement.classList.remove("light"); document.documentElement.classList.add("dark"); document.documentElement.style.colorScheme = "dark"; });
    await page.waitForTimeout(500);
    await page.screenshot({ path: "artifacts/supervision-tasks/pipeline-dark.png" });
    await page.evaluate(() => { document.documentElement.classList.remove("dark"); document.documentElement.classList.add("light"); document.documentElement.style.colorScheme = "light"; });
    await page.waitForTimeout(500);
  }
  await dialog.getByRole("button", { name: /^Évaluer une actualité/ }).click();
  await dialog.getByRole("tab", { name: "Détails" }).waitFor();
  const detailsTab = dialog.getByRole("tab", { name: "Détails" });
  await detailsTab.focus(); await page.keyboard.press("ArrowRight");
  assert.equal(await dialog.getByRole("tab", { name: "Journaux" }).getAttribute("aria-selected"), "true");
  await page.keyboard.press("ArrowRight");
  assert.equal(await dialog.getByRole("tab", { name: "Résultat" }).getAttribute("aria-selected"), "true");
  await dialog.getByRole("tab", { name: "Détails" }).click();
  if (process.env.XI_CAPTURE_SUPERVISION) {
    await page.screenshot({ path: "artifacts/supervision-tasks/detail-light.png" });
    await page.evaluate(() => { document.documentElement.classList.remove("light"); document.documentElement.classList.add("dark"); document.documentElement.style.colorScheme = "dark"; });
    await page.waitForTimeout(500);
    const darkContrast = await dialog.evaluate(element => {
      const canvas = document.createElement("canvas"); canvas.width = canvas.height = 1;
      const context = canvas.getContext("2d")!;
      const light: number[] = [];
      for (const color of [getComputedStyle(element).backgroundColor, getComputedStyle(element.querySelector("h2")!).color]) {
        context.clearRect(0, 0, 1, 1); context.fillStyle = color; context.fillRect(0, 0, 1, 1);
        const channels = context.getImageData(0, 0, 1, 1).data;
        let value = 0;
        for (let i = 0; i < 3; i++) {
          const channel = channels[i] / 255;
          value += [0.2126, 0.7152, 0.0722][i] * (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
        }
        light.push(value);
      }
      const [background, foreground] = light;
      return (Math.max(background, foreground) + 0.05) / (Math.min(background, foreground) + 0.05);
    });
    assert.ok(darkContrast >= 4.5, `dark dialog heading contrast is ${darkContrast.toFixed(2)}`);
    await page.screenshot({ path: "artifacts/supervision-tasks/detail-dark.png" });
  }
  await dialog.getByRole("button", { name: "Retour au pipeline" }).click();
  await dialog.getByText("Tâche persistante").waitFor();
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  // Radix gives the focus back when the dialog content unmounts, a moment after it is reported hidden.
  await page.waitForFunction(element => element === document.activeElement, await taskTitle.elementHandle(), { timeout: 5_000 }).catch(() => undefined);
  assert.equal(await taskTitle.evaluate(element => element === document.activeElement), true, "focus returns to the task");
  if (process.env.XI_CAPTURE_SUPERVISION) {
    await page.screenshot({ path: "artifacts/supervision-tasks/list-dark.png", fullPage: true });
    await page.evaluate(() => { document.documentElement.classList.remove("dark"); document.documentElement.classList.add("light"); document.documentElement.style.colorScheme = "light"; });
    await page.waitForTimeout(500);
  }
  const menu = page.getByRole("button", { name: /Autres actions pour Évaluer une actualité/ }).first();
  await menu.focus(); await page.keyboard.press("Enter");
  await page.getByRole("menuitemradio", { name: "Haute" }).click();
  await page.waitForFunction(async ({ origin, id }) => {
    const response = await fetch(`${origin}/api/xiagents/supervision?view=tasks&agent=${id}`);
    const data = await response.json(); return data.pending?.some((item: { override: { priority: string } | null }) => item.override?.priority === "high");
  }, { origin: app.origin, id: agentId });
  await page.reload();
  const menuAfter = page.getByRole("button", { name: /Autres actions pour Évaluer une actualité/ }).first();
  await menuAfter.click();
  assert.equal(await page.getByRole("menuitem", { name: "Pause" }).count(), 1);
  assert.equal(await page.getByRole("menuitem", { name: "Restaurer" }).count(), 1);
  await page.getByRole("menuitem", { name: "Restaurer" }).click();
  await page.waitForFunction(async ({ origin, id }) => {
    const response = await fetch(`${origin}/api/xiagents/supervision?view=tasks&agent=${id}`);
    const data = await response.json(); return data.pending?.every((item: { override: { priority: string | null } | null }) => !item.override?.priority);
  }, { origin: app.origin, id: agentId });
  await page.reload();
  const lower = page.getByRole("button", { name: /Descendre Évaluer une actualité/ }).first();
  await lower.focus(); await page.keyboard.press("Enter");
  await page.waitForFunction(async ({ origin, id, original }) => {
    const response = await fetch(`${origin}/api/xiagents/supervision?view=tasks&agent=${id}`);
    const data = await response.json(); return data.pending?.[0]?.id !== original;
  }, { origin: app.origin, id: agentId, original: originalFirst }, { timeout: 10_000 });
  const afterResponse = await api();
  const after = await afterResponse.json();
  assert.equal(after.pending.length, 2);
  assert.notEqual(after.pending[0].id, originalFirst, "keyboard movement persists as the first forecast slot");
  assert.deepEqual(after.pending.map((item: { position: number }) => item.position), [1, 2]);
  await page.reload();
  await page.getByRole("button", { name: /Autres actions pour Évaluer une actualité/ }).first().click();
  await page.getByRole("menuitem", { name: "Pause" }).click();
  await page.waitForFunction(async ({ origin, id }) => {
    const response = await fetch(`${origin}/api/xiagents/supervision?view=tasks&agent=${id}`);
    const data = await response.json(); return data.held?.length === 1;
  }, { origin: app.origin, id: agentId });
  await page.reload();
  await page.getByRole("button", { name: "File d’attente", exact: true }).click();
  const held = page.getByRole("listitem").filter({ hasText: "En pause" });
  await held.getByRole("button", { name: /Autres actions/ }).click();
  await page.getByRole("menuitem", { name: "Reprendre" }).click();
  await page.waitForFunction(async ({ origin, id }) => {
    const response = await fetch(`${origin}/api/xiagents/supervision?view=tasks&agent=${id}`);
    const data = await response.json(); return data.held?.length === 0 && data.pending?.length === 2;
  }, { origin: app.origin, id: agentId });
  queue.enqueue({ kind: "discover-sources", key: "key-live", owner: userId, payload: { agentId, title: "Suivi en direct", trigger: "manual" }, priority: 0 });
  const liveJob = queue.claim(["discover-sources"], 60_000);
  assert.ok(liveJob);
  await page.reload();
  await page.getByRole("button", { name: "Toutes", exact: true }).click();
  await page.getByRole("button", { name: "Suivi en direct" }).click();
  const liveDialog = page.getByRole("dialog");
  await liveDialog.getByText(/En cours/).first().waitFor();
  await app.stop(); await app.start();
  assert.equal(queue.complete(liveJob, { outcome: "Terminé" }), true);
  await liveDialog.getByText(/Réussie/).first().waitFor({ timeout: 25_000 });
  await page.keyboard.press("Escape");
  const restored = await (await api()).json();
  assert.deepEqual(restored.pending.map((item: { id: string }) => item.id), after.pending.map((item: { id: string }) => item.id), "ordering survives server restart");

});
