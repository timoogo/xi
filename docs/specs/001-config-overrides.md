# 001 — Configuration avec héritage et surcharges

Préfixe PR : `A`. Contrat commun : [README §4.1](README.md#41-configuration-propriétaire--001).
Les références `fichier:ligne` sont relevées sur `main` au commit `6c6aca5`.

Légende : **[P]** décision validée par le propriétaire ; **[T]** décision technique prise dans
cette spec (justifiée en fin de document).

## 1. Objectif

Un mécanisme unique pour obtenir, au moment de l'utilisation, la valeur effective d'un réglage à
partir de quatre niveaux, avec l'origine de chaque valeur, les garde-fous de l'installation, et la
possibilité de surcharger puis de rétablir l'héritage champ par champ. Il sert les domaines du
cycle : `autonomy` (004), `enrichment` (003), `contributions` (007).

## 2. Périmètre et exclusions

Dans le périmètre :

- le résolveur pur `resolveSettings` et la définition d'un domaine ;
- le stockage compte (`account_config`) et agent (clé de premier niveau par domaine) ;
- l'écriture `{ revision, set, unset }` et la restauration individuelle ;
- des adaptateurs pour les deux mécanismes existants (options LLM, limites de format), sans
  déplacement de données ;
- le mécanisme réutilisable de **compatibilité de comportement** (migration de vault) ;
- les routes génériques et le composant d'interface `InheritableField`.

Exclus :

- les domaines eux-mêmes : 003, 004 et 007 déclarent leurs définitions et leurs garde-fous ;
- le schéma `watch` (**[P]** strict et inchangé), `schedule`, la sélection d'instance LLM
  (`resolveLLM` reste un choix ordonné, pas une fusion) ;
- le YAML `xiagent` v1 (aucun champ ajouté par 001) ;
- toute administration de l'installation ; les variables d'environnement restent la seule
  configuration d'installation.

## 3. État actuel du code

| Sujet | Fait observé |
|---|---|
| Niveau agent | Frontmatter de `generators/<handle>/index.md`, clés de premier niveau `editorial`, `watch`, `schedule`, `llm`, `profile`, `pause`, `bloub`, chacune avec `revision`, `updatedAt`, `updatedBy` (`src/lib/accounts/store.ts:195-229`, `:253-289`). Écritures sous verrou `exclusive` (`:49`), révision optimiste par clé. |
| Création d'agent | Un seul point d'écriture initial : `save(owner, id, draft)` sans `existing` (`store.ts:107-121`), appelé par l'assistant (`:165`) et par `createAgent` (`:304`). |
| Niveau compte | SQLite, une ligne par propriétaire : `publication_format(owner, settings, revision, updated_at)` (`src/lib/watch/format-store.ts:12-14`), `llm_settings` et `llm_instance.options` (`src/lib/llm/store.ts`). « Global » = par compte (`src/lib/llm/types.ts:16-19`). |
| Valeurs natives | Constantes : `BUILTIN_INFERENCE_OPTIONS` (`llm/types.ts:46`), `DEFAULT_FORMAT` (`watch/format.ts:25-28`), `DEFAULT_WATCH_POLICY` (`accounts/types.ts:50`). |
| Installation | Variables lues par processus : `XI_INFERENCE_*` (`llm/server.ts:47-57`), `XI_RUN_RETENTION_DAYS` (`watch/orchestrator.ts:251-254`), `XI_INFERENCE_CONCURRENCY` (`orchestrator.ts:44-46`). `XI_WATCH_AUTOPUBLISH[_PUBLIC]` sont des **plafonds** (ET logique, `watch/publisher.ts:55`). |
| Fusion LLM | `mergeInferenceOptions(...layers)` : natif ← instance ← agent, un champ absent n'efface rien (`llm/types.ts:49-59`). Appelée par `resolve.ts:31,43`, `server.ts:137` et trois composants (`agent-llm-panel.tsx:131`, `llm-draft-picker.tsx:51`, `llm-settings.tsx:168`). Aucune origine par champ ; origine grossière `ResolutionSource` (`llm/types.ts:137`). |
| Fusion format | `formatOverridesSchema` partiel strict (`watch/format.ts:42`), `resolveFormat(global, overrides)` ignore `undefined` puis contrôle la cohérence après fusion (`:46-50`). Utilisée par `agentFormat` (`format-store.ts:55-56`), `publisher.ts:213`, `drafting.ts:170`, `diagnostics.ts:164`, la route des brouillons. |
| Politique `watch` | Objet complet : `maxPerDay` et `minIntervalMinutes` obligatoires (`accounts/types.ts:26-44`), réécrit en entier (`store.ts:226`, `:284-289`). Les défauts sont figés à l'écriture. |
| Sémantique `null` | `llm.instanceId/model: null` et `schedule.retentionDays: null` signifient « hériter ». |
| Fraîcheur | `watchAgents()` relit le vault (`store.ts:245`) ; le worker garde un index 30 s (`watch/worker.ts:188`) ; `ownerFormat` lit SQLite à chaque appel. |
| Interface | `OptionsFields` : champ vide = hérité, placeholder « hérité : X » (`components/llm/options-fields.tsx:16-46`). Aucun badge d'origine, aucun bouton « Rétablir ». |
| Migrations | `migrateSchemas` (`src/lib/maintenance/migration-check.ts:36-41`), appelé par `scripts/migrate-auth.ts`. Précédent de migration de vault : `src/lib/maintenance/vault-names.ts` + `scripts/vault-names.ts` (plan à blanc, puis `--apply --backup`, idempotent). |
| Routes | Helpers `accountResponse` et `body(request, max)` (`src/lib/accounts/http`), ex. `src/app/api/publishing/format/route.ts`. |

## 4. Décisions fonctionnelles validées [P]

- Hiérarchie : natif → installation → compte → agent. L'installation est consultable en lecture
  seule dans l'interface lorsque c'est pertinent.
- Les garde-fous techniques ne peuvent pas être contournés par une surcharge.
- Agent : clés de premier niveau par domaine. Compte : table générique `account_config`.
- Seules les surcharges explicites sont stockées ; absence = héritage ; une configuration vide est
  valide ; résolution au moment de l'usage ; origine de chaque valeur ; restauration individuelle.
- Réutiliser l'existant (`mergeInferenceOptions`, `resolveFormat`).
- `watch` reste strict et inchangé. Les nouveaux domaines sont introduits indépendamment.
- Les agents existants conservent leur comportement quand une valeur native nouvelle diffère
  (003 : `enrichment.strategy`, 004 : `autonomy.level`).

## 5. Contrats techniques

### 5.1 Définition d'un domaine

Une définition = schéma zod + valeurs natives + garde-fous d'installation. Rien d'autre n'est
obligatoire ; pas de registre de méta-données d'interface. **[T]**

```ts
// src/lib/config/types.ts — client-safe, n'importe que zod
export type ConfigOrigin = "native" | "installation" | "account" | "agent";
export type Env = Record<string, string | undefined>;

export type Guard<V> =
  | { kind: "min"; value: number; source: string }          // source = nom de la variable, ex. "XI_COLLECT_MIN_INTERVAL"
  | { kind: "max"; value: number; source: string }
  | { kind: "allow"; values: readonly V[]; fallback: V; source: string };

export type ConfigDomain<T extends Record<string, unknown>> = {
  namespace: string;                                         // "autonomy", "enrichment", "contributions"
  fields: { [K in keyof T]: z.ZodType<T[K]> };               // bornes stables du champ ; null seulement si valeur métier
  native: T;                                                 // complet
  levels: readonly ("account" | "agent")[];                  // niveaux où la surcharge est permise
  installation?: (env: Env) => {                             // pur, jamais d'URL ni de secret
    defaults?: Partial<T>;
    guards?: { [K in keyof T]?: Guard<T[K]> };
    problems?: string[];                                     // variable invalide : signalée, garde-fou natif conservé
  };
  check?: (values: T) => string[];                           // cohérence après fusion (modèle formatProblems)
  compat?: { id: string; value: Partial<T> };                // voir §5.4
};
export const defineDomain = <T extends Record<string, unknown>>(d: ConfigDomain<T>) => d;
```

Les définitions vivent dans le module du domaine consommateur (ex. `src/lib/enrichment/config.ts`)
et sont listées dans `src/lib/config/domains.ts` (une ligne par domaine, liste courte, **[T]**).

### 5.2 Résolution

```ts
export type Layer<T> = Partial<T>;                            // absent = hériter
export type EffectiveField<V> = {
  value: V;
  origin: ConfigOrigin;
  via?: string;                                               // précision, ex. "instance:ollama-local"
  inherited: { value: V; origin: ConfigOrigin } | null;       // valeur sans le niveau qui la définit
  bounded: { requested: V; requestedOrigin: ConfigOrigin; guard: Guard<V> } | null;
  compat?: "pending";                                         // surcharge de compatibilité pas encore écrite (§5.4)
};
export type Effective<T> = {
  values: T;                                                  // à passer au code métier
  fields: { [K in keyof T]: EffectiveField<T[K]> };
  ok: boolean;                                                // false si check() ou une couche invalide
  problems: string[];
};
export function resolveSettings<T>(domain: ConfigDomain<T>, input: {
  env?: Env;
  account?: { values: Layer<T>; valid: boolean; via?: string };
  agent?: { values: Layer<T>; valid: boolean; baseline: readonly string[] };
}): Effective<T>;
```

Algorithme, champ par champ :

1. `native` → `installation.defaults` → `account` → `agent` : le dernier niveau qui définit le
   champ (valeur `!== undefined`) l'emporte ; `inherited` = résultat sans ce niveau.
2. Couche agent implicite de compatibilité : si `domain.compat` existe et que
   `agent.baseline` ne contient pas `compat.id`, les champs de `compat.value` absents de la couche
   agent sont posés avec `origin: "agent"`, `compat: "pending"`.
3. Garde-fous **après** fusion : `min`/`max` bornent (`clamp`), `allow` remplace par `fallback`.
   `bounded` décrit la valeur demandée et le garde-fou. Le garde-fou s'applique aussi à une valeur
   native ou d'installation.
4. `check(values)` sur le résultat borné ; échec → `ok: false`, `problems` renseignés. Le
   résolveur ne corrige jamais une incohérence ; le consommateur décide (le format met déjà le
   brouillon en attente).
5. Une couche `valid: false` (valeur stockée illisible) n'est pas utilisée, `ok: false`. **[T]**
   Recommandation aux consommateurs à risque (004) : `ok: false` ⇒ ne pas déclencher d'action
   automatique, comme `watch` invalide désactive l'agent aujourd'hui.

Le résolveur est pur, synchrone, sans I/O : l'interface peut recalculer la valeur effective
pendant l'édition.

### 5.3 Écriture et restauration

```ts
export type ConfigPatch<T> = { revision: string | null; set?: Layer<T>; unset?: (keyof T)[] };
```

- `set` validé par `z.object(fields).partial().strict()` ; `unset` ne contient que des champs
  connus ; un champ présent dans `set` et `unset` → 400.
- Une valeur de `set` hors d'un garde-fou **actuel** est refusée (400, message citant la variable)
  **[T]** ; une valeur déjà stockée que l'installation resserre plus tard reste stockée et est
  bornée à la résolution.
- Révision périmée → 409. `set` et `unset` vides → aucune écriture, état courant renvoyé.
- « Rétablir l'héritage » = `unset` : la clé du champ disparaît ; la valeur héritée n'est jamais
  recopiée. Quand plus aucun champ ne reste, la clé de domaine disparaît du frontmatter.

### 5.4 Compatibilité de comportement (mécanisme réutilisable)

But : quand la valeur native d'un nouveau champ diffère du comportement actuel, les agents
existants gardent ce comportement sous forme d'une surcharge **visible et restaurable**.

Contrat pour un domaine : `compat: { id, value }`, `id` unique et stable, ex.
`"enrichment-strategy"` (003, `value: { strategy: "never" }`) et `"autonomy-level"` (004,
`value: { level: "autonomous" }`).

Marqueur, clé de premier niveau du générateur :

```yaml
configBaseline: [enrichment-strategy, autonomy-level]
```

Liste des `compat.id` dont l'agent suit déjà la valeur native. **[T]**

- **Création** : `save` sans `existing` écrit `configBaseline` = tous les `compat.id` déclarés à
  cet instant. Un agent créé après coup n'est donc jamais tamponné.
- **Absence de la clé** (agents antérieurs) = liste vide.
- **Migration** (`planCompat` pur + `applyCompat` sous `exclusive`) : pour chaque agent (entrée
  avec `editorial`) et chaque domaine dont `compat.id` manque, écrire les champs de
  `compat.value` **absents** de la clé de domaine (une surcharge déjà posée n'est jamais
  écrasée), avec `updatedBy: "system:migration"`, puis ajouter `compat.id` à `configBaseline`.
- **Idempotence** : un second passage ne planifie rien. Une liste plutôt qu'un numéro rend le
  mécanisme indépendant de l'ordre de merge de 003 et 004.
- **Première écriture utilisateur** sur un domaine dont le compat est `pending` : le writer
  matérialise d'abord la surcharge de compatibilité (même écriture que la migration), puis
  applique le patch, dans la même écriture atomique. Un « Rétablir » fait donc bien revenir au natif.
- **Exécution** : `scripts/config-compat.ts`, à blanc par défaut (plan JSON), `--apply --backup
  <dossier>` sauvegarde `generators/` avant d'écrire, application et worker arrêtés, sur le
  modèle de `scripts/vault-names.ts`. Lancement seulement avec autorisation explicite (README §4.8).

Ordre de déploiement **expand → migrate → activer** :

| Étape | Contenu | Garantie |
|---|---|---|
| expand | A3 (stockage, `configBaseline` à la création, couche implicite). Le domaine est enregistré **avec son `compat`** dans la PR qui le déclare. | Dès qu'un domaine existe, un agent ancien résout à la valeur de compatibilité, même sans migration. |
| migrate | `config-compat --apply` | La surcharge devient explicite, attribuée, restaurable. |
| activer | PR consommatrice (003/004) qui lit `values` du domaine | Comportement inchangé pour les agents anciens, natif pour les nouveaux. |

Règle de revue, non contournable : **une PR qui lit un champ dont la valeur native change le
comportement doit déclarer le `compat` correspondant dans la même PR ou avant.** La couche
implicite (§5.2 étape 2) rend l'étape « migrate » non critique pour la sécurité : un code activé
avant la migration ne change rien aux agents existants.

## 6. Modèle de données

### 6.1 Agent (vault)

```yaml
configBaseline: [enrichment-strategy]
enrichment:
  strategy: never
  revision: 6f1c…               # uuid, révision du domaine
  updatedAt: 2026-12-02T10:00:00.000Z
  updatedBy: system:migration   # identifiant du propriétaire, ou system:<composant>
  setBy:
    strategy: { by: system:migration, at: 2026-12-02T10:00:00.000Z }
```

- `setBy` **[T]** : dernier auteur par champ, posé à chaque `set`, retiré à chaque `unset`.
  Permet d'afficher « conservé par la migration » même après une autre modification du domaine.
- Lecture tolérante : champs inconnus ignorés et **conservés** à l'écriture (un patch ne touche
  que les champs nommés) ; champ connu invalide ⇒ couche `valid: false`.
