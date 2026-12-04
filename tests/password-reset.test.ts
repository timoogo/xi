import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { getMigrations } from "better-auth/db/migration";
import { createAuth } from "../src/lib/auth";
import { interactiveReset, PasswordResetError, resetPassword, type ResetPrompts } from "../src/lib/password-reset";

// Temporary SQLite base only: the development database is never opened, no real reset is performed.
let directory = "";
let auth: ReturnType<typeof createAuth>["auth"];
let database: ReturnType<typeof createAuth>["database"];
test.before(async () => {
  directory = await mkdtemp(join(tmpdir(), "xi-password-reset-"));
  Object.assign(process.env, {
    BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
    BETTER_AUTH_URL: "http://localhost:3000",
    AUTH_DATABASE_PATH: join(directory, "auth.sqlite"),
  });
  ({ auth, database } = createAuth());
  await (await getMigrations(auth.options)).runMigrations();
});
test.after(async () => { database.close(); await rm(directory, { recursive: true, force: true }); });

const OLD = "old password value";
const NEW = "brand new password value";
let counter = 0;
async function account() {
  const email = `reset-${++counter}@example.com`;
  const { user } = await auth.api.signUpEmail({ body: { name: `User ${counter}`, email, password: OLD } });
  await auth.api.signInEmail({ body: { email, password: OLD } }); // a second session
  return { email, id: user.id };
}
const sessions = (userId: string) => (database.prepare('SELECT COUNT(*) AS n FROM session WHERE "userId" = ?').get(userId) as { n: number }).n;
const passwordHash = (userId: string) => (database.prepare("SELECT password FROM account WHERE \"userId\" = ? AND \"providerId\" = 'credential'").get(userId) as { password: string }).password;
async function signsIn(email: string, password: string) {
  try { await auth.api.signInEmail({ body: { email, password } }); return true; } catch { return false; }
}
function prompts(answers: string[]) {
  const secrets: string[] = []; const messages: string[] = []; const queue = [...answers];
  const io: ResetPrompts = {
    ask: async () => queue.shift() ?? "",
    askSecret: async () => { const value = queue.shift() ?? ""; secrets.push(value); return value; },
    info: (message) => messages.push(message),
  };
  return { io, secrets, messages };
}
const code = (expected: string) => (error: unknown) => error instanceof PasswordResetError && error.code === expected;

test("success: new password works, old one fails, sessions revoked, other accounts untouched", async () => {
  const target = await account(); const other = await account();
  const otherHash = passwordHash(other.id);
  assert.equal(sessions(target.id), 2);
  const { io, messages } = prompts([target.email.toUpperCase(), NEW, NEW, "yes"]);
  const result = await interactiveReset(auth, io);
  assert.equal(result.userId, target.id);
  assert.equal(sessions(target.id), 0);
  assert.equal(await signsIn(target.email, NEW), true);
  assert.equal(await signsIn(target.email, OLD), false);
  assert.notEqual(passwordHash(target.id), NEW); // stored hashed by Better Auth
  assert.equal(sessions(other.id), 2);
  assert.equal(passwordHash(other.id), otherHash);
  assert.ok(messages.every((message) => !message.includes(NEW) && !message.includes(OLD)));
});

test("unknown account is refused before any password is asked", async () => {
  const { io, secrets } = prompts(["nobody@example.com", NEW, NEW, "yes"]);
  await assert.rejects(interactiveReset(auth, io), code("account_not_found"));
  assert.equal(secrets.length, 0);
  await assert.rejects(resetPassword(auth, "nobody@example.com", NEW), code("account_not_found"));
});

test("wrong confirmation, refusal and too short password change nothing", async () => {
  const target = await account(); const hash = passwordHash(target.id);
  await assert.rejects(interactiveReset(auth, prompts([target.email, NEW, `${NEW}!`, "yes"]).io), code("confirmation_mismatch"));
  await assert.rejects(interactiveReset(auth, prompts([target.email, NEW, NEW, "no"]).io), code("aborted"));
  await assert.rejects(interactiveReset(auth, prompts([target.email, NEW, NEW, "oui"]).io), code("aborted")); // only "yes" confirms
  await assert.rejects(interactiveReset(auth, prompts([target.email, "short", "short", "yes"]).io), code("invalid_password"));
  assert.equal(passwordHash(target.id), hash);
  assert.equal(sessions(target.id), 2);
  assert.equal(await signsIn(target.email, OLD), true);
});

test("account without password credentials is refused and gets none", async () => {
  // A user whose only sign-in method is not a password (e.g. an external provider).
  const user = await account();
  database.prepare("DELETE FROM account WHERE \"userId\" = ? AND \"providerId\" = 'credential'").run(user.id);
  await assert.rejects(interactiveReset(auth, prompts([user.email, NEW, NEW, "yes"]).io), code("no_password_credentials"));
  await assert.rejects(resetPassword(auth, user.email, NEW), code("no_password_credentials"));
  assert.equal((database.prepare('SELECT COUNT(*) AS n FROM account WHERE "userId" = ?').get(user.id) as { n: number }).n, 0);
});

test("a failing write rolls back: sessions and old password are kept", async () => {
  const target = await account(); const hash = passwordHash(target.id);
  database.exec("CREATE TRIGGER fail_password BEFORE UPDATE ON account BEGIN SELECT RAISE(ABORT, 'simulated failure'); END");
  try {
    await assert.rejects(resetPassword(auth, target.email, NEW));
  } finally { database.exec("DROP TRIGGER fail_password"); }
  assert.equal(sessions(target.id), 2);
  assert.equal(passwordHash(target.id), hash);
});

test("the command refuses a non-interactive input and touches no database", async () => {
  const path = join(directory, "never-created.sqlite");
  const run = promisify(execFile)(process.execPath, ["--import", "tsx", "scripts/reset-password.ts"], { env: { ...process.env, AUTH_DATABASE_PATH: path } });
  run.child.stdin?.end(`x@example.com\n${NEW}\n${NEW}\nyes\n`);
  await assert.rejects(run, (error: { code: number; stdout: string; stderr: string }) => {
    assert.equal(error.code, 2);
    assert.ok(!`${error.stdout}${error.stderr}`.includes(NEW));
    return true;
  });
  assert.equal(existsSync(path), false);
});

// The Better Auth HTTP reset routes are checked against a running server in password-recovery-browser.test.ts.
