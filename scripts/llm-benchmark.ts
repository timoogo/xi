import Database from "better-sqlite3";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { createAccountStore } from "../src/lib/accounts/store";
import { createLLMRuntime } from "../src/lib/llm/server";
import { createPublicationStore } from "../src/lib/publications/store";
import { openVault } from "../src/lib/publications/vault";
import { createTopicStore } from "../src/lib/topics/store";
import { planDrafting } from "../src/lib/watch/drafting";
import type { WatchEvent } from "../src/lib/watch/events";
import { createJobQueue } from "../src/lib/watch/jobs";
import { agentLLMSettings } from "../src/lib/watch/llm-binding";
import { createPoliteFetch, createSafeFetch } from "../src/lib/watch/net";
import { publishSettingsFromEnv } from "../src/lib/watch/publisher";
import { createSourceStore } from "../src/lib/watch/sources";
import { drainJobs, engineHandlers } from "../src/lib/watch/worker";

/**
 * Compares local models on the real editorial pipeline (evaluation, then drafting of accepted
 * candidates), with the application's own prompts, budgets and validations. Each model runs on its
 * own copy of `--source` (database + vault), never on live data; nothing is published. The chosen
 * candidates are reset on each copy, then evaluated from scratch at the fixed time `--at` so that
 * freshness rules give every model the same chance.
 *
 * A recording proxy between the application and Ollama keeps, for each call: budget (num_predict),
 * context (num_ctx), prompt and answer tokens, stop reason, durations and whether the answer holds
 * a JSON object. Answers cut by their budget are then replayed once with a large budget, to measure
 * the length they actually need. Article texts and answers are written to `--out` only.
 *
 * tsx scripts/llm-benchmark.ts --source <dir> --out <dir> --agent <handle> --stories <id,...>
 *   --models <name,...> --at <ISO> [--ollama http://127.0.0.1:11434] [--draft-only]
 * --draft-only reuses the copies of an earlier run in `--out` (already evaluated) and only drafts.
 */
type Call = {
  index: number; model: string; stage: string | null; numPredict: number | null; numCtx: number | null;
  promptChars: number; promptTokens: number | null; outputTokens: number | null; doneReason: string | null;
  totalMs: number | null; loadMs: number | null; evalMs: number | null; json: boolean; status: number; request: unknown; content: string;
};

const { values: args } = parseArgs({ options: {
  source: { type: "string" }, out: { type: "string" }, agent: { type: "string" }, stories: { type: "string" },
  models: { type: "string" }, at: { type: "string" }, ollama: { type: "string", default: "http://127.0.0.1:11434" },
  "draft-only": { type: "boolean", default: false },
} });
for (const key of ["source", "out", "agent", "stories", "models", "at"] as const) if (!args[key]) throw new Error(`--${key} est requis.`);
const source = resolve(args.source!), out = resolve(args.out!), upstream = new URL(args.ollama!);
const stories = args.stories!.split(",").map(item => item.trim()).filter(Boolean);
const models = args.models!.split(",").map(item => item.trim()).filter(Boolean);
const at = Date.parse(args.at!);
if (!Number.isFinite(at)) throw new Error("--at invalide.");

/** The JSON object of an answer, as the application reads it (text around it tolerated). */
const holdsJson = (text: string) => {
  const start = text.indexOf("{"), end = text.lastIndexOf("}");
  if (start < 0 || end < start) return false;
  try { JSON.parse(text.slice(start, end + 1)); return true; } catch { return false; }
};
const ms = (ns: unknown) => typeof ns === "number" ? Math.round(ns / 1e6) : null;

async function forward(path: string, method: string, body: Buffer) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((done, fail) => {
    const request = http.request(new URL(path, upstream), { method, headers: { "Content-Type": "application/json", "Content-Length": String(body.length) } }, response => {
      const chunks: Buffer[] = [];
      response.on("data", chunk => chunks.push(chunk));
      response.on("end", () => done({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks) }));
      response.on("error", fail);
    });
    request.on("error", fail);
    request.end(body);
  });
}

