import type Database from "better-sqlite3";
import { z } from "zod";
import { normalizeTag } from "../search/query";
import { conceptKey } from "../search/text";
import { askJson, InferenceConfigError, InferenceOutputError } from "../watch/inference";
import type { SystemTask } from "../system-agents/tasks";
import { assess, explicitConcepts, topicKeys, typeCue } from "../topics/discovery";
import { KNOWLEDGE_SYSTEM, knowledgeAnswerSchema, screenKnowledge } from "./extraction";
import type { PublicationStore } from "../publications/store";
import type { TopicStore } from "../topics/store";
import { humanDecision } from "../topics/relations";
import { saveAgentReport } from "../xiagents/reports";
import { observeBinding } from "../watch/events";
import { step, stepOutcome } from "../watch/steps";

/** Private provenance index; concepts and relations themselves remain in the existing topic stores. */
export function migrateAgentKnowledge(db: Database.Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS xi_agent_knowledge (owner TEXT NOT NULL, agent TEXT NOT NULL, publication TEXT NOT NULL, revision TEXT NOT NULL, topic TEXT NOT NULL, excerpt TEXT NOT NULL, PRIMARY KEY (owner, agent, publication, topic));
    CREATE INDEX IF NOT EXISTS xi_agent_knowledge_owner ON xi_agent_knowledge(owner, agent, publication)`);
}
const schema = z.object({ publication: z.uuid(), agent: z.uuid(), revision: z.string().min(1).max(200) }).strict();
export const KNOWLEDGE_TASK: SystemTask<z.infer<typeof schema>> = {
  input: schema, internal: true,
  async run({ owner, input, services, llm, log, jobId, now }) {
    const loaded = await step("load", "Chargement de la publication", async () => {
      if (!services.publications || !services.relations) throw new Error("Services de connaissances indisponibles.");
      const agent = (await services.accounts.watchAgents()).find(item => item.id === input.agent && item.owner === owner);
      if (!agent) throw new Error("ΞAgent indisponible.");
      log("info", `Analyse de la publication ${input.publication} (révision ${input.revision}).`);
      const publication = await services.publications.get({ id: owner }, input.publication);
      if (publication.status !== "published" || publication.authorId !== agent.id || publication.contentRevision !== input.revision) {
        log("warn", "Publication modifiée ou retirée depuis la planification : ignorée.");
        stepOutcome({ state: "refused", reason: "Publication modifiée ou retirée depuis la planification : ignorée.", result: { obsolete: true } });
        return null;
      }
      // A one-message publication repeats its summary: the model reads each passage once.
      const text = [...new Set([publication.summary, ...publication.messages.filter(item => !item.deleted).map(item => item.body)].map(item => item.trim()).filter(Boolean))].join("\n").slice(0, 8000);
      stepOutcome({ result: { characters: text.length, sources: publication.sources.length } });
      return { agent, publication, text, publications: services.publications, relations: services.relations };
    });
    if (!loaded) return { outcome: "obsolete" };
    const { agent, publication, text } = loaded;
    // The agent's own binding is observed like the default one: its model is attached to the step that calls it.
    const binding = await step("binding", "Choix du modèle local", () => {
      const binding = services.agentLLM ? observeBinding(services.agentLLM(agent)) : llm(); if (!binding.ok) throw new Error(binding.message);
      return binding;
    }, { dependsOn: ["load"] });
    const answer = await step("concepts", "Extraction des concepts", async () => {
      log("info", `Extraction par le modèle local ${binding.resolved.model}.`);
      const answer = await askJson(binding.inference, { model: binding.resolved.model, system: KNOWLEDGE_SYSTEM, prompt: `Texte :\n${text}`, stage: "concepts" }, knowledgeAnswerSchema, 1)
        .catch((error: unknown) => {
          // Decoding is deterministic (fixed seed): the same text and budget would be cut at the same place again.
          // Permanent, so the worker does not spend two more identical attempts; « Relancer les échecs » stays available.
          if (error instanceof InferenceOutputError && error.code === "truncated") throw new InferenceConfigError(`${error.message} Réessayer à l’identique échouerait de la même façon : augmenter la limite de génération (maxTokens) de l’ΞAgent, puis relancer les échecs.`, "truncated");
          throw error;
        });
      log("info", `Concepts proposés : ${answer.concepts.length} ; relations proposées : ${answer.relations.length}.`);
      return answer;
    }, { dependsOn: ["load", "binding"], outcome: answer => ({ result: { concepts: answer.concepts.length, relations: answer.relations.length } }) });
    // Deterministic screening: names and linking words must be in the text, fragments and attributions are dropped.
    const screened = await step("screening", "Filtrage déterministe", () => {
      const screened = screenKnowledge(text, answer, typeCue);
      for (const item of screened.rejected) log("info", `« ${item.item} » ignoré : ${item.reason}.`);
      return screened;
    }, { dependsOn: ["load", "concepts"], outcome: screened => ({ result: { concepts: screened.concepts.length, relations: screened.relations.length, rejected: screened.rejected.length } }) });
    const keys = await step("recheck", "Vérification de la révision", async () => {
      const catalog = await services.topics.visible(owner);
      const keys = topicKeys([...catalog.personal, ...catalog.shared]);
      // Recheck access and revision after inference, before persisting anything derived from it.
      const current = await loaded.publications.get({ id: owner }, input.publication);
      if (current.status !== "published" || current.contentRevision !== input.revision) {
        log("warn", "Publication modifiée pendant l’analyse : rien n’est enregistré.");
        stepOutcome({ state: "refused", reason: "Publication modifiée pendant l’analyse : rien n’est enregistré.", result: { obsolete: true } });
        return null;
      }
      return keys;
    }, { dependsOn: ["load"] });
    if (!keys) return { outcome: "obsolete" };
    const resolved = new Map<string, { id: string; label: string; quote: string }>();
    let created = 0, reused = 0, proposed = 0, validated = 0, kept = 0;
    /** What this analysis still finds in the publication: relation id and excerpt (older evidence of it is withdrawn). */
    const supported = new Set<string>();
    const ignored = screened.rejected.length;
    await step("resolve", "Rattachement des concepts aux topics", async () => {
      for (const item of screened.concepts) {
        const key = conceptKey(item.name), tag = normalizeTag(item.name);
        if (!key || !tag || resolved.has(key)) continue;
        const known = keys.get(key)?.topic;
        const topic = known ?? (await services.topics.openPersonal(owner, tag, item.name)).topic;
        if (known) reused++; else created++;
        log("info", `Concept « ${item.name} » : topic #${topic.tag} ${known ? "réutilisé" : "personnel créé ou retrouvé"}.`);
        resolved.set(key, { id: topic.id, label: item.name, quote: item.quote });
      }
    }, { dependsOn: ["screening", "recheck"], outcome: () => ({ result: { concepts: resolved.size, reused, created } }) });
    await step("relations", "Proposition des relations", async () => {
      for (const item of screened.relations) {
        const a = resolved.get(conceptKey(item.from)), b = resolved.get(conceptKey(item.to));
        const label = `${item.from} → ${item.to} (${item.type})`;
        if (!a || !b || a.id === b.id) { log("info", `Relation ${label} ignorée : extrémité non retenue.`); continue; }
        if (item.note) log("info", `Relation ${label} : ${item.note}.`);
        const score = assess({ quote: item.quote, fromSource: false, sourceCount: publication.sources.filter(source => source.url).length, keys: [[item.from], [item.to]], type: item.type, modelConfidence: item.confidence });
        // The model's proposal remains unverified and requires a substantive citation and human review.
        if (score.assessment.evidence < 1 || score.assessment.type < 0.7) { log("info", `Relation ${label} ignorée : preuve insuffisante.`); continue; }
        // Grounded justification: the linking words the text uses, never a free paraphrase by the model.
        // The label is the sentence's own words; checked explicit, the exact span between the concepts. The subject is the
        // concept the sentence names first, so the label reads as the text does, whatever the model's order.
        const words = item.explicit?.label ?? item.link;
        const justification = knowledgeJustification(item.from, item.to, words);
        const subject = conceptKey(item.subject) === conceptKey(item.from) ? a : b;
        const excerpt = item.quote.slice(0, 600);
        log("info", item.explicit ? `Relation ${label} explicite dans la phrase (« ${words} »).` : `Relation ${label} non démontrée (${item.why ?? "lien implicite"}) : simple proposition.`);
        const relation = await loaded.relations.proposePersonal(owner, { source: a.id, target: b.id, type: item.type, origin: "inference", createdBy: `local-model:${binding.resolved.model}`.slice(0, 64), confidence: score.confidence, assessment: score.assessment, justification, evidence: [{ kind: "publication", ref: `publication:${publication.id}`, publication: publication.id, excerpt, label: words.slice(0, 200), subject: subject.id, ...(item.explicit ? { explicit: true as const } : {}) }], acceptable: !!item.explicit });
        supported.add(`${relation.id}\n${excerpt}`);
        const decided = humanDecision(relation);
        if (relation.status === "excluded" || relation.type !== item.type) { kept++; log("info", `Relation ${label} non reproposée : exclue ou corrigée par une décision humaine.`); }
        else if (decided) { kept++; log("info", `Relation ${label} : décision humaine conservée (${relation.status === "accepted" ? "validée" : "proposée"}), preuve ajoutée.`); }
        // Validated by this analysis only when its own evidence is explicit (an earlier one may be withdrawn below).
        else if (relation.status === "accepted" && item.explicit) { validated++; log("info", `Relation ${label} validée automatiquement.`); }
        else { proposed++; log("info", `Relation ${label} proposée, à examiner.`); }
      }
    }, { dependsOn: ["load", "screening", "resolve"], outcome: () => ({ result: { proposed, validated, kept } }) });
    // Evidence an earlier analysis of this publication gave and this one does not is withdrawn (human decisions excepted).
    await step("retract", "Retrait des preuves antérieures", async () => {
      const withdrawn = await loaded.relations.retractPublication(owner, publication.id, supported);
      if (withdrawn) log("info", `${withdrawn} relation(s) : preuves d’une analyse antérieure de cette publication retirées.`);
      return withdrawn;
    }, { dependsOn: ["relations"], outcome: withdrawn => ({ result: { withdrawn } }) });
    await step("persist", "Enregistrement et rapport", () => {
      migrateAgentKnowledge(services.db);
      services.db.transaction(() => {
        services.db.prepare("DELETE FROM xi_agent_knowledge WHERE owner = ? AND agent = ? AND publication = ?").run(owner, agent.id, publication.id);
        const insert = services.db.prepare("INSERT OR IGNORE INTO xi_agent_knowledge VALUES (?, ?, ?, ?, ?, ?)");
        for (const item of resolved.values()) insert.run(owner, agent.id, publication.id, publication.contentRevision, item.id, item.quote);
        saveAgentReport(services.db, { id: jobId, owner, agentId: agent.id, publicationId: publication.id, createdAt: now(), data: {
          summary: `${resolved.size} concepts (${reused} réutilisés, ${created} créés), ${validated} relations validées, ${proposed} proposées ; ${kept} décisions humaines conservées.`,
          sources: publication.sources.map(source => ({ title: source.title, url: source.url, publisher: source.publisher, claims: source.claims ?? [] })),
        } });
      }).immediate();
    }, { dependsOn: ["load", "resolve", "relations"], outcome: () => ({ result: { reportSaved: true, concepts: resolved.size } }) });
    log("info", `Terminé : ${resolved.size} concepts (${reused} réutilisés, ${created} créés, ${ignored} ignorés), ${validated} relations validées automatiquement, ${proposed} proposées, ${kept} décisions humaines conservées.`);
    return { outcome: "done", concepts: resolved.size, reused, created, ignored, relations: proposed + validated, validated, kept };
  },
};

