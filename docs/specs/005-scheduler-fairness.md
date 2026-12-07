# 005 — Équité de l'ordonnanceur (`D-fair`)

État : spécification validée fonctionnellement, implémentation non démarrée.
Contrats communs : [README §4.6](README.md) (tâches et ordonnancement), §4.7
(permissions), §4.8 (migrations). Cette spec est **propriétaire de la priorité
calculée** ; les surcharges manuelles appartiennent à [008](008-queue-management.md).

## Objectif

Garantir qu'à priorité comparable les ΞAgents **alternent** dans la file
`watch_job`, sans perdre ce qui marche aujourd'hui : priorité des actualités
majeures, anti-famine par vieillissement, limites de concurrence, baux et jetons
de fencing, atomicité du claim entre processus. La politique d'ordonnancement est
isolée dans **une seule fonction pure**, utilisée à la fois par le claim réel et
par l'ordre prévisionnel de 008 : l'algorithme peut évoluer sans toucher au
reste de la gestion des tâches.

## Périmètre et exclusions

Dans le périmètre :
- colonnes `fair_key` et `owner` sur `watch_job`, calculées à l'`enqueue` ;
- table d'état d'équité `watch_fairness` ;
- fonction de politique `nextJob` et réécriture du claim autour d'elle ;
- vieillissement compté depuis `created_at` ;
- restitution du tour d'un agent dont la tâche est refusée à l'admission ;
- estampillage du propriétaire par les planificateurs.

Exclusions :
- équité de la diffusion (`publisher.ts:447`, tri par propriétaire) ;
- préemption : une tâche en cours n'est jamais interrompue par l'ordonnancement ;
- poids par agent, équité à deux niveaux compte → agent, deficit round-robin (V2) ;
- parallélisme d'inférence : `XI_INFERENCE_CONCURRENCY = 1` suffit ;
- plafond de concurrence par `fair_key` (inutile avec une inférence à la fois) ;
- entrelacement des insertions dans `planEvaluation` : le round-robin au claim le
  rend inutile (voir « Décisions techniques »).

## État actuel du code (HEAD 6c6aca5)

- **File** : `src/lib/watch/jobs.ts:22-46`, `key UNIQUE`, `state` contraint par
  `CHECK (state IN ('pending','running','done','failed'))` (`:29`), colonne
  `priority` ajoutée après coup (`:43-45`), un seul index `(state, run_after)` (`:40`).
- **Priorités** : `{ ordinary: 0, manual: 5, major: 10 }` (`:49`) ; `AGING_MS = 6 min`,
  plafond 20 (`:54-55`) ; `STAGE_BONUS["draft-candidate"] = 9` (`:62`).
- **Enqueue** idempotent par clé, relève la priorité d'un job en attente (`:87-97`).
- **Claim** (`:108-132`) en `BEGIN IMMEDIATE` (`:135`) : exclut les kinds dont la
  limite est atteinte (`:110-113`), puis
  `ORDER BY priority + stageBonus + min((now - run_after) / AGING_MS, 20) DESC, run_after, created_at, rowid` (`:115-117`).
  Aucun critère d'agent : `agentId` n'existe que dans le payload.
- **Perte d'ancienneté** : `wait()` réécrit `run_after = until` (`:154`), `fail()`
  non final aussi (`:163`). Une tâche différée (admission refusée `worker.ts:69`,
  modèle indisponible `worker.ts:109`, interruption `worker.ts:101`) repart à zéro.
- **Pas d'alternance** : `planEvaluation` boucle agent par agent (`evaluate.ts:331`)
  et insère tout l'arriéré d'un agent avant le suivant (`:342`), au même
  `created_at`/`run_after` : l'ordre final suit le `rowid`. Tout l'arriéré de A
  passe avant le premier job de B.
- **Concurrence** : `INFERENCE_KINDS` (`orchestrator.ts:41`), `drainLimits`
  (`:43` : inférence, `SYSTEM_CONCURRENCY = 1`, diffusion 1),
  `XI_INFERENCE_CONCURRENCY` 1 à 16, défaut 1 (`:45-48`).
