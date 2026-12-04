"use client";

import Link from "next/link";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { AuthField, AuthHeading, AuthSubmit, useAuthSubmit } from "@/components/auth/auth-form";
import { Form } from "@/components/ui/form";
import { PasswordRecoveryDialog } from "@/components/password-recovery-dialog";
import { logIn } from "../apis/auth";
import { loginSchema, type LoginValues } from "../scheme/auth-scheme";

export default function LoginForm() {
  const form = useForm<LoginValues>({ resolver: zodResolver(loginSchema), defaultValues: { email: "", password: "" } });
  const { waiting, submit } = useAuthSubmit({
    action: logIn, label: "Signing in…", success: "Login successful!", fallback: "Something went wrong. Please try again later.",
    retry: () => form.setFocus("password"),
  });

  return <>
    <AuthHeading index="01 — Sign in" title="Welcome back." />
    <Form {...form}>
      <form onSubmit={form.handleSubmit(submit)} className="space-y-5">
        <AuthField control={form.control} name="email" label="Email" type="email" autoComplete="email" placeholder="you@example.com" />
        <AuthField control={form.control} name="password" label="Password" type="password" autoComplete="current-password" />
        <div className="-mt-2 flex justify-end"><PasswordRecoveryDialog /></div>
        <AuthSubmit waiting={waiting} busy="Logging in…">Log in</AuthSubmit>
      </form>
    </Form>
    <p className="mt-8 text-sm">
      No account yet? <Link href="/auth/register" className="font-semibold underline underline-offset-4">Create one</Link>
    </p>
  </>;
}
