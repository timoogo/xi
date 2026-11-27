# 008 — Gestion de la file d'attente (`Q`)

État : spécification validée fonctionnellement, implémentation non démarrée.
Contrats communs : [README §4.6](README.md) (cette spec est **propriétaire des
surcharges manuelles**), §4.7 (permissions), §4.8 (migrations). La priorité
calculée, la politique `nextJob` et les colonnes `fair_key`/`owner` viennent de
[005](005-scheduler-fairness.md) et ne sont pas redéfinies ici.

## Objectif

Rendre la file `watch_job` visible et pilotable par chaque utilisateur pour **ses
propres** tâches : voir ce qui attend, tourne, a fini ou échoué, comprendre
pourquoi une tâche passe avant une autre, et corriger l'ordre automatique par des
surcharges persistantes, réversibles et traçables, sans désactiver
l'ordonnancement automatique du reste de la file ni franchir un garde-fou.

## Périmètre et exclusions

Dans le périmètre :
- vue « Tâches » : en cours, à venir (ordre prévisionnel), en pause, planifiées
  plus tard, terminées, échouées, annulées ; filtres agent, type, statut ;
- actions : déplacer (glisser-déposer et clavier), remonter en tête, modifier la
  priorité, mettre en pause / reprendre, annuler, restaurer l'ordre automatique
  d'une tâche, d'un agent, de toutes ses tâches ;
- table des surcharges, journal des modifications, intégration au claim (005).

Exclusions :
- la queue **éditoriale** (contenus prêts à publier, `watch/queue.ts`, vue
  « Queue éditoriale » existante) : inchangée et non pilotée ici ;
- interruption d'une tâche en cours (la pause d'agent existante reste le seul moyen) ;
- création de tâches depuis cette vue (les commandes manuelles existantes restent
  dans le panneau ΞAgent) ;
- tableau de bord global, rôle administrateur, vue des tâches d'autres comptes.

## État actuel du code (HEAD 6c6aca5)

- **États** : `pending | running | done | failed`, contraints par `CHECK`
  (`watch/jobs.ts:29`) : ajouter un état `paused` ou `cancelled` exigerait de
  reconstruire la table (non additif).
- **Annulation existante** : `cancel(key, reason)` passe un job `pending` en
  `failed` (`jobs.ts:167-169`). Konstruktor l'utilise avec le motif
  `"Annulé par l’utilisateur."` (`konstruktor/pipelines.ts:25`, `:196-202`) et
  reconnaît l'annulation à ce motif (`:66`).
- **Idempotence** : la clé identifie le job « pour toute sa vie, même terminé »
  (`jobs.ts:84`) ; `ON CONFLICT(key) DO NOTHING` (`:91`). Un job annulé n'est donc
  pas recréé à l'identique tant que sa ligne existe.
- **Rétention** : `purge(30 jours)` des `done`/`failed` par `updated_at`
  (`worker.ts:279`, `jobs.ts:176-178`), valeur fixe ; ensuite la clé est
  réutilisable. L'historique détaillé (`xiagent_run`) suit `XI_RUN_RETENTION_DAYS`
  ou la rétention de l'agent (`orchestrator.ts:241-254`). **« Terminées » couvre
  donc au plus 30 jours**, détails d'exécution selon la rétention des runs.
- **Clés planifiées** : `evaluate-story:<agent>:<story>:<n>` (`evaluate.ts:342`),
  `draft-candidate:<agent>:<story>:<version>` (`drafting.ts:125`),
  `discover-sources:<agent>:<jour>` (`collect.ts:75`),
  `collect-source:<source>:<next_fetch_at>` (`collect.ts:65`),
  `system:<kind>:<owner>:<requestId>` (`system-agents/queue.ts:16`).
