import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { createProviderFetch, type DestinationPolicy } from "../src/lib/llm/network";
import { createLocalInference, InferenceConfigError, isLocalAddress } from "../src/lib/watch/inference";
import { createSafeFetch, FetchError, isPublicAddress, pinAddress } from "../src/lib/watch/net";

/**
 * Destinations of local inference resolving to several addresses (e.g. homelab.local: a global IPv6
 * from SLAAC and a private IPv4). Only an accepted address is ever connected to, pinned; a name
 * without one is refused before any connection, redirects included.
 */
const policy: DestinationPolicy = { allow: [], hosts: null };
const GLOBAL_V6 = "2a02:8428:74b4:b401:8aa2:9eff:fef1:9cc2";
const v4 = (address: string) => ({ address, family: 4 });
const v6 = (address: string) => ({ address, family: 6 });

type Served = { url: string; port: number; requests: { path: string; host: string; remote: string }[] };
async function server(t: TestContext, handler: (path: string, res: http.ServerResponse) => void = (_p, res) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end("{\"version\":\"0.40.11\"}"); }): Promise<Served> {
  const requests: Served["requests"] = [];
  const instance = http.createServer((req, res) => { requests.push({ path: req.url ?? "", host: req.headers.host ?? "", remote: req.socket.remoteAddress ?? "" }); handler(req.url ?? "", res); });
  await new Promise<void>(done => instance.listen(0, "127.0.0.1", done));
  t.after(() => new Promise<void>(done => instance.close(() => done())));
  const port = (instance.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${port}`, port, requests };
}

/** A resolver answering fixed addresses per name, counting its calls. */
function resolver(table: Record<string, { address: string; family: number }[]>) {
  const calls: string[] = [];
  return { calls, resolve: async (host: string) => { calls.push(host); const found = table[host]; if (!found) throw new Error("ENOTFOUND"); return found; } };
}

const blocked = (error: unknown) => error instanceof FetchError && error.code === "blocked-address";

test("pinAddress: first accepted address, refused names and the strict mode of the public web", () => {
  const local = (address: string) => isLocalAddress(address);
  // homelab.local as resolved on this network: global IPv6 first, then the private IPv4.
  assert.deepEqual(pinAddress([v6(GLOBAL_V6), v4("192.168.1.189")], local, "accepted-only"), v4("192.168.1.189"));
  // Resolver order is kept among accepted addresses (IPv6 ULA before IPv4 here).
  assert.deepEqual(pinAddress([v6("fd7a:115c:a1e0::1"), v4("192.168.1.189")], local, "accepted-only"), v6("fd7a:115c:a1e0::1"));
  assert.deepEqual(pinAddress([v4("100.93.107.41")], local, "accepted-only"), v4("100.93.107.41"));
  // An operator-listed public IP is accepted, another public one in the same answer is skipped.
  const withAllow = (address: string) => local(address) || address === "203.0.113.10";
  assert.deepEqual(pinAddress([v4("198.51.100.7"), v4("203.0.113.10")], withAllow, "accepted-only"), v4("203.0.113.10"));
  // No accepted address: public, cloud metadata, link-local IPv6, unspecified.
  for (const addresses of [[v6(GLOBAL_V6)], [v4("93.184.216.34"), v4("169.254.169.254")], [v6("fe80::1"), v4("0.0.0.0")]]) {
    assert.throws(() => pinAddress(addresses, local, "accepted-only"), blocked, JSON.stringify(addresses));
  }
  assert.throws(() => pinAddress([], local, "accepted-only"), (error: unknown) => error instanceof FetchError && error.code === "network");
  // The public web keeps refusing a name that mixes accepted and refused addresses.
  assert.throws(() => pinAddress([v4("93.184.216.34"), v4("10.0.0.1")], isPublicAddress, "refuse"), blocked);
  assert.deepEqual(pinAddress([v4("93.184.216.34")], isPublicAddress, "refuse"), v4("93.184.216.34"));
});

test("LLM instances: a mixed IPv6/IPv4 name connects to its accepted address only, pinned", async t => {
  const ollama = await server(t);
  // The global IPv6 comes first: without pinning to the accepted address the request could not reach 127.0.0.1.
  const dns = resolver({ "homelab.test": [v6(GLOBAL_V6), v4("127.0.0.1")] });
  const response = await createProviderFetch(policy, { resolve: dns.resolve })(`http://homelab.test:${ollama.port}/api/version`);
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(response.body.toString()), { version: "0.40.11" });
  assert.equal(ollama.requests.length, 1);
  assert.equal(ollama.requests[0].host, `homelab.test:${ollama.port}`, "the Host header keeps the configured name");
  assert.equal(ollama.requests[0].remote, "127.0.0.1");
  assert.deepEqual(dns.calls, ["homelab.test"], "resolved once: the socket uses the pinned address, never a second lookup");
});