- **Admission après le claim** : `drainJobs` réclame (`worker.ts:127`) puis admet
  (`:66-73`) ; un refus remet en attente sans consommer d'essai.
- **Deux videurs** : le worker (`worker.ts:276`) et le serveur web pour les tâches
  système (`system-agents/tasks.ts:193`), tous deux via `claim`.
- **Propriétaire des jobs** : présent dans le payload de `collect-source`
  (`collect.ts:65`) et `system-task` (`system-agents/queue.ts:14`), absent des jobs
  d'agent (`evaluate.ts:342`, `drafting.ts:125`, `collect.ts:75`,
  `publisher.ts:495`, `trust.ts:195`) et de `enrich-publication`
  (`topics/discovery.ts:274`, payload `{ publicationId, revision }`).
- **Migration** : `migrateWatchJobs` est déjà enregistrée dans
  `maintenance/migration-check.ts:38`.

## Décisions fonctionnelles validées

Arbitrages du propriétaire (decisions §5), non rediscutés ici :
1. Round-robin par bandes de priorité en V1.
2. Alternance entre agents de priorité comparable.
3. Les actualités majeures gardent leur priorité.
4. Vieillissement calculé depuis la création de la tâche ; une tâche reportée ne
   perd pas son ancienneté.
5. Équité par agent en V1.
6. Dépendances et limites de ressources respectées.
7. Une seule inférence à la fois suffit.
8. Architecture permettant d'améliorer l'algorithme sans réécrire la gestion des tâches.
9. Le scheduler prend en compte les surcharges manuelles de 008.

## Contrats techniques

### Clé d'équité et propriétaire (calculés à l'`enqueue`)

```ts
// src/lib/watch/jobs.ts
export function fairKeyOf(kind: string, payload: unknown): string;
// system-task            → "system:<payload.kind>:<payload.owner>"  (une file par agent système et demandeur)
// payload.agentId texte   → "agent:<agentId>"
// payload.owner texte     → "owner:<owner>"                          (collecte planifiée)
// sinon                   → "global"                                 (diffusion, enrich-publication sans propriétaire)
enqueue(input: { …existant; owner?: string }) // owner = input.owner ?? payload.owner ?? null
```

- `fair_key` et `owner` sont figés à l'insertion ; un ré-enqueue sur la même clé ne
  les modifie pas (seule la priorité peut monter, comme aujourd'hui).
- Le préfixe `system:` sépare les demandeurs : l'agent système est partagé par
  l'installation, ses tâches ne le sont pas.
- Une ligne écrite par un ancien binaire après un retour arrière a `fair_key NULL` :
  la politique la traite comme `"legacy"` (une file commune), `owner NULL`.

### Priorité calculée

Pour chaque tâche candidate, à l'instant `now` :

```
base   = priority + STAGE_BONUS[kind]                       (sans surcharge)
       = min(override + STAGE_BONUS[kind], PRIORITY.major − 1)   (surcharge 008)
aging  = min(floor((now − created_at) / AGING_MS), MAX_AGING)
score  = base + aging
band   = floor(score / BAND_WIDTH)        BAND_WIDTH = 5
```

Bandes de fait : 0 ordinaire frais, 1 manuel / rédaction / ordinaire de plus de
30 min, 2 et plus actualité majeure fraîche ou tâche ayant attendu 1 h et plus.
Le vieillissement fait monter une tâche d'une bande toutes les 30 min : la
garantie anti-famine actuelle est conservée (une tâche ordinaire attendant 2 h,
score 20, passe devant une actualité majeure fraîche, score 10).

### Politique unique : `nextJob`

Nouveau module pur `src/lib/watch/scheduling.ts` (aucun accès à la base) :

```ts
export type Candidate = {
  id: string; kind: string; rowid: number; fairKey: string; owner: string | null;
  priority: number; createdAt: number;
  override: { rank: number | null; priority: number | null } | null; // 008, null sans surcharge
};
export type Served = ReadonlyMap<string, number>;   // fair_key → last_served_at
export type Reason = "major" | "aged" | "stage" | "manual" | "fair-turn" | "manual-order" | "priority-override" | "order";
export type Pick = { job: Candidate; slot: { fairKey: string; band: number; score: number }; reasons: Reason[] };
export function scoreOf(candidate: Candidate, now: number): { score: number; band: number };
export function nextJob(candidates: readonly Candidate[], served: Served, now: number): Pick | null;
```

Algorithme de `nextJob` :
1. **Créneau automatique** : la candidate qui maximise
   `(band DESC, served[fairKey] ?? 0 ASC, score DESC, createdAt ASC, rowid ASC)`.
   C'est le round-robin : dans la bande la plus haute, la `fair_key` servie le
   moins récemment gagne ; à l'intérieur d'une clé, l'ordre reste le score.
2. **Substitution (008)** : si le gagnant a un `owner` non nul, et n'est pas une
   tâche majeure sans surcharge (`priority ≥ PRIORITY.major` et `override = null`),
   la candidate du même `owner` ayant le plus petit `override.rank` occupe le
   créneau ; sinon le gagnant le garde.
3. Le créneau est **imputé à la `fair_key` du gagnant**, pas à celle de la
   substituée : la rotation entre clés est exactement celle de l'ordre
   automatique, et la part d'un compte n'augmente jamais par une surcharge.
4. `reasons` explique le choix (codes ci-dessus), consommé par 008.

Les candidates sont déjà filtrées par l'appelant : dues (`pending` et
`run_after ≤ now`, ou `running` à bail expiré), kinds demandés et non saturés,
non mises en pause par 008. `nextJob` ne voit donc jamais une tâche que les
garde-fous excluent.

