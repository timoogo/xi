import { parseArgs } from "node:util";
import { openVault } from "../src/lib/publications/vault";
import { applyCompat, planCompat } from "../src/lib/config/compat-migration";

// Dry run by default. Apply only with the application and worker stopped and a fresh backup directory.
async function main() {
  const { values } = parseArgs({ options: { vault: { type: "string" }, apply: { type: "boolean", default: false }, backup: { type: "string" } } });
  const path = values.vault ?? process.env.XI_VAULT_PATH;
  if (!path) throw new Error("Vault introuvable : indiquez --vault ou XI_VAULT_PATH.");
  const { root } = await openVault(path);
  if (!values.apply) return console.log(JSON.stringify({ dryRun: true, ...await planCompat(root) }, null, 2));
  if (!values.backup) throw new Error("--apply exige --backup <dossier neuf hors du vault>.");
  console.log(JSON.stringify({ applied: true, ...await applyCompat(root, values.backup) }, null, 2));
}
main().catch(error => { console.error(error instanceof Error ? error.message : "Migration impossible."); process.exitCode = 1; });
