"use client";

import { useState } from "react";
import type { AgentReport } from "@/lib/xiagents/reports";

export function ReportList({ agentId, initial }: { agentId: string; initial: AgentReport[] }) {
  const [reports, setReports] = useState(initial);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  async function remove(id: string) {
    setBusy(id); setError("");
    try {
      const response = await fetch(`/api/xiagents/${encodeURIComponent(agentId)}/reports/${encodeURIComponent(id)}`, { method: "DELETE" });
      if (!response.ok) throw new Error();
      setReports(current => current.filter(report => report.id !== id));
    } catch { setError("Impossible de supprimer le rapport. Réessayez."); }
    finally { setBusy(null); }
  }
  return <div className="space-y-4">
    <p>Ces rapports sont conservés jusqu’à leur suppression manuelle.</p>
    {error && <p role="alert">{error}</p>}
    {!reports.length && <p>Aucun rapport disponible.</p>}
    {reports.map(report => <article key={report.id} className="space-y-2 rounded-xl border p-4">
      <h2 className="font-semibold">Analyse de connaissances · {new Date(report.createdAt).toLocaleString("fr-FR")}</h2>
      <p>{report.data.summary}</p>
      {report.publicationId && <p>Publication : <a className="underline" href={`/dashboard/publications/${encodeURIComponent(report.publicationId)}`}>{report.publicationId}</a></p>}
      {!!report.data.sources.length && <details><summary>Sources et preuves</summary><ul className="list-inside list-disc">{report.data.sources.map((source, index) => <li key={index}>{source.publisher ?? source.title} — {source.url ? <a className="break-all underline" href={source.url} rel="noreferrer noopener">{source.title}</a> : source.title}{source.claims.length > 0 && <ul className="pl-4">{source.claims.map((claim, i) => <li key={i}>« {claim} »</li>)}</ul>}</li>)}</ul></details>}
      <button type="button" className="underline focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50" disabled={busy !== null} onClick={() => void remove(report.id)} aria-label={`Supprimer le rapport du ${new Date(report.createdAt).toLocaleString("fr-FR")}`}>{busy === report.id ? "Suppression…" : "Supprimer le rapport"}</button>
    </article>)}
  </div>;
}
