# Spécifications du cycle « ΞAgents autonomes et connaissances durables »

Ce dossier rassemble les huit spécifications du cycle et les règles qui les
relient. Une spec décrit **ce qui sera construit** : elle ne décrit pas l'existant
(voir `docs/*.md`) et n'est pas une documentation d'utilisation.

État : **spécifications validées fonctionnellement, implémentation non démarrée.**
Les arbitrages du propriétaire (novembre 2026) priment sur les propositions
initiales des analyses préparatoires.

## 1. Vision

Xi est une application **local-first**. Une installation sert quelques comptes ;
chaque utilisateur gère ses propres ΞAgents, connaissances et tâches.

- **Aucun rôle administrateur, aucun tableau de bord global.** Les paramètres
  d'installation sont des réglages techniques locaux (variables d'environnement),
  consultables en lecture seule, et non un niveau de permission.
- **Automatique par défaut, personnalisable à tout moment.** Toute valeur a un
  défaut natif ; l'utilisateur peut la surcharger et revenir à l'héritage.
- **Configurable au maximum, obligatoire au minimum.** Une configuration vide est
  valide.
- **Les connaissances sont durables, les données techniques sont temporaires.**
- **Pas de surarchitecture** : une abstraction n'est introduite que si au moins
  deux consommateurs du cycle en ont besoin.

## 2. Les spécifications

| # | Spec | Préfixe PR | Résumé |
|---|---|---|---|
| 001 | [config-overrides](001-config-overrides.md) | `A` | Résolveur de configuration à 4 niveaux avec origine de chaque valeur |
| 002 | [llm-observability](002-llm-observability.md) | `B` | Une ligne de métriques par inférence, 30 jours, consultation simple |
| 003 | [source-enrichment](003-source-enrichment.md) | `C` | Garde de contenu exploitable, enrichissement déterministe par adaptateurs |
| 004 | [agent-autonomy](004-agent-autonomy.md) | `D-auto` | Autonomie éditoriale, cycles de collecte et d'évaluation |
| 005 | [scheduler-fairness](005-scheduler-fairness.md) | `D-fair` | Round-robin par bandes de priorité, vieillissement depuis la création |
| 006 | [knowledge-graph](006-knowledge-graph.md) | `E0`, `E1` | Conservation des preuves, références unifiées, navigation de provenance |
| 007 | [knowledge-contributions](007-knowledge-contributions.md) | `E2` | Contributions dans le vault, validation hybride, relations sémantiques |
| 008 | [queue-management](008-queue-management.md) | `Q` | File visible et pilotable, surcharges manuelles réversibles |

## 3. Vocabulaire commun

