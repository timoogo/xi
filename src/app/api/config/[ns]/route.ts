import { accountResponse } from "@/lib/accounts/http";
import { getAppDatabase } from "@/lib/auth";
import { accountConfig } from "@/lib/config/account-store";
import { configDomain, formatDomain, llmOptionsDomain } from "@/lib/config/domains";
import { resolveSettings } from "@/lib/config/resolver";
import { createLLMRuntime } from "@/lib/llm/server";
import { inferenceConfigFromEnv } from "@/lib/watch/inference";
import { ownerFormat } from "@/lib/watch/format-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request, { params }: { params: Promise<{ ns: string }> }) {
  return accountResponse(request, async (accounts, owner) => {
    const ns = (await params).ns;
    const db = getAppDatabase();
    const agentId = new URL(request.url).searchParams.get("agent");
    if (ns === "format") {
      const accountFormat = ownerFormat(db, owner);
      const account = { values: accountFormat.revision ? accountFormat.format : {}, valid: accountFormat.valid, revision: accountFormat.revision };
      const watch = agentId === null ? null : await accounts.watchPolicy(owner, agentId);
      const agent = watch ? { values: watch.policy.format ?? {}, valid: watch.valid, revision: watch.revision, baseline: [] } : undefined;
      return { namespace: ns, effective: resolveSettings(formatDomain, { account, agent }), layers: { installation: {}, account, ...(agent ? { agent } : {}) } };
    }
    if (ns === "llm.options") {
      const settings = agentId === null ? null : await accounts.llm(owner, agentId);
      const llm = createLLMRuntime({ db });
      const selectedId = settings?.config.instanceId ?? llm.store.settings(owner).defaultInstanceId;
      const instance = selectedId ? llm.store.get(owner, selectedId) : null;
      // Do not fall back from a missing/disabled selected instance to the installation.
      const account = { values: instance?.options ?? {}, valid: selectedId ? !!instance?.enabled : true, ...(instance ? { via: `instance:${instance.key}` } : {}) };
      let timeoutMs: number | undefined;
      if (!selectedId && llm.environment().configured) timeoutMs = inferenceConfigFromEnv(process.env)?.timeoutMs;
      const domain = { ...llmOptionsDomain, installation: () => ({ defaults: timeoutMs === undefined ? {} : { timeoutMs } }) };
      const agent = settings ? { values: settings.config.options, valid: settings.valid, revision: settings.revision, baseline: [] } : undefined;
      const installation = domain.installation();
      return { namespace: ns, effective: resolveSettings(domain, { account, agent }), layers: { installation, account, ...(agent ? { agent } : {}) } };
    }
    const domain = configDomain(ns);
    const account = accountConfig(db, owner, domain);
    const agent = agentId === null ? undefined : await accounts.agentConfig(owner, agentId, domain);
    const installation = domain.installation?.(process.env) ?? {};
    return { namespace: domain.namespace, effective: resolveSettings(domain, { env: process.env, account, agent }), layers: { installation, account, ...(agent ? { agent } : {}) } };
  });
}
