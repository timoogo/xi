"use client";

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { BloubLoader } from "@/components/bloub/bloub-loader";
import { DocumentLanguage } from "@/components/document-language";
import { ModeToggle } from "@/components/themes/toggle";
import { XiLogo } from "@/components/xi-logo";

/**
 * How long a wait must last before the page clears around the Bloub. A quick sign-in goes
 * straight to the dashboard without the interface flickering; nothing waits on this delay.
 */
const CLEAR_AFTER_MS = 150;

type Wait = { pending: boolean; report: (label: string | null) => void };
const AuthWait = createContext<Wait>({ pending: false, report: () => {} });

/**
 * Declares that an authentication form is waiting for the server (`label` is what screen
 * readers hear). While it waits, the page fades away around the Bloub, which takes the whole
 * screen; when it stops waiting (a refusal, an error), the page comes back around it.
 * Returns whether the shell is still waiting: the form is inert until then.
 */
export function useAuthWait(waiting: boolean, label: string) {
  const { pending, report } = useContext(AuthWait);
  useEffect(() => { report(waiting ? label : null); }, [waiting, label, report]);
  useEffect(() => () => report(null), [report]);
  return pending;
}

/**
 * Shared frame of the authentication pages: identity on the left (60 %), the form on the
 * right (40 %), stacked and compact on phones. One Bloub lives in the identity panel's open
 * band for the whole visit and becomes the loading screen while a form waits.
 */
export function AuthShell({ children }: { children: ReactNode }) {
  const [label, setLabel] = useState<string | null>(null);
  const [cleared, setCleared] = useState(false);
  const band = useRef<HTMLDivElement>(null);
  const pending = label !== null;

  useEffect(() => {
    if (!pending) { setCleared(false); return; }
    const timer = setTimeout(() => setCleared(true), CLEAR_AFTER_MS);
    return () => clearTimeout(timer);
  }, [pending]);

  return <AuthWait.Provider value={{ pending, report: setLabel }}>
    <div lang="en" data-auth-shell data-cleared={cleared} className="relative min-h-dvh overflow-hidden bg-background text-foreground">
      <DocumentLanguage lang="en" />
      {/* Announced once when the wait starts; silent otherwise. */}
      <p role="status" className="sr-only">{label ?? ""}</p>
      <div inert={pending} className={`grid min-h-dvh grid-rows-[auto_1fr] transition-opacity lg:grid-cols-[3fr_2fr] lg:grid-rows-none ${cleared ? "opacity-0 duration-500" : "opacity-100 duration-300"}`}>
        <section aria-label="Xi" className="flex flex-col lg:h-dvh">
          <header className="flex items-center gap-3 px-5 py-4 lg:px-10 lg:py-6">
            <XiLogo size={28} className="shrink-0" />
            <span aria-hidden className="font-mono text-xs uppercase tracking-[0.3em]">Xi</span>
          </header>
          {/* The Bloub's ground: nothing else is drawn here. */}
          <div ref={band} data-bloub-area className="h-36 shrink-0 lg:h-auto lg:flex-1" />
          <p className="px-5 py-5 text-[clamp(2.75rem,11vw,4rem)] font-black leading-[0.88] tracking-[-0.04em] lg:px-10 lg:py-10 lg:text-[clamp(4rem,7.2vw,8.5rem)]">
            Your space.<br /><mark className="mt-[0.06em] inline-block bg-highlight px-[0.06em] pb-[0.04em] text-highlight-foreground">Your rules.</mark>
          </p>
        </section>
        <main className="flex items-start justify-center px-5 py-8 lg:items-center lg:px-12 lg:py-10">
          <div className="w-full max-w-sm">{children}</div>
        </main>
      </div>
      <div className={`fixed right-4 top-3 z-30 transition-opacity lg:top-5 ${cleared ? "pointer-events-none opacity-0" : ""}`} inert={pending}>
        <ModeToggle />
      </div>
      <BloubLoader area={band} expanded={cleared} />
    </div>
  </AuthWait.Provider>;
}