- `{}` (métadonnées seules) est valide et équivaut à l'absence.
- Clés réservées aux domaines : `autonomy`, `enrichment`, `contributions` ; un `namespace` ne
  peut pas reprendre une clé existante (`editorial`, `watch`, `schedule`, `llm`, `profile`,
  `pause`, `bloub`).

### 6.2 Compte (SQLite)

```sql
CREATE TABLE IF NOT EXISTS account_config (
  owner TEXT NOT NULL, namespace TEXT NOT NULL,
  settings TEXT NOT NULL,          -- JSON : surcharges explicites seulement, {} valide
  set_by TEXT NOT NULL DEFAULT '{}', -- JSON : champ → { by, at }
  revision TEXT NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL,
  PRIMARY KEY (owner, namespace)
);
```

`migrateAccountConfig(db)` dans `src/lib/config/account-store.ts`, idempotent, additif, appelé
paresseusement et enregistré dans `migrateSchemas` (ligne ajoutée par l'agent principal). Ligne
absente = aucune surcharge. Une ligne revenue à `{}` est conservée (continuité de révision).
Un `namespace` inconnu du registre n'est jamais écrit.

### 6.3 Domaines existants (adaptateurs, aucune donnée déplacée)

| Domaine | Natif | Installation | Compte | Agent |
|---|---|---|---|---|
| `llm.options` | `BUILTIN_INFERENCE_OPTIONS` | `timeoutMs` de `XI_INFERENCE_TIMEOUT_MS` quand le serveur d'installation est choisi | `llm_instance.options` de l'instance retenue (`via: "instance:<key>"`) | `llm.options` |
| `format` | `DEFAULT_FORMAT` | — | ligne `publication_format` (objet complet : origine `account` pour tous les champs dès qu'elle existe) | `watch.format` |

- `mergeInferenceOptions` garde sa signature et devient `resolveSettings(llmOptionsDomain, …).values`.
- `resolveFormat` garde sa signature et son type de retour ; une variante `resolveFormatDetailed`
  rend `Effective<FormatSettings>`.
- `watch`, `schedule`, `llm.instanceId/model` : inchangés ; `null` y garde le sens « hériter ».

## 7. API

Toutes les routes passent par `accountResponse` (session obligatoire) et `body(request, 4_000)`.

| Méthode | Route | Corps / réponse |
|---|---|---|
| GET | `/api/config/[ns]?agent=<id>` | `{ namespace, effective: Effective<T>, layers: { installation: { defaults, guards, problems }, account: { values, revision, setBy }, agent?: { values, revision, setBy, baseline } } }` |
| PATCH | `/api/account/config/[ns]` | `ConfigPatch<T>` → même réponse que GET sans agent |
| PATCH | `/api/xiagents/[id]/config/[ns]` | `ConfigPatch<T>` → même réponse que GET avec cet agent |

- `ns` inconnu, niveau non permis par `levels`, agent d'un autre propriétaire → 404.
- Validation → 400 ; révision périmée → 409.
- `GET` accepte aussi `llm.options` et `format` (lecture des origines) ; `PATCH` les refuse (404) :
  leurs routes actuelles (`/api/xiagents/[id]/llm`, `/api/xiagents/[id]/watch`,
  `/api/publishing/format`) restent les seules à écrire ces données. **[T]**
- Le worker n'appelle pas l'API : il résout avec `resolveSettings` sur les couches lues
  directement (`WatchAgent.config`, `accountConfig(db, owner, ns)`).

## 8. Implications UI

- Composant `src/components/config/inheritable-field.tsx` : champ ou menu, badge d'origine
  (Natif, Installation, Compte, Agent), placeholder « hérité : X (origine) », bouton
  « Rétablir l'héritage » visible seulement si le niveau édité définit la valeur.
- Valeur bornée : mention « limitée à N par l'installation (`XI_…`) ». L'interface utilise les
  garde-fous pour ses bornes de saisie (004 n'expose pas d'intervalle impossible).
- Compatibilité : mention « comportement d'avant conservé » (`setBy.by = system:migration` ou
  `compat: "pending"`), avec « Rétablir l'héritage » qui adopte la valeur native.
- Niveau installation : lecture seule, jamais éditable ; aucune valeur secrète affichée.
- Page Paramètres du compte : chaque domaine consommateur ajoute sa section ; 001 ne fournit
  que le composant et un hook client `useConfig(ns, agentId?)`.
- `OptionsFields` affiche le badge d'origine à partir de `resolveInferenceOptionsDetailed` ;
  comportement de saisie inchangé (champ vide = hériter).

## 9. Sécurité et permissions

- Lecture et écriture réservées au propriétaire ; agent ou ressource d'un autre compte → 404.
- Aucun niveau ne permet de dépasser un garde-fou ; il n'existe aucune route d'écriture du
  niveau installation.
- `namespace` validé contre le registre : pas de stockage arbitraire de clés dans le frontmatter
  ni en base.
- `installation()` ne lit que des variables déclarées et ne renvoie que des valeurs scalaires
  de bornes ou de défauts ; jamais d'URL (`XI_INFERENCE_URL` n'est pas exposé).