test("LLM instances: names without an accepted address are refused before any connection", async t => {
  const ollama = await server(t);
  const dns = resolver({
    "public.test": [v6(GLOBAL_V6), v4("93.184.216.34")],
    "metadata.test": [v4("169.254.169.254"), v6("fe80::1")],
  });
  const fetch = createProviderFetch(policy, { resolve: dns.resolve });
  for (const host of ["public.test", "metadata.test"]) {
    await assert.rejects(fetch(`http://${host}:${ollama.port}/api/version`), blocked, host);
  }
  // An address literal outside the policy is refused too, even with an operator allow list for another IP.
  await assert.rejects(createProviderFetch({ allow: ["93.184.216.34"], hosts: null })(`http://8.8.8.8:${ollama.port}/`), blocked);
  assert.equal(ollama.requests.length, 0);
});

test("LLM instances: redirects are never followed, whatever their target", async t => {
  const target = await server(t);
  const origin = await server(t, (_path, res) => { res.writeHead(302, { Location: `http://inside.test:${target.port}/api/version` }); res.end(); });
  const dns = resolver({ "homelab.test": [v6(GLOBAL_V6), v4("127.0.0.1")], "inside.test": [v4("127.0.0.1")] });
  await assert.rejects(createProviderFetch(policy, { resolve: dns.resolve })(`http://homelab.test:${origin.port}/api/version`), (error: unknown) => error instanceof FetchError && error.code === "redirect");
  assert.equal(origin.requests.length, 1);
  assert.equal(target.requests.length, 0);
  assert.deepEqual(dns.calls, ["homelab.test"]);
});

test("installation server (XI_INFERENCE_URL): mixed name pinned to its local address; no local address refused", async t => {
  const ollama = await server(t, (_path, res) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ message: { content: "{\"ok\":1}" } })); });
  const config = (url: string) => ({ url, api: "ollama" as const, defaultModel: "qwen3:1.7b", allow: [], timeoutMs: 2_000 });
  const request = { model: "qwen3:1.7b", system: "s", prompt: "p" };
  const dns = resolver({ "homelab.test": [v6(GLOBAL_V6), v4("127.0.0.1")], "cloud.test": [v6(GLOBAL_V6), v4("104.18.6.192")] });
  assert.equal(await createLocalInference(config(`http://homelab.test:${ollama.port}`), { resolve: dns.resolve }).complete(request), "{\"ok\":1}");
  assert.equal(ollama.requests[0].remote, "127.0.0.1");
  await assert.rejects(createLocalInference(config(`http://cloud.test:${ollama.port}`), { resolve: dns.resolve }).complete(request), (error: unknown) => error instanceof InferenceConfigError && error.code === "blocked");
  assert.equal(ollama.requests.length, 1);
});

test("accepted-only fetch: each redirect hop is resolved, checked and pinned again", async t => {
  const final = await server(t);
  const toPublic = await server(t, (_path, res) => { res.writeHead(302, { Location: `http://public.test:${final.port}/` }); res.end(); });
  const toMixed = await server(t, (_path, res) => { res.writeHead(302, { Location: `http://dual.test:${final.port}/` }); res.end(); });
  const dns = resolver({ "a.test": [v4("127.0.0.1")], "public.test": [v6(GLOBAL_V6), v4("93.184.216.34")], "dual.test": [v6(GLOBAL_V6), v4("127.0.0.1")] });
  const fetch = createSafeFetch({ allowAddress: isLocalAddress, allowAnyPort: true, mixed: "accepted-only", resolve: dns.resolve });
  await assert.rejects(fetch(`http://a.test:${toPublic.port}/`), blocked);
  assert.equal(final.requests.length, 0, "a redirect towards a name without local address never connects");
  const response = await fetch(`http://a.test:${toMixed.port}/`);
  assert.equal(response.status, 200);
  assert.equal(final.requests.length, 1);
  assert.equal(final.requests[0].remote, "127.0.0.1");
  assert.deepEqual(dns.calls, ["a.test", "public.test", "a.test", "dual.test"]);
});

test("public web fetch keeps refusing mixed resolutions (default mode)", async t => {
  const site = await server(t);
  const fetch = createSafeFetch({ allowAddress: address => address === "127.0.0.1", allowAnyPort: true, resolve: resolver({ "mixed.test": [v4("127.0.0.1"), v4("10.0.0.1")] }).resolve });
  await assert.rejects(fetch(`http://mixed.test:${site.port}/`), blocked);
  assert.equal(site.requests.length, 0);
});
