import { accountResponse } from "@/lib/accounts/http";
import { getAppDatabase } from "@/lib/auth";
import { TopicError } from "@/lib/topics/types";
import { taskExecution } from "@/lib/xiagents/task-execution";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  return accountResponse(request, async (accounts, owner) => {
    const { id } = await context.params;
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new TopicError("Tâche introuvable.", 404);
    return taskExecution(getAppDatabase(), owner, await accounts.watchAgents(), id);
  });
}
