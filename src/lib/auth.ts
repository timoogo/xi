import { migrateAvatarPreferences } from "./avatar-preferences";
import { betterAuth } from "better-auth";
import { nextCookies } from "better-auth/next-js";
import Database from "better-sqlite3";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

/** A configuration error: its message is safe to show (it never contains a secret). */
export class AuthConfigError extends Error {}

function authSettings() {
  const secret = process.env.BETTER_AUTH_SECRET;
  const baseURL = process.env.BETTER_AUTH_URL;
  if (!secret || secret.length < 32) throw new AuthConfigError("BETTER_AUTH_SECRET must contain at least 32 characters.");
  if (!baseURL) throw new AuthConfigError("BETTER_AUTH_URL is required.");
  let url: URL;
  try { url = new URL(baseURL); } catch { throw new AuthConfigError("BETTER_AUTH_URL must be a valid URL."); }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) {
    throw new AuthConfigError("BETTER_AUTH_URL must use HTTPS except on localhost.");
  }
  return { secret, url, databasePath: resolve(process.env.AUTH_DATABASE_PATH || "./data/xi-auth.sqlite") };
}

function buildAuth(database: Database.Database, { secret, url }: { secret: string; url: URL }) {
  return betterAuth({
    appName: "Xi",
    baseURL: url.origin,
    secret,
    database,
    emailAndPassword: { enabled: true, autoSignIn: true, minPasswordLength: 8, maxPasswordLength: 128 },
    session: { expiresIn: 60 * 60 * 24 * 7, updateAge: 60 * 60 * 24, cookieCache: { enabled: false } },
    advanced: { cookiePrefix: "xi" },
    rateLimit: { enabled: true, storage: "database" },
    telemetry: { enabled: false },
    plugins: [nextCookies()],
  });
}

/** The application's instance: creates the database if needed and brings its local schema up to date. */
export function createAuth() {
  const settings = authSettings();
  mkdirSync(dirname(settings.databasePath), { recursive: true, mode: 0o700 });
  const database = new Database(settings.databasePath);
  database.pragma("journal_mode = WAL");
  database.pragma("foreign_keys = ON");
  database.pragma("busy_timeout = 5000");
  migrateAvatarPreferences(database);
  return { auth: buildAuth(database, settings), database };
}

/**
 * For maintenance commands: the existing database, opened as it is. Nothing is created or changed
 * by opening it — no directory, file, journal mode or schema — so a command can check everything
 * and only write once its operator has confirmed.
 */
export function openExistingAuth() {
  const settings = authSettings();
  if (!existsSync(settings.databasePath)) throw new AuthConfigError(`No database at ${settings.databasePath}. Check AUTH_DATABASE_PATH.`);
  let database: Database.Database;
  try {
    database = new Database(settings.databasePath, { fileMustExist: true });
    database.pragma("foreign_keys = ON");
    database.pragma("busy_timeout = 5000");
    database.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get();
  } catch {
    throw new AuthConfigError(`${settings.databasePath} cannot be opened as a SQLite database.`);
  }
  return { auth: buildAuth(database, settings), database };
}

// Lazy initialization keeps builds independent of runtime secrets and databases.
const authGlobal = globalThis as typeof globalThis & { xiAuth?: ReturnType<typeof createAuth> };
export function getAuth() {
  authGlobal.xiAuth ??= createAuth();
  return authGlobal.xiAuth.auth;
}

/** The same SQLite connection also holds the publication index. */
export function getAppDatabase() {
  authGlobal.xiAuth ??= createAuth();
  return authGlobal.xiAuth.database;
}