- **Relance manuelle** : `relaunchEvaluation` passe le candidat en `evaluating`
  *avant* d'enfiler le job (`evaluate.ts:370-372`) et refuse un candidat
  `evaluating` (`:358`) ; elle ne regarde que les jobs `pending`/`running` (`:365`).
- **Supervision** : page `/dashboard/supervision`
  (`src/app/dashboard/supervision/page.tsx`), vues `calendar | queue | activity`
  (`xiagents/supervision-shared.ts:2`), projection en lecture seule scopée au
  propriétaire (`xiagents/supervision.ts:18-22`, `:263-284`), API
  `GET /api/xiagents/supervision` (`accountResponse`).
- **Panneau ΞAgent** : `src/app/dashboard/xiagents/[id]/page.tsx` (sections
  `DashboardSection`, `AgentControl`, `RunHistory`).
- **Diagnostic** : `failedJobs` compte tous les `failed` dont la clé contient
  l'agent (`watch/diagnostics.ts:168`), annulations comprises.
- **Aucune** bibliothèque de glisser-déposer dans `package.json`.

## Décisions fonctionnelles validées

Arbitrages du propriétaire (decisions §8 et §0) :
1. Visualisation : attente, en cours, terminées, échouées ; agent, type, priorité,
   ordre prévisionnel, raison ; filtres agent, type, statut.
2. L'ordre prévisionnel est présenté comme tel.
3. Actions : glisser-déposer, remonter en tête, priorité, pause, annulation,
   restauration (tâche, agent, toutes).
4. Gestion hybride : automatique par défaut ; surcharges persistantes,
   réversibles, traçables, conservées jusqu'à exécution ou restauration ;
   priorité calculée distincte de la surcharge.
5. Dépendances, limites de ressources, permissions et garde-fous restent applicables.
6. Une modification de l'ordre n'interrompt jamais une tâche en cours.
7. L'utilisateur ne pilote que ses agents et ses tâches ; aucun rôle admin, aucun
   tableau de bord global.

## Contrats techniques

### Trois leviers, trois portées

| Levier | Stockage | Effet sur la politique (005) | Portée |
|---|---|---|---|
| **Ordre manuel** (déplacer, en tête) | `manual_rank` | Substitution dans les créneaux du propriétaire | Ses propres tâches uniquement |
| **Priorité modifiée** | `priority` (−5, 0, 5) | Remplace la priorité de base dans le score, plafonnée | Comme une demande manuelle aujourd'hui |
| **Pause** | `held_at` | Tâche exclue des candidates | Cette tâche |

**Ordre manuel — substitution dans les créneaux du propriétaire** (principe
recommandé, adopté). La politique automatique choisit le créneau (bande,
round-robin entre `fair_key`, score). Si le gagnant appartient au compte O, la
tâche éligible de O la mieux placée dans l'ordre manuel de O occupe le créneau ;
le créneau reste imputé à la `fair_key` du gagnant (005, `nextJob` étapes 2-3).
Conséquences :
- la part de O face aux autres comptes est exactement celle de l'automatique ;
- O peut réordonner entre ses propres agents (une tâche de @b peut passer dans un
  créneau gagné par @a) ;
- une tâche épinglée n'avance que lorsqu'une tâche de O gagne un créneau.

**Amélioration retenue** : un créneau gagné par une **tâche majeure sans
surcharge** (`priority ≥ 10`) n'est pas substitué. Épingler une tâche ordinaire
ne retarde donc pas une actualité majeure détectée ensuite. Si l'utilisateur
place explicitement une tâche avant une tâche majeure, celle-ci reçoit elle-même
un rang (voir « Déplacer ») et la substitution redevient possible : son choix est
respecté, jamais présumé.

