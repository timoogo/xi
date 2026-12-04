import { runWithTransaction } from "@better-auth/core/context";
import { getMigrations } from "better-auth/db/migration";
import type { createAuth } from "./auth";

/**
 * Administrator password reset, for local CLI use only (never exposed over HTTP).
 * Uses Better Auth's own primitives — configured hasher, internal adapter, adapter transaction — the
 * same way its `/reset-password` endpoint does, so the result is indistinguishable from a normal reset.
 */
type Auth = ReturnType<typeof createAuth>["auth"];

export type PasswordResetErrorCode = "database_not_migrated" | "account_not_found" | "no_password_credentials" | "invalid_password" | "confirmation_mismatch" | "aborted";

export class PasswordResetError extends Error {
  constructor(readonly code: PasswordResetErrorCode, message: string) {
    super(message);
  }
}

/** Refuses a database whose Better Auth schema is behind: the reset never migrates anything. Reads only. */
export async function assertMigrated(auth: Auth) {
  const { toBeCreated, toBeAdded } = await getMigrations(auth.options);
  if (toBeCreated.length || toBeAdded.length) {
    throw new PasswordResetError("database_not_migrated", "The database schema is not up to date: run `pnpm db:migrate` first. Nothing was changed.");
  }
}

/** Finds the account and checks it signs in with a password; changes nothing. */
async function credentialAccount(auth: Auth, email: string) {
  const context = await auth.$context;
  const found = await context.internalAdapter.findUserByEmail(email.trim());
  if (!found) throw new PasswordResetError("account_not_found", "No account matches this email address.");
  const account = await context.internalAdapter.findCredentialAccount(found.user.id);
  if (!account?.password) throw new PasswordResetError("no_password_credentials", "This account has no password credentials.");
  return { context, user: found.user };
}

function checkPassword(context: Awaited<Auth["$context"]>, password: string) {
  const { minPasswordLength, maxPasswordLength } = context.password.config;
  if (password.length < minPasswordLength || password.length > maxPasswordLength) {
    throw new PasswordResetError("invalid_password", `The password must be between ${minPasswordLength} and ${maxPasswordLength} characters long.`);
  }
}

/**
 * Replaces the password of the credential account and revokes every session of that user, in one
 * transaction: on any failure neither the password nor the sessions change. Other accounts are untouched.
 */
export async function resetPassword(auth: Auth, email: string, password: string) {
  const context = await auth.$context;
  checkPassword(context, password);
  const hash = await context.password.hash(password);
  return runWithTransaction(context.adapter, async () => {
    // Checked inside the transaction so the account cannot change between the check and the write.
    const { user } = await credentialAccount(auth, email);
    // Revoked first, as Better Auth does, so a failure never leaves the new password with old sessions.
    await context.internalAdapter.deleteUserSessions(user.id);
    await context.internalAdapter.updatePassword(user.id, hash);
    return { userId: user.id, email: user.email };
  });
}

export interface ResetPrompts {
  /** Visible input. */
  ask(question: string): Promise<string>;
  /** Masked input: the answer is never echoed. */
  askSecret(question: string): Promise<string>;
  /** Progress messages; never receives a password. */
  info(message: string): void;
}

/**
 * Interactive flow: every check happens before the single atomic write, and nothing is written
 * before the operator answers `yes` (the database must already be open without side effects).
 */
export async function interactiveReset(auth: Auth, prompts: ResetPrompts) {
  await assertMigrated(auth);
  const email = (await prompts.ask("Account email address: ")).trim();
  if (!email) throw new PasswordResetError("account_not_found", "An email address is required.");
  const { context } = await credentialAccount(auth, email); // early, friendly refusal before any secret is typed
  const password = await prompts.askSecret("New password: ");
  checkPassword(context, password);
  if (await prompts.askSecret("Confirm the password: ") !== password) {
    throw new PasswordResetError("confirmation_mismatch", "The passwords do not match. Nothing was changed.");
  }
  const answer = (await prompts.ask(`Reset the password of ${email} and revoke all of its sessions? (yes/no) `)).trim().toLowerCase();
  if (answer !== "yes") throw new PasswordResetError("aborted", "Cancelled. Nothing was changed.");
  const result = await resetPassword(auth, email, password);
  prompts.info(`Password reset for ${result.email}; existing sessions revoked.`);
  return result;
}
