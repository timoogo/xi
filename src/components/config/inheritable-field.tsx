"use client";

import { useId, type ReactNode } from "react";

type Origin = "native" | "installation" | "account" | "agent";

const ORIGIN_LABEL: Record<Origin, string> = {
  native: "Natif",
  installation: "Installation",
  account: "Compte",
  agent: "Agent",
};

/**
 * Wraps an input or select controlled by its caller. The control receives an id and
 * description id so its label and inheritance information remain accessible.
 */
export function InheritableField({ label, origin, inherited, bounded, compatibility, overridden, disabled, onRestore, children }: {
  label: string;
  origin: Origin;
  inherited?: { value: string; origin: Origin } | null;
  bounded?: { value: string; source: string } | null;
  compatibility?: boolean;
  overridden: boolean;
  disabled?: boolean;
  onRestore: () => void;
  children: (props: { id: string; "aria-describedby": string }) => ReactNode;
}) {
  const id = useId();
  const descriptionId = `${id}-description`;
  return <div className="grid gap-1">
    <div className="flex flex-wrap items-center gap-2">
      <label htmlFor={id} className="text-sm font-medium">{label}</label>
      <span className="rounded border px-1.5 py-0.5 text-xs">{ORIGIN_LABEL[origin]}</span>
    </div>
    {children({ id, "aria-describedby": descriptionId })}
    <div id={descriptionId} className="text-xs text-muted-foreground">
      {inherited && <p>Hérité : {inherited.value} ({ORIGIN_LABEL[inherited.origin]}).</p>}
      {bounded && <p>Limité à {bounded.value} par l’installation ({bounded.source}).</p>}
      {compatibility && <p>Comportement d’avant conservé.</p>}
    </div>
    {overridden && <button type="button" className="w-fit text-sm underline focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50" disabled={disabled} onClick={onRestore}>Rétablir l’héritage<span className="sr-only"> pour {label}</span></button>}
  </div>;
}