**Priorité modifiée — plafonnée.** Valeurs : `low = −5`, `normal = 0`,
`high = 5`. La base devient `min(override + STAGE_BONUS[kind], PRIORITY.major − 1)`.
Justification du plafond : `high` donne exactement ce que donne déjà une
exécution manuelle (`PRIORITY.manual`, `jobs.ts:49`) ; la bande « actualité
majeure fraîche » (score 10) reste réservée à la détection. Le plafond s'applique
aussi au bonus d'étape (une rédaction à `high` reste à 9, pas 14). Le
vieillissement s'ajoute normalement : c'est l'anti-famine, pas un pouvoir
utilisateur. Une priorité modifiée **affecte la concurrence avec les autres
comptes**, mais dans la limite que l'application accorde déjà à tout utilisateur.

**Priorité calculée et surcharge restent séparées** : `watch_job.priority` n'est
jamais écrit par 008 ; un relèvement automatique (`enqueue`, `jobs.ts:93`) met à
jour la priorité calculée même si une surcharge existe. La surcharge l'emporte
tant qu'elle existe ; l'UI montre les deux (« Basse — calculée : majeure »).

### Déplacer, remonter en tête

Soit L la liste prévisionnelle des tâches dues, non en pause, du propriétaire.
Les tâches épinglées (`manual_rank` non nul) y figurent toujours en tête, dans
l'ordre des rangs.
- **En tête** : `manual_rank = min(rangs de O) − 1` (ou 1 sans rang).
- **Déplacer** `{ before: Y }` ou `{ after: Y }` : la nouvelle séquence manuelle
  est L jusqu'à la position cible, X inséré à cette position, tâches épinglées
  restantes à la suite ; rangs renumérotés 1..n. Déposer X sous une tâche
  automatique Y **fige donc l'ordre des tâches pilotables au-dessus** (elles sont
  marquées « ordre manuel ») : c'est ce que l'utilisateur voit, et cela reste
  vrai après les prochaines arrivées.
- Les tâches en lecture seule ne reçoivent jamais de rang ; elles restent placées
  par l'automatique.
- Au plus **200 tâches épinglées par compte** ; au-delà, 409 avec invitation à
  restaurer.
- L'ancre Y doit être une tâche due du même compte, encore en attente : sinon 409
  « La file a changé, rechargez ». Pas de numéro de révision global : la file
  bouge en permanence, l'ancre suffit.

### Pause et reprise

- Pause : `held_at = now` sur une tâche `pending` ; le claim exclut les tâches en
  pause (005, filtrage des candidates). Refusée sur une tâche `running` (409) :
  rien n'est interrompu.
- Reprise : `held_at = NULL` ; la tâche garde son ancienneté (`created_at`).
- Une tâche en pause reste `pending` : une replanification de la même clé ne la
  duplique pas (`DO NOTHING`), `relaunchEvaluation` la voit comme planifiée
  (`evaluate.ts:365`), et une demande système en pause compte toujours dans
  `MAX_OPEN_REQUESTS` (`system-agents/tasks.ts:152`).
- Pas d'expiration automatique de la pause. La rétention de 30 jours ne touche
  que les jobs terminés.

### Annulation

