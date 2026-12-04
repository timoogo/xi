import { headers } from "next/headers";
import { redirect } from "next/navigation";
import type { ReactNode } from "react";
import { AuthShell } from "@/components/auth/auth-shell";
import { getAuth } from "@/lib/auth";

/** Authentication pages share one frame (and one living Bloub); a signed-in visitor goes straight to the dashboard. */
export default async function AuthLayout({ children }: { children: ReactNode }) {
  const session = await getAuth().api.getSession({ headers: await headers() });
  if (session) redirect("/dashboard");
  return <AuthShell>{children}</AuthShell>;
}
