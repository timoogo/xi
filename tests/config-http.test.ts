import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createTestServer } from "./helpers/next-server";

test("configuration API is owner scoped, validated and revision guarded", { timeout: 90_000 }, async t => {
  const app = await createTestServer();
  t.after(() => app.dispose());
  await app.migrate();
  await app.start();
  const signUp = async (name: string) => {
    const response = await fetch(`${app.origin}/api/auth/sign-up/email`, {
      method: "POST", headers: { Origin: app.origin, "Content-Type": "application/json" },
      body: JSON.stringify({ name, email: `${name}@config.test`, password: "test configuration password" }),
    });
    assert.equal(response.status, 200);
    return response.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
  };
  const get = (path: string, cookie?: string) => fetch(app.origin + path, { headers: cookie ? { Cookie: cookie } : {} });
  const patch = (path: string, cookie: string, data: unknown, origin = app.origin) => fetch(app.origin + path, {
    method: "PATCH", headers: { Cookie: cookie, Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify(data),
  });
  assert.equal((await get("/api/config/autonomy")).status, 401);
  const owner = await signUp("config-owner"), other = await signUp("config-other");
  assert.equal((await get("/api/config/unknown", owner)).status, 404);
  for (const namespace of ["format", "llm.options"]) {
    const view = await get(`/api/config/${namespace}`, owner);
    assert.equal(view.status, 200);
    assert.equal((await view.json()).namespace, namespace);
    assert.equal((await patch(`/api/account/config/${namespace}`, owner, { revision: null, set: {} })).status, 404);
    assert.equal((await get(`/api/config/${namespace}?agent=${randomUUID()}`, owner)).status, 404);
  }
  const format = await (await get("/api/config/format", owner)).json();
  assert.equal(format.effective.fields.maxPostChars.origin, "native");
  const options = await (await get("/api/config/llm.options", owner)).json();
  assert.equal(options.effective.fields.temperature.origin, "native");
  assert.equal((await get(`/api/config/autonomy?agent=${randomUUID()}`, owner)).status, 404);
  const before = await (await get("/api/config/autonomy", owner)).json();
  assert.equal(before.effective.values.level, "proactive");
  assert.equal(before.layers.account.revision, null);
  const route = "/api/account/config/autonomy";
  assert.equal((await patch(route, owner, { revision: null, set: { level: "manual" } }, "https://evil.test")).status, 403);
  assert.equal((await patch(route, owner, { revision: null, set: { level: "bad" } })).status, 400);
  assert.equal((await patch(route, owner, { revision: null, set: { collectInterval: 60 } })).status, 400);
  const response = await patch(route, owner, { revision: null, set: { level: "manual" } });
  assert.equal(response.status, 200);
  const updated = await response.json();
  assert.equal(updated.effective.values.level, "manual");
  assert.equal(updated.effective.fields.level.origin, "account");
  assert.equal((await patch(route, owner, { revision: null, set: { level: "autonomous" } })).status, 409);
  assert.equal((await (await get("/api/config/autonomy", other)).json()).effective.values.level, "proactive");
  assert.equal((await patch(`/api/xiagents/${randomUUID()}/config/autonomy`, owner, { revision: null, set: { level: "manual" } })).status, 404);
  const restored = await (await patch(route, owner, { revision: updated.layers.account.revision, unset: ["level"] })).json();
  assert.equal(restored.effective.values.level, "proactive");
});
