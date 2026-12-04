import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { chromium, type Browser, type BrowserContextOptions, type Page } from "playwright-core";
import { diagnoseOnFailure } from "./helpers/diagnostics";
import { hydrated } from "./helpers/hydration";
import { createTestServer } from "./helpers/next-server";
import { ACCENT_VARIANTS, accentConfig } from "../src/lib/theme/accent";

// Real authentication journeys against the production build (`pnpm build` first). A slow
// server is simulated in the browser only, by holding the action request: the app adds no delay.
const executablePath = process.env.XI_E2E_CHROME ?? "/usr/bin/google-chrome-stable";
const EMAIL = "loader@example.com", PASSWORD = "loader password";
/** The configured accent as the browser reports it; `null` in monochrome (the theme's foreground). */
const ACCENT = accentConfig.variant === "monochrome" ? null : (() => {
  const { accent, foreground } = ACCENT_VARIANTS[accentConfig.variant];
  const rgb = (hex: string) => `rgb(${[1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16)).join(", ")})`;
  return { accent: rgb(accent), foreground: rgb(foreground) };
})();
/** WCAG contrast between two computed `rgb(...)` colours. */
function contrast(a: string, b: string) {
  const lum = (c: string) => { const [r, g, bl] = c.match(/[\d.]+/g)!.slice(0, 3).map(v => Number(v) / 255).map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4); return 0.2126 * r + 0.7152 * g + 0.0722 * bl; };
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

/**
 * Records the Bloub on every animation frame (passed as a string so no bundler helper leaks
 * in): position, running morph, cleared page, and whether the body is still the element
 * tagged at the start (a remount would replace it).
 */
const TRACE = `(() => {
  const body = document.querySelector("[data-bloub-loader] > div");
  body.dataset.probe = "original";
  window.trace = [];
  function loop() {
    const current = document.querySelector("[data-bloub-loader] > div");
    const m = current && current.style.transform.match(/translate3d\\(([-\\d.]+)px,\\s*([-\\d.]+)px/);
    window.trace.push({ t: performance.now(), x: m ? +m[1] : NaN, y: m ? +m[2] : NaN, same: current === body && current.dataset.probe === "original",
      morphing: document.querySelector("[data-bloub-loader]")?.dataset.morphing === "true",
      colour: current ? getComputedStyle(current).color : "",
      cleared: document.querySelector("[data-auth-shell]")?.dataset.cleared === "true" });
    requestAnimationFrame(loop);
  }
  requestAnimationFrame(loop);
})()`;
type Sample = { t: number; x: number; y: number; same: boolean; morphing: boolean; cleared: boolean; colour: string };
const trace = (page: Page) => page.evaluate<Sample[]>("window.trace");

/** The toast and the theme toggle never overlap (both sit top-right). */
async function assertToastClearOfToggle(page: Page) {
  const toast = await page.locator("[data-sonner-toast]").first().boundingBox(), toggle = await page.getByRole("button", { name: "Toggle theme" }).boundingBox();
  assert.ok(toast && toggle, "toast and toggle are on screen");
  // Sonner animates in: wait for the toast to settle before measuring.
  await page.waitForFunction(() => document.querySelector("[data-sonner-toast]")?.getAttribute("data-mounted") === "true");
  await delay(500);
  const settled = (await page.locator("[data-sonner-toast]").first().boundingBox())!;
  assert.ok(settled.y >= toggle.y + toggle.height || settled.x >= toggle.x + toggle.width || settled.x + settled.width <= toggle.x, `toast ${JSON.stringify(settled)} over toggle ${JSON.stringify(toggle)}`);
}

/** Fastest move between consecutive frames, in px/ms (frames can be late; the Bloub never teleports). */
function worstSpeed(samples: Sample[]) {
  let worst = 0;
  for (let i = 1; i < samples.length; i++) worst = Math.max(worst, Math.hypot(samples[i].x - samples[i - 1].x, samples[i].y - samples[i - 1].y) / Math.max(8, samples[i].t - samples[i - 1].t));
  return worst;
}