- `cancel` existant (`jobs.ts:167`), motif unique exporté
  `CANCELLED_REASON = "Annulé par l’utilisateur."`, repris par
  `konstruktor/pipelines.ts` (mêmes octets, aucune donnée changée). Statut affiché
  « Annulée » = `failed` + ce motif. Irréversible (confirmation dans l'UI).
- `pending` seulement (en pause comprise) ; `running` → 409.
- **Recréation** : la ligne annulée garde sa clé jusqu'à la purge (30 jours) ;
  la passe suivante ne recrée **pas** la même tâche. Une nouvelle version
  (article ajouté à l'histoire, nouvelle révision, nouveau jour) a une autre clé
  et crée une nouvelle tâche, sans surcharge. Par type :

| Type | Après annulation |
|---|---|
| `evaluate-story` | Version non évaluée ; nouvel article → nouvelle tâche ; « Relancer l'analyse » reste possible. Si le candidat est `evaluating` sans autre évaluation en attente (relance manuelle annulée), il repasse `held`, motif « Analyse annulée », sinon il resterait bloqué |
| `draft-candidate` | Candidat toujours `accepted`, non rédigé automatiquement pour cette version ; « Préparer » reste possible |
| `discover-sources` | Pas de nouvelle découverte ce jour-là |
| `system-task` | Demande close ; les pipelines Konstruktor l'affichent « annulée » |
| `enrich-item` (003) | Même règle par clé ; 003 confirme la forme de la clé |

### Ce qui est pilotable

| Catégorie | Types | Actions |
|---|---|---|
| Pilotable | `evaluate-story`, `draft-candidate`, `discover-sources`, `enrich-item`, `system-task` demandée par l'utilisateur ou planifiée pour lui (`manual`, `review`) | toutes |
| Lecture seule | `collect-source` (politesse par source : annuler bloquerait la source jusqu'à la purge, la clé dépendant de `next_fetch_at`), `publication-window`, `weekly-review`, `publish-alert` (régis par les calendriers de publication et la queue éditoriale), `system-task` `major-event` (le pipeline éditorial l'attend) | aucune |
| Partagée | `editorial-diffusion`, `enrich-publication` sans propriétaire | non listées (voir Sécurité) |

### Restauration

- **Tâche** : supprime `manual_rank` et `priority` ; la pause a son action propre
  (« Reprendre »), distincte de « restaurer l'ordre ».
- **Agent** : idem pour toutes les tâches `fair_key = 'agent:<id>'` du compte.
- **Toutes** : idem pour toutes les surcharges du compte.
- La confirmation indique le nombre de tâches concernées.

### Fin de vie d'une surcharge

Supprimée dans la même transaction quand la tâche devient terminale
(`complete`, `fail` final, `cancel`, échec « bail expiré après la dernière
tentative » `jobs.ts:122-125`), avec une ligne de journal `cleared`. Conservée
pendant `running` et après `wait()`/nouvel essai : la tâche n'est pas exécutée
tant qu'elle n'est pas terminée.

### Ordre prévisionnel — même politique

```ts
// src/lib/watch/scheduling.ts (ajout Q2, à côté de nextJob)
export function forecast(candidates: readonly Candidate[], served: Served, now: number, options: {
  horizon?: number;                                    // 200 démarrages
  admit?: (c: Candidate) => { allowed: true } | { allowed: false; reason: string };
}): { order: { id: string; slot: Pick["slot"]; reasons: Reason[] }[]; deferred: { id: string; reason: string }[]; beyond: number };
```

`forecast` appelle `nextJob` en boucle sur une copie : tâche retirée, `served`
simulé avancé pour la clé du créneau, tâche refusée par `admit` (même fonction
`admit` que `drainJobs`, `orchestrator.ts:159`) mise de côté avec sa raison, sans
consommer de tour, comme le ferait la restitution de 005. Aucune écriture, aucune
transaction d'écriture. Le calcul porte sur **toutes** les candidates dues de
l'installation (sinon l'ordre serait faux), mais seules les positions des tâches
du demandeur sortent, renumérotées 1..n.

Hypothèses affichées : instant figé, chaque démarrage supposé fini avant le
suivant, aucune nouvelle tâche. Au-delà de l'horizon, les tâches restantes sont
listées par score sans position (« au-delà des 200 prochains démarrages »).

### Raisons affichées

Codes de 005 et libellés : `major` « Actualité majeure », `aged` « En attente
depuis N min », `stage` « Rédaction d'un candidat accepté », `manual` « Demande
manuelle », `fair-turn` « Tour de @agent », `manual-order` « Votre ordre manuel
(créneau de @agent) », `priority-override` « Priorité modifiée », `order`
« Ordre d'arrivée ». Tâche différée : motif d'admission ou d'attente
(`last_error`). `@agent` est toujours un agent du demandeur.

## Modèle de données

Dans `migrateWatchJobs` (additif, idempotent, aucune contrainte `CHECK`) :

```sql
CREATE TABLE IF NOT EXISTS watch_job_override (
  job_id TEXT PRIMARY KEY,           -- watch_job.id (stable ; la clé peut être réutilisée après purge)
  owner TEXT NOT NULL,
  manual_rank INTEGER,
  priority INTEGER,                  -- −5, 0, 5 (validé par zod, pas par CHECK)
  held_at INTEGER,
  updated_by TEXT NOT NULL,          -- identifiant de l'utilisateur
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS watch_job_override_owner ON watch_job_override (owner, manual_rank);
CREATE TABLE IF NOT EXISTS watch_job_override_log (
  id TEXT PRIMARY KEY, job_id TEXT NOT NULL, owner TEXT NOT NULL, actor TEXT NOT NULL,
  action TEXT NOT NULL,              -- move, top, priority, hold, release, cancel, restore, restore-agent, restore-all, cleared
  detail TEXT NOT NULL,              -- JSON { before, after } : rang, priorité, pause
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS watch_job_override_log_owner ON watch_job_override_log (owner, at);
```

- Une ligne de surcharge vide (tous champs `NULL`) est supprimée.
- Journal : donnée technique, purgé à 30 jours avec les jobs. Traçabilité « qui,
  quand, quoi » : `actor`, `at`, `action` + `detail`.
- Liste des actions = registre en code (README §4.4, même principe).
- `watch_job.owner` (005) est renseigné par la surcharge s'il était `NULL` (ligne
  ancienne), une fois la propriété vérifiée par la règle de scope.