- `updatedBy`/`setBy` : identifiant du propriétaire ou `system:<composant>` ; jamais fourni par
  le client. `system:migration` se traduit en `ContributorRef { type: "system", component:
  "migration" }` (README §4.2) par adaptateur si 007 en a besoin.
- Variable d'environnement invalide pour un garde-fou : le garde-fou natif du domaine s'applique
  et le problème est signalé (jamais de garde-fou supprimé par une erreur de saisie).

## 10. Compatibilité et migrations

- SQLite : une table additive (`account_config`) ; un ancien binaire l'ignore.
- Vault : aucune réécriture par A1-A3. Le seul écrivain de masse est `config-compat` (A4), qui ne
  planifie rien tant qu'aucun domaine ne déclare de `compat`.
- Frontmatter : clés nouvelles ignorées par les anciens lecteurs (les lectures existantes ne
  parcourent que leurs propres clés ; `editorialSchema` porte sur `editorial` seul).
- Retour arrière : un ancien binaire ignore `configBaseline` et les clés de domaine ; il crée des
  agents sans `configBaseline`, qui seront tamponnés au prochain passage, ce qui est correct
  puisqu'ils ont été créés sous l'ancien comportement.
- `null` = « hériter » conservé là où il existe ; non introduit dans les nouveaux domaines.
- Valeurs de `watch` figées par l'ancienne écriture : laissées telles quelles (indiscernables d'un
  choix délibéré).