test("browser: one living Bloub across the authentication pages and the sign-in wait", { timeout: 300_000 }, async (t) => {
  const app = await createTestServer();
  const resources: { browser?: Browser } = {};
  diagnoseOnFailure(t, app, () => resources.browser);
  t.after(async () => { await resources.browser?.close(); await app.dispose(); });
  await app.migrate(); await app.start();
  const browser = resources.browser = await chromium.launch({ executablePath, headless: true });
  const signUp = await fetch(`${app.origin}/api/auth/sign-up/email`, { method: "POST", headers: { "Content-Type": "application/json", Origin: app.origin }, body: JSON.stringify({ name: "Loader", email: EMAIL, password: PASSWORD }) });
  assert.equal(signUp.status, 200);

  /** An auth page with its action held `hold` ms in the browser, or answered by `fail`. */
  async function open(path: string, options: BrowserContextOptions & { hold?: number; fail?: number } = {}) {
    const { hold = 0, fail, ...contextOptions } = options;
    const context = await browser.newContext(contextOptions);
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    const dashboardFetches: string[] = [];
    page.on("request", request => { if (new URL(request.url()).pathname === "/dashboard" && request.headers()["rsc"] && !request.headers()["next-router-prefetch"]) dashboardFetches.push(request.url()); });
    await page.route(`**${path}`, async route => {
      if (route.request().method() !== "POST") return route.continue();
      if (hold) await delay(hold);
      if (fail) return route.fulfill({ status: fail, body: "boom" });
      return route.continue().catch(() => {});
    });
    await page.goto(`${app.origin}${path}`);
    await hydrated(page.locator('button[type="submit"]'));
    // Placed on its stage and visible before anything is submitted.
    await page.waitForFunction(() => document.querySelector<HTMLElement>("[data-bloub-loader] > div")?.style.opacity === "1");
    return { page, errors, dashboardFetches, close: () => context.close() };
  }
  async function fill(page: Page, password = PASSWORD) {
    await page.locator('input[name="email"]').fill(EMAIL);
    await page.locator('input[name="password"]').fill(password);
  }
  const overflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  /** The layer's clip (the visible stage) and the identity band, relative to the layer. */
  const stage = (page: Page) => page.evaluate(() => {
    const layer = document.querySelector<HTMLElement>("[data-bloub-loader]")!;
    const area = document.querySelector("[data-bloub-area]")!.getBoundingClientRect(), frame = layer.getBoundingClientRect();
    const [top, right, bottom, left] = /inset\(([^)]+)\)/.exec(layer.style.clipPath)![1].split(" ").map(parseFloat);
    return { view: { top, left, right: layer.clientWidth - right, bottom: layer.clientHeight - bottom }, width: layer.clientWidth, area: { left: area.left - frame.left, right: area.right - frame.left, top: area.top - frame.top, bottom: area.bottom - frame.top } };
  });

  await t.test("the Bloub lives in the identity band from the start, clear of the text and the form", async () => {
    const { page, errors, close } = await open("/auth/login", { viewport: { width: 1440, height: 900 } });
    await page.evaluate(TRACE);
    await delay(3_000);
    const samples = await trace(page);
    const { view, area } = await stage(page);
    assert.ok(Math.abs(view.right - area.right) < 2 && Math.abs(view.bottom - area.bottom) < 2, "its stage is the band");
    assert.ok(new Set(samples.map(s => Math.round(s.x))).size > 10, "it moves");
    const form = await page.locator("form").boundingBox(), slogan = await page.getByText("Your space.").boundingBox();
    assert.ok(form && form.x >= area.right, "the form is outside its stage");
    assert.ok(slogan && slogan.y >= area.bottom - 1, "the slogan is outside its stage");
    assert.equal(await page.locator("[data-bloub-loader]").evaluate(layer => getComputedStyle(layer).pointerEvents), "none", "click-through");
    assert.equal(await page.getByRole("status").textContent(), "", "nothing announced before submitting");
    // The accent marks the Bloub and « Your rules. » only; the form stays monochrome.
    const colours = await page.evaluate<Record<string, string>>(`(() => {
      const style = selector => getComputedStyle(document.querySelector(selector));
      return { bloub: style("[data-bloub-loader]").color, mark: style("mark").backgroundColor, markText: style("mark").color,
        button: style('button[type="submit"]').backgroundColor, arrow: style('button[type="submit"] svg').color, input: style('input[name="email"]').borderColor,
        foreground: style("[data-auth-shell]").color, background: style("[data-auth-shell]").backgroundColor };
    })()`);
    assert.equal(colours.bloub, ACCENT?.accent ?? colours.foreground);
    assert.equal(colours.mark, ACCENT?.accent ?? "rgba(0, 0, 0, 0)");
    assert.equal(colours.markText, ACCENT?.foreground ?? colours.foreground);
    for (const [key, value] of Object.entries({ button: colours.button, arrow: colours.arrow, input: colours.input })) {
      const [r, g, b] = value.match(/[\d.]+/g)!.map(Number);
      assert.ok(Math.max(r, g, b) - Math.min(r, g, b) < 3, `${key} stays neutral (${value})`);
    }
    // Field outlines must be seen (WCAG 1.4.11: 3:1). Opacity is blended onto the page first.
    const border = await page.locator('input[name="email"]').evaluate(input => {
      const canvas = document.createElement("canvas").getContext("2d")!;
      canvas.fillStyle = getComputedStyle(document.querySelector("[data-auth-shell]")!).backgroundColor; canvas.fillRect(0, 0, 1, 1);
      canvas.fillStyle = getComputedStyle(input).borderTopColor; canvas.fillRect(0, 0, 1, 1);
      const [r, g, b] = canvas.getImageData(0, 0, 1, 1).data;
      return `rgb(${r}, ${g}, ${b})`;
    });
    assert.ok(contrast(border, colours.background) >= 3, `field border contrast ${contrast(border, colours.background).toFixed(2)}:1`);
    assert.equal(await overflow(page), 0);
    assert.deepEqual(errors, []);
    await close();
  });

  await t.test("slow sign-in submitted mid-morph: the same Bloub carries on into the full screen, then the dashboard", async () => {
    const { page, errors, dashboardFetches, close } = await open("/auth/login", { hold: 4_000, viewport: { width: 1440, height: 900 } });
    await fill(page);
    await page.evaluate(TRACE);
    await page.locator("[data-bloub-loader][data-morphing='true']").waitFor();
    await page.locator('input[name="password"]').press("Enter");
    await page.getByRole("status").filter({ hasText: "Signing in…" }).waitFor();
    await page.locator("[data-auth-shell][data-cleared='true']").waitFor();
    assert.equal(await page.locator("form").evaluate(form => form.closest("[inert]") !== null), true, "the form is inert while waiting");
    assert.equal(await page.getByText("Signing in…").evaluate(node => node.className), "sr-only", "announced, not shown");
    await delay(1_500);
    const { view, width } = await stage(page);
    assert.ok(view.left < 1 && view.top < 1 && Math.abs(view.right - width) < 1, "the stage now spans the screen");
    const samples = await trace(page);
    const switchAt = samples.findIndex(s => s.cleared);
    assert.ok(switchAt > 0, "traced across the switch");
    assert.ok(samples.every(s => s.same), "never remounted");
    assert.equal(new Set(samples.map(s => s.colour)).size, 1, "one colour all the way through");
    if (ACCENT) assert.equal(samples[0].colour, ACCENT.accent);
    assert.ok(worstSpeed(samples) < 1, `continuous motion (${worstSpeed(samples).toFixed(2)} px/ms)`);
    await page.waitForURL(`${app.origin}/dashboard`);
    await page.getByRole("heading", { name: "Accueil" }).first().waitFor();
    assert.equal(await page.locator("[data-bloub-loader]").count(), 0, "the Bloub leaves with the auth pages");
    assert.ok(dashboardFetches.length <= 2, `no extra dashboard render: ${dashboardFetches.join(", ")}`);
    assert.deepEqual(errors, []);
    await close();
  });

  await t.test("submitted while travelling: no jump either", async () => {
    const { page, close } = await open("/auth/login", { hold: 2_000, viewport: { width: 1280, height: 800 } });
    await fill(page);
    await page.evaluate(TRACE);
    // Wait for a frame where it moves without morphing.
    await page.waitForFunction(() => { const s = (window as unknown as { trace: Sample[] }).trace.slice(-2); return s.length === 2 && !s[1].morphing && Math.abs(s[1].x - s[0].x) > 0.5; });
    await page.locator('input[name="password"]').press("Enter");
    await page.locator("[data-auth-shell][data-cleared='true']").waitFor();
    await delay(1_000);
    const samples = await trace(page);
    assert.ok(samples.every(s => s.same));
    assert.ok(worstSpeed(samples) < 1, `continuous motion (${worstSpeed(samples).toFixed(2)} px/ms)`);
    await page.waitForURL(`${app.origin}/dashboard`);
    await close();
  });

  await t.test("fast sign-in: straight to the dashboard", async () => {
    const { page, close } = await open("/auth/login");
    await fill(page);
    await page.locator('input[name="password"]').press("Enter");
    await page.waitForURL(`${app.origin}/dashboard`, { timeout: 5_000 });
    await close();
  });

  await t.test("refused credentials: the page comes back around the same Bloub, focus in the password field, keyboard retry", async () => {
    const { page, close } = await open("/auth/login", { hold: 1_200, colorScheme: "dark" });
    await fill(page, "wrong password");
    await page.evaluate(TRACE);
    await page.locator('input[name="password"]').press("Enter");
    await page.locator("[data-auth-shell][data-cleared='true']").waitFor();
    await page.getByText("Invalid email or password.").waitFor();
    await page.locator("[data-auth-shell][data-cleared='false']").waitFor();
    await page.waitForFunction(() => document.activeElement?.getAttribute("name") === "password");
    await assertToastClearOfToggle(page);
    await delay(1_500);
    const samples = await trace(page);
    assert.ok(samples.every(s => s.same), "never remounted");
    assert.ok(worstSpeed(samples) < 1, `continuous motion (${worstSpeed(samples).toFixed(2)} px/ms)`);
    const { view, area } = await stage(page);
    assert.ok(Math.abs(view.right - area.right) < 2 && Math.abs(view.bottom - area.bottom) < 2, "the stage is the band again");
    assert.equal(await page.getByRole("status").textContent(), "", "nothing left to announce");
    assert.equal(await page.locator("form").evaluate(form => form.closest("[inert]") === null), true, "the form is usable again");
    assert.equal(new Set(samples.map(s => s.colour)).size, 1, "the colour holds in the dark theme and through the return");
    if (ACCENT) assert.equal(samples[0].colour, ACCENT.accent);
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type(PASSWORD);
    await page.keyboard.press("Enter");
    await page.waitForURL(`${app.origin}/dashboard`);
    await close();
  });

  await t.test("invalid form: no wait, nothing announced, focus on the first invalid field", async () => {
    for (const path of ["/auth/login", "/auth/register"]) {
      const { page, close } = await open(path);
      // Everything the shell does during the attempt, observed synchronously.
      await page.evaluate(`(() => {
        window.seen = [];
        const status = document.querySelector('[role="status"]');
        new MutationObserver(() => window.seen.push("status:" + status.textContent)).observe(status, { childList: true, characterData: true, subtree: true });
        new MutationObserver(() => window.seen.push("inert")).observe(document.querySelector("[data-auth-shell]"), { attributes: true, attributeFilter: ["inert"], subtree: true });
      })()`);
      await page.locator('button[type="submit"]').click();
      await page.locator("[data-slot='form-message']").first().waitFor();
      await page.waitForFunction(() => document.activeElement?.tagName === "INPUT");
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-invalid")), "true", `${path}: focus on an invalid field`);
      await delay(400);
      assert.deepEqual(await page.evaluate<string[]>("window.seen"), [], `${path}: no wait started`);
      await close();
    }
  });

  await t.test("server error: the wait never sticks", async () => {
    const { page, close } = await open("/auth/login", { hold: 300, fail: 500 });
    await fill(page);
    await page.locator('input[name="password"]').press("Enter");
    await page.getByText("Something went wrong. Please try again later.").waitFor();
    await page.locator("[data-auth-shell][data-cleared='false']").waitFor();
    assert.equal(await page.locator("form").evaluate(form => form.closest("[inert]") === null), true);
    assert.equal(page.url(), `${app.origin}/auth/login`);
    await close();
  });

  await t.test("already signed in: straight to the dashboard", async () => {
    const { page, close } = await open("/auth/login");
    await fill(page);
    await page.locator('input[name="password"]').press("Enter");
    await page.waitForURL(`${app.origin}/dashboard`);
    await page.goto(`${app.origin}/auth/login`);
    assert.equal(new URL(page.url()).pathname, "/dashboard");
    await close();
  });

  await t.test("keyboard: labelled fields reachable in order", async () => {
    const { page, close } = await open("/auth/login");
    assert.equal(await page.getByLabel("Email").getAttribute("name"), "email");
    assert.equal(await page.getByLabel("Password").getAttribute("name"), "password");
    const order: string[] = [];
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press("Tab");
      order.push(await page.evaluate(() => { const el = document.activeElement!; return el.getAttribute("name") ?? el.textContent?.trim() ?? el.tagName; }));
    }
    const at = (name: string) => order.indexOf(name);
    assert.ok(at("email") >= 0 && at("email") < at("password") && at("password") < at("Log in") && at("Log in") < at("Create one"), order.join(" → "));
    await close();
  });

  await t.test("leaving for the register page keeps the shell and the Bloub", async () => {
    const { page, errors, close } = await open("/auth/login");
    await page.evaluate(TRACE);
    await page.getByRole("link", { name: "Create one" }).click();
    await page.locator('input[name="rePassword"]').waitFor();
    await delay(500);
    assert.ok((await trace(page)).every(s => s.same), "the same Bloub on the next page");
    assert.deepEqual(errors, []);
    await close();
  });

  await t.test("register on a phone: no overflow, refusal, then creation", async () => {
    const { page, close } = await open("/auth/register", { hold: 1_500, viewport: { width: 360, height: 740 }, isMobile: true, hasTouch: true });
    assert.equal(await overflow(page), 0, "no horizontal overflow");
    await page.evaluate(TRACE);
    await page.locator('input[name="name"]').fill("Loader Two");
    await page.locator('input[name="email"]').fill(EMAIL);
    await page.locator('input[name="password"]').fill(PASSWORD);
    await page.locator('input[name="rePassword"]').fill(PASSWORD);
    await page.locator('input[name="rePassword"]').press("Enter");
    await page.getByRole("status").filter({ hasText: "Creating your account…" }).waitFor();
    for (let i = 0; i < 4; i++) { assert.equal(await overflow(page), 0); await delay(300); }
    await page.getByText("This email is already registered. Please log in.").waitFor();
    await assertToastClearOfToggle(page);
    await page.waitForFunction(() => document.activeElement?.getAttribute("name") === "email");
    assert.ok((await trace(page)).every(s => s.same), "never remounted");
    await page.locator('input[name="email"]').fill("loader-two@example.com");
    await page.locator('input[name="email"]').press("Enter");
    await page.waitForURL(`${app.origin}/dashboard`);
    await close();
  });

  await t.test("language: English on the authentication pages, French on the dashboard, both ways", async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const lang = () => page.evaluate(() => document.documentElement.lang);
    await page.goto(`${app.origin}/auth/login`);
    await hydrated(page.locator('button[type="submit"]'));
    assert.equal(await lang(), "en");
    assert.equal(await page.locator("[data-auth-shell]").getAttribute("lang"), "en");
    await fill(page);
    await page.locator('input[name="password"]').press("Enter");
    await page.waitForURL(`${app.origin}/dashboard`);
    // Client-side navigation: the root layout (and its <html>) is not rendered again.
    await page.waitForFunction(() => document.documentElement.lang === "fr");
    assert.equal(await page.locator("#main-content").evaluate(element => element.closest("[lang]")?.getAttribute("lang")), "fr");
    // Portalled content (menus, dialogs) sits outside the dashboard's root and follows <html>.
    await page.getByRole("button", { name: "Compte et réglages" }).click();
    const menu = page.getByRole("menu");
    assert.equal(await menu.evaluate(element => element.closest("[lang]")?.getAttribute("lang")), "fr");
    // A direct load is declared French before any script runs.
    const cookie = (await context.cookies()).map(({ name, value }) => `${name}=${value}`).join("; ");
    const html = await (await fetch(`${app.origin}/dashboard`, { headers: { cookie } })).text();
    assert.match(html, /<div lang="fr"/);
    // Back to the authentication pages by signing out.
    await menu.getByRole("menuitem", { name: "Se déconnecter" }).click();
    await page.waitForURL(`${app.origin}/auth/login`);
    await page.waitForFunction(() => document.documentElement.lang === "en");
    await context.close();
  });

  await t.test("reduced motion: no movement at any point of the journey, failure and recovery dialog included", async () => {
    const context = await browser.newContext({ reducedMotion: "reduce" });
    const page = await context.newPage();
    // From the very first frame: every Bloub transform drawn and, for every element with a running
    // animation or transition, each transform it goes through. An element that only fades keeps a
    // single transform; one that zooms, slides or spins goes through several.
    await page.addInitScript(`(() => {
      const log = window.__motion = { transforms: [], seen: new Map() };
      const tick = () => {
        const body = document.querySelector("[data-bloub-loader] > div");
        if (body && body.style.opacity === "1" && log.transforms.at(-1) !== body.style.transform) log.transforms.push(body.style.transform);
        for (const animation of document.getAnimations()) {
          const target = animation.effect && animation.effect.target;
          if (!target || animation.playState !== "running") continue;
          const name = location.pathname + " " + (animation.animationName || animation.transitionProperty) + " on " + (target.getAttribute("data-slot") || target.getAttribute("role") || target.tagName);
          const values = log.seen.get(name) || new Set();
          values.add(getComputedStyle(target).transform);
          log.seen.set(name, values);
        }
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
      window.__moving = () => [...log.seen].filter(([, values]) => values.size > 1).map(([name]) => name);
    })()`);
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.route("**/auth/login", async route => {
      if (route.request().method() === "POST") await delay(1_200);
      return route.continue().catch(() => {});
    });
    await page.goto(`${app.origin}/auth/login`);
    await hydrated(page.locator('button[type="submit"]'));
    await page.waitForFunction(() => document.querySelector<HTMLElement>("[data-bloub-loader] > div")?.style.opacity === "1");
    assert.equal(await page.locator("[data-bloub-loader]").getAttribute("data-animating"), "false");
    await delay(500);

    // Every state change of the page: the recovery dialog, the theme menu, a refusal, a success.
    await page.getByRole("button", { name: "Forgot password?" }).click();
    await page.getByRole("dialog").waitFor();
    await page.keyboard.press("Escape");
    await page.getByRole("dialog").waitFor({ state: "detached" });
    await page.getByRole("button", { name: "Toggle theme" }).click();
    await page.getByRole("menuitem", { name: "Dark" }).click();
    await page.waitForFunction(() => document.documentElement.classList.contains("dark"));
    await fill(page, "wrong password value");
    await page.locator('input[name="password"]').press("Enter");
    await page.locator("[data-auth-shell][data-cleared='true']").waitFor();
    await page.locator("[data-auth-shell][data-cleared='false']").waitFor();
    await page.waitForFunction(() => document.activeElement?.getAttribute("name") === "password");
    await delay(400);
    await fill(page);
    await page.locator('input[name="password"]').press("Enter");
    await page.locator("[data-auth-shell][data-cleared='true']").waitFor();
    await delay(400);
    const motion = await page.evaluate(`({ transforms: window.__motion.transforms, moving: window.__moving() })`) as { transforms: string[]; moving: string[] };
    await page.waitForURL(`${app.origin}/dashboard`);

    // The Bloub only ever stands upright at its stage's centre: one place per stage, never between.
    assert.ok(motion.transforms.length >= 2, `the Bloub never moved to the full screen: ${JSON.stringify(motion.transforms)}`);
    for (const transform of motion.transforms) assert.match(transform, /rotate\(0deg\) scale\(1, 1\)$/, "an animated frame was drawn"); // as the browser normalises it
    const places = new Set(motion.transforms.map(transform => /translate3d\(([^)]+)\)/.exec(transform)![1]));
    assert.ok(places.size <= 2, `in-between positions were drawn: ${[...places].join(" | ")}`);
    assert.deepEqual(motion.moving.filter(entry => entry.startsWith("/auth")), [], "something moved on the authentication pages");
    assert.deepEqual(errors, []);
    await context.close();
  });
});
