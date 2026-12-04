import type { Metadata } from "next";
import RegisterForm from "@/lib/forms/register";

export const metadata: Metadata = {
  title: "Xi | Register",
  description: "Join to our infinite world",
};

export default function RegisterPage() {
  return <RegisterForm />;
}
