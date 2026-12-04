"use client";

import { useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";

export const RESET_PASSWORD_COMMAND = "pnpm auth:reset-password";

/**
 * Recovery is local-only: an administrator runs the reset command in a terminal on the Xi host.
 * This dialog only explains that; it calls no API and never runs anything.
 */
export function PasswordRecoveryDialog() {
  const [copied, setCopied] = useState(false);
  const command = useRef<HTMLElement>(null);
  const copy = async () => {
    try {
      // Absent outside a secure context (e.g. the instance opened through a LAN address), or refused.
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard API unavailable");
      await navigator.clipboard.writeText(RESET_PASSWORD_COMMAND);
      setCopied(true);
      toast.success("Command copied");
    } catch {
      // Selects the command so the usual copy shortcut works at once.
      const selection = window.getSelection();
      if (command.current && selection) { selection.removeAllRanges(); selection.selectAllChildren(command.current); }
      setCopied(false);
      toast.error("Could not copy: the command is selected, copy it manually.");
    }
  };
  return <Dialog onOpenChange={() => setCopied(false)}>
    <DialogTrigger asChild>
      <Button type="button" variant="link" size="sm" className="h-auto rounded-none p-0 text-muted-foreground underline underline-offset-4 hover:text-foreground focus-visible:ring-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground">Forgot password?</Button>
    </DialogTrigger>
    {/* No zoom with reduced motion: the dialog simply appears. */}
    <DialogContent className="rounded-none border-foreground/50 shadow-none motion-reduce:animate-none!">
      <DialogHeader>
        <DialogTitle className="text-2xl font-black tracking-[-0.03em]">Forgot password</DialogTitle>
        <DialogDescription>
          Xi runs entirely on your machine: there is no recovery by email. The administrator of this instance can set a new password by running this command in a terminal, at the root of the Xi project. Every session of the account is then signed out.
        </DialogDescription>
      </DialogHeader>
      <pre className="overflow-x-auto border border-foreground/50 px-3 py-2 font-mono text-sm"><code ref={command}>{RESET_PASSWORD_COMMAND}</code></pre>
      <DialogFooter>
        <Button type="button" variant="outline" className="rounded-none border-foreground/50 shadow-none" onClick={() => void copy()}>
          {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
          {copied ? "Command copied" : "Copy command"}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
