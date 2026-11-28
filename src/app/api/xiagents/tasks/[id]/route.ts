import { accountResponse, body } from "@/lib/accounts/http";
import { getAppDatabase } from "@/lib/auth";
import { TopicError } from "@/lib/topics/types";
import { actOnTask } from "@/lib/xiagents/tasks";

export const runtime = "nodejs";
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  return accountResponse(request, async (accounts, owner) => {
    const [{ id }, input, agents] = await Promise.all([context.params, body(request, 4_096), accounts.watchAgents()]);
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new TopicError("Tâche introuvable.", 404);
    return { task: actOnTask(getAppDatabase(), owner, owner, agents, id, input) };
  });
}
