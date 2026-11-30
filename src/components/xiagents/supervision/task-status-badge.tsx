import { Ban, CircleCheck, CircleX, Clock, Loader2, PauseCircle, TriangleAlert, type LucideIcon } from "lucide-react";
import { TASK_RESULT_LABELS, type TaskResultStateValue } from "@/lib/xiagents/supervision-shared";
import { cn } from "@/lib/utils";

/** Same conventions as the Konstruktor pipeline badges (CI style), with both themes. */
export const TASK_RESULT_STYLE: Record<TaskResultStateValue, { icon: LucideIcon; tone: string }> = {
  success: { icon: CircleCheck, tone: "text-emerald-700 dark:text-emerald-400" },
  warning: { icon: TriangleAlert, tone: "text-orange-700 dark:text-orange-400" },
  failed: { icon: CircleX, tone: "text-destructive" },
  running: { icon: Loader2, tone: "text-primary" },
  pending: { icon: Clock, tone: "text-muted-foreground" },
  held: { icon: PauseCircle, tone: "text-violet-700 dark:text-violet-400" },
  cancelled: { icon: Ban, tone: "text-muted-foreground" },
};

/** A state read from the network (execution projection): unknown values fall back to "pending". */
export const taskResultState = (value: string): TaskResultStateValue => Object.hasOwn(TASK_RESULT_STYLE, value) ? value as TaskResultStateValue : "pending";

/** Icon and label together: the colour is never the only signal. */
export function TaskStatusBadge({ state, label = TASK_RESULT_LABELS[state], className }: { state: TaskResultStateValue; label?: string; className?: string }) {
  const { icon: Icon, tone } = TASK_RESULT_STYLE[state] ?? TASK_RESULT_STYLE.pending;
  return <span data-result={state} className={cn("inline-flex shrink-0 items-center gap-1 font-medium", tone, className)}>
    <Icon aria-hidden className={cn("size-3.5", state === "running" && "animate-spin motion-reduce:animate-none")} />
    <span>{label}</span>
  </span>;
}
