import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { attemptBadge, formatResultEntry, HISTORY_MESSAGES, StepCard, stepDuration } from "../src/components/xiagents/supervision/task-execution-dialog";
import { TaskStatusBadge, taskResultState } from "../src/components/xiagents/supervision/task-status-badge";
import { ActivityList } from "../src/components/xiagents/supervision/supervision-views";
import type { ExecutionStep } from "../src/lib/xiagents/task-execution";

const step = (overrides: Partial<ExecutionStep> = {}): ExecutionStep => ({
  key: "relevance", label: "Analyse de pertinence", state: "done", resultState: "success", stateLabel: "Réussie", dependsOn: [], attempt: 1,
  startedAt: 1_000, finishedAt: 4_000, durationMs: 3_000, model: null, result: null, reason: null, logs: [], ...overrides,
});

test("step card: index, badge with the step label, duration, model and readable dependencies", () => {
  const labels = new Map([["collect", "Collecte de la source"], ["relevance", "Analyse de pertinence"]]);
  const html = renderToStaticMarkup(<StepCard step={step({ dependsOn: ["collect", "unknown-key"], model: "ollama/qwen3", resultState: "success", stateLabel: "Sans suite", state: "refused" })} index={1} labels={labels} now={10_000} onSelect={() => {}} />);
  assert.match(html, /02/);
  assert.match(html, /data-result="success"/);
  assert.match(html, /Sans suite/);
  assert.match(html, /3 s/);
  assert.match(html, /ollama\/qwen3/);
  assert.match(html, /Dépend de : Collecte de la source, unknown-key/);
  assert.match(html, /<svg[^>]*aria-hidden/, "the icon is decorative, the label carries the state");
});

test("running step: live duration from its start; unknown result state falls back safely", () => {
  assert.equal(stepDuration(step({ state: "running", durationMs: null, startedAt: 1_000, finishedAt: null }), 66_000), 65_000);
  assert.equal(stepDuration(step({ state: "waiting", durationMs: null, startedAt: null }), 66_000), null);
  const html = renderToStaticMarkup(<StepCard step={step({ state: "running", resultState: "running", stateLabel: "En cours", durationMs: null, finishedAt: null })} index={0} labels={new Map()} now={62_000} onSelect={() => {}} />);
  assert.match(html, /1 min 1 s/);
  assert.match(html, /animate-spin/);
  assert.equal(taskResultState("mystery"), "pending");
  assert.match(renderToStaticMarkup(<TaskStatusBadge state={"mystery" as never} label="Inconnu" />), /Inconnu/);
});

test("step results: French labels by key, booleans, held codes, draft link, raw unknown keys", () => {
  assert.deepEqual(formatResultEntry("new", 3), { key: "new", label: "Nouveaux éléments", text: "3" });
  assert.equal(formatResultEntry("httpStatus", 304).label, "Statut HTTP");
  assert.equal(formatResultEntry("notModified", true).text, "Oui");
  assert.equal(formatResultEntry("relevant", false).text, "Non");
  assert.equal(formatResultEntry("relevance", 0.72).text, "72 %");
  assert.equal(formatResultEntry("score", 0.725).text, "0,73");
  assert.equal(formatResultEntry("supported", 2).label, "Preuves étayées");
  assert.equal(formatResultEntry("lane", "immediate").text, "Alerte immédiate");
  assert.equal(formatResultEntry("outcome", "accepted").text, "Acceptée");
  assert.equal(formatResultEntry("outcome", "brand-new").text, "brand-new");
  assert.match(formatResultEntry("reason", "thread-too-short").text, /^Sans suite/);
  assert.deepEqual(formatResultEntry("draftId", "d-1"), { key: "draftId", label: "Brouillon", text: "Ouvrir le brouillon", href: "/dashboard/publications/d-1" });
  assert.equal(formatResultEntry("durationMs", 61_000).text, "1 min 1 s");
  assert.deepEqual(formatResultEntry("someNewKey", null), { key: "someNewKey", label: "someNewKey", text: "—" });
});

test("attempt badges follow outcomes.ts; history messages are explicit", () => {
  assert.deepEqual(attemptBadge({ status: "retrying", statusLabel: "Échec temporaire, nouvel essai prévu" }), { state: "warning", label: "Échec temporaire, nouvel essai prévu" });
  assert.deepEqual(attemptBadge({ status: "done" }), { state: "success", label: "Réussie" });
  assert.equal(attemptBadge({ status: "interrupted" }).state, "pending");
  assert.equal(attemptBadge({ status: "failed" }).state, "failed");
  assert.equal(attemptBadge({ status: "weird" }).label, "weird");
  assert.match(HISTORY_MESSAGES.unavailable, /30 jours/);
  assert.match(HISTORY_MESSAGES["no-steps"], /antérieure au suivi détaillé/);
});

test("executions list uses the task badge vocabulary", () => {
  const item = { type: "run", id: "r1", at: Date.UTC(2026, 10, 29, 10), kind: "evaluate-story", agentId: null, state: "retrying", attempt: 1, maxAttempts: 3, storyId: null, storyTitle: null, reason: null };
  const html = renderToStaticMarkup(<ActivityList items={[item as never]} timeZone="Europe/Paris" names={{ agents: new Map(), topics: new Map() }} params={{}} />);
  assert.match(html, /data-state="retrying"/);
  assert.match(html, /data-result="warning"/);
  assert.match(html, /Nouvel essai prévu/);
});