## API

Lecture (pas de nouvelle route) : `GET /api/xiagents/supervision?view=tasks` et
la page, avec `agent`, `kind`, `state ∈ pending | running | scheduled | held | done | failed | cancelled`,
`before` (curseur des terminées, `(updated_at, id)`, 50 par page).

```ts
type TaskView = {
  id: string; kind: string; agentId: string | null; title: string | null; trigger: Trigger;
  status: "running" | "pending" | "scheduled" | "held" | "done" | "failed" | "cancelled";
  computed: { priority: number; score: number; band: number };
  override: { rank: number | null; priority: "low" | "normal" | "high" | null; heldAt: number | null; updatedAt: number } | null;
  position: number | null;                    // parmi vos tâches, prévisionnelle
  reasons: { code: string; label: string }[];
  runAfter: number; createdAt: number; updatedAt: number; attempts: number; maxAttempts: number;
  lastError: string | null; outcome: string | null;   // result.outcome seulement, jamais le résultat brut
  actions: ("move" | "top" | "priority" | "hold" | "release" | "cancel" | "restore")[];
};
// réponse : { forecastAt, horizon, beyond, modelBusy, running, pending, held, scheduled, finished, more, counts, history? }
```

Écriture (nouvelles routes, `accountResponse`, `body(request, 4_096)`, zod strict) :
- `POST /api/xiagents/tasks/[id]` :
  `{ action: "move", before | after: jobId }`, `{ action: "top" }`,
  `{ action: "priority", value: "low" | "normal" | "high" }`, `{ action: "hold" }`,
  `{ action: "release" }`, `{ action: "cancel" }`, `{ action: "restore" }`
  → `{ task: TaskView }`.
- `POST /api/xiagents/tasks/restore` : `{ scope: "agent", agentId }` ou
  `{ scope: "all" }` → `{ restored: number }`.
- Codes : 400 corps invalide ; 404 tâche inconnue ou d'un autre compte ; 409
  tâche en cours ou terminée, type non pilotable, ancre disparue, plafond de 200.
- Chaque écriture est une transaction `IMMEDIATE` : surcharge + journal, et
  relecture de l'état du job dans la même transaction.

## Implications UI