### Claim

`claim(kinds, leaseMs, limits)` garde sa signature et son contrat :
1. `BEGIN IMMEDIATE` ; calcul des kinds saturés (inchangé, `jobs.ts:110-113`) ;
2. `SELECT` des seules colonnes utiles des candidates dues (pas de payload) ;
   D-fair2 passe `override: null`, Q1 (008) ajoute la jointure sur
   `watch_job_override` et l'exclusion des tâches en pause ;
3. lecture de `watch_fairness` pour les clés présentes ;
4. `nextJob` ; job épuisé (`running`, `attempts ≥ max_attempts`) marqué `failed` et
   on recommence, comme aujourd'hui (`:122-126`) ;
5. prise du bail et `UPSERT watch_fairness SET last_served_at = now, served = served + 1`
   pour la clé du créneau, dans la même transaction ;
6. le `Job` rendu porte `turn: { fairKey, previous: number | null }`.

### Restitution du tour

Si l'admission refuse la tâche (`worker.ts:66-73` : pause, calendrier fermé,
exception majeure désactivée), `drainJobs` appelle `queue.restoreTurn(job.turn)`,
qui remet `last_served_at` à sa valeur précédente si elle n'a pas changé depuis
(compare-and-set). Un agent en pause ou hors calendrier ne consomme pas son tour.

### Vieillissement depuis la création

L'expression de vieillissement lit `created_at`, jamais `run_after`. `wait()` et
`fail()` continuent de réécrire `run_after` (échéance) : la tâche reportée
redevient due plus tard **avec son ancienneté**. `run_after` ne sert plus que
d'échéance et de critère de disponibilité.

### Dépendances et ressources

La file n'a pas de graphe de dépendances explicite ; elles sont exprimées par
construction et restent respectées :
- un planificateur ne crée une tâche qu'une fois son préalable acquis
  (`draft-candidate` sur candidat `accepted`, `drafting.ts:125`) ;
- `run_after` futur ou `wait(…, ready)` (`jobs.ts:153-157`) : la tâche n'est pas due ;
- limites de concurrence par kind avant toute sélection ;
- admission (pause, calendrier) au démarrage, inchangée.

Aucune surcharge ni règle d'équité ne rend due une tâche qui ne l'est pas.

## Modèle de données

Tout est dans `migrateWatchJobs` (additif, idempotent) :