## 11. Dépendances

| Avec | Nature |
|---|---|
| 002 (B) | Peut journaliser l'origine (`Effective.fields[k].origin`) des options LLM ; non requis. A2 touche `llm/types.ts` et `llm/resolve.ts` : à séquencer avec toute PR B qui modifie ces deux fichiers. |
| 003 (C) | Déclare `enrichment` avec `compat: { id: "enrichment-strategy", value: { strategy: "never" } }`. Dépend de A1 (contrat), A3 (stockage) ; A4 avant activation en production. |
| 004 (D-auto) | Déclare `autonomy` avec `compat: { id: "autonomy-level", value: { level: "autonomous" } }` et les garde-fous d'intervalle (900 s, 600 s). Mêmes dépendances. Ne modifie pas `watch`. |
| 007 (E2) | Déclare `contributions` (`validation`, natif `hybrid`), sans `compat` (pas de comportement existant). Dépend de A1, A3. |
| 005/008 | Aucune. |

## 12. Risques

| Risque | Atténuation |
|---|---|
| Une PR consommatrice active un nouveau natif sans `compat` | Règle de revue §5.4 ; test de garde : tout domaine dont un champ a un natif marqué « change le comportement » déclare `compat` (liste tenue dans `domains.ts`). |
| Écritures concurrentes dans le frontmatter | Verrou `exclusive` existant, révision par clé de domaine. |
| Valeur périmée côté worker (index 30 s) | Acceptée, documentée ; les écritures sont visibles au tour suivant. |
| Surcharge d'agent rendue incohérente par un changement de compte | `check` après fusion, `ok: false` affiché, jamais corrigé en silence. |
| Surarchitecture du registre | Trois champs obligatoires par domaine ; pas de méta-données d'interface ; pas de nouveau type de niveau. |
| Dérive de résultat des adaptateurs | Tests existants inchangés (`test:llm`, `watch-format.test.ts`) comme preuve. |
| `package.json` modifié en parallèle | Lignes de scripts coordonnées par l'agent principal (comme `migration-check.ts`). |

