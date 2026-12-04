import type { Metadata } from "next";
import LoginForm from "@/lib/forms/login";

export const metadata: Metadata = {
  title: "Xi | Login",
  description: "Welcome back !",
};

export default function LoginPage() {
  return <LoginForm />;
}
