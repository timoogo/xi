import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium, type Browser } from "playwright-core";
import { openExistingAuth } from "../src/lib/auth";
import { resetPassword } from "../src/lib/password-reset";
import { createTestServer } from "./helpers/next-server";
import { hydrated } from "./helpers/hydration";

test("login: « Forgot password? » opens accessible local instructions, without any request", { timeout: 120_000 }, async t => {
  const app = await createTestServer();
  const resources: { browser?: Browser } = {};
  t.after(async () => { await resources.browser?.close(); await app.dispose(); });
  await app.migrate(); await app.start();
  const browser = resources.browser = await chromium.launch({ executablePath: process.env.XI_E2E_CHROME ?? "/usr/bin/google-chrome-stable", headless: true });
  const context = await browser.newContext();
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: app.origin });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(`${app.origin}/auth/login`);

  const trigger = page.getByRole("button", { name: "Forgot password?" });
  await hydrated(trigger);
  // Placed right after the password field, before the submit button, in keyboard order.
  const order = await page.evaluate(() => [...document.querySelectorAll("form input, form button")].map(element => element.getAttribute("type") === "password" ? "password" : element.textContent?.trim() || element.getAttribute("type")));
  assert.deepEqual(order.slice(order.indexOf("password"), order.indexOf("password") + 3), ["password", "Forgot password?", "Log in"]);
  assert.equal(await trigger.getAttribute("aria-haspopup"), "dialog");

  const requests: string[] = [];
  page.on("request", request => requests.push(`${request.method()} ${request.url()}`));
  const dialog = page.getByRole("dialog", { name: "Forgot password" });

  // Keyboard: open, focus trapped inside, Escape closes and returns focus to the trigger.
  await trigger.focus();
  await page.keyboard.press("Enter");
  await dialog.waitFor();
  assert.match(await dialog.getAttribute("aria-describedby") ?? "", /\S/);
  assert.match(await page.getByText(/no recovery by email/).textContent() ?? "", /administrator/);
  assert.equal(await dialog.locator("code").textContent(), "pnpm auth:reset-password");
  assert.equal(await dialog.locator("form, input").count(), 0);
  assert.equal(await page.evaluate(() => !!document.activeElement?.closest("[role=dialog]")), true);
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
  assert.equal(await trigger.evaluate(element => element === document.activeElement), true);

  // Copy button, then the close button.
  await trigger.click();
  await dialog.getByRole("button", { name: "Copy command" }).click();
  await dialog.getByRole("button", { name: "Command copied" }).waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "pnpm auth:reset-password");
  await dialog.getByRole("button", { name: "Close" }).click();
  await dialog.waitFor({ state: "detached" });

  // Reopening resets the copy state.
  await trigger.click();
  await dialog.getByRole("button", { name: "Copy command" }).waitFor();
  await page.keyboard.press("Escape");

  // Clipboard refused (permission denied): no false success, the command is selected for a manual copy.
  await page.evaluate(`navigator.clipboard.writeText = () => Promise.reject(new DOMException("Denied", "NotAllowedError"))`);
  await trigger.click();
  await dialog.getByRole("button", { name: "Copy command" }).click();
  await page.getByText("Could not copy: the command is selected, copy it manually.").waitFor();
  assert.equal(await dialog.getByRole("button", { name: "Command copied" }).count(), 0);
  assert.equal(await page.evaluate(`String(getSelection())`), "pnpm auth:reset-password");
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });

  // No Clipboard API at all (insecure context, e.g. a LAN address): same fallback, no uncaught error.
  await page.evaluate(`Object.defineProperty(Navigator.prototype, "clipboard", { get: () => undefined, configurable: true })`);
  await page.evaluate(`getSelection().removeAllRanges()`);
  await trigger.click();
  await dialog.getByRole("button", { name: "Copy command" }).click();
  await page.waitForFunction(`String(getSelection()) === "pnpm auth:reset-password"`);
  assert.equal(await dialog.getByRole("button", { name: "Command copied" }).count(), 0);
  await page.keyboard.press("Escape");

  assert.deepEqual(requests, [], "the recovery dialog must not call any API");
  assert.equal(await page.locator("[data-auth-shell] > [role=status]").textContent(), "", "no sign-in wait was started");
  assert.deepEqual(errors, []);
});

test("HTTP: Better Auth's reset routes are inert, and a reset revokes an existing session cookie", { timeout: 120_000 }, async t => {
  const app = await createTestServer();
  t.after(() => app.dispose());
  await app.migrate(); await app.start();
  const EMAIL = "http-reset@example.com", OLD = "old password value", NEW = "new password value";
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${app.origin}/api/auth${path}`, {
    method: "POST", redirect: "manual", headers: { "Content-Type": "application/json", Origin: app.origin, ...headers }, body: JSON.stringify(body),
  });
  const signUp = await post("/sign-up/email", { name: "HTTP reset", email: EMAIL, password: OLD });
  assert.equal(signUp.status, 200);
  const cookie = signUp.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
  assert.match(cookie, /xi\.session_token=/);
  const session = async () => (await (await fetch(`${app.origin}/api/auth/get-session`, { headers: { cookie } })).json()) as { user?: { email: string } } | null;
  assert.equal((await session())?.user?.email, EMAIL);

  // The routes exist (Better Auth mounts them) but cannot be used: no email sender is configured,
  // so no reset token can ever be issued, and a forged token is refused.
  const request = await post("/request-password-reset", { email: EMAIL, redirectTo: "/" });
  assert.equal(request.status, 400);
  assert.equal(((await request.json()) as { code: string }).code, "RESET_PASSWORD_DISABLED");
  const forged = await post("/reset-password", { newPassword: "forged password value", token: "forged-token" });
  assert.equal(forged.status, 400);
  assert.equal(((await forged.json()) as { code: string }).code, "INVALID_TOKEN");
  const callback = await fetch(`${app.origin}/api/auth/reset-password/forged-token?callbackURL=/auth/login`, { redirect: "manual" });
  assert.equal(callback.status, 302);
  assert.match(callback.headers.get("location") ?? "", /error=INVALID_TOKEN/);
  assert.equal((await post("/sign-in/email", { email: EMAIL, password: OLD })).status, 200, "the password is unchanged");
  assert.equal((await session())?.user?.email, EMAIL);

  // The administrator's reset (the command's code path), on the server's own database.
  Object.assign(process.env, { BETTER_AUTH_SECRET: "x".repeat(32), BETTER_AUTH_URL: app.origin, AUTH_DATABASE_PATH: app.databasePath });
  const { auth, database } = openExistingAuth();
  try { await resetPassword(auth, EMAIL, NEW); } finally { database.close(); }

  // The very same cookie is now refused, by the API and by the dashboard.
  assert.equal(await session(), null);
  const dashboard = await fetch(`${app.origin}/dashboard`, { headers: { cookie }, redirect: "manual" });
  assert.ok([303, 307].includes(dashboard.status), `dashboard answered ${dashboard.status}`);
  assert.match(dashboard.headers.get("location") ?? "", /\/auth\/login/);
  assert.equal((await post("/sign-in/email", { email: EMAIL, password: OLD })).status, 401);
  assert.equal((await post("/sign-in/email", { email: EMAIL, password: NEW })).status, 200);
});
