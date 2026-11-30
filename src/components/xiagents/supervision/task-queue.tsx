"use client";

import { useRouter } from "next/navigation";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { AlertCircle, ArrowDown, ArrowUp, Clock3, ListOrdered, MoreHorizontal, RefreshCw, Search } from "lucide-react";
import { BloubAvatar } from "@/components/bloub/bloub-avatar";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { TASK_KIND_LABELS, TASK_RESULT_LABELS, TASK_STATE_LABELS, supervisionHref, type SupervisionParams } from "@/lib/xiagents/supervision-shared";
import type { XiAgentBloub } from "@/lib/xiagents/avatar";
import type { TaskView } from "@/lib/xiagents/tasks-view";
import { TaskExecutionDialog } from "./task-execution-dialog";
import { TaskStatusBadge } from "./task-status-badge";

type Queue = { forecastAt: number; horizon: number; beyond: number; modelBusy: boolean; running: TaskView[]; pending: TaskView[]; held: TaskView[]; scheduled: TaskView[]; finished: TaskView[]; more: string | null; counts: Record<string, number> };
type Agent = { value: string; label: string; bloub?: XiAgentBloub };
type Category = "all" | "attention" | "queue" | "finished";
const CATEGORIES: { value: Category; label: string }[] = [
  { value: "all", label: "Toutes" }, { value: "attention", label: "Attention" },
  { value: "queue", label: "File d’attente" }, { value: "finished", label: "Terminées" },
];
function when(value: number) { return new Intl.DateTimeFormat("fr-FR", { dateStyle: "short", timeStyle: "short" }).format(value); }