/** Recording proxy; `stages` receives the application's stage names in call order (one inference at a time). */
async function recorder(calls: Call[]) {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", async () => {
      const body = Buffer.concat(chunks);
      try {
        const answer = await forward(req.url ?? "/", req.method ?? "GET", body);
        if (req.url === "/api/chat") {
          const sent = JSON.parse(body.toString("utf8") || "{}");
          let received: Record<string, unknown> = {};
          try { received = JSON.parse(answer.body.toString("utf8")); } catch { /* error body */ }
          const content = String((received.message as { content?: unknown } | undefined)?.content ?? "");
          calls.push({
            index: calls.length, model: sent.model, stage: null, numPredict: sent.options?.num_predict ?? null, numCtx: sent.options?.num_ctx ?? null,
            promptChars: (sent.messages ?? []).reduce((sum: number, message: { content?: string }) => sum + (message.content?.length ?? 0), 0),
            promptTokens: (received.prompt_eval_count as number | undefined) ?? null, outputTokens: (received.eval_count as number | undefined) ?? null,
            doneReason: (received.done_reason as string | undefined) ?? null, totalMs: ms(received.total_duration), loadMs: ms(received.load_duration), evalMs: ms(received.eval_duration),
            json: holdsJson(content), status: answer.status, request: sent, content,
          });
        }
        res.writeHead(answer.status, { "Content-Type": String(answer.headers["content-type"] ?? "application/json") });
        res.end(answer.body);
      } catch (error) {
        res.writeHead(502); res.end(JSON.stringify({ error: error instanceof Error ? error.message : "proxy" }));
      }
    });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, close: () => new Promise<void>(done => server.close(() => done())) };
}

async function copyData(dest: string) {
  await mkdir(dest, { recursive: true });
  const db = new Database(join(source, "xi-auth.sqlite"), { readonly: true, fileMustExist: true });
  try { await db.backup(join(dest, "xi-auth.sqlite")); } finally { db.close(); }
  await cp(join(source, "vault"), join(dest, "vault"), { recursive: true });
}