## 13. Critères d'acceptation

1. Sans ligne de compte ni clé d'agent, chaque champ vaut le natif avec l'origine `native`.
2. Surcharge compte puis agent : origine juste par champ ; `unset` côté agent → origine `account`
   sans recopie de valeur ; `unset` côté compte → `installation` ou `native`.
3. Changer une valeur native dans le code est visible par un agent qui hérite, sans réécriture.
4. Un garde-fou d'installation borne une surcharge agent ; `bounded` le dit ; une écriture hors
   garde-fou actuel est refusée (400).
5. `mergeInferenceOptions`, `resolveLLM` et `resolveFormat` rendent les mêmes résultats : `pnpm
   test:llm` et `tests/watch-format.test.ts` passent sans modification.
6. `{}` est accepté partout ; un domaine sans aucune donnée résout.
7. Un agent créé avant un domaine à `compat` résout à la valeur de compatibilité (`compat:
   "pending"`) avant migration ; après migration, la surcharge est stockée avec
   `system:migration` ; un second passage ne change rien ; un agent créé après ne l'a jamais.
8. Autre propriétaire → 404 ; révision périmée → 409 ; `ns` inconnu → 404.
9. L'interface affiche origine, valeur bornée et « Rétablir l'héritage » ; restaurer fait revenir à
   la valeur héritée.
