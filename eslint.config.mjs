import { dirname } from "path";
import { fileURLToPath } from "url";
import { FlatCompat } from "@eslint/eslintrc";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const compat = new FlatCompat({
  baseDirectory: __dirname,
});

const eslintConfig = [
{
  ignores: [
    ".next/**",
    ".next-*/**",
    ".worktrees/**",
    "prototypes/**",
    "out/**",
    "build/**",
    "artifacts/**",
    "coverage/**",
    "next-env.d.ts",
  ],
},
	...compat.extends("next/core-web-vitals", "next/typescript"),
{
  files: ["src/**/*.{ts,tsx}", "scripts/**/*.ts"],
  rules: {
    "no-restricted-syntax": ["error", {
      // The server, the watch worker and scripts share one WAL database through separate connections.
      // A deferred transaction that reads before writing cannot take the write lock while another
      // connection holds it: SQLite fails at once with SQLITE_BUSY, without waiting for busy_timeout.
      selector: "CallExpression > CallExpression.callee[callee.property.name='transaction']",
      message: "Call db.transaction(fn).immediate() for a transaction that writes (.deferred() only for read-only ones).",
    }],
  },
},
];

export default eslintConfig;