async function runModel(model: string) {
  const dir = join(out, model.replace(/[^a-z0-9.-]+/gi, "_"));
  if (!args["draft-only"]) await copyData(join(dir, "data"));
  const calls: Call[] = [];
  const stages: string[] = [];
  const proxy = await recorder(calls);
  const db = new Database(join(dir, "data", "xi-auth.sqlite"), { fileMustExist: true });
  db.pragma("journal_mode = WAL"); db.pragma("foreign_keys = ON"); db.pragma("busy_timeout = 5000");
  const started = Date.now();
  const now = () => new Date(at + (Date.now() - started));
  try {
    const vault = await openVault(join(dir, "data", "vault"));
    const topics = createTopicStore({ vault, db });
    const accounts = createAccountStore({ vault, db, topics });
    const publications = createPublicationStore({ vault, db });
    const sources = createSourceStore({ vault, topics });
    const agent = (await accounts.watchAgents()).find(item => item.handle.toLowerCase() === args.agent!.toLowerCase());
    if (!agent) throw new Error(`ΞAgent introuvable : ${args.agent}.`);
    // The owner's default instance goes through the proxy on this copy; the agent uses the model under test.
    const instanceId = (db.prepare("SELECT default_instance_id AS id FROM llm_settings WHERE owner = ?").get(agent.owner) as { id: string | null } | undefined)?.id;
    if (!instanceId) throw new Error("Aucune instance par défaut pour ce propriétaire.");
    db.prepare("UPDATE llm_instance SET base_url = ? WHERE id = ?").run(proxy.url, instanceId);
    const current = agentLLMSettings(agent);
    await accounts.setLLM(agent.owner, agent.id, { revision: current.revision, config: { instanceId, model, options: { timeoutMs: 600_000 } } });
    const bound = (await accounts.watchAgents()).find(item => item.id === agent.id)!;
    // Reset the chosen candidates and their jobs (keys are deduplicated): each model starts from scratch.
    const marks = stories.map(() => "?").join(",");
    const ownJobs = `json_extract(payload, '$.agentId') = ? AND json_extract(payload, '$.storyId') IN (${marks})`;
    if (!args["draft-only"]) {
      db.prepare(`DELETE FROM watch_candidate WHERE agent_id = ? AND story_id IN (${marks})`).run(agent.id, ...stories);
      db.prepare(`DELETE FROM editorial_queue WHERE agent_id = ? AND story_id IN (${marks})`).run(agent.id, ...stories);
      db.prepare(`DELETE FROM watch_job WHERE kind = 'evaluate-story' AND ${ownJobs}`).run(agent.id, ...stories);
    }
    db.prepare(`DELETE FROM watch_job WHERE kind = 'draft-candidate' AND ${ownJobs}`).run(agent.id, ...stories);
    const versions = db.prepare(`SELECT id, item_count FROM watch_story WHERE id IN (${marks})`).all(...stories) as { id: string; item_count: number }[];
    const clock = () => now().getTime();
    const queue = createJobQueue(db, clock);
    if (!args["draft-only"]) for (const story of versions) queue.enqueue({ kind: "evaluate-story", key: `bench:evaluate:${story.id}`, owner: agent.owner, payload: { agentId: agent.id, storyId: story.id, version: story.item_count }, runAfter: clock(), maxAttempts: 1 });

    const runtime = createLLMRuntime({ db, env: {} });
    const handlers = engineHandlers({ db, accounts, topics, publications, sources, fetch: createPoliteFetch({ db, fetch: createSafeFetch() }), llm: item => runtime.bind(item.owner, agentLLMSettings(item)), settings: publishSettingsFromEnv({}), now });
    const observer = (event: WatchEvent) => { if (event.event === "llm.start" && typeof event.stage === "string") stages.push(event.stage); };
    const evaluation = args["draft-only"] ? null : await drainJobs({ queue, handlers: { "evaluate-story": handlers["evaluate-story"] }, maxJobs: versions.length, clock, observer, leaseMs: 30 * 60_000 });
    planDrafting(db, queue, [bound], () => true, clock());
    const drafting = await drainJobs({ queue, handlers: { "draft-candidate": handlers["draft-candidate"] }, maxJobs: versions.length, clock, observer, leaseMs: 30 * 60_000 });
    calls.forEach((call, index) => { call.stage = stages[index] ?? null; });

    const candidates = (db.prepare(`SELECT story_id, status, lane, importance, reason, data FROM watch_candidate WHERE agent_id = ? AND story_id IN (${marks})`).all(agent.id, ...stories) as { story_id: string; status: string; lane: string | null; importance: number | null; reason: string | null; data: string }[])
      .map(row => {
        const data = JSON.parse(row.data) as { title?: string; extraction?: { claims?: unknown[] }; verification?: { level?: string; reason?: string }; drafting?: { attempts?: { problems?: string[] }[]; final?: { messages?: unknown[] } } };
        return {
          story: row.story_id, title: data.title ?? null, status: row.status, lane: row.lane, importance: row.importance, reason: row.reason,
          claims: data.extraction?.claims?.length ?? null, verification: data.verification ?? null,
          draftAttempts: data.drafting?.attempts?.length ?? 0, draftProblems: data.drafting?.attempts?.flatMap(item => item.problems ?? []) ?? [], drafted: !!data.drafting?.final,
        };
      });
    const runs = db.prepare(`SELECT r.kind, r.status, r.error FROM xiagent_run r JOIN watch_job j ON j.id = r.job_id WHERE j.kind IN ('evaluate-story', 'draft-candidate') AND ${ownJobs}`).all(agent.id, ...stories) as { kind: string; status: string; error: string | null }[];
    const previous = args["draft-only"] ? JSON.parse(await readFile(join(dir, "result.json"), "utf8")) as { calls: Call[]; evaluation: unknown } : null;
    if (previous) calls.unshift(...previous.calls.filter(call => !["draft", "consistency"].includes(call.stage ?? "")));
    calls.forEach((call, index) => { call.index = index; });
    const result = { model, at: new Date(at).toISOString(), wallMs: Date.now() - started, evaluation: evaluation ?? previous?.evaluation, drafting, candidates, runs, calls };
    await writeFile(join(dir, "result.json"), JSON.stringify(result, null, 2));
    return result;
  } finally {
    db.close();
    await proxy.close();
  }
}

