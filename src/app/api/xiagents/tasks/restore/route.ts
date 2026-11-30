import { accountResponse, body } from "@/lib/accounts/http";
import { getAppDatabase } from "@/lib/auth";
import { restoreTaskOverrides } from "@/lib/xiagents/tasks";

export const runtime = "nodejs";
export async function POST(request: Request) {
  return accountResponse(request, async (accounts, owner) => {
    const [input, agents] = await Promise.all([body(request, 4_096), accounts.watchAgents()]);
    return restoreTaskOverrides(getAppDatabase(), owner, owner, agents, input);
  });
}
