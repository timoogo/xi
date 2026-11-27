import { accountResponse } from "@/lib/accounts/http";
import { getAppDatabase } from "@/lib/auth";
import { migrateWatchDecisions } from "@/lib/watch/publisher";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Durable decision history is private to the agent's owner, independently of job retention. */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return accountResponse(request, async (accounts, owner) => {
    const { id } = await params;
    await accounts.getOwned(owner, id);
    const db = getAppDatabase();
    migrateWatchDecisions(db);
    return { decisions: db.prepare("SELECT id, story_id AS storyId, draft_id AS publicationId, lane, outcome, reason, visibility, at FROM watch_decision_history WHERE owner = ? AND agent_id = ? ORDER BY at DESC, id DESC LIMIT 1000").all(owner, id) };
  });
}