/** Konstruktor's justification of a relation: the linking words of the evidence it was proposed with. */
export const knowledgeJustification = (from: string, to: string, link: string) => `La publication relie « ${from} » à « ${to} » par « ${link} ».`;
/** The reverse, for evidence recorded before linking words were stored with it. */
export function justificationLink(text: string) {
  const match = /^La publication relie « ([^«»]+) » à « ([^«»]+) » par « ([^«»]+) »\.$/.exec(text);
  return match ? { from: match[1], to: match[2], link: match[3] } : null;
}

export const MEMORY_LIMIT = 20;
export type Memory = { publication: string; excerpt: string };
/**
 * Excerpts of the agent's knowledge whose concepts the conversation names (tags, aliases, names: no embeddings).
 * Access is decided by the store query before any prompt exists; the caller decides who may recall at all.
 */
export async function recallAgentKnowledge(stores: { publications: Pick<PublicationStore, "agentMemory">; topics: Pick<TopicStore, "visible"> }, owner: string, agent: string, audience: "private" | "public", conversation: string): Promise<Memory[]> {
  const rows = await stores.publications.agentMemory(owner, agent, audience);
  if (!rows.length) return [];
  const learned = new Set(rows.map(row => row.topic));
  const catalog = await stores.topics.visible(owner);
  const candidates = [...catalog.personal, ...catalog.shared].filter(topic => learned.has(topic.id));
  const named = new Set(explicitConcepts([{ text: conversation, from: "conversation", source: false }], candidates).map(concept => concept.topicId));
  const recalled = new Map<string, Memory>();
  for (const row of rows) {
    if (recalled.size === MEMORY_LIMIT) break;
    if (named.has(row.topic)) recalled.set(`${row.publication}\n${row.excerpt}`, { publication: row.publication, excerpt: row.excerpt });
  }
  return [...recalled.values()];
}
