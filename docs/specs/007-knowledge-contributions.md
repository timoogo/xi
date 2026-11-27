# 007 — Contributions aux connaissances

Préfixe PR : `E2`. Contrats communs : [README §4.2](README.md#42-contributeurs-et-provenance-propriétaire--007-pour-contributorref-003-pour-la-nature-des-sources)
(propriétaire de `ContributorRef`), [§4.4](README.md#44-relations-sémantiques-propriétaire--007)
(propriétaire), §4.1, §4.3, §4.5, §4.7 (consommateur). Les références `fichier:ligne` sont
relevées sur `main` au commit `6c6aca5`.

Légende : **[P]** décision validée par le propriétaire ; **[T]** décision technique prise dans
cette spec (justifiée en fin de document).

## 1. Objectif

Permettre aux humains, aux ΞAgents et au système d'enrichir, corriger, contextualiser ou
contester une connaissance existante — y compris une autre contribution — sous forme de fichiers
Markdown lisibles sans Xi, avec auteur typé, sources, dates, historique, relation et modèle, et
une validation `manual`, `automatic` ou `hybrid` héritée du compte vers l'agent.

## 2. Périmètre et exclusions

Dans le périmètre :

- le registre des relations sémantiques (`src/lib/knowledge/relations.ts`) et son adoption par
  les relations de graphe existantes ;
- les adaptateurs `ContributorRef` pour les acteurs existants ;
- le format vault `contributions/<uuid>.md`, son store et son index reconstructible ;
- la validation (domaine de configuration `contributions`, gardien, nature du traitement) ;
- la protection contre les boucles agentiques ;
- l'intégration à la navigation de 006, les routes et l'interface humaine ;
- une contribution demandée explicitement à un ΞAgent par son propriétaire.

Exclus :

- les votes de pertinence et de fiabilité (**[P]** reportés ; place réservée, §5.7) ;
- la conversion ou la promotion des commentaires (`xi_comment` reste en SQLite, non migré) ;
- toute réaction automatique d'un ΞAgent à une contribution en V1 (la garde existe, aucun
  déclencheur automatique n'est branché) ;
- le vocabulaire des relations Topic ↔ Topic (`related_to|similar_to|part_of|influences|opposes`,
  `topics/relations.ts:21`), inchangé ;
- la modification des règles d'écriture des relations de graphe et de topics (§5.8).

## 3. État actuel du code

| Sujet | Fait observé |
|---|---|
| Relations de graphe | Fichiers `relations/<uuid>.md` (`graph/relations.ts:41`, `docs/graph.md:56-70`). Types `SEMANTIC_TYPES` (`graph/types.ts:7`), validés à la lecture par `z.enum` (`graph/format.ts:52`) ; colonne SQL sans `CHECK` (`graph/index-db.ts:24-38`). |
| Règle « une IA propose » | Humain → `validated`, IA → `proposed` (`graph/relations.ts:89-95`) ; seul un humain auteur de la publication source valide (`:63-69`, `:125-138`) ; une IA ne peut que signaler `needs_review` (`:146`). Acteurs `HumanActor`/`AiActor`, pas de système (`:14-16`). |
| Relations de topics | `topic-relations/<uuid>.md` et `.xi-personal-topics/<user>/relations/` (`topics/relations.ts:13-16`). Origine `human|agent|inference`, `createdBy` libre (`:81-83`). Preuves (`:52-69`), historique attribué plafonné à 500 (`:70-74`, `:88`). Validation automatique si preuve déterministe `explicit` et confiance ≥ 0,8 (`:31`, `:63-68`), auteur `AUTO_VALIDATOR = "konstruktor:validation"` ; décision humaine prioritaire (`:34-48`). |
| Acteurs | Publications `author_type: human|ai` (`publications/types.ts:6`) ; graphe `human|ai` ; topics `human|agent|inference` ; commentaires : colonne `agent` nullable (`comments/server.ts:19`) ; config : `setBy` = propriétaire ou `system:<composant>` (001 §9). Agents système : registre fermé (`system-agents/registry.ts:15-43`). |
| Anti-boucle | Budget de 10 réponses d'agent par intervention humaine : `xi_agent_sequence(id, allowance)` (`comments/sequences.ts:5-9`), consommation comptée (`:41-42`), extension +10 seulement si bloqué (`:44-53`), clé d'idempotence `xi_comment_mention(parent, agent)` (`:25-37`). |
| Configuration | 001 : `defineDomain`, `resolveSettings`, niveaux `account` et `agent` ; `contributions` déclaré sans `compat` (001 §11). |
| Provenance | 006 : `KnowledgeRef`, `Provenance`, navigation `provenance()` (E1-1 à E1-5). |
| Contributions | Aucun modèle. Recherche « contribution » : seulement `agentContributions` (`publications/store.ts:1056`), qui liste les publications d'un agent. |

## 4. Décisions fonctionnelles validées [P]

- Le vault Markdown est la source de vérité ; SQLite est un index reconstructible ; les
  contributions sont exploitables sans Xi, notamment dans Obsidian.
- Contributeurs `human`, `agent`, `system`, par adaptateurs plutôt que réécriture transversale.
- Chaque contribution conserve identité, auteur, sources, dates, historique, relations et, s'il y
  a lieu, le modèle.
- Une contribution peut être enrichie, corrigée, contextualisée ou contestée ; protections
  contre les boucles de déclenchement agentiques.
- Validation `manual`, `automatic`, `hybrid` ; natif `hybrid` ; héritage compte → agent.
  `hybrid` : enrichissements déterministes intégrés automatiquement, interprétations soumises à
  validation humaine ; distinction fondée sur la nature réelle du traitement, jamais sur une
  déclaration du modèle. Provenance et historique accessibles dans tous les modes.
- Relations `expands`, `supports`, `contradicts`, `corrects`, `contextualizes`, `related_to`,
  `updates` ; identifiants existants conservés ; transversales et extensibles.
- Votes reportés après V1 ; évaluations humaines et agentiques distinctes.

## 5. Contrats techniques

### 5.1 `ContributorRef` et adaptateurs

Type défini par E1-1 dans `src/lib/knowledge/types.ts` (README §4.2) :

```ts
type ModelRef = { model: string; instance?: string; promptVersion?: string };
type ContributorRef =
  | { type: "human"; userId: string }
  | { type: "agent"; agentId: string; ownerId: string; model?: ModelRef }
  | { type: "system"; component: string; model?: ModelRef };
export const contributorKey = (c: ContributorRef) =>  // forme texte de l'historique
  c.type === "human" ? `user:${c.userId}` : c.type === "agent" ? `agent:${c.agentId}` : `system:${c.component}`;
```

Adaptateurs purs, en lecture seule (`src/lib/knowledge/contributors.ts`, E2-1) :

| Source existante | Traduction |
|---|---|
| Publication `author_type: human`, `author_id` | `{ human, userId }` |
| Publication `author_type: ai` | `{ agent, agentId: author_id, ownerId }` (générateur, sinon `watch.author.owner_id` de 006), `model` depuis le bloc `watch` |
| Graphe `origin: human`/`ai`, `created_by` | `human` / `agent` (`created_by` = id de générateur) |
| Topic `origin: human`/`agent`/`inference` | `human` / `agent` / `system` avec `component: created_by` |
| Historique de topic `by: konstruktor:validation` | `{ system, component: "konstruktor:validation" }` |
| Config `setBy: system:migration` | `{ system, component: "migration" }` |
| Commentaire `agent` nul / non nul | `{ human, userId: owner }` / `{ agent, agentId, ownerId: owner }` |

Aucun fichier existant n'est réécrit ; les valeurs inconnues donnent `null` (affiché « auteur inconnu »).

### 5.2 Contribution

```ts
export type ContributionState = "pending" | "accepted" | "rejected";
export type Processing = "human" | "deterministic" | "interpretive";
export type Contribution = {
  id: string;                         // UUID, nom du fichier
  ownerId: string;                    // compte dont la base de connaissances la porte
  target: KnowledgeRef;               // une seule cible, immuable : p, m, s, a, x (V1)
  relation: string;                   // id du registre (§5.3)
  body: string;                       // Markdown, peut être vide pour un simple lien
  contributor: ContributorRef;        // model obligatoire si processing = interpretive et non humain
  processing: Processing;             // calculé par le service (§5.4), jamais fourni par l'appelant
  sources: (Provenance & { title?: string; publisher?: string })[];  // ≤ 20
  mentions: KnowledgeRef[];           // autres connaissances citées, sans relation ni validation, ≤ 10
  visibility: "inherit" | "private";
  validation: { strategy: "manual" | "automatic" | "hybrid"; state: ContributionState; by?: string; at?: string };
  withdrawn: boolean;
  trigger: { root: string; depth: number; cause?: KnowledgeRef };
  createdAt: string; updatedAt: string;
  history: { at: string; by: string; action: "created" | "edited" | "accepted" | "rejected" | "withdrawn" | "restored" | "extended"; reason?: string }[]; // ≤ 500
};
```

- **Récursivité** : `target` peut être `x:<uuid>`. La cible étant immuable et toujours antérieure,
  aucun cycle n'est possible par construction. Profondeur d'imbrication plafonnée à
  `CONTRIBUTION_LIMITS.maxNesting = 8` (refus au-delà).
- **Immuabilité après acceptation** : une contribution acceptée ne s'édite plus ; on la corrige
  ou la met à jour par une nouvelle contribution (`corrects`, `updates`) qui la cible, comme les
  analyses publiées (`publications/store.ts:683`). Le contributeur peut la retirer
  (`withdrawn`, réversible par `restored`).
- **Contestation** = nouvelle contribution `contradicts` ; la contribution contestée n'est jamais
  modifiée.

### 5.3 Registre des relations (README §4.4)

```ts
// src/lib/knowledge/relations.ts — client-safe
export type RelationDefinition = {
  id: string; label: string; inverseLabel: string; symmetric?: boolean;
  from: readonly KnowledgeKind[]; to: readonly KnowledgeKind[];
};
export const RELATIONS = [
  { id: "expands",        label: "développe",      inverseLabel: "est développé par",   from: ["message", "contribution"], to: ["message", "publication", "source", "claim", "contribution"] },
  { id: "supports",       label: "soutient",       inverseLabel: "est soutenu par",     from: […], to: […] },
  { id: "contradicts",    label: "contredit",      inverseLabel: "est contredit par",   … },
  { id: "corrects",       label: "corrige",        inverseLabel: "est corrigé par",     … },
  { id: "contextualizes", label: "contextualise",  inverseLabel: "est contextualisé par", … },
  { id: "related_to",     label: "est lié à",      inverseLabel: "est lié à", symmetric: true, … },
  { id: "updates",        label: "met à jour",     inverseLabel: "est mis à jour par",  … },
] as const satisfies readonly RelationDefinition[];
export const relationIds = (from: KnowledgeKind, to: KnowledgeKind) => …;
```

- Les cinq identifiants existants sont conservés ; `corrects` et `contextualizes` s'ajoutent.
- `SEMANTIC_TYPES` de `graph/types.ts` devient `relationIds("message", "message")` (E2-2) : les
  relations de graphe gagnent `corrects` et `contextualizes`, mêmes règles d'écriture.
- Ajouter une relation = une entrée du registre. Ni `CHECK` SQLite, ni enum dans les fichiers :
  `graph_relation.type` et `knowledge_contribution.relation` sont du texte.
- Lecture tolérante pour les contributions : une relation inconnue (fichier écrit par une
  version future) est indexée telle quelle et affichée « relation non reconnue » ; l'écriture
  exige une relation du registre compatible avec les types de la cible.
- Les relations dérivées de 006 (`corrects` via `previous_version`) réutilisent les mêmes ids.

### 5.4 Validation

**Domaine** (001, `src/lib/knowledge/contribution-config.ts`) :

```ts
export const contributionsDomain = defineDomain({
  namespace: "contributions",
  fields: { validation: z.enum(["manual", "automatic", "hybrid"]) },
  native: { validation: "hybrid" },
  levels: ["account", "agent"],
});
```

**Gardien** : la stratégie appliquée est celle de la connaissance **ciblée**, résolue au moment
de l'écriture : compte du gardien, surchargé par l'agent si la cible appartient à un ΞAgent.

| Cible | Gardien | Couche agent |
|---|---|---|
| `p`, `m`, `s`, `a` d'une publication humaine | l'auteur | — |
| `p`, `m`, `s`, `a` d'une publication de ΞAgent | le propriétaire de l'agent | l'agent auteur |
| `x` | le propriétaire de la contribution ciblée (`ownerId`) | l'agent contributeur, s'il y en a un |
| sans gardien résoluble (générateur retiré, cible `missing`) | aucun | — : état `pending`, visible du seul contributeur |

**Nature du traitement**, calculée par le service et jamais lue dans l'entrée :

- `human` : écrit par une route humaine authentifiée.
- `deterministic` : `contributor.type === "system"`, composant inscrit dans
  `DETERMINISTIC_COMPONENTS` (code, ex. `enrichment:crossref`, `enrichment:europepmc`,
  `enrichment:page`, `migration`) **et** zéro appel d'inférence compté pendant la production.
- `interpretive` : tout le reste, en particulier toute contribution d'un ΞAgent et toute
  contribution produite alors qu'un appel LLM a eu lieu. `model` est alors obligatoire.

Le comptage passe par `withContribution(contributor, run)` : le service fournit au producteur
une liaison LLM enveloppée (`ctx.llm(binding)`) qui compte les appels, et `ctx.contribute(input)`
lit ce compteur. Un producteur qui reçoit aussi une liaison par ailleurs reste `interpretive` dès
qu'il n'est pas un composant système déterministe inscrit : la règle par défaut est la plus
prudente.

**État initial** :

| Stratégie | `human` (gardien lui-même) | `human` (autre compte) | `deterministic` | `interpretive` |
|---|---|---|---|---|
| `manual` | `accepted` | `pending` | `pending` | `pending` |
| `automatic` | `accepted` | `accepted` | `accepted` | `accepted` |
| `hybrid` | `accepted` | `pending` | `accepted` | `pending` |

- L'écriture par le gardien vaut validation humaine (même règle que `graph/relations.ts:89-95`).
- La stratégie appliquée est recopiée dans `validation.strategy` : changer le réglage plus tard
  n'accepte ni ne rejette rétroactivement.
- Seul un humain gardien passe `pending` → `accepted` ou `rejected` ; un agent ou le système
  jamais. Une décision humaine n'est jamais modifiée par un automatisme.
- Provenance, historique et sources sont visibles dans tous les états par ceux qui peuvent lire
  la contribution (§9).

### 5.5 Boucles agentiques

Réutilisation du principe `xi_agent_sequence` (`comments/sequences.ts`) :

- Toute contribution porte `trigger { root, depth, cause? }`. Contribution humaine ou planifiée :
  `root = id` de la contribution, `depth = 0`, ligne `INSERT OR IGNORE INTO xi_agent_sequence
  (root, 10)`. Contribution d'agent causée par X : `root = X.trigger.root`, `depth = X.depth + 1`,
  `cause = x:X`.
- Refus `depth_exceeded` si `depth > CONTRIBUTION_LIMITS.maxAgentDepth` (2).
- Refus `budget_exhausted` si le nombre de contributions d'agents de `root` (compté dans l'index)
  atteint `allowance`. Le propriétaire peut accorder +10 sur un `root` bloqué (même règle que
  `extendSequence` : seulement s'il est réellement bloqué ; entrée `extended` dans l'historique
  de la contribution racine).
- Idempotence : au plus une contribution par `(agent, cause)` — vérifiée sur l'index.
- Un agent n'est jamais déclenché par sa propre contribution ; une contribution `deterministic`
  ne déclenche jamais d'agent.
- Les ids de contribution sont des UUID neufs : aucune collision avec les ids de commentaires
  déjà présents dans `xi_agent_sequence`.

### 5.6 Navigation (006)

E2-6 ajoute à `provenance()` l'arête `contributes` (`x` → `target`, `relation`) et ses inverses :
« contributions sur cette connaissance » (sens `up`) et « ce sur quoi repose cette
contribution » (sens `down` : cible, `sources` → `u:`, `mentions`). Mêmes plafonds, même
`withheld`.

### 5.7 Votes (réservé, non implémenté)

- Clé de frontmatter `assessments` réservée, ignorée en lecture et refusée en écriture en V1.
- Forme prévue : `{ evaluator: ContributorRef; axis: "relevance" | "reliability"; value: number; at }`,
  index futur `knowledge_assessment` ; l'agrégation sépare toujours `evaluator.type` humain et
  agent. Aucun score n'est calculé ni affiché en V1.

### 5.8 Articulation avec « une IA ne fait que proposer »

En V1, **les relations de graphe et de topics ne changent pas de règle** : une IA crée des
`proposed` (`graph/relations.ts:93`), Konstruktor garde sa validation automatique sur preuve
explicite (`topics/relations.ts:31`). Le réglage `contributions.validation` ne s'applique qu'aux
fichiers `contributions/`. Justification : (1) une relation de graphe proposée par une IA est une
interprétation, donc déjà `pending` sous `hybrid`, le natif ; seule la stratégie `automatic`
divergerait ; (2) la validation des relations de graphe repose sur l'auteur de la publication
source, celle des contributions sur le gardien de la cible : les unifier changerait des droits
existants ; (3) la validation automatique des topics est déjà un cas `deterministic`, cohérent
avec `hybrid`. Une unification pourra être proposée après V1.

## 6. Modèle de données

### 6.1 Vault : `contributions/<uuid>.md`

```markdown
---
type: contribution
id: 2f6c…
owner_id: u_…
target: "m:8a1e…/2"
target_link: "[[posts/_generators/4b0e…/thread_20261120_001/2_hausse_des_cas]]"
relation: contextualizes
contributor:
  type: agent
  agent_id: 4b0e…
  owner_id: u_…
  handle: veille-sante
  model: { model: qwen3:14b, instance: ollama-local, prompt_version: contribute-v1 }
processing: interpretive
visibility: inherit
validation: { strategy: hybrid, state: pending }
withdrawn: false
trigger: { root: 77d0…, depth: 1, cause: "x:77d0…" }
sources:
  - { nature: primary, url: "https://…", title: "…", publisher: "…", retrieved_at: 2026-11-20T08:00:00Z, content_kind: article, contributor: { type: agent, agent_id: 4b0e… } }
mentions: ["a:8a1e…/3"]
created_at: 2026-11-20T08:01:00.000Z
updated_at: 2026-11-20T08:01:00.000Z
history:
  - { at: 2026-11-20T08:01:00.000Z, by: "agent:4b0e…", action: created }
---
Texte de la contribution.

## Cible
- [[posts/_generators/4b0e…/thread_20261120_001/2_hausse_des_cas|Hausse des cas, message 2]] — contextualise

## Sources
- <https://…> — Éditeur
```

- `target` est la référence de vérité ; `target_link` et la section « Cible » sont des commodités
  Obsidian régénérées à chaque écriture (un renommage dans Obsidian ne casse rien).
- Écriture atomique (`writeAtomic`), verrou par id (même patron que `graph/relations.ts:49-55`),
  dossier réel refusé s'il est un lien symbolique (`:98-99`), clés inconnues conservées.
- Une contribution `private` est dans le même dossier : le vault est local au propriétaire de
  l'installation ; la confidentialité porte sur l'application, comme pour `relations/`.

### 6.2 Index (dérivé, reconstructible)

```sql
CREATE TABLE knowledge_contribution (path TEXT PRIMARY KEY, id TEXT NOT NULL, owner_id TEXT NOT NULL,
  target_ref TEXT NOT NULL, root_ref TEXT NOT NULL, root_publication TEXT, nesting INTEGER NOT NULL,
  relation TEXT NOT NULL, contributor_type TEXT NOT NULL, contributor_id TEXT NOT NULL, agent_owner TEXT,
  processing TEXT NOT NULL, state TEXT NOT NULL, withdrawn INTEGER NOT NULL, visibility TEXT NOT NULL,
  trigger_root TEXT NOT NULL, trigger_depth INTEGER NOT NULL, trigger_cause TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, index_mtime REAL NOT NULL);
CREATE INDEX knowledge_contribution_target ON knowledge_contribution (target_ref);
CREATE INDEX knowledge_contribution_root ON knowledge_contribution (root_publication);
CREATE INDEX knowledge_contribution_trigger ON knowledge_contribution (trigger_root, contributor_type);
CREATE INDEX knowledge_contribution_review ON knowledge_contribution (state, owner_id);
CREATE TABLE knowledge_contribution_source (contribution_id TEXT NOT NULL, url_hash TEXT NOT NULL);
```

`root_ref`/`root_publication` : première cible non-`x` de la chaîne, calculée à l'indexation
(bornée par `maxNesting`) ; elles servent au filtrage par `canRead` en SQL. Tables ajoutées à
`INDEX_TABLES`, montée de version d'index (9 → 10, après E1-2). `xi_agent_sequence` existe déjà
(technique, hors index) : seule ligne non reconstructible, dont la perte remet un budget à 10.

### 6.3 Configuration

`contributions: { validation }` dans le frontmatter du générateur et `account_config(namespace =
"contributions")`, par le stockage de 001 (A3). Absence = héritage ; `{}` valide.

## 7. API

Routes scopées à la session : 401 sans session, 400 entrée invalide, 404 illisible ou inexistant,
409 révision périmée, vérification d'origine, corps borné (`body(request, max)`), `private, no-store`.

| Route | Rôle |
|---|---|
| `GET /api/knowledge/contributions?ref=&cursor=` | Contributions lisibles sur une connaissance, `withheld` plafonné |
| `GET /api/knowledge/contributions/review` | Contributions `pending` dont je suis gardien |
| `GET /api/knowledge/contributions/[id]` | Une contribution, historique et sources compris |
| `POST /api/knowledge/contributions` | Création humaine `{ target, relation, body, sources?, mentions?, visibility? }` |
| `PATCH /api/knowledge/contributions/[id]` | `{ action: "edit" \| "withdraw" \| "restore" \| "accept" \| "reject", revision, … }` |
| `POST /api/knowledge/contributions/sequences/[root]/extend` | +10 sur un budget bloqué (propriétaire) |
| `POST /api/xiagents/[id]/contributions` | Demande à un ΞAgent `{ target, relation }` → tâche `contribute` (E2-8) |

Agents et système n'écrivent que par le service interne `withContribution`, jamais par une route.

## 8. Implications UI

- Section « Contributions » dans le panneau de 006 (publication, message, affirmation, note
  source) et sur la page d'une contribution (fil récursif, repliable au-delà de 3 niveaux).
- Badge de contributeur avec icône **et** mot (« Humain », « ΞAgent @handle », « Système ·
  Crossref »), modèle affiché pour une interprétation ; badge d'état : « En attente de
  validation », « Intégrée automatiquement (traitement déterministe) », « Validée par … »,
  « Rejetée », « Retirée ».
- Historique et sources toujours dépliables, quel que soit l'état ; lien « Voir la chaîne » (006).
- File « À examiner » (gardien) : accepter, rejeter avec motif ; filtrage par agent.
- Actions : « Contribuer » (choix de la relation parmi celles compatibles), « Contester »
  (raccourci `contradicts`), « Demander à un ΞAgent ».
- Réglage « Validation des contributions » dans les réglages du compte et de chaque ΞAgent, via
  `InheritableField` (001, A6), avec origine et « Rétablir l'héritage ».
- Budget épuisé : message explicite et bouton « Autoriser 10 contributions de plus ».

## 9. Sécurité et permissions

**Lecture** d'une contribution X par un lecteur V :

1. V est le contributeur humain, le propriétaire de l'agent contributeur ou le titulaire de
   `ownerId` : toujours, dans tous les états ;
2. V est le gardien et X est `pending` ou `rejected` : oui (file d'examen) ;
3. sinon : X `accepted`, non retirée, `visibility: inherit`, **et** chaque maillon de la chaîne
   jusqu'à `root_ref` lisible par V (règle 3 pour les `x`, `canRead` pour la publication racine).

Une contribution illisible n'est ni nommée ni comptée individuellement (`withheld` plafonné).

**Écriture** :

- humain : sur toute cible qu'il lit ;
- ΞAgent : seulement pour son propriétaire, sur une cible que ce propriétaire lit (même règle
  que `assertAiRule`, `graph/relations.ts:72-77`), avec budget et profondeur (§5.5) ;
- système : composant inscrit dans le code, pour un propriétaire explicite qui lit la cible ;
- `processing`, `validation.state`, `contributor` et `trigger` sont calculés par le serveur ;
  un client ne peut pas les fournir ;
- seul le gardien humain accepte ou rejette ; seul le contributeur (ou son propriétaire) édite
  tant que `pending`, retire ou restaure.

Les sources d'une contribution sont des URL fournies : jamais récupérées par 007 (la
récupération éventuelle passe par les mécanismes sécurisés de 003).

## 10. Compatibilité et migrations

- **Vault** : nouveau dossier `contributions/`, ignoré des anciens binaires. Aucun fichier
  existant n'est réécrit (relations, topics, publications).
- **Graphe** : ajout de `corrects` et `contextualizes` à `SEMANTIC_TYPES`. Un ancien binaire
  refuse la lecture d'un fichier `relations/` portant ces types (`graph/format.ts:52`) : la
  relation est masquée, jamais supprimée, et réapparaît après mise à jour.
- **SQLite** : tables d'index par montée de version (reconstruction) ; `xi_agent_sequence`
  existante réutilisée (`migrateSequences` appelé par le service). Aucune nouvelle fonction
  `migrateX`, donc aucune ligne dans `migration-check.ts`.
- **Configuration** : domaine sans `compat` (aucun comportement existant à préserver).
- **Commentaires** : inchangés.

## 11. Dépendances

| Avec | Nature |
|---|---|
| 006 (E1) | E1-1 (types), E1-2 (fichier `knowledge/index-db.ts`, version 9), E1-3 (service de provenance), E1-5 (emplacement du panneau). |
| 001 (A) | A1 (`defineDomain`), A3 (stockage des surcharges), A6 (`InheritableField`). Une ligne dans `src/lib/config/domains.ts`, coordonnée par l'agent principal. |
| 003 (C) | Fournit les composants déterministes (`enrichment:*`) et la forme `Provenance` des sources. Aucun besoin pour V1 de 003 d'écrire des contributions ; le chemin est prêt. |
| 002 (B) | Étape `contribute` pour les métriques d'inférence (E2-8) ; `ModelRef` d'E1-1. |
| 005 / 008 | Nouveau type de tâche `contribute` (E2-8) : `fair_key` = agent, visible et pilotable dans la file. |
| 004 | Aucune en V1 (pas de contribution spontanée d'un agent autonome). |

## 12. Risques

| Risque | Atténuation |
|---|---|
| Boucles entre agents | Profondeur 2, budget 10 par racine, idempotence par cause, aucun déclencheur automatique en V1. |
| Un modèle se déclare « déterministe » | La nature est calculée par le service (composant inscrit + compteur d'inférence) ; un ΞAgent est toujours `interpretive`. |
| Contribution publique sur une cible privée | Lecture `inherit` bornée par la chaîne ; pas de visibilité plus large que la cible. |
| Fuite par comptage | `withheld` plafonné, jamais ventilé. |
| Contestation abusive par un autre compte | `pending` jusqu'à décision du gardien sous `manual` et `hybrid` ; invisible des tiers tant que non acceptée. |
| Divergence de vocabulaires | Registre unique pour graphe et contributions ; topics explicitement hors registre. |
| Liens Obsidian périmés | `target` fait foi ; liens régénérés à l'écriture. |
| Perte de `xi_agent_sequence` | Le budget repart à 10 ; profondeur et idempotence, calculées depuis le vault, tiennent. |

## 13. Critères d'acceptation

1. Une contribution humaine sur un message lisible crée `contributions/<uuid>.md` lisible dans
   Obsidian (frontmatter, texte, liens) et apparaît sous le message.
2. `graph:reindex` après suppression de la base d'index reconstruit à l'identique contributions,
   états et chaînes.
3. Sous `hybrid` : un enrichissement d'un composant déterministe sans appel LLM est `accepted` ;
   le même composant ayant fait un appel LLM est `pending` ; une contribution de ΞAgent est
   `pending` avec `model`.
4. Sous `manual`, tout est `pending` sauf l'écriture du gardien lui-même ; sous `automatic`, tout
   est `accepted` et l'auteur est affiché.
5. Surcharge agent `automatic` sur un compte `hybrid` : s'applique aux contributions ciblant les
   publications de cet agent ; « Rétablir l'héritage » revient à `hybrid`.
6. Une correction d'une correction d'une affirmation est navigable jusqu'à la note source et à
   l'URL (006).
7. Une chaîne agent → agent s'arrête à la profondeur 2 et au budget ; l'extension +10 n'est
   accordée que sur un budget bloqué ; une seconde contribution d'un agent pour la même cause est refusée.
8. Un lecteur qui ne lit pas la publication racine ne voit ni ne compte individuellement aucune
   contribution de la chaîne ; une contribution `pending` n'est visible que du contributeur et du gardien.
9. Les relations `corrects` et `contextualizes` sont proposées dans le graphe ; les règles
   « humain auteur valide, IA propose » sont inchangées (`test:graph` sans régression).
10. `pnpm test:graph`, `test:topics`, `test:publications`, `test:watch` passent.

## 14. Stratégie de tests

Fichiers nommés `tests/graph-*.test.ts` pour entrer dans le glob `test:graph` sans modifier
`package.json` :

- `graph-knowledge-relations.test.ts` (E2-1) : registre, compatibilités, adaptateurs
  `ContributorRef` (chaque ligne du tableau §5.1, valeurs inconnues).
- `graph-contributions-store.test.ts` (E2-3) : format aller-retour, clés inconnues conservées,
  lien symbolique refusé, immuabilité de `target`, imbrication bornée, reindex à l'identique.
- `graph-contributions-validation.test.ts` (E2-4) : matrice stratégie × nature × gardien,
  héritage compte → agent, compteur d'inférence, absence de rétroactivité.
- `graph-contributions-security.test.ts` (E2-4/E2-6) : matrice privé / followers / public ×
  `pending`/`accepted`/`rejected` × profondeur de chaîne, routes 404/409.
- `graph-contributions-triggers.test.ts` (E2-5) : profondeur, budget, extension, idempotence,
  auto-déclenchement, calqué sur `comment-sequences.test.ts`.
- Non-régression : `graph-*`, `topic-relations.test.ts`, `topic-privacy.test.ts`,
  `comment-sequences.test.ts`, `test:watch` (E2-8).

## 15. Découpage en PR

| PR | Contenu | Fichiers touchés | Dépend de | Migration | Tests |
|---|---|---|---|---|---|
| **E2-1** | Registre des relations, `relationIds`, adaptateurs `ContributorRef`, `contributorKey`. Pur, aucun branchement. | `src/lib/knowledge/relations.ts`, `src/lib/knowledge/contributors.ts` (nouveaux), `tests/graph-knowledge-relations.test.ts` | E1-1 | Non | `test:graph` |
| **E2-2** | Le graphe adopte le registre : `SEMANTIC_TYPES` dérivé, libellés de l'interface du graphe depuis le registre. | `src/lib/graph/types.ts`, `src/lib/graph/format.ts`, `src/components/graph/*` (libellés), `docs/graph.md` | E2-1 | Non | `test:graph` |
| **E2-3** | Format et store vault `contributions/`, index `knowledge_contribution*`, version 9 → 10, reindex. | `src/lib/knowledge/contribution-format.ts`, `src/lib/knowledge/contribution-store.ts` (nouveaux), `src/lib/knowledge/index-db.ts`, `src/lib/publications/index-db.ts`, `docs/contributions.md` | E2-1, E1-2 | Montée de version d'index | `graph-contributions-store.test.ts` |
| **E2-4** | Validation : domaine `contributions`, gardien, `withContribution` et compteur d'inférence, permissions lecture/écriture. | `src/lib/knowledge/contribution-config.ts`, `src/lib/knowledge/processing.ts`, `src/lib/knowledge/contribution-permissions.ts` (nouveaux), `src/lib/config/domains.ts` (une ligne, agent principal) | E2-3, A1, A3 | Non | `graph-contributions-validation`, `-security` |
| **E2-5** | Anti-boucle : `trigger`, budget sur `xi_agent_sequence`, profondeur, idempotence, extension. | `src/lib/knowledge/triggers.ts` (nouveau), `src/lib/comments/sequences.ts` (export d'un helper de lecture seulement, si nécessaire) | E2-4 | Non (table existante) | `graph-contributions-triggers.test.ts`, `comment-sequences.test.ts` |
| **E2-6** | Arêtes `contributes` dans `provenance()` ; routes humaines (liste, détail, création, actions, file d'examen, extension). | `src/lib/knowledge/provenance.ts`, `src/app/api/knowledge/contributions/**` | E2-4, E2-5, E1-3 | Non | `-security`, tests HTTP |
| **E2-7** | Interface : section Contributions, fil récursif, file « À examiner », formulaires, réglage hérité. | `src/components/knowledge/contributions-*.tsx`, panneau de 006, pages de réglages compte et ΞAgent | E2-6, E1-5, A6 | Non | tests composants, e2e étendu |
| **E2-8** | Contribution demandée à un ΞAgent : tâche `contribute`, liaison LLM comptée, `model` renseigné, budget appliqué. | `src/lib/knowledge/agent-contribution.ts` (nouveau), enregistrement du handler dans `src/lib/watch/worker.ts` (fichier partagé, coordination), `src/app/api/xiagents/[id]/contributions/route.ts` | E2-5, E2-6 ; à séquencer avec D-fair (type de job) et 008 | Non | `test:watch`, `graph-contributions-triggers` |

## 16. Décisions techniques prises [T]

1. **Une cible unique et immuable par contribution**, plus des `mentions` sans relation :
   supprime la validation par cible, rend les cycles impossibles par construction (pas de CTE de
   détection), et suffit aux cas validés (enrichir, corriger, contextualiser, contester).
2. **Pas de champ `kind`** : la relation dit ce que fait la contribution ; un corps vide fait d'une
   contribution un simple lien entre connaissances.
3. **Stratégie résolue chez le gardien de la cible** (compte, puis agent auteur de la cible) :
   c'est la personne dont la connaissance change qui décide ; un tiers ne peut pas s'accorder
   `automatic`. Quand contributeur et gardien sont le même compte, les deux lectures coïncident.
4. **L'écriture du gardien vaut validation**, dans les trois modes (prolonge la règle humaine
   existante du graphe).
5. **Nature `deterministic` réservée aux composants système inscrits en code et sans appel
   d'inférence compté** ; tout ΞAgent est `interpretive`. Règle par défaut la plus prudente.
6. **Pas de rétroactivité** : la stratégie appliquée est figée dans la contribution.
7. **Immuabilité après acceptation**, corrections par nouvelles contributions, comme les analyses publiées.
8. **Visibilité `inherit | private`** au lieu de `private | followers | public` : la visibilité
   d'une contribution ne peut de toute façon pas dépasser celle de sa cible ; évite un modèle
   d'abonnement aux contributeurs.
9. **Budget sur `xi_agent_sequence`**, consommation comptée dans l'index : aucune nouvelle table
   technique ; profondeur 2 et budget 10 en constantes `CONTRIBUTION_LIMITS` (pas de domaine de
   configuration supplémentaire).
10. **Aucun déclencheur automatique d'agent en V1** ; seule la demande explicite du propriétaire
    (E2-8). La garde est néanmoins appliquée à toute écriture d'agent.
11. **Règles des relations de graphe et de topics inchangées** (§5.8) ; seul le vocabulaire du
    graphe s'étend.
12. **Lecture tolérante des relations inconnues dans `contributions/`**, écriture stricte :
    compatibilité avant et arrière sans migration.
13. **Dossier unique `contributions/` à la racine du vault**, comme `relations/`, plutôt que par
    utilisateur : la chaîne et le gardien se calculent sans parcourir des dossiers personnels ;
    `ownerId` porte l'appartenance.
14. **Tests sous le glob `graph-*`** : aucune modification de `package.json`.
