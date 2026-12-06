import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { ledgerKey, nextJob, PRIORITY, type Candidate } from "./scheduling";
export { AGING_MS, BAND_WIDTH, MAX_AGING, PRIORITY, STAGE_BONUS } from "./scheduling";

/**
 * Durable job queue of the watch engine, in the application SQLite database (WAL).
 * Operational state, not derived from the vault: it is never dropped with the index tables.
 * A claim takes a lease with a fencing token: only the current holder can finish the job,
 * and an expired lease (crashed worker) makes the job claimable again.
 */
export type JobState = "pending" | "running" | "done" | "failed";
export const CANCELLED_REASON = "Annulé par l’utilisateur.";
export type Job = {
  id: string; kind: string; key: string; payload: unknown; state: JobState; priority?: number;
  runAfter: number; attempts: number; maxAttempts: number;
  leaseToken: string | null; leaseUntil: number | null;
  lastError: string | null; result: unknown; createdAt: number; updatedAt: number;
  owner?: string | null; fairKey?: string; turn?: { fairKey: string; previous: number | null; current: number };
  /** Cut by the end of a worker pass: claimed only at the start of a pass, before any other job (see `claim`). */
  fullPass?: boolean;
};
type Row = {
  id: string; kind: string; key: string; payload: string; state: JobState; priority: number; run_after: number; attempts: number; max_attempts: number;
  lease_token: string | null; lease_until: number | null; last_error: string | null; result: string | null; created_at: number; updated_at: number;
  fair_key: string | null; owner: string | null; full_pass: number | null;
};

export function migrateWatchJobs(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS watch_job (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      key TEXT NOT NULL UNIQUE,
      payload TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('pending', 'running', 'done', 'failed')),
      run_after INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL,
      lease_token TEXT,
      lease_until INTEGER,
      last_error TEXT,
      result TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS watch_job_due ON watch_job (state, run_after);
  `);
  // Additive: older rows (and older binaries, which ignore the column) keep priority 0.
  if (!db.prepare<[], { name: string }>("SELECT name FROM pragma_table_info('watch_job')").all().some(column => column.name === "priority")) {
    db.exec("ALTER TABLE watch_job ADD COLUMN priority INTEGER NOT NULL DEFAULT 0");
  }
  const columns = db.prepare<[], { name: string }>("SELECT name FROM pragma_table_info('watch_job')").all().map(column => column.name);
  if (!columns.includes("fair_key") || !columns.includes("owner")) db.transaction(() => {
    const addFair = !columns.includes("fair_key");
    if (addFair) db.exec("ALTER TABLE watch_job ADD COLUMN fair_key TEXT");
    if (!columns.includes("owner")) db.exec("ALTER TABLE watch_job ADD COLUMN owner TEXT");
    if (addFair) {
      const rows = db.prepare<[], { id: string; kind: string; payload: string }>("SELECT id, kind, payload FROM watch_job").all();
      const update = db.prepare("UPDATE watch_job SET fair_key = ?, owner = ? WHERE id = ?");
      for (const row of rows) {
        let payload: unknown = null;
        try { payload = JSON.parse(row.payload); } catch { /* An invalid legacy payload remains intact. */ }
        const owner = payload && typeof payload === "object" && "owner" in payload && typeof payload.owner === "string" ? payload.owner : null;
        update.run(fairKeyOf(row.kind, payload), owner, row.id);
      }
    }
  }).immediate();
  if (!db.prepare<[], { name: string }>("SELECT name FROM pragma_table_info('watch_job')").all().some(column => column.name === "full_pass")) {
    db.exec("ALTER TABLE watch_job ADD COLUMN full_pass INTEGER NOT NULL DEFAULT 0");
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS watch_job_claim ON watch_job (state, kind, run_after);
    CREATE INDEX IF NOT EXISTS watch_job_fair ON watch_job (fair_key, state);
    CREATE INDEX IF NOT EXISTS watch_job_owner ON watch_job (owner, state, updated_at);
    CREATE TABLE IF NOT EXISTS watch_fairness (fair_key TEXT PRIMARY KEY, last_served_at INTEGER NOT NULL, served INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS watch_job_override (job_id TEXT PRIMARY KEY, owner TEXT NOT NULL, manual_rank INTEGER, priority INTEGER, held_at INTEGER, updated_by TEXT NOT NULL, updated_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS watch_job_override_owner ON watch_job_override (owner, manual_rank);
    CREATE TABLE IF NOT EXISTS watch_job_override_log (id TEXT PRIMARY KEY, job_id TEXT NOT NULL, owner TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, detail TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS watch_job_override_log_owner ON watch_job_override_log (owner, at);
  `);
}