```sql
ALTER TABLE watch_job ADD COLUMN fair_key TEXT;          -- D-fair1
ALTER TABLE watch_job ADD COLUMN owner TEXT;             -- D-fair1
CREATE INDEX IF NOT EXISTS watch_job_claim ON watch_job (state, kind, run_after);
CREATE INDEX IF NOT EXISTS watch_job_fair  ON watch_job (fair_key, state);
CREATE INDEX IF NOT EXISTS watch_job_owner ON watch_job (owner, state, updated_at);

CREATE TABLE IF NOT EXISTS watch_fairness (               -- D-fair2
  fair_key TEXT PRIMARY KEY,
  last_served_at INTEGER NOT NULL,
  served INTEGER NOT NULL DEFAULT 0
);
```

Rétro-remplissage exécuté **une fois**, au moment où la colonne est ajoutée (même
garde `pragma_table_info` que `priority`, `jobs.ts:43`), sur toutes les lignes :

```sql
UPDATE watch_job SET
  fair_key = CASE
    WHEN kind = 'system-task' THEN 'system:' || json_extract(payload, '$.kind') || ':' || json_extract(payload, '$.owner')
    WHEN json_type(payload, '$.agentId') = 'text' THEN 'agent:' || json_extract(payload, '$.agentId')
    WHEN json_type(payload, '$.owner') = 'text' THEN 'owner:' || json_extract(payload, '$.owner')
    ELSE 'global' END,
  owner = CASE WHEN json_type(payload, '$.owner') = 'text' THEN json_extract(payload, '$.owner') END
WHERE fair_key IS NULL;
```

`watch_fairness` est une donnée technique : les clés non servies depuis 30 jours
sont purgées avec les jobs (`worker.ts:279`).

## API

Aucune route nouvelle. Exposition côté utilisateur : 008 (ordre prévisionnel,
raisons). Fonctions exportées : `fairKeyOf`, `scoreOf`, `nextJob`,
`BAND_WIDTH`, `queue.restoreTurn`.

## Implications UI

- Aucune UI propre. Les codes `Reason` reçoivent leurs libellés dans 008
  (« Actualité majeure », « Tour de @agent », « Ancienneté », …).
- `docs/watch.md` (section Priorités, `:95-104`) est réécrite : bandes, alternance,
  vieillissement depuis la création, borne d'attente d'une rédaction derrière un
  arriéré (≈ 72 min plus un tour d'agent).

## Sécurité et permissions

- `fair_key` et `owner` ne sortent jamais par une API sans le filtrage par
  propriétaire de 008 ; `fair_key` ne contient que des identifiants internes.
- La substitution est bornée au même `owner` : une surcharge ne peut ni prendre
  le créneau d'un autre compte, ni en céder un.
- La part des tâches système reste plafonnée par `SYSTEM_CONCURRENCY`.

## Compatibilité et migrations

- Additif : un ancien binaire ignore colonnes, index et table ; le retour arrière
  ne trouve rien de supprimé. Il reprend l'ancien tri (pas d'alternance) et
  **ignore les surcharges 008** (y compris les pauses de tâche) : à signaler au
  retour arrière.
- Clés de job inchangées : idempotence et déduplication conservées.
- `maintenance/migration-check.ts` **n'est pas modifié** : `migrateWatchJobs` y
  figure déjà (`:38`) et la vérification d'idempotence couvre le rétro-remplissage
  (garde sur la colonne, `WHERE fair_key IS NULL`).
- Changement de comportement assumé : l'ordre de service change (alternance,
  ancienneté conservée). Aucun job n'est perdu ni dupliqué.

## Dépendances

- **Aucune** pour D-fair1 et D-fair2 (vague 1 et 2).
- D-fair4 touche `watch/evaluate.ts` : à merger **après C1** (conflit de fichier,
  pas de dépendance logique).
- 003 (`enrich-item`) : son payload porte `agentId` ou `owner`, sinon la tâche
  tombe dans `global` et reste invisible dans 008.
- 004 : les nouveaux cycles créent des jobs ordinaires ; aucun contrat à ajouter.
- 008 consomme `nextJob` et `Candidate.override` ; la table `watch_job_override`
  et sa lecture par le claim arrivent avec Q1, pas avec D-fair2.

## Risques

