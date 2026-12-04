"use client";

import { ArrowRight } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition, type ComponentProps, type ReactNode } from "react";
import type { Control, FieldPath, FieldValues } from "react-hook-form";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { FormControl, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { useAuthWait } from "./auth-shell";

type AuthResult = { ok: true } | { ok: false; message: string };

/**
 * Submission of an authentication form. The wait lasts from the server action until the
 * dashboard is rendered: the navigation runs in a transition, so it stays pending until the
 * new route commits — and the dashboard shows as soon as it is ready. The session cookie set
 * by the action already invalidates the client router cache: no `router.refresh()`.
 * The wait starts when the values reach the server, not on the click: a form refused by its
 * own validation announces nothing and stays usable while the focus moves to the error.
 * After a refusal, `retry` runs once the form is usable again (to put the focus back).
 */
export function useAuthSubmit<T>({ action, label, success, fallback, retry }: {
  action: (values: T) => Promise<AuthResult>; label: string; success: string; fallback: string; retry: () => void;
}) {
  const router = useRouter();
  const [sending, setSending] = useState(false);
  const [opening, startOpening] = useTransition();
  const refused = useRef(false);
  const waiting = sending || opening;
  const pending = useAuthWait(waiting, label);
  useEffect(() => {
    if (waiting || pending || !refused.current) return;
    refused.current = false;
    retry();
  }, [waiting, pending, retry]);
  return { waiting, submit: async (values: T) => {
    setSending(true);
    try {
      const response = await action(values);
      if (response.ok) {
        toast.success(success);
        // Same batch as `setSending(false)`: the wait carries on without a gap.
        startOpening(() => router.replace("/dashboard"));
        return;
      }
      toast.error(response.message);
    } catch {
      toast.error(fallback);
    } finally {
      setSending(false);
    }
    refused.current = true;
  } };
}

/** A labelled field of an authentication form. */
export function AuthField<T extends FieldValues>({ control, name, label, ...input }: { control: Control<T>; name: FieldPath<T>; label: string } & Omit<ComponentProps<"input">, "name">) {
  return <FormField control={control} name={name} render={({ field }) => (
    <FormItem className="gap-2">
      <FormLabel className="font-mono text-xs uppercase tracking-[0.2em]">{label}</FormLabel>
      <FormControl>
        <Input {...input} {...field} className="h-12 rounded-none border-foreground/50 bg-transparent px-3 text-base shadow-none focus-visible:border-foreground focus-visible:ring-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground dark:bg-transparent" />
      </FormControl>
      <FormMessage />
    </FormItem>
  )} />;
}

export function AuthSubmit({ waiting, children, busy }: { waiting: boolean; children: ReactNode; busy: string }) {
  return <Button type="submit" disabled={waiting} className="h-12 w-full justify-between rounded-none px-4 text-sm font-bold uppercase tracking-[0.2em] shadow-none focus-visible:ring-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground">
    {waiting ? busy : children}<ArrowRight aria-hidden />
  </Button>;
}

/** Heading block of an authentication form: an index label, then the title. */
export function AuthHeading({ index, title }: { index: string; title: string }) {
  return <div className="mb-8">
    <p className="font-mono text-xs uppercase tracking-[0.3em] text-muted-foreground">{index}</p>
    <h1 className="mt-2 text-4xl font-black tracking-[-0.03em]">{title}</h1>
  </div>;
}