/** Stable fairness identity derived only from a job's own payload. */
export function fairKeyOf(kind: string, payload: unknown): string {
  const data = payload && typeof payload === "object" && !Array.isArray(payload) ? payload as Record<string, unknown> : {};
  if (kind === "system-task" && typeof data.kind === "string" && typeof data.owner === "string") return `system:${data.kind}:${data.owner}`;
  if (typeof data.agentId === "string") return `agent:${data.agentId}`;
  if (typeof data.owner === "string") return `owner:${data.owner}`;
  return "global";
}

/** At most `max` jobs of these kinds may hold a live lease at once, across every process. */
export type ConcurrencyLimit = { kinds: readonly string[]; max: number };

const toJob = (row: Row): Job => ({
  id: row.id, kind: row.kind, key: row.key, payload: JSON.parse(row.payload), state: row.state, priority: row.priority ?? 0,
  owner: row.owner ?? null, fairKey: row.fair_key ?? "legacy", fullPass: row.full_pass === 1,
  runAfter: row.run_after, attempts: row.attempts, maxAttempts: row.max_attempts,
  leaseToken: row.lease_token, leaseUntil: row.lease_until, lastError: row.last_error,
  result: row.result === null ? null : JSON.parse(row.result), createdAt: row.created_at, updatedAt: row.updated_at,
});

/** Retry delay after the n-th failed attempt: 1 min, 2, 4… capped at 6 h. */
export const retryDelay = (attempts: number) => Math.min(60_000 * 2 ** Math.max(0, attempts - 1), 6 * 3_600_000);

// Errors are stored for diagnostics: keep them short; handlers must not put content or secrets in messages.
const describe = (error: unknown) => (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).slice(0, 500);