- **Supervision** : quatrième onglet « Tâches » (`view=tasks`), distinct de
  « Queue éditoriale ». Filtres existants (`SupervisionFilters`) + type et statut.
  Rendu serveur initial, composant client `task-queue.tsx` pour les actions,
  rafraîchissement après chaque action et bouton « Actualiser » (pas de polling,
  comme le reste de la page).
- Sections : En cours · À venir (numérotées) · En pause · Planifiées plus tard
  (« pas avant 14:20 — hors plage de veille ») · Historique 30 jours.
- Bandeau permanent : « Ordre prévisionnel calculé à 10:42. De nouvelles tâches,
  des dépendances ou des changements d'état peuvent le modifier. » ; indication
  « Le modèle local est occupé » quand l'inférence est prise, sans dire par qui.
- Badges : « Ordre manuel », « Priorité : haute (calculée : ordinaire) »,
  « En pause depuis… ». Bouton « Raison » dépliant les codes.
- Menu « Actions » par ligne : En tête, Monter d'un rang, Descendre d'un rang,
  Priorité ▸, Pause/Reprendre, Annuler… (dialogue avec la conséquence du tableau
  « Annulation »), Restaurer l'ordre automatique. Barre d'outils : « Restaurer
  l'ordre de @agent » (filtre agent actif) et « … de toutes mes tâches ».
- **Glisser-déposer** natif HTML5, sans nouvelle dépendance, sur une poignée
  limitée aux lignes pilotables de « À venir ».
- **Clavier obligatoire** : la poignée est un `button`
  (`aria-roledescription="poignée de déplacement"`) ; Espace/Entrée saisit,
  ↑/↓ déplace l'aperçu, Espace/Entrée dépose (envoie `before`/`after`), Échap
  annule ; annonces `aria-live="polite"` (« Déplacée en position 3 sur 12 »).
  Les entrées « Monter/Descendre d'un rang » du menu couvrent aussi le tactile.
- **Panneau ΞAgent** (`xiagents/[id]/page.tsx`) : section « File de tâches » près de
  `RunHistory` : tâche en cours, 5 prochaines, nombre en pause, lien
  `supervision?view=tasks&agent=<id>`.
- Libellés des types et des raisons centralisés dans `supervision-shared.ts`.

## Sécurité et permissions

- Scope : tâches dont `owner = session` **ou** `fair_key ∈ { 'agent:' || id des
  agents du compte }` (agents lus comme dans `supervision()`, `:264`). Tout le
  reste répond 404, actions comprises. Pas de paramètre `owner` dans l'API.
- Tâches système : visibles si `owner = session` (le demandeur) ; une demande
  d'un autre compte au même agent système n'apparaît jamais.
- Collecte : les `collect-source` du compte sont visibles en lecture seule ; une
  récupération mutualisée entre comptes (004) n'apparaît que sous forme de ses
  effets, jamais avec les autres comptes ou agents qui s'en servent (README §4.7).
- Tâches partagées (diffusion, `global`) et tâches d'autres comptes : ni listées,
  ni comptées. Leur effet se lit seulement dans `modelBusy` et dans les positions,
  qui sont relatives aux seules tâches du demandeur.
- Garde-fous intacts : une surcharge ne rend jamais due une tâche future, ne
  contourne ni pause d'agent ni calendrier (admission au démarrage), ni limites
  de concurrence, ni dépendances (005, « Dépendances et ressources »).
- Résultats bruts jamais exposés (`outcome` seul) ; `last_error` est déjà court et
  sans contenu (`jobs.ts:77-78`).

## Compatibilité et migrations

- Tables additives dans `migrateWatchJobs` : **aucune modification de
  `maintenance/migration-check.ts`** (déjà enregistrée, `:38`).
- Aucune réécriture de données ; `CANCELLED_REASON` reprend la chaîne existante.
- **Retour arrière** : un ancien binaire ignore les surcharges ; les tâches en
  pause seraient exécutées et l'ordre manuel perdu (les lignes restent et
  reprennent effet au retour de la version). À écrire dans `docs/operations.md`.