export function TaskQueue({ data, params, filterState, agents }: { data: Queue; params: SupervisionParams; filterState?: string; agents: Agent[] }) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [moving, setMoving] = useState<string | null>(null);
  const [category, setCategory] = useState<Category>(params.before ? "finished" : "all");
  const [search, setSearch] = useState("");
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  async function act(id: string, body: unknown) {
    setError(null);
    try {
      const response = await fetch(`/api/xiagents/tasks/${encodeURIComponent(id)}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      if (!response.ok) { const result = await response.json().catch(() => ({})); setError(result.error ?? "La file a changé. Actualisez puis réessayez."); return; }
      router.refresh();
    } catch { setError("Action impossible. Vérifiez la connexion puis réessayez."); }
  }
  async function restore(scope: { scope: "all" } | { scope: "agent"; agentId: string }) {
    setError(null);
    try {
      const response = await fetch("/api/xiagents/tasks/restore", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(scope) });
      if (!response.ok) { const result = await response.json().catch(() => ({})); setError(result.error ?? "Restauration impossible."); return; }
      router.refresh();
    } catch { setError("Restauration impossible. Vérifiez la connexion puis réessayez."); }
  }
  const selected = (row: TaskView) => !filterState || row.status === filterState;
  const running = data.running.filter(selected), pending = data.pending.filter(selected), held = data.held.filter(selected), scheduled = data.scheduled.filter(selected), finished = data.finished.filter(selected);
  // Only what still needs someone: errors superseded by a later success, or best-effort misses, are not listed.
  const attention = finished.filter(row => row.result.attention);
  const attentionFailed = attention.filter(row => row.result.state === "failed").length;
  const allRows = [...running, ...pending, ...held, ...scheduled, ...finished];
  const selectedTask = allRows.find(row => row.id === selectedId) ?? null;
  const agentFor = (row: TaskView) => agents.find(agent => agent.value === row.agentId);
  const agentLabel = (row: TaskView) => row.agentId ? agentFor(row)?.label ?? "ΞAgent indisponible" : "Instance";
  function moveBy(row: TaskView, delta: -1 | 1) {
    const index = pending.findIndex(item => item.id === row.id);
    const anchor = pending[index + delta];
    if (index < 0 || !anchor) return;
    void act(row.id, { action: "move", ...(delta < 0 ? { before: anchor.id } : { after: anchor.id }) });
  }
  const selectedStatus = selectedTask?.status;
  useEffect(() => {
    if (!selectedId || !selectedStatus || !["running", "pending", "scheduled"].includes(selectedStatus)) return;
    const timer = window.setInterval(() => router.refresh(), 10000);
    return () => window.clearInterval(timer);
  }, [selectedId, selectedStatus, router]);
  const categoryRows = category === "all" ? [...running, ...pending, ...held, ...scheduled, ...(filterState && ["done", "cancelled"].includes(filterState) ? finished : attention)] : category === "attention" ? attention : category === "queue" ? [...pending, ...held, ...scheduled] : finished;
  const query = search.trim().toLocaleLowerCase("fr");
  const rows = categoryRows.filter(row => !query || [row.title, agentLabel(row), TASK_KIND_LABELS[row.kind as keyof typeof TASK_KIND_LABELS] ?? row.kind, TASK_STATE_LABELS[row.status], TASK_RESULT_LABELS[row.result.state]].some(value => value.toLocaleLowerCase("fr").includes(query)));
  function rowActions(row: TaskView) {
    const index = pending.findIndex(item => item.id === row.id);
    const sortable = index !== -1;
    const priority = row.override?.priority;
    return row.actions.length > 0 && <div className="mt-2 flex flex-wrap items-center gap-1" role="group" aria-label={`Actions pour ${row.title}`}>
        {sortable && row.actions.includes("move") && <>
          <Button size="icon" variant="ghost" className="size-8" title="Monter" aria-label={`Monter ${row.title}`} disabled={index === 0} onClick={() => moveBy(row, -1)}><ArrowUp /></Button>
          <Button size="icon" variant="ghost" className="size-8" title="Descendre" aria-label={`Descendre ${row.title}`} disabled={index === pending.length - 1} onClick={() => moveBy(row, 1)}><ArrowDown /></Button>
        </>}
        <DropdownMenu>
          <DropdownMenuTrigger asChild><Button size="icon" variant="ghost" className="size-8" title="Autres actions" aria-label={`Autres actions pour ${row.title}`}><MoreHorizontal /></Button></DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            {sortable && row.actions.includes("top") && <DropdownMenuItem onSelect={() => void act(row.id, { action: "top" })}>En tête</DropdownMenuItem>}
            {sortable && row.actions.includes("priority") && <><DropdownMenuLabel>Priorité</DropdownMenuLabel><DropdownMenuRadioGroup value={priority ?? "normal"} onValueChange={value => void act(row.id, { action: "priority", value })}>
              <DropdownMenuRadioItem value="low">Basse</DropdownMenuRadioItem><DropdownMenuRadioItem value="normal">Normale</DropdownMenuRadioItem><DropdownMenuRadioItem value="high">Haute</DropdownMenuRadioItem>
            </DropdownMenuRadioGroup><DropdownMenuSeparator /></>}
            {row.actions.includes("hold") && <DropdownMenuItem onSelect={() => void act(row.id, { action: "hold" })}>Pause</DropdownMenuItem>}
            {row.actions.includes("release") && <DropdownMenuItem onSelect={() => void act(row.id, { action: "release" })}>Reprendre</DropdownMenuItem>}
            {row.actions.includes("restore") && <DropdownMenuItem onSelect={() => void act(row.id, { action: "restore" })}>Restaurer</DropdownMenuItem>}
            {row.actions.includes("cancel") && <DropdownMenuItem variant="destructive" onSelect={() => { if (window.confirm("Annuler cette tâche ? Elle ne sera pas recréée avec la même clé pendant 30 jours.")) void act(row.id, { action: "cancel" }); }}>Annuler</DropdownMenuItem>}
          </DropdownMenuContent>
        </DropdownMenu>
        <span className="sr-only" aria-live="polite">{moving === row.id ? "Tâche sélectionnée pour déplacement." : ""}</span>
      </div>;
  }
  function rowCard(row: TaskView) {
    const index = pending.findIndex(item => item.id === row.id);
    const sortable = index !== -1;
    const handleDrop = (event: React.DragEvent) => { event.preventDefault(); const id = event.dataTransfer.getData("text/plain"); if (id && id !== row.id) void act(id, { action: "move", before: row.id }); };
    const priority = row.override?.priority;
    const priorityLabel = priority ? ({ low: "basse", normal: "normale", high: "haute" } as const)[priority] : `calculée (${row.computed.priority})`;
    const agent = agentFor(row);
    return <li key={row.id} className="min-w-0 p-3" draggable={sortable && row.actions.includes("move")} onDragStart={event => { event.dataTransfer.setData("text/plain", row.id); setMoving(row.id); }} onDragEnd={() => setMoving(null)} onDragOver={event => { if (sortable) event.preventDefault(); }} onDrop={sortable ? handleDrop : undefined}>
      <div className="flex min-w-0 items-start gap-3">
        {agent?.bloub && <BloubAvatar config={agent.bloub.config} activity={agent.bloub.activity} size={36} label={`Bloub de ${agent.label}`} aria-hidden="true" />}
        <div className="min-w-0 flex-1 space-y-1">
          <p className="text-xs font-medium text-muted-foreground">{agentLabel(row)}</p>
          <button type="button" className="block max-w-full cursor-pointer break-words text-left text-sm font-semibold hover:underline focus-visible:rounded focus-visible:outline-2 focus-visible:outline-ring [overflow-wrap:anywhere]" onClick={event => { triggerRef.current = event.currentTarget; setSelectedId(row.id); }}>{row.title}</button>
          <p className="break-words text-xs text-muted-foreground [overflow-wrap:anywhere]"><TaskStatusBadge state={row.result.state} /> · {TASK_KIND_LABELS[row.kind as keyof typeof TASK_KIND_LABELS] ?? row.kind} · Priorité {priorityLabel}</p>
          <p className="text-xs text-muted-foreground">{row.position ? `Position prévisionnelle ${row.position}` : row.status === "scheduled" ? `Pas avant ${when(row.runAfter)}` : row.status === "done" || row.status === "failed" || row.status === "cancelled" ? `Mise à jour ${when(row.updatedAt)}` : `Créée ${when(row.createdAt)}`}</p>
          {(row.result.state === "failed" || row.result.state === "warning") && <p className="break-words text-xs text-muted-foreground [overflow-wrap:anywhere]">{row.result.reason}</p>}
        </div>
      </div>
      {rowActions(row)}
    </li>;
  }
  return <div className="min-w-0 space-y-5">
    <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,9rem),1fr))] gap-2">
      <div className="rounded-xl border p-3"><p className="flex items-center gap-2 text-xs text-muted-foreground"><Clock3 className="size-4" /> En cours</p><p className="mt-1 text-2xl font-semibold tabular-nums">{running.length}</p></div>
      <div className="rounded-xl border p-3"><p className="flex items-center gap-2 text-xs text-muted-foreground"><ListOrdered className="size-4" /> Dans la file d’attente</p><p className="mt-1 text-2xl font-semibold tabular-nums">{pending.length}</p></div>
      <button type="button" onClick={() => setCategory("attention")} className="cursor-pointer rounded-xl border p-3 text-left hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"><span className="flex items-center gap-2 text-xs text-muted-foreground"><AlertCircle className="size-4" /> Attention</span><span className="mt-1 block text-2xl font-semibold tabular-nums">{attention.length}</span><span className="text-xs text-muted-foreground">{attention.length ? `${attentionFailed} échouée${attentionFailed > 1 ? "s" : ""} · ${attention.length - attentionFailed} terminée${attention.length - attentionFailed > 1 ? "s" : ""} avec erreur` : "Aucune intervention requise"}{data.more ? " sur cette page" : ""}</span></button>
    </div>
    <section aria-labelledby="task-activity" className="min-w-0 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2"><h3 id="task-activity" className="font-semibold">Activité des ΞAgents</h3><Button size="sm" variant="ghost" onClick={() => router.refresh()}><RefreshCw />Actualiser</Button></div>
      <div className="flex flex-wrap gap-1" aria-label="Catégories de tâches">{CATEGORIES.map(item => <Button key={item.value} type="button" size="sm" variant={category === item.value ? "secondary" : "ghost"} aria-pressed={category === item.value} onClick={() => setCategory(item.value)}>{item.label}</Button>)}</div>
      <div className="relative"><Search aria-hidden="true" className="pointer-events-none absolute left-3 top-2.5 size-4 text-muted-foreground" /><Input aria-label="Rechercher une tâche" placeholder="Rechercher une activité" className="pl-9" value={search} onChange={event => setSearch(event.target.value)} /></div>
      {error && <p role="alert" className="break-words text-sm text-destructive">{error}</p>}
      {rows.length ? <ol aria-label="Activités" className="min-w-0 divide-y rounded-xl border">{rows.map(rowCard)}</ol> : <p className="rounded-xl border border-dashed p-6 text-center text-sm text-muted-foreground">Aucune tâche pour cette sélection.</p>}
      {data.more && (category === "finished" || category === "attention") && <Link className="inline-block text-sm underline" href={supervisionHref(params, { before: data.more })}>Voir les pages d’historique précédentes</Link>}
      <details className="text-xs text-muted-foreground"><summary className="cursor-pointer">Prévision et restauration de l’ordre</summary><div className="mt-2 space-y-2"><p>Prévision calculée à {when(data.forecastAt)}, limitée aux {data.horizon} prochains démarrages{data.beyond ? ` · ${data.beyond} tâches au-delà` : ""}.{data.modelBusy ? " Le modèle local est occupé." : ""}</p><div className="flex flex-wrap gap-2">{params.agent && <Button size="sm" variant="outline" onClick={() => void restore({ scope: "agent", agentId: params.agent! })}>Restaurer l’ordre de l’agent</Button>}<Button size="sm" variant="outline" onClick={() => void restore({ scope: "all" })}>Restaurer toutes mes tâches</Button></div></div></details>
    </section>
    {selectedTask && <TaskExecutionDialog task={selectedTask} open={!!selectedId} onOpenChange={open => { if (!open) setSelectedId(null); }} agentLabel={agentLabel(selectedTask)} onReturnFocus={() => triggerRef.current?.focus()} actions={rowActions(selectedTask)} />}
  </div>;
}
