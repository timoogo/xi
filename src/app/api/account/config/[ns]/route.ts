import { accountResponse, body } from "@/lib/accounts/http";
import { getAppDatabase } from "@/lib/auth";
import { patchAccountConfig } from "@/lib/config/account-store";
import { configDomain } from "@/lib/config/domains";
import { resolveSettings } from "@/lib/config/resolver";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function PATCH(request: Request, { params }: { params: Promise<{ ns: string }> }) {
  return accountResponse(request, async (_, owner) => {
    const domain = configDomain((await params).ns);
    const account = patchAccountConfig(getAppDatabase(), owner, domain, await body(request, 4_000), { env: process.env });
    const installation = domain.installation?.(process.env) ?? {};
    return { namespace: domain.namespace, effective: resolveSettings(domain, { env: process.env, account }), layers: { installation, account } };
  });
}
