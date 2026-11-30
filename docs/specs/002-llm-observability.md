# 002 — Observabilité des inférences LLM

Préfixe PR : `B`. Analyse préparatoire : rapport B (révisé par les arbitrages de novembre 2026).
Contrats communs : [README §4](README.md#4-contrats-communs) (non redéfinis ici).

## 1. Objectif

Enregistrer **une ligne par appel d'inférence**, succès comme échec, pour savoir où part le temps
de calcul local : quel modèle, sur quelle instance, pour quel ΞAgent, à quelle étape du pipeline,
dans quelle tâche, avec quelles durées et quels volumes de tokens. Les métriques natives d'Ollama,
aujourd'hui jetées au parsing, sont la source principale.

La V1 reste une **consultation simple** : compte, somme, moyenne, minimum et maximum calculés à la
lecture, sur 30 jours au plus. Ce n'est pas une plateforme analytique.

## 2. Périmètre et exclusions

**Inclus**

- Tous les appels non streamés construits par le runtime LLM (`createLLMRuntime`,
  `inferenceFor`) : veille (évaluation, rédaction), tâches système (Konstruktor, arbitre, sonde),
  appels côté web (décision de réponse aux commentaires, proposition d'agent, « Tester le modèle »).
- Les métriques du fournisseur quand il les expose (Ollama, API OpenAI compatible) ; toutes nullables.
- Une table technique `llm_inference`, sa purge à 30 jours, deux routes de lecture owner-only,
  une vue de supervision.
- Le vocabulaire des étapes du pipeline (`InferenceStep`), réutilisé par 004, 005 et 008.

**Exclus**

- Prompts, réponses, extraits, empreintes de prompt, messages d'erreur, URL ou noms d'instance.
- Agrégats persistants (journaliers, annuels), percentiles, statistiques avancées, alertes, export
  Prometheus, métriques GPU ou système, mode debug ou capture de contenu.
- Le streaming (`streamChat`, réponses des commentaires) : non instrumenté en V1 (voir §12).
- Toute décision d'ordonnancement fondée sur ces métriques (005 pourra les lire plus tard).
- Un tableau de bord global ou multi-comptes.

## 3. État actuel du code

- **Point de passage unique.** `createLLMRuntime` construit toutes les `Inference` dans
  `inferenceFor` (`src/lib/llm/server.ts:70-74`) : serveur d'environnement via `createLocalInference`
  (`src/lib/watch/inference.ts:58-92`, Ollama ou OpenAI), instances enregistrées via `bindInference`
  (`src/lib/llm/inference.ts:13-21`) puis `OllamaClient.chat` (`src/lib/llm/ollama.ts:125-146`).
  `bind` (`server.ts:77-83`) et `testModel` (`server.ts:149`) passent par `inferenceFor`.
- **Métriques perdues.** Le schéma `chatReply` (`ollama.ts:38-42`) ne garde que `message`, `done`,
  `done_reason` : `total_duration`, `load_duration`, `prompt_eval_count`, `prompt_eval_duration`,
  `eval_count`, `eval_duration` sont supprimés. `ollamaReply` et `openAiReply`
  (`watch/inference.ts:55-56`) ignorent aussi `usage`. `OllamaClient.chat` et `Inference.complete`
  rendent `Promise<string>` (`ollama.ts:16`, `watch/inference.ts:31`).
- **Étapes.** `INFERENCE_STAGES` (`src/lib/watch/stages.ts:2`) : `relevance`, `merge`, `novelty`,
  `extraction`, `draft`, `consistency`, `concepts`, `idea` ; `STAGE_MIN_TOKENS` est un
  `Record<InferenceStage, number>` (`stages.ts:15`). `ChatRequest` porte `stage?` (`watch/inference.ts:29`).
  Appels sans étape : `konstruktor/converse.ts:242`, `arbiter/decide.ts:61`,
  `comments/conversation.ts:16`, `xiagents/proposal.ts:85`, sonde `system-agents/tasks.ts:56`,
  test `llm/server.ts:149`.
- **Tentatives.** `askJson` (`watch/inference.ts:110-126`) redemande une fois sur sortie invalide ;
  le numéro de tentative n'existe que là (`reportRejectedOutput`, `:123`).
- **Contexte.** `taskScope` (`src/lib/watch/events.ts:62-72`, AsyncLocalStorage) porte `jobId`,
  `kind`, `agentId`, `sourceId`, `storyId`, pas le `runId` (`${job.id}:${job.attempts}`, calculé dans
  `runOne`, `src/lib/watch/worker.ts:63-64`). Le propriétaire est connu à chaque `bind(owner, …)`.
  Les appels web n'ont pas de scope.
- **Journaux.** `observeBinding` (`events.ts:114-139`) émet `llm.start/heartbeat/end` sur stderr
  (durée murale, diagnostic `diagnoseError`, `events.ts:94-105`), seulement pour `evaluate-story` et
  `draft-candidate` (`worker.ts:172`). Rien n'est persisté.
- **Rétention existante.** `purgeRuns` (`src/lib/watch/orchestrator.ts:241-250`) est appelée en fin
  de `tick` (`worker.ts:281`) ; `queue.purge` y supprime les jobs terminés après 30 jours (`:279`).

## 4. Décisions fonctionnelles validées

Reprises de l'arbitrage n° 2 ; elles priment sur le rapport B.

- Champs enregistrés, quand le fournisseur les expose : modèle ; fournisseur et instance ; agent ;
  étape du pipeline ; exécution et tâche ; durée totale ; temps de chargement ; tokens entrants et
  sortants ; durée de traitement du prompt ; durée de génération ; tokens par seconde ; statut et
  erreurs. Les métriques natives d'Ollama sont exploitées ; les métriques fournisseur sont facultatives.
- Conservation des métriques détaillées **30 jours**. Aucun agrégat annuel, aucun système statistique
  avancé.
- **Aucun stockage** de prompt complet ni de contenu sensible.
- **Best effort** : une erreur d'observabilité ne fait jamais échouer une inférence.
- Consultation simple **par agent, modèle et étape**.
- Données scopées au propriétaire ; aucun rôle administrateur, aucun tableau de bord global (§0).
- `llm_inference` est une **donnée technique** (README §4.5).

## 5. Contrats techniques

### 5.1 Usage fournisseur (B1)

Module pur `src/lib/llm/usage.ts`, sans dépendance serveur :

```ts
export type ProviderUsage = {
  totalMs: number | null; loadMs: number | null;
  promptTokens: number | null; promptMs: number | null;
  outputTokens: number | null; generationMs: number | null;
};
export const EMPTY_USAGE: ProviderUsage;            // tout à null
export function ollamaUsage(raw: unknown): ProviderUsage;
export function openAiUsage(raw: unknown): ProviderUsage;
export function tokensPerSecond(tokens: number | null, ms: number | null): number | null;
```

| Champ | Ollama `/api/chat` | OpenAI compatible `usage` | llama.cpp `timings` (toléré) |
|---|---|---|---|
| `totalMs` | `total_duration` / 1e6 | null | null |
| `loadMs` | `load_duration` / 1e6 | null | null |
| `promptTokens` | `prompt_eval_count` | `prompt_tokens` | `prompt_n` |
| `promptMs` | `prompt_eval_duration` / 1e6 | null | `prompt_ms` |
| `outputTokens` | `eval_count` | `completion_tokens` | `predicted_n` |
| `generationMs` | `eval_duration` / 1e6 | null | `predicted_ms` |

- Chaque champ est lu en `z.number().nonnegative().optional().catch(undefined)` (comme `tagEntry`,
  `ollama.ts:25`) : absent, négatif ou non numérique → `null`. Le parsing ne lève jamais.
- `OllamaClient` gagne `chatDetailed(req): Promise<{ text: string; usage: ProviderUsage }>` ;
  `chat` garde sa signature et délègue (`(await chatDetailed(req)).text`). Les erreurs restent
  identiques.
- Ollama ne compte qu'une partie du prompt quand il est en cache KV : `promptTokens` peut être
  inférieur à la taille réelle. À documenter dans `docs/llm.md`.

### 5.2 Étapes du pipeline (B2) — vocabulaire partagé

Module client-safe `src/lib/llm/steps.ts` :

```ts
export const INFERENCE_STEPS = [...INFERENCE_STAGES, "converse", "arbiter", "comment", "proposal", "probe", "model-test"] as const;
export type InferenceStep = (typeof INFERENCE_STEPS)[number];
export const INFERENCE_STEP_LABELS: Record<InferenceStep, string>;
```

| `step` | Libellé | Où | Tâche (`watch_job.kind`) |
|---|---|---|---|
| `relevance` | Pertinence | `watch/evaluate.ts:482` | `evaluate-story` |
| `merge` | Fusion | `watch/evaluate.ts:503` | `evaluate-story` |
| `novelty` | Nouveauté | `watch/evaluate.ts:540` | `evaluate-story` |
| `extraction` | Extraction | `watch/evaluate.ts:562` | `evaluate-story` |
| `draft` | Rédaction | `watch/drafting.ts:199` | `draft-candidate` |
| `consistency` | Vérification | `watch/drafting.ts:229` | `draft-candidate` |
| `concepts` | Concepts | `topics/discovery.ts:312`, `konstruktor/knowledge.ts:35` | `enrich-publication`, `system-task` |
| `idea` | Idée | `konstruktor/idea.ts:442,451,477` | `system-task` |
| `converse` | Conversation | `konstruktor/converse.ts:242` | `system-task` (ou web, suggestions) |
| `arbiter` | Arbitrage | `arbiter/decide.ts:61` | `system-task` |
| `comment` | Commentaire | `comments/conversation.ts:16` | aucune (web) |
| `proposal` | Proposition d'agent | `xiagents/proposal.ts:85` | aucune (web) |
| `probe` | Sonde du modèle | `system-agents/tasks.ts:56` | `system-task` |
| `model-test` | Test du modèle | `llm/server.ts:149` | aucune (web) |

- `INFERENCE_STAGES` et `STAGE_MIN_TOKENS` ne changent pas : les nouvelles étapes n'ont pas de
  budget de génération propre (`generationLimit` reste typé sur `InferenceStage`).
- `ChatRequest` reçoit `step?: InferenceStep` et `attempt?: number`. Étape effective :
  `request.step ?? request.stage ?? null`. `askJson` renseigne `attempt`.
- Ajouter une étape = une entrée et un libellé, **sans migration** (colonne `TEXT` sans `CHECK`,
  comme le registre de relations, README §4.4). Les jobs `enrich-item` (003) sont déterministes et
  n'ont pas d'étape. 004, 005 et 008 affichent ces libellés et ne créent pas de vocabulaire parallèle.

### 5.3 Contexte et instrumentation (B2, B3)

- `taskScope` garde en plus le `runId` (renseigné dans `runOne` après `control.owner`) ; il n'est
  pas ajouté aux événements stderr. Lecture : `currentInferenceContext(): { jobId, kind, agentId, runId } | null`.
- `LLMBindOptions` (`watch/llm-binding.ts:15`) reçoit `agentId?: string` pour les appels hors scope
  (commentaires). Agent effectif : scope, sinon option, sinon `null`. Propriétaire : celui du `bind`.
- `Inference` reçoit une méthode **optionnelle**
  `completeWithUsage?(request): Promise<{ text: string; usage: ProviderUsage }>`, fournie par
  `bindInference` et `createLocalInference`. `complete(): Promise<string>` est inchangé : les fakes
  de test restent valides.
- Wrapper `instrument(inner, { owner, resolved, agentId, record })` dans
  `src/lib/llm/instrument.ts`, appliqué dans `inferenceFor`. Il mesure le temps mural
  (`performance.now`), appelle `completeWithUsage` si présent (sinon `complete` et `EMPTY_USAGE`),
  classe une erreur par `diagnoseError`, puis appelle `record(row)` dans un `try/catch` qui ne
  rejette jamais. Il **renvoie le texte ou relance l'erreur d'origine**, inchangés.
- La ligne est écrite **à la fin réelle de l'appel**. Un job interrompu (`worker.ts:94`) laisse la
  requête finir : sa ligne arrive avec le statut réel. Un crash de processus en cours d'appel ne
  laisse pas de ligne (best effort assumé).
- `observeBinding` et les journaux stderr ne changent pas.

## 6. Modèle de données

Nouvelle table technique, module `src/lib/llm/metrics-store.ts`, migration `migrateLLMInference(db)`
paresseuse et idempotente (modèle de `migrateOrchestrator`) :

```sql
CREATE TABLE IF NOT EXISTS llm_inference (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  agent_id TEXT,            -- null : appel sans agent (proposition, test)
  job_id TEXT, job_kind TEXT, run_id TEXT,
  step TEXT,                -- InferenceStep, null si inconnu
  attempt INTEGER NOT NULL DEFAULT 1,
  provider TEXT NOT NULL,   -- "ollama" | "openai"
  instance_source TEXT NOT NULL, -- "environment" | "global" | "agent"
  instance_id TEXT,         -- identifiant stable d'instance, null pour l'environnement ; jamais d'URL
  model TEXT NOT NULL,
  started_at INTEGER NOT NULL,   -- epoch ms
  duration_ms INTEGER NOT NULL,  -- durée totale murale, toujours présente
  status TEXT NOT NULL,          -- "success" | "error" | "timeout"
  error_code TEXT, error_kind TEXT,
  total_ms REAL, load_ms REAL, prompt_tokens INTEGER, prompt_ms REAL,
  output_tokens INTEGER, generation_ms REAL
);
CREATE INDEX IF NOT EXISTS llm_inference_owner_time ON llm_inference (owner, started_at);
CREATE INDEX IF NOT EXISTS llm_inference_time ON llm_inference (started_at);
CREATE INDEX IF NOT EXISTS llm_inference_job ON llm_inference (job_id);
```

- **Tokens par seconde** : non stockés, dérivés à la lecture de `output_tokens` et `generation_ms`
  (et `prompt_tokens` / `prompt_ms` pour le traitement du prompt).
- `error_code` : `LLMErrorCode` ou code `askJson` (`invalid-json`, `schema`) ; `error_kind` :
  `ErrorKind` (`events.ts:21`). Valeurs hors liste → `other`. Aucun message.
- `model` : conservé s'il passe le filtre du logger (`events.ts:43`), sinon `other`.
- Pas de clé étrangère vers `xiagent_run` ni `watch_job` (purges indépendantes, appels web sans run).
- **Rétention** : constante `LLM_INFERENCE_RETENTION_DAYS = 30`. `purgeLLMInference(db, now)`
  supprime `started_at < now - 30 j` ; appelée en fin de `tick` après `purgeRuns`, et une fois à la
  création du runtime LLM (installation sans worker). Pas de rétention par agent.

## 7. API

Routes `GET` via `llmResponse` (`src/lib/llm/http.ts:17-30`) : session requise, owner-only.

**`GET /api/llm/metrics`** — synthèse.

- Paramètres : `by=step|model|agent` (défaut `step`), filtres `agentId`, `model`, `step`,
  `days` (1 à 30, défaut 7).
- Réponse : `{ since, groups: [{ key, count, errors, timeouts, promptTokens, outputTokens,
  durationMs: { avg, min, max }, loadMs: { avg, max }, generationTokensPerSecond, promptTokensPerSecond }] }`.
  Débits pondérés : `SUM(output_tokens) * 1000 / SUM(generation_ms)` sur les lignes où les deux
  existent ; `null` sinon. Une seule requête `GROUP BY`, aucun calcul hors SQL hormis le formatage.
- `agentId` d'un autre compte → 404 (README §4.7).

**`GET /api/llm/metrics/calls`** — lignes brutes.

- Paramètres : `jobId` ou `agentId` (un des deux), `limit` (≤ 100, défaut 50), `before`.
- Réponse : lignes de l'owner, triées par `started_at` décroissant, avec `step`, `stepLabel`,
  `model`, `instanceSource`, `attempt`, `status`, `errorCode`, les durées, tokens et débits.
  Nom d'instance résolu à la lecture depuis le store de l'owner ; jamais d'URL.
- Usage : détail d'une tâche dans la file (008) et d'un agent (004). Un `jobId` sans ligne pour cet
  owner rend `[]`, que le job existe ailleurs ou non.

Les fonctions de lecture (`summarizeInference`, `listInference`) sont exposées sur le runtime
(`runtime.metrics`) pour être réutilisées côté serveur sans HTTP.

## 8. Implications UI

- Nouvelle vue **« Inférence »** de la page Supervision (`SUPERVISION_VIEWS`,
  `src/lib/xiagents/supervision-shared.ts:2`) : tableau rendu côté serveur, sans polling ;
  sélecteur « par étape / par modèle / par agent », période 24 h / 7 j / 30 j, filtre agent comme
  les autres vues. Colonnes : appels, échecs, durée moyenne / min / max, chargement moyen, tokens
  entrants / sortants, tokens/s.
- Une colonne fournisseur nulle affiche « non fourni par ce serveur », pas zéro. Sans données :
  « Aucune inférence enregistrée sur la période ».
- Le libellé d'étape vient d'`INFERENCE_STEP_LABELS` (`consistency` s'affiche « Vérification »).
- 008 (et 004 si utile) affiche les appels d'une tâche via `/api/llm/metrics/calls?jobId=` ; ce
  rendu appartient à ces specs.

## 9. Sécurité et permissions

- Aucune colonne de contenu : ni prompt, ni réponse, ni taille de texte, ni message d'erreur, ni URL,
  ni nom d'instance (résolu à la lecture). Test « PRIVATE » comme `tests/watch-events.test.ts`.
- Lectures toujours filtrées par `owner` de la session ; un agent d'un autre compte est introuvable.
  Les tâches système sont rattachées à leur demandeur (`bind(user, null)`).
- Pas de nouvelle variable, pas de réglage, pas de rôle : rien à protéger côté permissions au-delà
  du scope owner.
- Les journaux stderr gardent leurs identifiants hachés ; la table stocke des identifiants en clair,
  comme `xiagent_run`, sous la même protection (base locale).

## 10. Compatibilité et migrations

- `CREATE TABLE/INDEX IF NOT EXISTS`, additif, au premier usage ; ajout de `migrateLLMInference` à
  `src/lib/maintenance/migration-check.ts` **par l'agent principal** (README §4.8). Pas de backfill.
- Retour arrière : un ancien binaire ignore la table ; elle cesse d'être alimentée puis reste inerte.
- Signatures publiques inchangées : `Inference.complete`, `OllamaClient.chat`, `askJson` (le
  paramètre `attempts` reste). Les ajouts (`completeWithUsage`, `chatDetailed`, `step`, `attempt`,
  `agentId`) sont optionnels.
- Aucune migration de vault, aucune donnée de connaissance concernée.

## 11. Dépendances

- **Amont** : aucune. 002 ne consomme pas 001 (aucun réglage utilisateur en V1).
- **Aval** : 004, 005 et 008 réutilisent `INFERENCE_STEPS` / `INFERENCE_STEP_LABELS` (B2) et
  `GET /api/llm/metrics/calls?jobId=` (B4). 005 pourra lire les durées pour estimer un job, hors
  périmètre de ce cycle.
- **Fichiers partagés** : `watch/worker.ts` (B2 `runOne`, B3 `tick`) est aussi visé par 005/008 ;
  `watch/inference.ts` (B2, B3) par personne en vague 1 ; `migration-check.ts` par l'agent principal.

## 12. Risques

- **Blocage SQLite** : un `INSERT` synchrone par appel ; sous verrou, `busy_timeout = 5000` peut
  bloquer la boucle jusqu'à 5 s. Négligeable face à des inférences de plusieurs secondes ; requête
  préparée, hors transaction métier, échec journalisé en `warn` et jamais propagé.
- **Données biaisées** : cache KV (`promptTokens` sous-estimé), premier chargement (`loadMs`
  élevé), faibles effectifs. La vue affiche toujours `count` ; pas d'interprétation automatique.
- **Bruit** : sonde et test du modèle sont visibles sous leurs étapes `probe` / `model-test`, qu'un
  filtre `step` permet d'écarter.
- **Couverture** : les réponses streamées aux commentaires (`streamChat`) ne sont pas mesurées en V1.
- **Conflits de fusion** sur `worker.ts` avec 005/008 : rebases attendus, modifications limitées à
  quelques lignes.

## 13. Critères d'acceptation

1. Sur une réponse Ollama contenant les six champs (ns), `ProviderUsage` donne des ms et tokens
   exacts ; champ absent, négatif ou texte → `null` ; une réponse OpenAI sans `usage` → `EMPTY_USAGE`.
2. Chaque appel passant par `inferenceFor` (veille, tâches système, web non streamé, test du modèle)
   produit exactement une ligne, en succès, erreur et timeout ; la seconde tentative d'`askJson` a
   `attempt = 2`.
3. Les lignes de veille portent `owner`, `agent_id`, `job_id`, `job_kind`, `run_id = jobId:attempts`
   et `step`.
4. **Best effort prouvé** : avec un enregistreur qui lève (ou une base fermée), `complete` rend le
   même texte ; sur une inférence en échec, l'erreur relancée est l'objet d'origine ; le statut du job
   est identique avec ou sans instrumentation.
5. Aucun prompt, réponse, URL, nom d'instance ni texte serveur dans la table.
6. Les lignes de plus de 30 jours sont purgées au `tick` ; les plus récentes restent.
7. Les deux routes ne renvoient jamais de données d'un autre owner ; `agentId` étranger → 404.
8. La synthèse par étape, modèle et agent rend `count`, sommes, moyenne, min, max et débits pondérés
   exacts sur un jeu de données déterministe.
9. `pnpm db:migration-check` passe ; la migration est idempotente.

## 14. Stratégie de tests

- `tests/llm-usage.test.ts` (nouveau, B1) : mapping Ollama, OpenAI, `timings` ; valeurs aberrantes ;
  `tokensPerSecond` (division par zéro, nulls).
- `tests/llm-ollama.test.ts` (B1) : `chatDetailed` rend texte et usage ; `chat` inchangé ; erreurs
  identiques.
- `tests/watch-events.test.ts`, `tests/watch-evaluate.test.ts` (B2) : `runId` dans le scope,
  `attempt` propagé par `askJson`, étapes des appelants.
- `tests/llm-metrics.test.ts` (nouveau, B3/B4, better-sqlite3 en mémoire) : wrapper (une ligne par
  appel, statuts), test best effort du critère 4, purge, synthèse, isolation par owner, test PRIVATE.
- `tests/llm-integration.test.ts` : `bind` puis `complete` contre un faux Ollama écrit une ligne
  complète.
- `tests/migration-copy.test.ts` / `pnpm db:migration-check` : double migration sur copie.
- B5 : test de rendu de la vue (cas sans données, colonne fournisseur nulle).

## 15. Découpage en PR

| PR | Contenu | Fichiers touchés | Dépend de | Migration | Tests |
|---|---|---|---|---|---|
| **B1** (vague 1) | Type `ProviderUsage`, parseurs Ollama / OpenAI / `timings`, `OllamaClient.chatDetailed`, `chat` délégué ; aucune persistance | `src/lib/llm/usage.ts` (nouveau), `src/lib/llm/ollama.ts` | — | non | `llm-usage`, `llm-ollama` |
| **B2** | `INFERENCE_STEPS` et libellés ; `ChatRequest.step/attempt` ; `askJson` renseigne `attempt` ; étapes aux six appelants ; `runId` dans `taskScope` + `currentInferenceContext` ; `LLMBindOptions.agentId` | `src/lib/llm/steps.ts` (nouveau), `watch/inference.ts`, `watch/events.ts`, `watch/worker.ts` (`runOne`), `watch/llm-binding.ts`, `konstruktor/converse.ts`, `arbiter/decide.ts`, `comments/conversation.ts`, `comments/server.ts`, `xiagents/proposal.ts`, `system-agents/tasks.ts`, `llm/server.ts` (`testModel`) | — (planifiée vague 2) | non | `watch-events`, `watch-evaluate` |
| **B3** | Table `llm_inference`, `recordInference`, wrapper `instrument` dans `inferenceFor`, `completeWithUsage` (`bindInference`, `createLocalInference`), purge 30 j au `tick` et au démarrage du runtime | `src/lib/llm/metrics-store.ts`, `src/lib/llm/instrument.ts` (nouveaux), `llm/server.ts`, `llm/inference.ts`, `watch/inference.ts`, `watch/worker.ts` (`tick`) ; ligne de `migration-check.ts` par l'agent principal | B1, B2 | **oui** (additive) | `llm-metrics`, `llm-integration`, migration-check |
| **B4** | Lecture : `summarizeInference`, `listInference`, `runtime.metrics`, routes `/api/llm/metrics` et `/calls` ; docs | `metrics-store.ts`, `llm/server.ts`, `src/app/api/llm/metrics/route.ts`, `src/app/api/llm/metrics/calls/route.ts` (nouveaux), `docs/llm.md`, `docs/operations.md`, `docs/watch.md` | B3 | non | `llm-metrics` (synthèse, owner, 404) |
| **B5** | Vue Supervision « Inférence » | `xiagents/supervision-shared.ts`, `xiagents/supervision.ts`, `src/app/dashboard/supervision/page.tsx` | B4 | non | rendu de la vue |

**Indépendance de B1 en vague 1** : B1 ne touche que `src/lib/llm/usage.ts` (nouveau) et
`src/lib/llm/ollama.ts`. Aucun recouvrement avec A1 (`src/lib/config/`), C1 (`watch/evaluate.ts`),
D-fair1 (`watch/jobs.ts`), E1-1 (`src/lib/knowledge/types.ts`). B1 **ne modifie pas
`src/lib/llm/types.ts`** (le type vit dans `usage.ts`) ni `watch/inference.ts` : il ne gêne donc ni
A2 (adaptateur `llm.options`) ni les PR qui touchent `ChatRequest`. Aucune migration.

## 16. Décisions techniques prises

Distinctes des décisions validées (§4) ; prises ici en privilégiant la simplicité.

1. Rétention : **constante** de 30 jours, sans variable d'installation ni rétention par agent
   (`schedule.retentionDays` ne s'applique pas aux métriques).
2. Tokens/s non stockés, dérivés à la lecture ; moyenne pondérée par groupe.
3. Durée totale = durée murale (toujours présente) ; `total_ms` fournisseur gardé à côté, nullable.
4. Instrumentation au point unique `inferenceFor`, par méthode optionnelle `completeWithUsage` ;
   `complete()` inchangé.
5. Statuts `success | error | timeout` ; ligne écrite à la fin réelle de l'appel, y compris après
   interruption du job ; pas de statut `interrupted` (code d'erreur `interrupted` conservé).
6. Colonnes texte sans `CHECK` (statut, étape) : vocabulaires en code, extensibles sans migration.
7. Champs du rapport B retirés : `story_id`, `source_id`, `item_id`, tailles de prompt / réponse,
   `max_tokens`, `timeout_ms`, `done_reason`, percentiles, agrégats, mode debug, résumé `explain`,
   `XI_LLM_METRICS_ENABLED`, `XI_LLM_METRICS_RETENTION_DAYS`.
8. `streamChat` hors V1 ; s'il faut le mesurer, une PR ultérieure lira le dernier fragment
   `done: true` d'Ollama, qui porte les mêmes champs.
9. Purge aussi à la création du runtime, pour les installations sans worker.
