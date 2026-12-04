"use client";

import Link from "next/link";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { AuthField, AuthHeading, AuthSubmit, useAuthSubmit } from "@/components/auth/auth-form";
import { Form } from "@/components/ui/form";
import { Register } from "../apis/auth";
import { registerSchema, type RegisterValues } from "../scheme/auth-scheme";

export default function RegisterForm() {
  const form = useForm<RegisterValues>({ resolver: zodResolver(registerSchema), defaultValues: { name: "", email: "", password: "", rePassword: "" } });
  const { waiting, submit } = useAuthSubmit({
    action: Register, label: "Creating your account…", success: "Account created!", fallback: "Unable to register. Please try again later.",
    retry: () => form.setFocus("email"),
  });

  return <>
    <AuthHeading index="02 — Join" title="Make it yours." />
    <Form {...form}>
      <form onSubmit={form.handleSubmit(submit)} className="space-y-4">
        <AuthField control={form.control} name="name" label="Name" type="text" autoComplete="name" />
        <AuthField control={form.control} name="email" label="Email" type="email" autoComplete="email" placeholder="you@example.com" />
        <AuthField control={form.control} name="password" label="Password" type="password" autoComplete="new-password" />
        <AuthField control={form.control} name="rePassword" label="Confirm password" type="password" autoComplete="new-password" />
        <AuthSubmit waiting={waiting} busy="Creating…">Create account</AuthSubmit>
      </form>
    </Form>
    <p className="mt-8 text-sm">
      Already have an account? <Link href="/auth/login" className="font-semibold underline underline-offset-4">Log in</Link>
    </p>
  </>;
}
