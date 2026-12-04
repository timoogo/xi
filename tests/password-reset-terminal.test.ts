import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import Database from "better-sqlite3";
import { getMigrations } from "better-auth/db/migration";
import { createAuth } from "../src/lib/auth";

/**
 * `pnpm auth:reset-password` driven through a real pseudo-terminal (util-linux `script`), the way an
 * administrator uses it: raw-mode keys, escape sequences, pastes, interruptions. Temporary databases only.
 */
const SECRET = randomBytes(32).toString("hex");
let directory = "";
let auth: ReturnType<typeof createAuth>["auth"];
let database: ReturnType<typeof createAuth>["database"];
let databasePath = "";
test.before(async () => {
  directory = await mkdtemp(join(tmpdir(), "xi-reset-terminal-"));
  databasePath = join(directory, "auth.sqlite");
  Object.assign(process.env, { BETTER_AUTH_SECRET: SECRET, BETTER_AUTH_URL: "http://localhost:3000", AUTH_DATABASE_PATH: databasePath });
  ({ auth, database } = createAuth());
  await (await getMigrations(auth.options)).runMigrations();
});
test.after(async () => { database.close(); await rm(directory, { recursive: true, force: true }); });

const OLD = "old password value";
const NEW = "new password value";
let counter = 0;
async function account() {
  const email = `terminal-${++counter}@example.com`;
  const { user } = await auth.api.signUpEmail({ body: { name: `User ${counter}`, email, password: OLD } });
  return { email, id: user.id };
}
async function signsIn(email: string, password: string) {
  try { await auth.api.signInEmail({ body: { email, password } }); return true; } catch { return false; }
}
const sessions = (userId: string) => (database.prepare('SELECT COUNT(*) AS n FROM session WHERE "userId" = ?').get(userId) as { n: number }).n;

/** Every table's rows plus the schema and journal mode: what "nothing was changed" means. */
function snapshot(path: string) {
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    const schema = db.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY name").all() as { type: string; name: string }[];
    const rows = schema.filter(entry => entry.type === "table").map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]);
    return JSON.stringify({ schema, rows, journal: db.pragma("journal_mode", { simple: true }) });
  } finally { db.close(); }
}

/** Starts the command in a pseudo-terminal. `send` writes raw bytes as the keyboard would. */
function command(env: Record<string, string> = {}) {
  const child = spawn("script", ["-qec", `${JSON.stringify(process.execPath)} --import tsx scripts/reset-password.ts`, "/dev/null"], {
    env: { ...process.env, BETTER_AUTH_SECRET: SECRET, BETTER_AUTH_URL: "http://localhost:3000", AUTH_DATABASE_PATH: databasePath, TERM: "xterm", ...env },
  });
  let output = "";
  let seen = 0;
  child.stdout.on("data", data => { output += data; });
  child.stderr.on("data", data => { output += data; });
  const exited = new Promise<number | null>(resolve => child.on("exit", resolve));
  const killer = setTimeout(() => child.kill("SIGKILL"), 20_000);
  return {
    /** Waits for `text` to be printed after what was already waited for. */
    async prompt(text: string) {
      for (let i = 0; !output.includes(text, seen); i++) {
        if (i > 300) throw new Error(`No "${text}" in the output:\n${output}`);
        await delay(50);
      }
      seen = output.indexOf(text, seen) + text.length;
      await delay(80); // the command now reads in raw mode
    },
    send: (bytes: string) => { child.stdin.write(bytes); },
    async keys(bytes: string[]) { for (const chunk of bytes) { child.stdin.write(chunk); await delay(15); } },
    async exit() { const code = await exited; clearTimeout(killer); return { code, output }; },
  };
}
const LEFT = "\u001b[D", RIGHT = "\u001b[C", HOME = "\u001b[H", HOME_SS3 = "\u001bOH", END = "\u001b[F", DELETE = "\u001b[3~", CTRL_RIGHT = "\u001b[1;5C";
const BACKSPACE = "\u007f", CTRL_U = "\u0015", CTRL_C = "\u0003", CTRL_D = "\u0004";

test("typing, corrections and navigation keys: only the characters typed make the password", { timeout: 30_000 }, async () => {
  const target = await account();
  const cli = command();
  await cli.prompt("Account email address:");
  await cli.keys([...`${target.email}x`, BACKSPACE, "\r"]);
  await cli.prompt("New password:");
  // Arrows, Home/End (both encodings), Delete and Ctrl+arrow are sequences, never characters.
  await cli.keys([..."new pass", LEFT, HOME, HOME_SS3, "word", DELETE, END, CTRL_RIGHT, RIGHT, " valuz", BACKSPACE, "e", "\r"]);
  await cli.prompt("Confirm the password:");
  await cli.keys([..."garbage", CTRL_U, ...NEW, "\r"]);
  await cli.prompt("(yes/no)");
  await cli.keys([..."yes", "\r"]);
  const { code, output } = await cli.exit();
  assert.equal(code, 0, output);
  assert.match(output, new RegExp(`Password reset for ${target.email}; existing sessions revoked.`));
  assert.ok(!output.includes(NEW) && !output.includes("new pass") && !output.includes("garbage"), "a password was echoed");
  assert.ok(output.includes(target.email), "the email is echoed as typed");
  assert.equal(await signsIn(target.email, NEW), true);
  assert.equal(await signsIn(target.email, OLD), false);
});