10. `pnpm db:migration-check` passe avec `account_config`.

## 14. Stratégie de tests

- `tests/config-resolve.test.ts` (A1) : combinaisons de niveaux, `inherited`, absent vs `null`
  métier, garde-fous min/max/allow (y compris sur le natif), `check`, couche invalide, couche de
  compatibilité implicite, `{}`.
- `tests/config-store.test.ts` (A3) : `account_config` (révision, 409, `{}`), patch agent sur un
  vault temporaire (champs inconnus conservés, clé supprimée au dernier `unset`, `setBy`),
  `configBaseline` à la création via `save` et `createAgent`.
- `tests/config-compat.test.ts` (A4) : plan à blanc, application, idempotence, surcharge
  existante non écrasée, agent créé après non tamponné, matérialisation à la première écriture.
- `tests/config-http.test.ts` (A5) : 404/400/409, `GET` des domaines existants, `PATCH` refusé.
- `tests/inheritable-field.test.tsx` (A6), sur le modèle de `tests/llm-ui.test.tsx`.
- Non-régression : `pnpm test:llm`, `pnpm test:watch`, `pnpm test:accounts`, `pnpm
  test:xiagents`, `pnpm db:migration-check`.

## 15. Découpage en PR

| PR | Contenu | Fichiers touchés | Dépend de | Migration | Tests |
|---|---|---|---|---|---|
| **A1** | Types, `defineDomain`, `resolveSettings` (fusion, garde-fous, `check`, couche compat implicite). Aucun branchement, aucun stockage. | `src/lib/config/types.ts`, `src/lib/config/resolve.ts` (nouveaux) ; `tests/config-resolve.test.ts` ; script `test:config` dans `package.json` | — | Non | `test:config` |
| **A2** | Adaptateurs : `mergeInferenceOptions` et `resolveFormat` réécrits sur `resolveSettings`, variantes `…Detailed` avec origine ; couche installation de `resolve.ts:43`. | `src/lib/llm/types.ts`, `src/lib/llm/resolve.ts`, `src/lib/watch/format.ts`, `src/lib/config/domains.ts` | A1 | Non | `test:llm`, `watch-format.test.ts` inchangés + cas d'origine |
| **A3** | Stockage : `account_config` et son store ; lecture/écriture des clés de domaine dans `accounts/store.ts` (`agentConfig`, `setAgentConfig`), `configBaseline` dans `save`, `WatchAgent.config`. Registre vide. | `src/lib/config/account-store.ts`, `src/lib/accounts/store.ts`, `src/lib/accounts/types.ts` (type `WatchAgent` seulement), `migration-check.ts` (ligne par l'agent principal) | A1 | Oui, SQLite additive | `config-store.test.ts`, `test:accounts`, `db:migration-check` |
| **A4** | Compatibilité : `planCompat`/`applyCompat`, matérialisation à la première écriture, script à blanc / `--apply --backup`. | `src/lib/config/compat.ts`, `scripts/config-compat.ts`, `package.json` (script `config:compat`), `docs/config.md` | A3 | Mécanisme de migration de vault, non exécuté | `config-compat.test.ts` |
| **A5** | Routes génériques GET/PATCH. | `src/app/api/config/[ns]/route.ts`, `src/app/api/account/config/[ns]/route.ts`, `src/app/api/xiagents/[id]/config/[ns]/route.ts` | A3 (A2 pour le GET des domaines existants) | Non | `config-http.test.ts` |
| **A6** | `InheritableField`, hook `useConfig`, badges d'origine dans `OptionsFields`. | `src/components/config/inheritable-field.tsx`, `src/components/config/use-config.ts`, `src/components/llm/options-fields.tsx` | A2, A5 | Non | `inheritable-field.test.tsx`, `llm-ui.test.tsx` |

**Indépendance de A1 dans la vague 1** : A1 ne crée que des fichiers neufs sous `src/lib/config/`
et `tests/`, n'importe que `zod`, ne lit aucune base ni aucun fichier. Il ne touche ni
`src/lib/llm/ollama.ts` (B1), ni `src/lib/watch/evaluate.ts` (C1), ni `src/lib/watch/jobs.ts`
(D-fair1), ni `src/lib/knowledge/types.ts` (E1-1), ni `migration-check.ts`. Seul point commun :
une ligne de script dans `package.json`, à coordonner par l'agent principal (ou à omettre en
lançant le test via un script existant).