| Risque | Mesure |
|---|---|
| Coût du claim : toutes les candidates dues lues en JS sous `BEGIN IMMEDIATE` (`busy_timeout` 5 s) | Colonnes minimales, index `watch_job_claim` ; benchmark 10 000 jobs dus, objectif < 20 ms par claim |
| Un compte avec beaucoup d'agents obtient plus de créneaux | Assumé en V1 (équité par agent) ; équité à deux niveaux en V2 dans `nextJob` seul |
| Bande à 5 : manuel (5) et rédaction (9) partagent la bande 1 | Alternance entre agents, puis score ; la rédaction d'un même agent reste devant |
| Tâches planifiées à l'avance (`publication-window`) déjà « vieillies » quand elles deviennent dues | Kinds hors inférence, une par agent et par jour : passer en tête est souhaitable |
| Tests existants fondés sur `run_after` antidaté | Réécrits (voir Stratégie de tests) |
| Retour arrière : surcharges 008 ignorées | Documenté dans `docs/operations.md` avec Q1 |

## Critères d'acceptation

1. Deux agents, 10 et 1 jobs de même priorité et même âge : B est servi au plus
   tard en 2ᵉ position ; avec 3 agents en arriéré, ordre A, B, C, A, B, C.
2. Un job majeur frais passe devant les jobs ordinaires récents de tous les agents.
3. Un job ordinaire créé il y a 2 h passe devant un job majeur frais.
   *Amendé par TIM-158 (PR #13)* : vrai au sein d’un même agent seulement. Entre
   agents, le vieillissement compte l’attente d’une clé depuis son dernier tour,
   pas l’âge de son arriéré : un agent qui attend depuis 60 min rejoint la bande
   d’un job majeur frais d’un autre agent (voir `docs/watch.md`, Priorités).
4. Un job différé par `wait()` puis redevenu dû garde son ancienneté (score
   calculé sur `created_at`).
5. `XI_INFERENCE_CONCURRENCY`, `SYSTEM_CONCURRENCY` et la limite de diffusion
   restent respectées ; aucune tâche en cours n'est interrompue.
6. Claim exactement une fois avec deux processus concurrents (modèle
   `tests/watch.test.ts`).
7. Un agent en pause ne consomme pas son tour (restitution après refus).
8. `fairKeyOf` (TS) et le rétro-remplissage (SQL) donnent la même clé sur un jeu
   de payloads représentatifs.
9. `pnpm db:migration-check` sur une copie : aucun problème, seconde passe sans effet.

## Stratégie de tests

- **Unitaires purs** (`tests/watch-scheduling.test.ts`) : `scoreOf`, bandes,
  `nextJob` sur des tableaux de candidates (alternance, bandes, substitution,
  exception majeure, imputation du créneau, plafond de surcharge).
- **Propriété** : K agents, M jobs à bande égale → l'écart de service entre deux
  agents ne dépasse jamais 1.
- **File réelle** : SQLite `:memory:`, horloge injectée `createJobQueue(db, () => clock)`,
  `drainJobs` avec handlers instantanés pour vérifier l'ordre de service et la
  restitution du tour.
- **Tests existants qui changent**, tous parce qu'ils simulent l'attente en
  antidatant `run_after` à l'`enqueue` alors que `created_at = now` :
  - `tests/xiagents-orchestrator.test.ts:45` (`old`, `runAfter: clock − 2 h`) et
    `:77` (`starving`, idem) : sans changement, ces jobs ont 0 d'ancienneté et
    perdent contre le majeur frais et la rédaction ; assertions conservées, la
    préparation utilise un helper `backdate(db, key, ms)` qui recule `created_at`.
  - `tests/xiagents-orchestrator.test.ts:63` (`bulk-*`, `− 30 min`) : le résultat
    attendu (rédaction devant l'arriéré) reste vrai, le commentaire et la
    préparation sont alignés sur `created_at`.
  - `tests/system-agent-tasks.test.ts:210` (`evaluate:old`, `− 40 min`) : sans
    ancienneté, la tâche système manuelle (5) passerait devant ; même correction.
  - Non concernés : `tests/arbiter.test.ts:133` et
    `tests/konstruktor-pipelines-browser.test.ts:75` réécrivent `run_after` pour
    rendre un job dû ou non dû, pas pour le vieillir.
- **Benchmark** non bloquant pour la CI (10 000 jobs dus, 50 clés).

## Découpage en PR

| PR | Contenu | Fichiers | Dépend de | Migration | Tests |
|---|---|---|---|---|---|
| **D-fair1** (vague 1) | Colonnes `fair_key`, `owner`, index ; `fairKeyOf` ; `enqueue` les renseigne (paramètre `owner?`) ; rétro-remplissage unique. Aucun changement d'ordre. | `src/lib/watch/jobs.ts`, `tests/watch-fair-key.test.ts` (nouveau) | — | oui, additive dans `migrateWatchJobs` | TS ↔ SQL, idempotence, ancien schéma |
| **D-fair2** | Module `scheduling.ts` (`scoreOf`, `nextJob`), claim réécrit, `watch_fairness`, vieillissement depuis `created_at`, substitution dans `nextJob` (testée sur tableaux, sans table de surcharge) ; doc Priorités | `src/lib/watch/scheduling.ts` (nouveau), `src/lib/watch/jobs.ts`, `tests/watch-scheduling.test.ts`, `tests/xiagents-orchestrator.test.ts`, `tests/system-agent-tasks.test.ts`, `docs/watch.md` | D-fair1 | oui, table additive | unitaires, propriété, tests réécrits, concurrence |
| **D-fair3** | Tour restitué après refus d'admission (`turn` sur `Job`, `restoreTurn`) | `src/lib/watch/worker.ts`, `src/lib/watch/jobs.ts`, `tests/xiagents-orchestrator.test.ts` | D-fair2 | non | pause et calendrier fermé ne consomment pas le tour |
| **D-fair4** | Planificateurs : `owner: agent.owner` à chaque `enqueue` d'agent ; `owner` de la publication pour `enrich-publication` | `watch/evaluate.ts`, `watch/drafting.ts`, `watch/collect.ts`, `watch/publisher.ts`, `watch/trust.ts`, `watch/worker.ts:246`, `xiagents/control.ts`, `xiagents/deployments.ts`, `topics/discovery.ts` | D-fair1 ; après C1 (fichier `evaluate.ts`) | non | chaque planificateur estampille `owner` |

D-fair1 est indépendante de A1 (`src/lib/config/`), B1 (`src/lib/llm/`), C1
(`watch/evaluate.ts`) et E1-1 (`src/lib/knowledge/types.ts`) : elle ne touche que
`watch/jobs.ts` et un test neuf, et ne modifie pas `migration-check.ts`.

## Décisions techniques prises

Distinctes des décisions validées ci-dessus ; non bloquantes, révisables.
1. **Politique en TypeScript pur** (`nextJob`) plutôt qu'en `ORDER BY` : une seule
   implémentation pour le claim et pour la simulation de 008, testable sans base.
2. **`BAND_WIDTH = 5`**, bandes dérivées du score (pas de table de bandes) :
   conserve les paliers 0 / 5 / 10 existants et la montée par le vieillissement.
3. **`fair_key` préfixée** (`agent:`, `owner:`, `system:<kind>:<owner>`, `global`).
   Pour `system-task`, la clé est par demandeur et non par agent système, qui est
   partagé par l'installation (précision du README §4.6, qui dit « agent, ou
   propriétaire »).
4. **Colonne `owner`** ajoutée dès D-fair1 : nécessaire à la substitution de 008
   et au filtrage par propriétaire sans lecture du payload ni du vault.
5. **Rétro-remplissage unique** à l'ajout de colonne ; les lignes `NULL` écrites
   après un retour arrière sont traitées comme `legacy` au lieu d'un balayage à
   chaque `createJobQueue`.
6. **Créneau imputé à la clé du gagnant** en cas de substitution.
7. **Pas d'entrelacement dans `planEvaluation`** : avec le round-robin au claim,
   l'ordre d'insertion entre agents n'a plus d'effet.
8. **Pas de plafond par `fair_key`** en V1 (une inférence à la fois).
9. **Une tâche majeure sans surcharge n'est jamais substituée** : préserve la
   priorité des actualités majeures face à l'ordre manuel, sauf si l'utilisateur a
   explicitement surchargé cette tâche majeure elle-même.
