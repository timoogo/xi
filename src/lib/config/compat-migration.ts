import { cp, mkdir, readFile, realpath } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { parseGenerator, serializeGenerator } from "../graph/format";
import { assertWithin, listDir, writeAtomic } from "../publications/vault";
import { locked } from "../topics/lock";
import { autonomyDomain } from "../xiagents/autonomy";
import { materializeAgentCompat, readAgentConfig } from "./agent-store";

export type CompatPlan = { agents: { id: string; handle: string; domains: string[] }[]; problems: string[] };

/** This plan is read-only; malformed files are reported and never repaired implicitly. */
export async function planCompat(root: string): Promise<CompatPlan> {
  const directory = join(root, "generators"), plan: CompatPlan = { agents: [], problems: [] };
  if (await assertWithin(root, directory) !== directory) throw new Error("Lien symbolique interdit.");
  for (const entry of await listDir(directory)) {
    if (entry.name.startsWith(".")) continue;
    if (entry.isSymbolicLink()) { plan.problems.push(`${entry.name} : lien symbolique interdit.`); continue; }
    if (!entry.isDirectory()) continue;
    const path = join(directory, entry.name, "index.md");
    try {
      if (await assertWithin(root, path) !== path) throw new Error("Lien symbolique interdit.");
      const parsed = parseGenerator(await readFile(path, "utf8"));
      if (!parsed || parsed.generator.slug !== entry.name) throw new Error("Générateur invalide.");
      if (!parsed.doc.has("editorial")) continue;
      const config = readAgentConfig(parsed.doc, autonomyDomain);
      if (!config.valid) throw new Error("Configuration illisible.");
      if (!config.baseline.includes(autonomyDomain.compat!.id)) plan.agents.push({ id: parsed.generator.id, handle: entry.name, domains: [autonomyDomain.namespace] });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") plan.problems.push(`${entry.name} : ${(error as Error).message}`);
    }
  }
  return plan;
}

/** Back up before writing. Stop web and worker before calling; interrupted runs are retryable. */
export async function applyCompat(root: string, backupDir: string) {
  const realRoot = await realpath(root), parent = await realpath(dirname(resolve(backupDir)));
  const target = join(parent, resolve(backupDir).split("/").at(-1)!);
  const outside = relative(realRoot, target);
  if (outside === "" || (outside !== ".." && !outside.startsWith("../"))) throw new Error("La sauvegarde doit être hors du vault.");
  const directory = join(realRoot, "generators");
  return locked(directory, async () => {
    const plan = await planCompat(realRoot);
    if (plan.problems.length) throw new Error(`Migration refusée : ${plan.problems.join(" ")}`);
    // mkdir without recursive deliberately fails if the requested backup already exists.
    await mkdir(target, { mode: 0o700 });
    await cp(directory, join(target, "generators"), { recursive: true, preserveTimestamps: true, errorOnExist: true, force: false });
    for (const agent of plan.agents) {
      const path = join(directory, agent.handle, "index.md");
      if (await assertWithin(realRoot, path) !== path) throw new Error("Lien symbolique interdit.");
      const parsed = parseGenerator(await readFile(path, "utf8"));
      if (!parsed || parsed.generator.id !== agent.id) throw new Error(`Générateur modifié : ${agent.handle}.`);
      if (materializeAgentCompat(parsed.doc, autonomyDomain)) await writeAtomic(path, serializeGenerator(parsed.generator, parsed.description, parsed.doc));
    }
    return { plan, backup: join(target, "generators") };
  });
}
