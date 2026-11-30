import { accountResponse, body } from "@/lib/accounts/http";
import { getAppDatabase } from "@/lib/auth";
import { accountConfig } from "@/lib/config/account-store";
import { configDomain } from "@/lib/config/domains";
import { resolveSettings } from "@/lib/config/resolver";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string; ns: string }> }) {
  return accountResponse(request, async (accounts, owner) => {
    const { id, ns } = await params;
    const domain = configDomain(ns);
    const agent = await accounts.patchAgentConfig(owner, id, domain, await body(request, 4_000), { env: process.env });
    const account = accountConfig(getAppDatabase(), owner, domain);
    const installation = domain.installation?.(process.env) ?? {};
    return { namespace: domain.namespace, effective: resolveSettings(domain, { env: process.env, account, agent }), layers: { installation, account, agent } };
  });
}