Les domaines 003/004/007 peuvent démarrer sur A1 seul (définitions + tests purs) ; leur
branchement attend A3, leur mise en production attend A4.

## 16. Décisions techniques prises [T]

1. **Définition minimale de domaine** (`fields`, `native`, `levels`, optionnels `installation`,
   `check`, `compat`) : couvre les trois consommateurs sans registre d'interface.
2. **Garde-fous à trois formes** (`min`, `max`, `allow` + `fallback`) : suffisent pour les
   intervalles de 004 et les plafonds booléens type `XI_WATCH_AUTOPUBLISH`.
3. **Écriture refusée hors garde-fou actuel**, bornage à la résolution pour le stocké : évite
   « enregistré mais pas appliqué » sans perdre le non-contournement.
4. **Couche de compatibilité implicite** dans le résolveur : un déploiement avant migration ne
   change aucun comportement ; la migration ne fait que rendre la surcharge explicite.
5. **Marqueur `configBaseline` sous forme de liste d'identifiants** plutôt qu'un numéro de
   génération : indépendant de l'ordre de merge de 003 et 004.
6. **Matérialisation à la première écriture** d'un domaine en compat `pending` : « Rétablir »
   reste cohérent avant comme après la migration.
7. **`setBy` par champ** (vault et `account_config.set_by`) : l'attribution `system:migration`
   survit à une modification ultérieure d'un autre champ du domaine.
8. **`updated_by` et `set_by` ajoutés à `account_config`** : précision du contrat README §4.1
   (qui liste `owner, namespace, settings, revision, updated_at`), nécessaire à l'origine.
9. **Couche invalide ⇒ `ok: false`**, jamais de valeur devinée (même règle que `watch` et `llm`).
10. **Adaptateurs en lecture seule côté API générique** : les routes de domaine existantes restent
    les seules à écrire `llm.options` et `format` (pas de double chemin d'écriture).
11. **Format compte = origine `account` pour tous les champs** dès que la ligne existe : la ligne
    stocke un objet complet aujourd'hui ; pas de déduction par comparaison au natif.
12. **Migration limitée aux générateurs avec `editorial`** (les ΞAgents) ; les agents système
    (`system-agents/`) ne sont pas concernés par ce cycle.