export function createJobQueue(db: Database.Database, now: () => number = Date.now) {
  migrateWatchJobs(db);

  /**
   * Idempotent: the key identifies the job for its whole life, even once done or failed.
   * Re-planning a pending job with a higher priority raises it (an ordinary job found to be a major event).
   */
  function enqueue(input: { kind: string; key: string; payload: unknown; runAfter?: number; maxAttempts?: number; priority?: number; owner?: string }) {
    const at = now();
    const priority = input.priority ?? PRIORITY.ordinary;
    const data = input.payload && typeof input.payload === "object" && !Array.isArray(input.payload) ? input.payload as Record<string, unknown> : {};
    const owner = input.owner ?? (typeof data.owner === "string" ? data.owner : null);
    const inserted = db.prepare(`INSERT INTO watch_job (id, kind, key, payload, state, run_after, max_attempts, created_at, updated_at, priority, fair_key, owner)
      VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(key) DO NOTHING`)
      .run(randomUUID(), input.kind, input.key, JSON.stringify(input.payload ?? null), input.runAfter ?? at, input.maxAttempts ?? 5, at, at, priority, fairKeyOf(input.kind, input.payload), owner).changes === 1;
    if (!inserted && priority > PRIORITY.ordinary) db.prepare("UPDATE watch_job SET priority = ?, updated_at = ? WHERE key = ? AND state = 'pending' AND priority < ?").run(priority, at, input.key, priority);
    const job = get(input.key)!;
    if (job.kind !== input.kind) throw new Error("Job key already used by another kind.");
    return { job, created: inserted };
  }

  function get(key: string) {
    const row = db.prepare<[string], Row>("SELECT * FROM watch_job WHERE key = ?").get(key);
    return row ? toJob(row) : null;
  }

  /**
   * Claims the due job of the given kinds with the highest aged priority plus stage bonus (oldest first on ties).
   * Kinds whose concurrency limit is reached are skipped. BEGIN IMMEDIATE: one claimer at a time across processes.
   * Jobs that need a whole pass (`full_pass`: cut by the end of an earlier pass, or stopped at a checkpoint
   * because the rest of their work did not fit) are claimed only with `fullPass` (a claim made with a whole pass
   * ahead), so they are never cut again for lack of time. Each fair key has separate turns (scheduling.ts
   * `ledgerKey`): at the model (`llm:<key>`, inference kinds), for a whole pass (`pass:<key>`, inference kinds
   * claimed with a whole pass ahead) and for other work (`<key>`), so a key's tasks that do not infer never spend
   * its turn at the model. The key whose turn it is spends a whole pass on its own job needing one, if it has
   * one: that priority holds within its owner's turn, never across owners, and every key gets a whole pass in turn.
   */
  const claimTransaction = db.transaction((wanted: string[], leaseMs: number, limits: readonly ConcurrencyLimit[], fullPass: boolean) => {
    const at = now();
    const running = (kinds: readonly string[]) => (db.prepare<unknown[], { n: number }>(`SELECT count(*) AS n FROM watch_job WHERE state = 'running' AND lease_until > ? AND kind IN (${kinds.map(() => "?").join(", ")})`).get(at, ...kinds)!).n;
    const full = new Set(limits.filter(limit => limit.kinds.length && running(limit.kinds) >= limit.max).flatMap(limit => limit.kinds));
    const kinds = wanted.filter(kind => !full.has(kind));
    if (!kinds.length) return null;
    const placeholders = kinds.map(() => "?").join(", ");
    type Due = Pick<Row, "id" | "kind" | "state" | "attempts" | "max_attempts" | "fair_key" | "owner" | "priority" | "created_at" | "full_pass"> & { rowid: number; manual_rank: number | null; override_priority: number | null };
    const due = db.prepare<unknown[], Due>(`SELECT j.id, j.kind, j.state, j.attempts, j.max_attempts, j.fair_key, j.owner, j.priority, j.created_at, j.full_pass, j.rowid AS rowid, o.manual_rank, o.priority AS override_priority FROM watch_job j
      LEFT JOIN watch_job_override o ON o.job_id = j.id AND o.owner = j.owner
      WHERE j.kind IN (${placeholders}) AND o.held_at IS NULL AND (? = 1 OR j.full_pass = 0)
      AND ((j.state = 'pending' AND j.run_after <= ?) OR (j.state = 'running' AND j.lease_until <= ?))`);
    for (;;) {
      const rows = due.all(...kinds, fullPass ? 1 : 0, at, at);
      // Exhausted expired leases can no longer run. Finalize all of them before choosing
      // the next slot, independently of priority or round-robin ordering.
      const exhausted = rows.filter(row => row.state === "running" && row.attempts >= row.max_attempts);
      if (exhausted.length) {
        const finish = db.prepare("UPDATE watch_job SET state = 'failed', lease_token = NULL, lease_until = NULL, last_error = ?, updated_at = ? WHERE id = ?");
        for (const row of exhausted) finish.run("Lease expired after the last attempt.", at, row.id);
        continue;
      }
      const keyOf = (row: Due) => ledgerKey(row.fair_key ?? "legacy", row.kind, fullPass);
      const candidates = (list: Due[]): Candidate[] => list.map(row => ({ id: row.id, kind: row.kind, rowid: row.rowid, fairKey: keyOf(row), owner: row.owner,
        priority: row.priority, createdAt: row.created_at,
        override: row.manual_rank !== null || row.override_priority !== null ? { rank: row.manual_rank, priority: row.override_priority } : null }));
      const servedAt = new Map(db.prepare<[], { fair_key: string; last_served_at: number }>("SELECT fair_key, last_served_at FROM watch_fairness").all().map(row => [row.fair_key, row.last_served_at]));
      const served = new Map(rows.map(row => [keyOf(row), servedAt.get(keyOf(row)) ?? 0]));
      const turn = nextJob(candidates(rows), served, at);
      if (!turn) return null;
      // A whole pass goes first to the job of this fair key that needs one, if any.
      const fairKey = (row: Due) => row.fair_key ?? "legacy";
      const turnKey = fairKey(rows.find(row => keyOf(row) === turn.slot.fairKey)!);
      const whole = fullPass ? rows.filter(row => row.full_pass === 1 && fairKey(row) === turnKey) : [];
      const pick = whole.length ? nextJob(candidates(whole), served, at)! : turn;
      const row = rows.find(item => item.id === pick.job.id)!;
      const token = randomUUID();
      db.prepare("UPDATE watch_job SET state = 'running', attempts = attempts + 1, lease_token = ?, lease_until = ?, updated_at = ? WHERE id = ?")
        .run(token, at + leaseMs, at, row.id);
      // Monotonic even when several claims happen in the same millisecond.
      const key = pick.slot.fairKey;
      const previous = servedAt.get(key) ?? null;
      const latest = Math.max(0, ...servedAt.values());
      const current = Math.max(at, latest + 1);
      db.prepare(`INSERT INTO watch_fairness (fair_key, last_served_at, served) VALUES (?, ?, 1)
        ON CONFLICT(fair_key) DO UPDATE SET last_served_at = excluded.last_served_at, served = served + 1`).run(key, current);
      return { ...toJob(db.prepare<[string], Row>("SELECT * FROM watch_job WHERE id = ?").get(row.id)!), turn: { fairKey: key, previous, current } };
    }
  });
  function claim(kinds: string[], leaseMs: number, limits: readonly ConcurrencyLimit[] = [], { fullPass = true }: { fullPass?: boolean } = {}): Job | null {
    if (!kinds.length) return null;
    return claimTransaction.immediate(kinds, leaseMs, limits, fullPass);
  }

  /** Undo a refused admission only if no later claim has consumed this key's turn. */
  function restoreTurn(turn: Job["turn"]) {
    if (!turn) return false;
    if (turn.previous === null) return db.prepare("DELETE FROM watch_fairness WHERE fair_key = ? AND last_served_at = ? AND served = 1").run(turn.fairKey, turn.current).changes === 1;
    return db.prepare("UPDATE watch_fairness SET last_served_at = ?, served = max(0, served - 1) WHERE fair_key = ? AND last_served_at = ?").run(turn.previous, turn.fairKey, turn.current).changes === 1;
  }

  /** Every transition below requires the current lease: false means the lease was lost. */
  const held = "WHERE id = @id AND lease_token = @token AND state = 'running'";
  function heartbeat(job: Job, leaseMs: number) {
    return db.prepare(`UPDATE watch_job SET lease_until = @until, updated_at = @at ${held}`).run({ id: job.id, token: job.leaseToken, until: now() + leaseMs, at: now() }).changes === 1;
  }
  function complete(job: Job, result: unknown = null) {
    return db.prepare(`UPDATE watch_job SET state = 'done', result = @result, full_pass = 0, lease_token = NULL, lease_until = NULL, updated_at = @at ${held}`)
      .run({ id: job.id, token: job.leaseToken, result: JSON.stringify(result), at: now() }).changes === 1;
  }
  /** Not a failure (e.g. inference unavailable): back to pending without consuming an attempt. */
  /**
   * Back to pending until `until`. `ready`, checked in the same write transaction: when it already
   * holds (the awaited event happened while the job was still running), the job is due at once.
   * Whoever wakes the job updates it in a transaction too, so the event is never missed in between.
   */
  /** `priority`: the job's new priority, when its own work just told more about its value (never a band change: see scheduling.ts). */
  function wait(job: Job, until: number, reason: string, ready?: () => boolean, { fullPass = false, priority }: { fullPass?: boolean; priority?: number } = {}) {
    const write = () => db.prepare(`UPDATE watch_job SET state = 'pending', attempts = attempts - 1, run_after = @until, last_error = @reason, full_pass = max(full_pass, @fullPass), priority = coalesce(@priority, priority), lease_token = NULL, lease_until = NULL, updated_at = @at ${held}`)
      .run({ id: job.id, token: job.leaseToken, until: ready?.() ? now() : until, reason: reason.slice(0, 500), fullPass: fullPass ? 1 : 0, priority: priority ?? null, at: now() }).changes === 1;
    return ready ? db.transaction(write).immediate() : write();
  }
  /** A permanent error (invalid data, refused configuration) is final at once: never retried in a loop. */
  function fail(job: Job, error: unknown, { permanent = false, fullPass = false } = {}) {
    const at = now();
    const final = permanent || job.attempts >= job.maxAttempts;
    return db.prepare(`UPDATE watch_job SET state = @state, run_after = @runAfter, last_error = @error, full_pass = CASE WHEN @state = 'failed' THEN 0 ELSE max(full_pass, @fullPass) END, lease_token = NULL, lease_until = NULL, updated_at = @at ${held}`)
      .run({ id: job.id, token: job.leaseToken, state: final ? "failed" : "pending", runAfter: final ? job.runAfter : at + retryDelay(job.attempts), error: describe(error), fullPass: fullPass ? 1 : 0, at }).changes === 1;
  }

  /** A pending job withdrawn before it started (a cancelled pipeline): final, never claimed. Running jobs finish. */
  function cancel(key: string, reason: string) {
    return db.prepare("UPDATE watch_job SET state = 'failed', last_error = ?, updated_at = ? WHERE key = ? AND state = 'pending'").run(reason.slice(0, 500), now(), key).changes === 1;
  }

  function counts() {
    const rows = db.prepare<[], { state: JobState; n: number }>("SELECT state, count(*) AS n FROM watch_job GROUP BY state").all();
    return Object.fromEntries(rows.map(row => [row.state, row.n])) as Partial<Record<JobState, number>>;
  }
  /** Removes finished jobs older than the retention period; their keys may then be reused. */
  function purge(olderThanMs: number) {
    const at = now();
    return db.transaction(() => {
      const cutoff = at - olderThanMs;
      db.prepare("DELETE FROM watch_job_override WHERE job_id IN (SELECT id FROM watch_job WHERE state IN ('done', 'failed') AND updated_at < ?)").run(cutoff);
      const count = db.prepare("DELETE FROM watch_job WHERE state IN ('done', 'failed') AND updated_at < ?").run(cutoff).changes;
      const technicalCutoff = at - 30 * 86_400_000;
      db.prepare("DELETE FROM watch_job_override_log WHERE at < ?").run(technicalCutoff);
      db.prepare("DELETE FROM watch_fairness WHERE last_served_at < ?").run(technicalCutoff);
      return count;
    }).immediate();
  }

  return { enqueue, get, claim, restoreTurn, heartbeat, complete, wait, fail, cancel, counts, purge };
}
export type JobQueue = ReturnType<typeof createJobQueue>;
