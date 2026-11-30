import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { finishRun, migrateOrchestrator, purgeRuns, startRun } from "../src/lib/watch/orchestrator";
import { runSteps, step, stepInference, stepLog, stepOutcome, withSteps } from "../src/lib/watch/steps";

const NOW = Date.parse("2026-11-28T12:00:00Z");

test("steps are recorded as they really happen, then closed with their attempt", async () => {
  const db = new Database(":memory:");
  migrateOrchestrator(db);
  let clock = NOW;
  const now = () => clock;
  const run = startRun(db, { id: "job:1", jobId: "job", agentId: null, owner: "alice", kind: "evaluate-story", trigger: "manual", attempt: 1, maxAttempts: 3 }, clock);
  // Outside an attempt: a transparent no-op.
  assert.equal(await step("free", "Libre", () => 1), 1);
  await withSteps(db, run, 1, now, async () => {
    await step("load", "Chargement", () => { clock += 5; return 3; }, { outcome: count => ({ result: { items: count } }) });
    await step("score", "Pertinence", async () => {
      stepInference("qwen3:1.7b", "relevance", 1234, "success");
      stepLog("Pertinence calculée.");
      stepOutcome({ result: { references: 4 } });
      stepOutcome({ state: "refused", reason: "Actualité hors sujet.", result: { relevance: 2, prompt: "x".repeat(500) } });
      clock += 10;
    }, { dependsOn: ["load"] });
    // Mid-step view (progress): the running step is visible before it ends.
    let seen: string | undefined;
    await assert.rejects(step("draft", "Rédaction", async () => {
      seen = runSteps(db, [run]).get(run)!.at(-1)!.state;
      throw Object.assign(new Error("secret prompt text"), { name: "InferenceOutputError" });
    }, { dependsOn: ["score"] }));
    assert.equal(seen, "running");
    await assert.rejects(step("wait-model", "Modèle", () => { throw Object.assign(new Error("down"), { name: "InferenceUnavailableError" }); }));
    await assert.rejects(step("bad-model", "Modèle refusé", () => { throw Object.assign(new Error("blocked-address"), { name: "InferenceConfigError" }); }));
    void step("hang", "Étape interrompue", () => new Promise(() => {}));
  });
  finishRun(db, run, "failed", clock + 1, { error: "x" });
  const steps = runSteps(db, [run]).get(run)!;
  assert.deepEqual(steps.map(item => [item.key, item.state]), [["load", "done"], ["score", "refused"], ["draft", "failed"], ["wait-model", "waiting"], ["bad-model", "waiting"], ["hang", "failed"]]);
  assert.equal(steps[0].durationMs, 5);
  assert.deepEqual(steps[0].result, { items: 3 });
  assert.equal(steps[1].model, "qwen3:1.7b");
  assert.deepEqual(steps[1].dependsOn, ["load"]);
  assert.equal(steps[1].reason, "Actualité hors sujet.");
  assert.equal(String(steps[1].result!.prompt).length, 120, "strings are truncated");
  assert.equal(steps[1].result!.references, 4, "later facts are merged with earlier ones");
  assert.equal(steps[1].logs.length, 2);
  assert.equal(steps[2].reason, "Réponse du modèle refusée (format ou schéma invalide).");
  assert.doesNotMatch(JSON.stringify(steps), /secret prompt/);

  // A finished attempt gets no new steps; a reused attempt id starts from scratch.
  await withSteps(db, run, 1, now, () => step("late", "Tardive", () => 1));
  assert.equal(runSteps(db, [run]).get(run)!.some(item => item.key === "late"), false);
  startRun(db, { id: run, jobId: "job", agentId: null, owner: "alice", kind: "evaluate-story", trigger: "manual", attempt: 1, maxAttempts: 3 }, clock);
  assert.equal(runSteps(db, [run]).get(run), undefined);

  // Retention: steps go with their attempt.
  await withSteps(db, run, 1, now, () => step("load", "Chargement", () => 1));
  finishRun(db, run, "done", clock);
  purgeRuns(db, [], clock + 31 * 86_400_000);
  assert.equal((db.prepare("SELECT count(*) AS n FROM xiagent_run_step").get() as { n: number }).n, 0);
  db.close();
});
