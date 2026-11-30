import { notFound } from "next/navigation";
import { PageHeader } from "@/components/page-header";
import { ReportList } from "@/components/xiagents/report-list";
import { getAccountStore } from "@/lib/accounts/server";
import { getAppDatabase } from "@/lib/auth";
import { getCurrentUser } from "@/lib/current-user";
import { TopicError } from "@/lib/topics/types";
import { agentReports } from "@/lib/xiagents/reports";

export const metadata = { title: "Ξ | Rapports" };
export const dynamic = "force-dynamic";

export default async function ReportsPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await getCurrentUser();
  const { id } = await params;
  await (await getAccountStore()).getOwned(user.id, id).catch(error => { if (error instanceof TopicError && error.status === 404) notFound(); throw error; });
  return <><PageHeader title="Rapports" back={{ href: `/dashboard/xiagents/${id}`, label: "Retour au ΞAgent" }} /><div className="p-4 pb-24 text-sm"><ReportList agentId={id} initial={agentReports(getAppDatabase(), user.id, id)} /></div></>;
}