/** Answers cut by their budget, replayed with a large budget to measure what they need. */
async function replayTruncated(results: Awaited<ReturnType<typeof runModel>>[]) {
  const replays = [];
  for (const result of results) for (const call of result.calls.filter(item => item.doneReason === "length")) {
    const request = call.request as { options?: Record<string, unknown> };
    const body = Buffer.from(JSON.stringify({ ...request, options: { ...request.options, num_predict: 8_192 } }));
    const answer = await forward("/api/chat", "POST", body);
    const received = JSON.parse(answer.body.toString("utf8")) as Record<string, unknown>;
    const content = String((received.message as { content?: unknown } | undefined)?.content ?? "");
    replays.push({ model: result.model, stage: call.stage, budget: call.numPredict, needed: received.eval_count ?? null, doneReason: received.done_reason ?? null, json: holdsJson(content), totalMs: ms(received.total_duration) });
  }
  return replays;
}

function summarize(results: Awaited<ReturnType<typeof runModel>>[], replays: Awaited<ReturnType<typeof replayTruncated>>) {
  const stat = (values: number[]) => values.length ? { n: values.length, median: [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) / 2)], max: Math.max(...values) } : null;
  return results.map(result => {
    const byStage: Record<string, unknown> = {};
    for (const stage of [...new Set(result.calls.map(call => call.stage ?? "?"))]) {
      const calls = result.calls.filter(call => (call.stage ?? "?") === stage);
      byStage[stage] = {
        calls: calls.length, budget: [...new Set(calls.map(call => call.numPredict))], seconds: stat(calls.map(call => (call.totalMs ?? 0) / 1000)),
        outputTokens: stat(calls.map(call => call.outputTokens ?? 0)), promptTokens: stat(calls.map(call => call.promptTokens ?? 0)),
        truncated: calls.filter(call => call.doneReason === "length").length, json: calls.filter(call => call.json).length,
        tokensPerSecond: stat(calls.filter(call => call.evalMs).map(call => Math.round(10 * (call.outputTokens ?? 0) / ((call.evalMs ?? 1) / 1000)) / 10)),
      };
    }
    const accepted = result.candidates.filter(item => ["accepted", "drafted"].includes(item.status) || item.drafted);
    return {
      model: result.model, wallMinutes: Math.round(result.wallMs / 6_000) / 10, calls: result.calls.length,
      jsonRate: result.calls.length ? Math.round(100 * result.calls.filter(call => call.json).length / result.calls.length) : null,
      truncated: result.calls.filter(call => call.doneReason === "length").length,
      outcomes: Object.fromEntries([...new Set(result.candidates.map(item => item.status))].map(status => [status, result.candidates.filter(item => item.status === status).length])),
      verified: result.candidates.map(item => item.verification?.reason ?? null),
      validDrafts: `${result.candidates.filter(item => item.drafted).length}/${accepted.length}`,
      draftProblems: result.candidates.flatMap(item => item.draftProblems),
      failedRuns: result.runs.filter(run => run.status !== "done").map(run => `${run.kind}: ${run.status} ${run.error ?? ""}`.trim()),
      byStage,
      replays: replays.filter(item => item.model === result.model),
    };
  });
}

async function main() {
  const results = [];
  for (const model of models) {
    console.log(JSON.stringify({ event: "model.start", model, at: new Date().toISOString() }));
    results.push(await runModel(model));
    console.log(JSON.stringify({ event: "model.end", model, at: new Date().toISOString() }));
  }
  const replays = await replayTruncated(results);
  const summary = summarize(results, replays);
  await writeFile(join(out, "summary.json"), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
}
main().catch(error => { console.error(error); process.exitCode = 1; });
