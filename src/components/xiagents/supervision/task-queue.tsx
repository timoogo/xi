"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { TASK_KIND_LABELS, TASK_STATE_LABELS, type SupervisionParams } from "@/lib/xiagents/supervision-shared";
import type { TaskView } from "@/lib/xiagents/tasks-view";

type Queue = { forecastAt: number; horizon: number; beyond: number; modelBusy: boolean; running: TaskView[]; pending: TaskView[]; held: TaskView[]; scheduled: TaskView[]; finished: TaskView[]; more: string | null; counts: Record<string, number> };
function when(value: number) { return new Intl.DateTimeFormat("fr-FR", { dateStyle: "short", timeStyle: "short" }).format(value); }

export function TaskQueue({ data, params, filterState }: { data: Queue; params: SupervisionParams; filterState?: string }) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [moving, setMoving] = useState<string | null>(null);
  async function act(id: string, body: unknown) {
    setError(null);
    const response = await fetch(`/api/xiagents/tasks/${encodeURIComponent(id)}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    if (!response.ok) { const result = await response.json().catch(() => ({})); setError(result.error ?? "La file a changé. Actualisez puis réessayez."); return; }
    router.refresh();
  }
  async function restore(scope: { scope: "all" } | { scope: "agent"; agentId: string }) {
    const response = await fetch("/api/xiagents/tasks/restore", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(scope) });
    if (!response.ok) { const result = await response.json().catch(() => ({})); setError(result.error ?? "Restauration impossible."); return; }
    router.refresh();
  }
  function moveBy(index: number, delta: -1 | 1) {
    const rows = visiblePending;
    const target = rows[index], anchor = rows[index + delta];
    if (!target || !anchor) return;
    void act(target.id, { action: "move", ...(delta < 0 ? { before: anchor.id } : { after: anchor.id }) });
  }
  const selected = (row: TaskView) => !filterState || row.status === filterState;
  const visibleRunning = data.running.filter(selected), visiblePending = data.pending.filter(selected), visibleHeld = data.held.filter(selected), visibleScheduled = data.scheduled.filter(selected), visibleFinished = data.finished.filter(selected);
  const sections: { title: string; rows: TaskView[]; sortable?: boolean }[] = [
    { title: "En cours", rows: visibleRunning }, { title: "À venir", rows: visiblePending, sortable: true },
    { title: "En pause", rows: visibleHeld }, { title: "Planifiées plus tard", rows: visibleScheduled }, { title: "Historique · 30 jours", rows: visibleFinished },
  ];
  function rowCard(row: TaskView, index: number, sortable: boolean) {
    const handleDrop = (event: React.DragEvent) => { event.preventDefault(); const id = event.dataTransfer.getData("text/plain"); if (id && id !== row.id) void act(id, { action: "move", before: row.id }); };
    return <li key={row.id} className="rounded-md border p-3" draggable={sortable && row.actions.includes("move")} onDragStart={event => { event.dataTransfer.setData("text/plain", row.id); setMoving(row.id); }} onDragEnd={() => setMoving(null)} onDragOver={event => event.preventDefault()} onDrop={handleDrop}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2"><strong>{row.position ? `${row.position}. ` : ""}{row.title}</strong><span className="rounded bg-muted px-2 py-0.5 text-xs">{TASK_KIND_LABELS[row.kind as keyof typeof TASK_KIND_LABELS] ?? row.kind}</span><span className="rounded bg-muted px-2 py-0.5 text-xs">{TASK_STATE_LABELS[row.status]}</span>{row.override?.rank !== null && row.override && <span className="text-xs font-medium">Ordre manuel</span>}{row.override?.priority && <span className="text-xs">Priorité : {row.override.priority} (calculée : {row.computed.priority})</span>}</div>
          <p className="mt-1 text-xs text-muted-foreground">Créée {when(row.createdAt)} · {row.attempts}/{row.maxAttempts} essais{row.status === "scheduled" ? ` · Pas avant ${when(row.runAfter)}` : ""}{row.lastError ? ` · ${row.lastError}` : ""}</p>
          {row.reasons.length > 0 && <details className="mt-1 text-xs"><summary className="cursor-pointer">Raison de l’ordre</summary><ul className="list-inside list-disc">{row.reasons.map(reason => <li key={reason.code}>{reason.label}</li>)}</ul></details>}
        </div>
        {row.actions.length > 0 && <div className="flex flex-wrap gap-1" aria-label={`Actions pour ${row.title}`}>
          {sortable && row.actions.includes("move") && <>
            <Button size="sm" variant="outline" aria-label={`En tête ${row.title}`} onClick={() => void act(row.id, { action: "top" })}>En tête</Button>
            <Button size="sm" variant="outline" aria-label={`Monter ${row.title}`} disabled={index === 0} onClick={() => moveBy(index, -1)}>Monter</Button>
            <Button size="sm" variant="outline" aria-label={`Descendre ${row.title}`} disabled={index === visiblePending.length - 1} onClick={() => moveBy(index, 1)}>Descendre</Button>
            <label className="sr-only" htmlFor={`task-priority-${row.id}`}>Priorité de {row.title}</label>
            <select id={`task-priority-${row.id}`} aria-label={`Priorité de ${row.title}`} className="h-8 rounded-md border bg-background px-2 text-sm" value={row.override?.priority ?? "normal"} onChange={event => void act(row.id, { action: "priority", value: event.target.value })}>
              <option value="low">Priorité basse</option><option value="normal">Priorité normale</option><option value="high">Priorité haute</option>
            </select>
          </>}
          {(row.actions.includes("hold") || row.actions.includes("release")) && <Button size="sm" variant="outline" onClick={() => void act(row.id, { action: row.status === "held" ? "release" : "hold" })}>{row.status === "held" ? "Reprendre" : "Pause"}</Button>}
          {row.actions.includes("restore") && <Button size="sm" variant="outline" onClick={() => void act(row.id, { action: "restore" })}>Restaurer</Button>}
          <Button size="sm" variant="destructive" onClick={() => { if (window.confirm("Annuler cette tâche ? Elle ne sera pas recréée avec la même clé pendant 30 jours.")) void act(row.id, { action: "cancel" }); }}>Annuler</Button>
          <span className="sr-only" aria-live="polite">{moving === row.id ? "Tâche sélectionnée pour déplacement." : ""}</span>
        </div>}
      </div>
    </li>;
  }
  return <div className="space-y-5">
    <div className="rounded-md bg-muted p-3 text-sm"><p>Ordre prévisionnel calculé à {when(data.forecastAt)}. De nouvelles tâches ou des changements d’état peuvent le modifier.</p><p>Prévision limitée aux {data.horizon} prochains démarrages{data.beyond ? ` · ${data.beyond} tâches au-delà` : ""}.</p>{data.modelBusy && <p>Le modèle local est occupé.</p>}</div>
    <div className="flex flex-wrap gap-2"><Button size="sm" variant="outline" onClick={() => router.refresh()}>Actualiser</Button>{params.agent && <Button size="sm" variant="outline" onClick={() => void restore({ scope: "agent", agentId: params.agent! })}>Restaurer l’ordre de l’agent</Button>}<Button size="sm" variant="outline" onClick={() => void restore({ scope: "all" })}>Restaurer toutes mes tâches</Button></div>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {sections.map(section => <section key={section.title} aria-labelledby={`tasks-${section.title}`} className="space-y-2"><h2 id={`tasks-${section.title}`} className="text-lg font-semibold">{section.title}</h2>{section.rows.length ? <ol className="space-y-2">{section.rows.map((row,index) => rowCard(row,index,!!section.sortable))}</ol> : <p className="text-sm text-muted-foreground">Aucune tâche.</p>}</section>)}
  </div>;
}