- `diagnostics.ts:168` exclut les annulations du compteur d'échecs.

## Dépendances

- **D-fair1** (`fair_key`, `owner`), **D-fair2** (`nextJob`, claim), **D-fair4**
  (owner estampillé sur les jobs d'agent : sans lui, ces jobs restent visibles par
  `fair_key` mais ne bénéficient pas de la substitution tant que la surcharge n'a
  pas renseigné `owner`).
- **C1** : Q1 touche `watch/evaluate.ts` (remise en `held` après annulation) ;
  merger après C1.
- **003** : payload d'`enrich-item` avec `agentId` ou `owner`.
- **004** : si `evaluationLimit` retranche les tâches en attente, les tâches en
  pause comptent comme en attente (à reprendre dans 004).
- Aucune dépendance à 001, 002, 006, 007.

## Risques

| Risque | Mesure |
|---|---|
| Figer le préfixe surprend | Badge « Ordre manuel » sur chaque tâche figée, restauration en un clic, aperçu avant dépôt |
| L'ordre prévisionnel diverge de la réalité (temps, nouvelles tâches, concurrence) | Présenté comme prévisionnel, horodaté ; test d'égalité forecast = claims successifs à file figée |
| Coût du forecast O(horizon × n) | Horizon 200, colonnes minimales ; mesuré avec 10 000 jobs dus |
| Tâches oubliées en pause | Compteur sur le panneau ΞAgent et dans l'onglet |
| Annulation d'une relance manuelle bloquant le candidat | Remise en `held` (tableau « Annulation ») |
| Retour arrière | Note d'exploitation ; aucune donnée supprimée |

## Critères d'acceptation

1. Bob ne voit ni ne pilote aucune tâche d'Alice (404 sur lecture ciblée et actions).
2. À file figée et handlers instantanés, l'ordre prévisionnel est exactement
   l'ordre des claims successifs (avec et sans surcharges).
3. Alice épingle une tâche de @b : elle passe dans le prochain créneau gagné par
   @a ou @b ; la séquence des créneaux de Bob est inchangée.
4. Un créneau gagné par une tâche majeure non surchargée n'est pas substitué.
5. Priorité `high` sur une rédaction : base 9, jamais 10 ni plus à l'instant de
   la surcharge.
6. Une tâche en pause n'est jamais réclamée ; reprise, elle garde son ancienneté.
7. Pause, annulation ou déplacement d'une tâche `running` : 409, rien n'est interrompu.
8. Une tâche annulée n'est pas recréée par la passe suivante ; une nouvelle
   version de l'histoire crée une nouvelle tâche sans surcharge.
9. Restauration tâche, agent, toutes : surcharges supprimées, journalisées.
10. Une surcharge disparaît quand la tâche se termine ; le journal la garde 30 jours.
11. Glisser-déposer et clavier produisent la même requête ; annonces vocales présentes.
12. `pnpm db:migration-check` : aucun problème, seconde passe sans effet.

## Stratégie de tests

- **Unitaires** (`tests/watch-scheduling.test.ts`, étendu) : `forecast` contre
  `nextJob` itéré ; substitution, exception majeure, plafond de priorité, pause.
- **File réelle** (`tests/watch-job-overrides.test.ts`, nouveau) : SQLite
  `:memory:`, horloge injectée ; move/top (préfixe, plafond 200, ancre
  disparue), hold/release, cancel par type (idempotence de clé à la passe
  suivante, candidat remis en `held`), fin de vie et journal, restaurations.
- **Propriété** : forecast = claims successifs, sur des files aléatoires.
- **Permissions** : deux comptes, un agent système partagé, tâches globales ;
  modèle `tests/supervision.test.ts`.