test("paste and type-ahead: a bracketed paste with a line break and answers sent in one chunk", { timeout: 30_000 }, async () => {
  const target = await account();
  const cli = command();
  await cli.prompt("Account email address:");
  const paste = (text: string) => `\u001b[200~${text}\u001b[201~`;
  // Everything at once, as a fast paste or typing ahead delivers it; the pasted password ends with a
  // line break, which must not submit it.
  cli.send(`${target.email}\r${paste(`${NEW}\n`)}\r${paste(NEW)}\r\nyes\r`);
  const { code, output } = await cli.exit();
  assert.equal(code, 0, output);
  assert.ok(!output.includes(NEW), "a password was echoed");
  assert.equal(await signsIn(target.email, NEW), true);
});

test("interruptions and refusal change nothing in the database", { timeout: 60_000 }, async () => {
  const target = await account();
  await auth.api.signInEmail({ body: { email: target.email, password: OLD } });
  const before = snapshot(databasePath);
  for (const [at, keys, expected] of [
    ["New password:", [..."abc", CTRL_C], "Interrupted. Nothing was changed."],
    ["Confirm the password:", [CTRL_D], "Interrupted. Nothing was changed."],
    ["(yes/no)", [..."no", "\r"], "Cancelled. Nothing was changed."],
    ["(yes/no)", [..."oui", "\r"], "Cancelled. Nothing was changed."],
  ] as const) {
    const cli = command();
    await cli.prompt("Account email address:");
    await cli.keys([...target.email, "\r"]);
    if (at !== "New password:") {
      await cli.prompt("New password:"); await cli.keys([...NEW, "\r"]);
      if (at === "(yes/no)") { await cli.prompt("Confirm the password:"); await cli.keys([...NEW, "\r"]); }
    }
    await cli.prompt(at);
    await cli.keys([...keys]);
    const { code, output } = await cli.exit();
    assert.equal(code, 130, output);
    assert.match(output, new RegExp(expected.replace(".", "\\.")));
    assert.equal(snapshot(databasePath), before, `the database changed (${at} ${JSON.stringify(keys)})`);
  }
  assert.equal(sessions(target.id), 2);
  assert.equal(await signsIn(target.email, OLD), true);
});

test("a database that needs a migration is refused before any question, and left as it was", { timeout: 30_000 }, async () => {
  const path = join(directory, "behind.sqlite");
  const behind = new Database(path);
  behind.exec('CREATE TABLE "user" (id TEXT PRIMARY KEY, email TEXT)'); // an older, partial schema (rollback journal)
  behind.close();
  const before = snapshot(path);
  const cli = command({ AUTH_DATABASE_PATH: path });
  const { code, output } = await cli.exit();
  assert.equal(code, 1, output);
  assert.match(output, /The database schema is not up to date: run `pnpm db:migrate` first\. Nothing was changed\./);
  assert.doesNotMatch(output, /Account email address/);
  assert.equal(snapshot(path), before, "the schema, data or journal mode changed");
});

test("a database path that does not exist is refused and nothing is created", { timeout: 30_000 }, async () => {
  const path = join(directory, "missing", "auth.sqlite");
  const { code, output } = await command({ AUTH_DATABASE_PATH: path }).exit();
  assert.equal(code, 1, output);
  assert.match(output, /No database at .*auth\.sqlite\. Check AUTH_DATABASE_PATH\./);
  assert.equal(existsSync(join(directory, "missing")), false);
});

test("an invalid configuration is reported in one line, without a stack trace", { timeout: 30_000 }, async () => {
  for (const [env, message] of [
    [{ BETTER_AUTH_SECRET: "too short" }, "BETTER_AUTH_SECRET must contain at least 32 characters."],
    [{ BETTER_AUTH_URL: "not a url" }, "BETTER_AUTH_URL must be a valid URL."],
    [{ AUTH_DATABASE_PATH: directory }, "cannot be opened as a SQLite database."],
  ] as const) {
    const { code, output } = await command(env).exit();
    assert.equal(code, 1, output);
    assert.ok(output.includes(message), output);
    assert.doesNotMatch(output, /\n\s+at |Error:|node:internal/, "a stack trace was printed");
  }
});
