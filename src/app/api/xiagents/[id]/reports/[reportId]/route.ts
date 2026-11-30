import { accountResponse } from "@/lib/accounts/http";
import { getAppDatabase } from "@/lib/auth";
import { TopicError } from "@/lib/topics/types";
import { deleteAgentReport } from "@/lib/xiagents/reports";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string; reportId: string }> }) {
  return accountResponse(request, async (accounts, owner) => {
    const { id, reportId } = await params;
    await accounts.getOwned(owner, id);
    if (!deleteAgentReport(getAppDatabase(), owner, id, reportId)) throw new TopicError("Rapport introuvable.", 404);
    return { deleted: true };
  });
}