| Terme | Sens |
|---|---|
| Installation | Une instance de Xi (un vault, une base SQLite, ses variables d'environnement) |
| Compte / propriétaire (`owner`) | Un utilisateur ; il possède ses ΞAgents, tâches et connaissances privées |
| Valeur native | Défaut codé dans Xi |
| Garde-fou technique | Borne d'installation qu'aucune surcharge ne franchit (plancher, plafond, interrupteur) |
| Surcharge | Valeur explicitement stockée à un niveau ; son absence signifie « hériter » |
| Donnée technique | Donnée de travail purgeable (articles collectés, claims non publiés, cache d'enrichissement, métriques, jobs, runs) |
| Connaissance | Contenu du vault qui survit aux purges (publications, notes sources, affirmations publiées et leurs preuves, contributions, relations) |
| Tâche | Une ligne de `watch_job` vue par l'utilisateur |

## 4. Contrats communs

Ces contrats sont **définis une seule fois** ici et précisés dans la spec
propriétaire indiquée. Les autres specs les référencent sans les redéfinir.

### 4.1 Configuration (propriétaire : 001)

- Niveaux, du plus faible au plus fort : `native` → `installation` → `account` →
  `agent`. Type `ConfigOrigin = "native" | "installation" | "account" | "agent"`.
- Un garde-fou d'installation est appliqué **après** la fusion, par bornage
  (`clamp`) ou interdiction ; il l'emporte toujours, et la valeur effective
  indique qu'elle a été bornée.
- Résolution **au moment de l'utilisation**, par la fonction pure
  `resolveSettings` (`src/lib/config/`), qui rend la valeur, son origine et la
  valeur héritée.
- **Stockage des surcharges explicites seulement.** Absence = héritage. Écriture
  sous la forme `{ revision, set, unset }` ; « Rétablir l'héritage » = `unset`.
- **Agent** : une clé de premier niveau par domaine dans le frontmatter du
  générateur (`autonomy`, `enrichment`, `contributions`), schéma strict à
  l'écriture, tolérant à la lecture. `{}` est valide.
- **Compte** : table générique `account_config(owner, namespace, settings, revision, updated_at)`.
- Domaines existants (`llm.options`, `publication_format`, `watch.format`) lus par
  des adaptateurs, sans déplacement de données.
- **`watch` reste strict et inchangé pendant tout le cycle.**
- **Compatibilité de comportement** : quand la valeur native d'un nouveau domaine
  diffère du comportement actuel (autonomie, enrichissement), une migration de
  vault idempotente écrit sur chaque agent existant une surcharge explicite
  égale au comportement actuel, attribuée à `system:migration`. L'agent garde
  son comportement, la surcharge est visible et l'utilisateur peut la rétablir.
  Le mécanisme est fourni une fois par 001 et réutilisé par 003 et 004.

### 4.2 Contributeurs et provenance (propriétaire : 007 pour `ContributorRef`, 003 pour la nature des sources)

```ts
type ContributorRef =
  | { type: "human"; userId: string }
  | { type: "agent"; agentId: string; ownerId: string; model?: ModelRef }
  | { type: "system"; component: string; model?: ModelRef }; // "konstruktor", "enrichment:crossref", "migration"…

type SourceNature = "primary" | "registry" | "complementary";
// primary : la source d'origine (article, page) ; registry : registre scientifique
// (Crossref, Europe PMC) ; complementary : autre source tierce.

type Provenance = {
  nature: SourceNature;
  contributor: ContributorRef;   // qui a produit l'information dans Xi
  provider?: string;             // identifiant de l'adaptateur
  url?: string;
  retrievedAt: string;           // ISO 8601
  contentKind: string;           // "abstract", "title", "claim", "note"…
};
```

- Les types vivent dans `src/lib/knowledge/types.ts` (module client-safe, sans
  dépendance serveur), créé par la PR `E1-1`.
- Les acteurs existants (`human|ai` dans le graphe et les publications,
  `human|agent|inference` dans les topics) sont **traduits par adaptateurs** ;
  aucun fichier existant n'est réécrit.
- La distinction **déterministe / interprétation** se déduit du chemin de code
  qui produit l'information (appel LLM ou non), jamais d'une déclaration du
  modèle : toute information issue d'un appel LLM porte `model`.

### 4.3 Références de connaissances (propriétaire : 006)

- `KnowledgeRef` étend les `NodeId` du graphe (`g:`, `p:`, `m:` inchangés) avec
  des préfixes pour les notes sources, URL, topics, commentaires, affirmations et
  contributions. La liste exacte et la forme des identifiants d'affirmation
  durables sont fixées par 006.
- Une référence reste **résolvable après la purge des données techniques** et la
  suppression de l'agent auteur ; un nœud disparu se présente comme tel, sans
  casser la navigation.

### 4.4 Relations sémantiques (propriétaire : 007)

Vocabulaire V1 : `expands`, `supports`, `contradicts`, `corrects`,
`contextualizes`, `related_to`, `updates`. Les cinq existants
(`graph/types.ts`) gardent leur nom ; `corrects` et `contextualizes` s'ajoutent.
La liste est un **registre en code** (pas une contrainte `CHECK` SQLite ni un enum
figé dans les fichiers) : ajouter une relation ne demande ni migration ni
réécriture du vault.

### 4.5 Durabilité (propriétaires : 006 pour la règle, chaque spec pour ses données)

| Classe | Exemples | Rétention |
|---|---|---|
| Technique | `watch_item`, `watch_claim` non publié, cache d'enrichissement, `llm_inference`, `watch_job`, runs | Purgée (30 jours par défaut) |
| Connaissance | Publications, `_sources`, affirmations publiées et leurs preuves, contributions, relations | Vault, tant que la connaissance existe ; seule une suppression explicite de l'utilisateur l'efface |

Règle : **tout ce qu'une connaissance référence est recopié dans le vault avant
que la donnée technique d'origine ne soit purgeable.** Une purge technique ne
touche jamais le vault.

### 4.6 Tâches et ordonnancement (propriétaires : 005 pour la priorité calculée, 008 pour les surcharges)

- `watch_job` reste la file unique. Nouveaux types de job : `enrich-item` (003).
  `enrich-publication` garde son sens actuel (découverte de topics).
- Chaque job porte une `fair_key` (agent, ou propriétaire pour les jobs sans
  agent) calculée à l'`enqueue`.
- **Priorité calculée** (005) : priorité de base + bonus d'étape + vieillissement
  compté depuis `created_at` ; regroupée en bandes ; round-robin entre
  `fair_key` d'une même bande.
- **Surcharge manuelle** (008) : stockée à part, jamais mêlée à la priorité
  calculée ; elle ne déplace une tâche que **parmi les tâches du même
  propriétaire** et ne fait jamais passer une tâche devant les garde-fous
  (dépendances, pause, calendrier, concurrence).
- Une inférence à la fois par défaut (`XI_INFERENCE_CONCURRENCY = 1`) ; aucune
  spec n'exige de parallélisme d'inférence.

### 4.7 Permissions (toutes les specs)

- Toute API nouvelle est scopée au propriétaire de la session. Une ressource
  d'un autre compte répond 404, comme les routes existantes.
- La lecture de connaissances suit `canRead` (publications) à **chaque saut** de
  navigation ; un nœud illisible est compté, jamais nommé.
- Les données mutualisées entre comptes (cache de récupération réseau,
  enrichissements de sources publiques) ne révèlent jamais quels comptes ou
  agents s'en servent.

### 4.8 Migrations SQLite (toutes les specs)

- Une fonction `migrateX(db)` par module : idempotente, additive seulement
  (tables, colonnes, index). Un ancien binaire continue de fonctionner sur le
  schéma étendu ; le retour arrière ne trouve rien de supprimé.
- Enregistrement dans la liste unique de `src/lib/maintenance/migration-check.ts`.
  **Ce fichier est modifié uniquement par l'agent principal**, une ligne par PR,
  dans l'ordre des merges.
- Les tables dérivées du vault changent par montée de version d'index
  (`xi_index_meta`) : reconstruction automatique, aucune migration de données.
- Une migration de vault (réécriture de frontmatter) est une étape distincte,
  idempotente, journalisée, exécutée seulement avec autorisation explicite.
- Preuve : `pnpm db:migration-check` sur une copie de la base.

## 5. Dépendances, vagues et coordination

Section complétée après consolidation des huit specs : voir §5 à §8 ci-dessous.