- **Pipelines** : `tests/konstruktor-pipelines*.test.ts` inchangés et verts
  (même motif d'annulation).
- **UI** (`tests/*-ui.test.tsx`, modèle `xiagents-schedule-ui.test.tsx`) :
  déplacement clavier, annonces, menus, confirmations ; test navigateur optionnel
  sur le modèle de `supervision-browser.test.ts`.

## Découpage en PR

| PR | Contenu | Fichiers | Dépend de | Migration | Tests |
|---|---|---|---|---|---|
| **Q1** | Tables de surcharge et journal ; `CANCELLED_REASON` ; exclusion des tâches en pause et lecture des surcharges par le claim ; fin de vie ; module d'écriture (move, top, priority, hold, release, cancel, restore ×3) ; candidat remis en `held` | `watch/jobs.ts`, `watch/job-overrides.ts` (nouveau), `watch/evaluate.ts` (helper exporté), `konstruktor/pipelines.ts` (constante), tests | D-fair2, D-fair4 ; après C1 | oui, additive dans `migrateWatchJobs` | overrides, claim, idempotence |
| **Q2** | `forecast` ; modèle de lecture `TaskView` ; vue `tasks` de la supervision ; diagnostic sans annulations | `watch/scheduling.ts`, `xiagents/tasks-view.ts` (nouveau), `xiagents/supervision.ts`, `xiagents/supervision-shared.ts`, `watch/diagnostics.ts`, tests | Q1 | non | forecast = claims, permissions |
| **Q3** | Routes d'action et de restauration | `src/app/api/xiagents/tasks/[id]/route.ts`, `src/app/api/xiagents/tasks/restore/route.ts`, tests HTTP | Q2 | non | 400/404/409, scope |
| **Q4** | Onglet « Tâches », composant client, glisser-déposer + clavier, section du panneau ΞAgent ; documentation | `app/dashboard/supervision/page.tsx`, `components/xiagents/supervision/task-queue.tsx` (nouveau), `app/dashboard/xiagents/[id]/page.tsx`, `docs/watch.md`, `docs/xiagents.md`, `docs/operations.md`, tests UI | Q3 | non | UI, accessibilité |

## Décisions techniques prises

Distinctes des décisions validées ; non bloquantes, révisables.
1. **Substitution dans les créneaux du propriétaire** adoptée, avec une
   exception : un créneau gagné par une tâche majeure non surchargée n'est pas
   substitué.
2. **Priorité modifiée à trois niveaux** (−5, 0, 5), base plafonnée à
   `PRIORITY.major − 1` bonus d'étape compris : `high` équivaut à une exécution
   manuelle, et la bande majeure reste réservée à la détection.
3. **Pause et annulation sans nouvel état** : `CHECK` sur `state` interdit
   l'ajout additif ; pause = surcharge `held_at`, annulation = `cancel` existant et
   motif unique.
4. **Déposer fige le préfixe** pilotable au-dessus de la cible (rangs 1..n), au
   plus 200 tâches épinglées par compte ; ancres par identifiant de job au lieu
   d'une révision globale.
5. **« Restaurer l'ordre » ne reprend pas une tâche en pause** : deux actions
   distinctes.
6. **Surcharge supprimée à la fin de la tâche** ; conservée pendant `running`, après
   `wait()` et entre deux essais.
7. **`collect-source` en lecture seule** ; publication, diffusion et arbitrage
   `major-event` non pilotables ici.
8. **Forecast sur toutes les candidates, positions du seul demandeur**, horizon
   200, avec la même `admit` que le drain.
9. **Tables dans `migrateWatchJobs`** : le claim en a besoin dès `createJobQueue`,
   et `migration-check.ts` n'a pas à changer.
10. **Lecture par la supervision existante**, écritures sur `/api/xiagents/tasks/*` :
    la projection de supervision reste en lecture seule.
11. **Glisser-déposer natif**, sans dépendance, alternative clavier et menu.
