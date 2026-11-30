# 004 — Autonomie des ΞAgents

Préfixe PR : `D-auto`. État : spécification, implémentation non démarrée.
Contrats communs : [README §4](README.md#4-contrats-communs) (configuration
§4.1, tâches §4.6, permissions §4.7, migrations §4.8), non redéfinis ici.

## Objectif

Séparer trois choses que le code mêle aujourd'hui :

1. **l'initiative éditoriale** (`level`) : quand un ΞAgent rédige de lui-même ;
2. **les cycles de travail** : à quel rythme et dans quelle limite il collecte
   et évalue ;
3. **la publication automatique** (`watch.autoPublish`), inchangée sauf son nom
   dans l'UI.

Chaque réglage est optionnel, héritable (natif → installation → compte → agent)
et respecte la pause, les calendriers et les garde-fous de l'installation.

## Périmètre et exclusions

Dans le périmètre :

- domaine de configuration `autonomy` (agent et compte), sa résolution et ses
  garde-fous d'installation ;
- filtrage de la rédaction automatique selon `level` ;
- cycles persistants de collecte et d'évaluation (table `xiagent_cycle`),
  limites, reliquat, déduplication ;
- récupération réseau mutualisée par source, traitement individuel par agent ;
- commandes manuelles `collect` et `evaluate`, dédupliquées ;
- renommage « Mode autonome » → « Publication automatique » ;
- API, UI, import/export YAML, documentation.

Exclusions :

- publication : `autoPublish`, plafonds, `publicationGate`, `XI_WATCH_AUTOPUBLISH(_PUBLIC)` inchangés ;
- ordre de service de la file (005) et surcharges manuelles de tâches (008) ;
- nouvelle détection LLM des actualités majeures : on réutilise l'existante ;
- refonte du catalogue de sources (sources toujours rattachées à un
  propriétaire) et mutualisation de la récupération **entre comptes** ;
- découverte de sources (`discover-sources`) et enrichissement (003) : non
  gouvernés par `level` en V1.

## État actuel du code

- **« Mode autonome » = `autoPublish`** : `src/components/xiagents/watch-panel.tsx:55`,
  `publications-settings.tsx:57,60`, `create/review.tsx:21,175,191,227`,
  `konstruktor-panel.tsx:17`, messages `watch/publisher.ts:104`,
  `watch/diagnostics.ts:99`, journaux `xiagents/deployments.ts:497,504,582`,
  texte LLM `konstruktor/converse.ts:73`. La ligne 54 du panneau dit déjà
  « Publication automatique » pour l'autorisation opérateur.
- **Rédaction** : `planDrafting` (`watch/drafting.ts:120-128`) planifie tout
  candidat `accepted` des voies `night` et `immediate`, pour tout agent en marche
  et quel que soit le calendrier (`watch/worker.ts:259`). En mode majeur, voie
  `immediate` seule (`drafting.ts:123`). Le bilan hebdomadaire bascule des
  candidats `weekly` en voie `night` (`watch/publisher.ts:464-483`), donc vers la
  rédaction.
- **Actualité majeure** : voie `immediate` attribuée si l'importance atteint
  `alertThreshold` et que le `publicationGate` d'alerte passe (`watch/evaluate.ts:263-264`),
  plafonds d'alerte compris. Détection hors calendrier : `MAJOR_SIGNAL`
  (≥ 2 voix indépendantes en 6 h, 3 par heure et par agent, `evaluate.ts:324,333`),
  pour les agents `lightly` = hors calendrier avec `schedule.majorEvents.enabled`
  (`worker.ts:240`).
- **`schedule.majorEvents.enabled`** : défaut `false` (`xiagents/schedule.ts:31`,
  `defaultSchedule` `:58`), mais `true` dans `LEGACY_SCHEDULE` (`:50`), appliqué
  aux agents sans clé `schedule`. C'est une permission horaire, pas une activité
  (`:6-7`).
- **Collecte** : par source, pas par agent. Une source appartient à un
  propriétaire et sert ses agents par les topics (`watch/sources.ts:12-18`).
  `planCollection` (`watch/collect.ts:52-67`) planifie chaque source due
  (`next_fetch_at`) utilisée par un agent en marche du même propriétaire ; clé
  `collect-source:<source>:<next_fetch_at>`, payload sans `agentId`. Fréquence =
  `pollMinutes` (15 à 1 440, défaut 60, `sources.ts:36,205`, `collect.ts:125`),
  avec repli exponentiel sur erreur. La politesse par hôte (`watch_host`,
  `watch/net.ts:127`) est déjà commune à toute l'installation.
- **Articles et histoires** : `watch_item` et `watch_story` sont scopés au
  propriétaire (`watch/stories.ts:9-56`), sans notion d'agent.
- **Évaluation** : `planEvaluation` (`evaluate.ts:327-347`) planifie, à chaque
  passage, toutes les histoires de moins de 72 h (`RECENT_MS`, `:30`) des topics de
  l'agent, sans limite hors mode majeur (budget infini, `:333`) et sans tenir compte
  des jobs déjà en attente.
- **Cadence** : une passe toutes les 10 min en production (`xi-watch.timer`,
  `docs/operations.md`), 60 s de pause en dev (`scripts/watch-dev.ts:3`). Aucune
  variable ne la déclare ; `OUTAGE_MS = 30 min` la suppose (`watch/orchestrator.ts:24`).
  Dernier passage : `watch_worker.last_tick_at` (`worker.ts:225,318`).
- **Commandes manuelles** (`xiagents/control.ts:28-32`) : `watch` crée une
  autorisation d'1 h et une collecte par source avec la clé
  `collect-source:manual:<runId>:<source>` (`:69`) : **deux clics = deux
  collectes**, sans égard pour `next_fetch_at`. Refus si pause ou agent inactif
  (`:60-61`). `prepare` (`drafting.ts:139`) a une clé par `runId`, mais
  `draftHandler` ignore un candidat déjà `drafted` (`drafting.ts:305`).
- **Admission** (`orchestrator.ts:159-182`) : la pause bloque tout ;
  `trigger: "manual"` passe hors calendrier ; `major-event` exige
  `majorEvents.enabled` ; `draft-candidate` échappe au calendrier de veille.

## Décisions fonctionnelles validées

Arbitrages du propriétaire (décisions §4), repris sans modification :

- Trois niveaux : `manual` (rédaction sur demande seulement), `proactive` (sur
  demande ou lors d'une actualité majeure), `autonomous` (initiative spontanée).
  Natif des nouveaux agents : `proactive`. Comportement des agents existants
  préservé. Réutiliser la détection existante des actualités majeures.
- « Mode autonome » devient « Publication automatique ». `level` et `autoPublish`
  sont indépendants ; `autoPublish` reste désactivé par défaut ; un agent
  autonome peut rédiger sans publier.
- Contrat `AgentAutonomy` conservé : tous champs optionnels et héritables,
  intervalles en secondes.
- Collecte mutualisée : la source est récupérée au rythme de l'agent intéressé le
  plus exigeant, dans les contraintes de l'installation et de la source ; chaque
  agent traite les nouveaux articles selon son cycle et ses limites.
- Intervalles minimaux natifs : collecte 900 s, évaluation 600 s, modifiables en
  configuration technique locale ; jamais d'intervalle proposé qu'on ne peut tenir.
- Cycles indépendants, déclenchements manuels, limites par cycle, reliquat
  conservé, persistance au redémarrage, pause respectée, déduplication, pas de
  chevauchement redondant.
- `watch` (`watchPolicySchema`) strict et inchangé : nouvelle clé `autonomy`.

## Contrats techniques

### Contrat et valeurs natives

```ts
type AgentAutonomy = {
  level?: "manual" | "proactive" | "autonomous";
  collectStrategy?: "auto" | "manual";
  collectInterval?: number;    // secondes
  collectLimit?: number;       // articles nouveaux intégrés par cycle
  evaluationStrategy?: "auto" | "manual";
  evaluationInterval?: number; // secondes
  evaluationLimit?: number;    // évaluations nouvelles planifiées par cycle
};
```

| Champ | Natif | Schéma | Garde-fou d'installation |
|---|---|---|---|
| `level` | `proactive` | enum | — |
| `collectStrategy` / `evaluationStrategy` | `auto` | enum | — |
| `collectInterval` | 900 | entier 60–86 400 | ≥ `max(XI_AUTONOMY_MIN_COLLECT_SECONDS, cadence)` |
| `evaluationInterval` | 600 | entier 60–86 400 | ≥ `max(XI_AUTONOMY_MIN_EVALUATION_SECONDS, cadence)` |
| `collectLimit` | 200 | entier 1–1 000 | — |
| `evaluationLimit` | 30 | entier 1–200 | — |

Le domaine est déclaré auprès du résolveur de 001 (`resolveSettings`) : chaque
champ effectif porte sa valeur, son origine et l'indication `clamped`. Le bornage
s'applique après fusion (README §4.1) ; une valeur stockée sous le plancher reste
valide, elle est bornée et affichée comme telle.

### Variables d'environnement (configuration technique locale)

| Variable | Défaut | Bornes | Rôle |
|---|---|---|---|
| `XI_AUTONOMY_MIN_COLLECT_SECONDS` | 900 | 60–86 400 | Plancher des cycles de collecte |
| `XI_AUTONOMY_MIN_EVALUATION_SECONDS` | 600 | 60–86 400 | Plancher des cycles d'évaluation |
| `XI_WORKER_CADENCE_SECONDS` | 600 | 30–3 600 | Cadence déclarée des passes du worker |

Valeur invalide → défaut, comme `inferenceConcurrency` (`orchestrator.ts:45-48`).
Lues par le worker et le serveur web (même environnement). `scripts/watch-dev.ts`
pose `XI_WORKER_CADENCE_SECONDS=60` ; l'unité systemd de production doit la
déclarer égale à l'intervalle du timer (documenté dans `docs/operations.md`).

**Intervalle réel.** Les cycles ne démarrent qu'aux passes : l'intervalle réel
est le premier multiple de la cadence ≥ l'intervalle effectif, à une tolérance
d'horloge près (`slack = min(60 s, cadence / 10)`, pour qu'un timer en avance de
quelques secondes ne saute pas une passe). Exemple en production : collecte
900 s → réelle 20 min ; évaluation 600 s → 10 min. L'UI n'offre que des valeurs
multiples de la cadence et ≥ plancher, et affiche l'intervalle réel.

**Cadence non tenue.** Si `now − watch_worker.last_tick_at > 2 × cadence`, l'UI
le signale (« passes du worker plus espacées que la cadence déclarée »). Aucune
mesure n'est stockée en plus.

### `level` : ce qui est rédigé sans demande

`level` ne gouverne que la planification automatique de `draft-candidate` et le
bilan hebdomadaire. `prepare` (manuel) reste possible à tous les niveaux.

| Niveau | Dans le calendrier de veille (ou autorisation) | Hors calendrier, `majorEvents.enabled = true` | Bilan hebdo |
|---|---|---|---|
| `autonomous` | voies `night` et `immediate` (actuel) | détection légère + voie `immediate` (actuel) | oui |
| `proactive` | **actualité majeure** seulement | détection légère + voie `immediate` | non |
| `manual` | rien | rien (agent exclu de `lightly`) | non |

**Actualité majeure** (`proactive`) : candidat `accepted` en voie `immediate`, ou
d'importance ≥ `watch.alertThreshold`. Le second cas couvre une actualité majeure
que seuls les plafonds d'alerte ont renvoyée en voie `night` : elle est rédigée et
part à la fenêtre de nuit au lieu d'attendre une demande.

**Interaction avec `schedule.majorEvents.enabled`.** Ce sont deux axes
distincts, aucun n'est converti en l'autre :

- `majorEvents` dit **quand** : il ouvre la détection légère et les alertes hors
  calendrier ;
- `level` dit **quoi** : ce que l'agent rédige sans qu'on le lui demande.

Conséquences :

- agent existant sans clé `schedule` (legacy, `majorEvents` à `true`) + surcharge
  de migration `autonomous` : aucun changement ;
- nouvel agent (`proactive` natif, `defaultSchedule` à `majorEvents: false`) : il
  rédige les actualités majeures détectées pendant sa plage de veille, et rien
  hors plage tant que son propriétaire n'active pas l'exception ;
- `manual` + `majorEvents: true` : l'exception horaire est sans effet (pas de
  détection légère, puisqu'aucune rédaction ne suivrait). L'UI le signale.

Le bilan hebdomadaire est ignoré hors `autonomous`, avec la raison « Bilan
hebdomadaire réservé à l'autonomie éditoriale », sur le modèle de
`publisher.ts:468`.

### Cycles

Deux cycles par agent, `collect` et `evaluate`, planifiés **par le worker
seulement**, dans `tick`, pour les agents en marche (`runningAgents`) inclus dans
`watching` (calendrier ou autorisation) ; le cycle de collecte tourne aussi pour
les agents `lightly` (comme `planCollection` aujourd'hui, `worker.ts:249`). Une pause, un agent inactif ou une
politique invalide : aucun cycle ne démarre, rien n'est perdu.

Démarrage par compare-and-set dans la transaction de planification :

```sql
UPDATE xiagent_cycle SET state = 'fetching', started_at = @now, next_due_at = @now + @interval,
  requested_at = NULL, last_trigger = @trigger, updated_at = @now
WHERE agent_id = @agent AND kind = @kind AND state = 'idle'
  AND (requested_at IS NOT NULL OR (@auto AND next_due_at <= @now + @slack))
```

`changes === 1` : le cycle démarre ; sinon un autre processus l'a pris ou il
n'est pas dû. Ligne absente : créée `idle`, `next_due_at = 0` (due tout de suite).
Le cycle `evaluate` repasse à `idle` dans la même transaction.

**Cycle de collecte** (récupération mutualisée, traitement individuel) :

1. *Demande de récupération.* Pour chaque source collectable du propriétaire
   couvrant un topic de l'agent : un job `collect-source` est ajouté si aucun
   n'est en attente ou en cours pour cette source, et si `now ≥ next_fetch_at`
   (politesse `pollMinutes`, repli sur erreur, `robots`, `Retry-After`). Clé
   existante `collect-source:<source>:<next_fetch_at>`, payload sans `agentId`
   (la tâche est celle de la source, `fair_key` propriétaire en 005). Une source
   suivie par A (20 min) et B (60 min) est donc demandée par chaque cycle de A ; au
   cycle de B elle est déjà fraîche et rien n'est récupéré.
2. *Intégration.* À la passe suivante (ou dès la même passe si rien n'a été
   demandé), lorsque plus aucun job `collect-source` des sources de l'agent n'est en
   attente ou en cours, ou après 30 min d'attente : l'agent intègre au plus
   `collectLimit` articles nouveaux de ses topics, du plus ancien au plus récent,
   en avançant son repère `watermark` (rowid de `watch_item`). Les articles de plus
   de 72 h sont sautés sans consommer la limite. Le cycle repasse `idle`. Le
   surplus attend le cycle suivant (reliquat).

La planification de la collecte ne dépend donc plus de `planCollection` agent par
agent : une source n'est récupérée que si au moins un agent en marche la demande
au démarrage de son cycle. Sa fréquence réelle est celle du cycle le plus
fréquent parmi les agents intéressés, bornée par `pollMinutes` et la politesse
d'hôte.

**Cycle d'évaluation** :

- histoires éligibles : celles de `planEvaluation` actuelles, **plus** au moins un
  article intégré par l'agent (`EXISTS (SELECT 1 FROM watch_item i WHERE i.story_id = s.id AND i.rowid <= @watermark)`) ;
- budget = `evaluationLimit` − jobs `evaluate-story` de l'agent en attente ou en
  cours (une tâche mise en pause par l'utilisateur au sens de 008 n'est pas
  comptée) ; budget ≤ 0 : cycle consommé, raison `limit` ;
- ordre inchangé (`independent_count DESC, last_seen_at DESC`) ; clés
  inchangées (`evaluate-story:<agent>:<story>:<item_count>`), donc déduplication
  actuelle conservée ;
- les histoires non planifiées restent éligibles au cycle suivant tant qu'elles
  ont moins de 72 h.

**Détection légère hors calendrier** : elle garde son budget `MAJOR_SIGNAL`, se
fait à chaque passe et ne lit pas le repère d'intégration (réactivité). Elle est
désactivée pour `level: manual` et pour `evaluationStrategy: manual`. La collecte
des agents `lightly` suit le cycle de collecte comme ci-dessus.

**Stratégie `manual`** : aucun démarrage automatique ; seul `requested_at`
(commande manuelle) démarre le cycle. Le rattrapage (`catch-up`) et l'autorisation
d'1 h élargissent le calendrier, ils ne contournent pas la stratégie.

**Déclenchements manuels.** La commande pose `requested_at` (et `requested_run`
pour l'historique) ; la passe suivante démarre le cycle avec
`trigger: "manual"` et la priorité `PRIORITY.manual` pour les jobs créés. Une
demande déjà posée et non consommée, ou un cycle de collecte déjà `fetching` :
409. Les jobs `collect-source` restent dédupliqués par source comme ci-dessus.
La politesse est respectée ; une source récupérée il y a peu n'est pas
re-récupérée, ses articles sont intégrés directement.

### Coordination avec 005 et 008

- Les cycles produisent des jobs ordinaires ; la priorité calculée et la
  `fair_key` restent à 005, les surcharges manuelles à 008. Aucun cycle ne lit ni
  n'écrit une surcharge.
- `collect-source` ne porte plus `agentId` (aujourd'hui seulement en manuel,
  `control.ts:69`) : `fair_key = owner:<owner>`.
- `watch/evaluate.ts` est partagé. Ordre de merge : **C1** (garde de contenu, dans
  le handler) → **D-auto4** puis **D-auto5** (`planEvaluation` : budget et
  éligibilité) → **D-fair4** (entrelacement entre agents, qui reprend la boucle par
  agent déjà bornée). `watch/worker.ts` est partagé avec D-fair3 (`drainJobs`) :
  zones distinctes, rebase simple.

## Modèle de données

**Agent** : clé de premier niveau `autonomy` dans le frontmatter du générateur, à
côté de `watch`, `schedule` et `pause`. Enveloppe (`revision`, `updatedAt`,
`updatedBy`) et lecture tolérante fixées par 001 : un champ invalide est ignoré
(hérité) et signalé.

```yaml
autonomy:
  level: autonomous
  revision: 6f1c…
  updatedAt: 2026-12-01T10:00:00.000Z
  updatedBy: system:migration
```

**Compte** : `account_config`, `namespace = 'autonomy'`, même forme sans enveloppe.

**`WatchAgent.autonomy`** : valeur résolue (`ResolvedAutonomy`, avec origine et
bornage par champ), ajoutée par `accounts.watchAgents()` (`accounts/store.ts:245-250`).

**SQLite** (`migrateAgentCycles`, `src/lib/watch/cycles.ts`) :

```sql
CREATE TABLE IF NOT EXISTS xiagent_cycle (
  agent_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('collect', 'evaluate')),
  owner TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'idle' CHECK (state IN ('idle', 'fetching')),
  next_due_at INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER,
  requested_at INTEGER,
  requested_run TEXT,
  last_trigger TEXT,
  watermark INTEGER NOT NULL DEFAULT 0,   -- collect : dernier rowid de watch_item intégré
  last_planned INTEGER,                   -- jobs ou articles du dernier cycle
  remaining INTEGER,                      -- reliquat constaté au dernier cycle
  last_skip TEXT,                         -- paused, closed, strategy-manual, limit, not-due
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (agent_id, kind)
);
```

Donnée technique (README §4.5) : les lignes d'un agent disparu sont supprimées
par la purge de `tick`. Aucun changement de `watch_job`, `watch_item` ni
`watch_source_state`.

## API

- `GET /api/xiagents/[id]/autonomy` : valeur effective, origine et bornage par
  champ (format du résolveur de 001), intervalles réels, garde-fous
  d'installation (`cadenceSeconds`, `minCollectSeconds`, `minEvaluationSeconds`,
  lecture seule), état des cycles (`state`, `nextDueAt`, `lastStartedAt`,
  `lastPlanned`, `remaining`, `lastSkip`, `requested`), avertissement de cadence.
- `PATCH /api/xiagents/[id]/autonomy` : `{ revision, set, unset }` (README §4.1),
  schéma strict, 409 sur révision périmée, 422 sur valeur hors schéma. Si 001
  expose une route générique par domaine, elle remplace celle-ci.
- Niveau compte : route générique `account_config` de 001, `namespace=autonomy`.
- `POST /api/xiagents/[id]/control` : `controlSchema` (`control.ts:28-32`) gagne
  `run` + `task: "collect" | "evaluate"`. Mêmes refus (pause, agent inactif) ;
  409 si une demande identique est en attente. `watch` reste un alias :
  autorisation d'1 h + `collect`, désormais dédupliqué.
- Réponses d'un autre compte : 404 (`getOwned`), comme les routes existantes.

## Implications UI

- Renommage partout où « Mode autonome » ou « Publication autonome » désigne
  `autoPublish` (liste de l'état actuel). Le titre « Veille autonome » et le
  libellé « Activité autonome » deviennent « Veille » et « Activité ».
- Nouveau bloc « Autonomie éditoriale » du panneau de veille :
  - niveau (trois choix, phrase d'explication chacun) ;
  - collecte et évaluation : stratégie, intervalle (liste des valeurs réalisables
    seulement), limite ;
  - par champ : valeur effective, origine (« natif », « installation »,
    « compte », « ce ΞAgent »), mention « borné par l'installation »,
    « Rétablir l'héritage » ;
  - état des cycles : prochaine échéance, reliquat, dernière raison d'attente ;
  - boutons « Collecter maintenant » et « Évaluer maintenant », désactivés en
    pause ou si une demande est en attente.
- Garde-fous d'installation en lecture seule, avec l'avertissement de cadence.
- Messages d'aide : `manual` + `autoPublish` (seuls les brouillons préparés à la
  main partent) ; `manual` + `majorEvents` (exception sans effet) ; `proactive`
  sans `majorEvents` (rien hors plage).
- En `manual` et `proactive`, la liste des informations retenues met en avant
  l'action « Préparer » existante.
- Création (`create/review.tsx`) : résumé « Autonomie éditoriale : proactive
  (valeur native) », modifiable ; rien n'est écrit si l'utilisateur n'y touche pas.

## Sécurité et permissions

- Tout est scopé au propriétaire de la session (README §4.7).
- `level` n'ouvre jamais la publication : `autoPublish`, autorisations opérateur
  et confirmation publique inchangées.
- Pause et calendriers priment ; les commandes manuelles restent refusées en
  pause (`control.ts:60`) et admises hors calendrier comme aujourd'hui.
- Planchers d'installation non contournables : bornage à la résolution, la
  planification n'utilise que la valeur bornée.
- Mutualisation V1 limitée aux sources d'un même propriétaire : aucune donnée
  d'un compte n'est visible d'un autre ; l'UI montre l'état d'une source, jamais
  quels autres agents l'ont demandée.
- Commandes manuelles dédupliquées : un double clic ne double plus les requêtes
  vers un site.

## Compatibilité et migrations

- **Migration de vault** (mécanisme de 001, idempotente, journalisée, sur
  autorisation) : chaque agent existant reçoit `autonomy: { level: "autonomous" }`
  attribué à `system:migration`. Rien d'autre n'est écrit : les intervalles
  natifs égalent la cadence actuelle (évaluation à chaque passe ; collecte au
  rythme réel actuel des sources, `pollMinutes ≥ 15` arrondi à la passe), et les
  limites natives dépassent le débit d'inférence (une à la fois).
- **Filet de sécurité** : tant que le journal de migration n'enregistre pas
  `autonomy-legacy-level`, le niveau natif est lu `autonomous` (avertissement en
  journal). Un déploiement fait avant la migration ne fait pas basculer les agents
  existants en `proactive`.
- **SQLite** : `xiagent_cycle` additive (`CREATE TABLE IF NOT EXISTS`),
  enregistrée dans `migration-check.ts` par l'agent principal. Un ancien binaire
  l'ignore ; un retour arrière ne trouve rien de supprimé.
- **YAML** `xiagent: 1` : section optionnelle `autonomy:` aux clés plates du
  contrat ; un ancien binaire l'ignore avec un avertissement (`yaml.ts:57`).
  L'export n'écrit que les surcharges explicites. `publication.autoPublish` inchangé.
- **Clés de job** : inchangées pour l'automatique ; la clé manuelle
  `collect-source:manual:<runId>:<source>` disparaît (les jobs déjà en file
  s'exécutent normalement).

## Dépendances

- **001** : résolveur, stockage agent/compte, mécanisme de compatibilité
  (bloquant pour D-auto2 et suivantes).
- **003 / C1** : précède D-auto4 sur `watch/evaluate.ts`.
- **005** : `fair_key` de `collect-source` ; D-fair4 après D-auto5.
- **008** : définition d'une tâche « mise en pause par l'utilisateur » pour le
  budget ; tant que 008 n'est pas livré, toutes les tâches en attente comptent.
- **002** (optionnel) : rien d'obligatoire ; les cycles se lisent dans
  `xiagent_cycle` et `xiagent_run`.

## Risques

- **Latence d'intégration** : un article est traité au cycle de collecte suivant
  sa récupération (jusqu'à 20 min en production avec les natifs, contre 10 min
  aujourd'hui). Les actualités majeures passent par la détection légère, qui ne
  lit pas le repère.
- **Limites et backlog** : le budget retranché des jobs en attente change le
  comportement sous forte charge (moins de jobs entassés). Des histoires peu
  reprises peuvent sortir des 72 h sans évaluation ; `remaining` le rend visible.
- **Cadence mal déclarée** : si `XI_WORKER_CADENCE_SECONDS` ne correspond pas au
  timer, l'UI affiche de faux intervalles réels ; l'avertissement de cadence le
  détecte dans le sens « plus lent ».
- **Ordre de déploiement** : le filtre `level` sans migration ni filet ferait
  basculer les agents existants ; d'où le filet.
- **`proactive` et seuil d'alerte** : un `alertThreshold` relevé à 1 réduit
  `proactive` à presque `manual` ; à expliquer dans l'UI.
- **Fichiers partagés** (`evaluate.ts`, `worker.ts`) : ordre de merge ci-dessus.

## Critères d'acceptation

1. Sans clé `autonomy` et avec la surcharge de migration, les tests actuels de
   planification passent sans modification.
2. `level: manual` : aucun `draft-candidate` automatique, aucune détection légère ;
   `prepare` fonctionne.
3. `level: proactive` : seuls les candidats `immediate` ou d'importance ≥
   `alertThreshold` sont rédigés ; pas de bilan hebdomadaire.
4. Nouvel agent : `proactive` natif, `autoPublish` à `false`, origine « natif ».
5. Deux passes à moins d'un intervalle : un seul cycle ; deux processus
   concurrents : un seul démarrage (compare-and-set).
6. Après redémarrage, l'échéance, l'état `fetching` et le repère sont repris.
7. `collectLimit` / `evaluationLimit` respectés ; le reliquat est traité aux cycles
   suivants ; les articles de plus de 72 h ne consomment pas la limite.
8. A (20 min) et B (60 min) sur une même source : récupérée au plus toutes les
   20 min, jamais plus souvent que `pollMinutes` ; B n'intègre qu'à ses cycles.
9. Pause : aucun cycle ; commandes manuelles en 409 ; reprise sans perte.
10. Double « Collecter maintenant » : un job par source au plus, 409 au second.
11. Intervalle stocké sous le plancher : borné, signalé ; l'UI ne le propose pas.
12. L'UI n'emploie plus « Mode autonome » pour `autoPublish`.

## Stratégie de tests

- Horloge injectée et SQLite `:memory:`, `AccountStore` factice, comme
  `tests/xiagents-orchestrator.test.ts`.
- Unitaires : résolution `autonomy` (natifs, origines, bornage, filet de
  migration), calcul de l'intervalle réel (cadence 60 et 600, slack).
- `planDrafting` par niveau ; matrice `level × majorEvents` sur `tick`.
- Cycles : compare-and-set avec deux connexions sur un même fichier (modèle
  `tests/watch.test.ts:176`) ; état `fetching` puis intégration ; délai de 30 min.
- Collecte mutualisée : deux agents, intervalles différents, une source ;
  vérification des récupérations et des repères (`tests/watch-collect.test.ts`).
- Limites et reliquat (`tests/watch-evaluate.test.ts`).
- `control` : `collect`, `evaluate`, alias `watch`, déduplication, refus en pause.
- YAML aller-retour (`tests/xiagents-yaml.test.ts`) ; route avec 404 inter-comptes.

## Découpage en PR

| PR | Contenu | Fichiers clés | Dépend de | Migration | Tests |
|---|---|---|---|---|---|
| D-auto1 | Renommage « Mode/Publication autonome » → « Publication automatique » (UI, messages, journaux, texte Konstruktor) | `watch-panel.tsx`, `publications-settings.tsx`, `create/review.tsx`, `konstruktor-panel.tsx`, `agent-overview.tsx:58`, `dashboard/xiagents/[id]/page.tsx:87`, `publisher.ts:104`, `diagnostics.ts:99`, `deployments.ts`, `converse.ts` | — (vague 1 possible) | non | libellés, tests de diagnostics |
| D-auto2 | Domaine `autonomy` : schéma, natifs, garde-fous et cadence (env), résolution via 001, `WatchAgent.autonomy`, filet de migration, migration de vault `level: autonomous` ; sans effet sur la planification | nouveau `src/lib/xiagents/autonomy.ts`, `accounts/types.ts`, `accounts/store.ts`, `scripts/watch-dev.ts` | 001 (résolveur, stockage, mécanisme de compatibilité) | vault oui ; SQLite non | résolution, bornage, filet, idempotence de la migration |
| D-auto3 | `level` filtre la rédaction, `lightly` et le bilan hebdomadaire | `watch/drafting.ts`, `watch/worker.ts`, `watch/publisher.ts` | D-auto2, migration exécutée ou filet actif | non | matrice niveau × `majorEvents` |
| D-auto4 | Table `xiagent_cycle`, cycle d'évaluation (intervalle, stratégie, budget, reliquat) | nouveau `watch/cycles.ts`, `watch/evaluate.ts`, `watch/worker.ts`, `migration-check.ts` (agent principal) | D-auto2, C1 | SQLite oui | compare-and-set, limites, redémarrage |
| D-auto5 | Cycle de collecte : demande mutualisée, intégration par repère, éligibilité des histoires | `watch/collect.ts`, `watch/cycles.ts`, `watch/evaluate.ts`, `watch/worker.ts` | D-auto4 ; avant D-fair4 | non (table de D-auto4) | deux agents / une source, repère, 72 h |
| D-auto6 | Commandes `collect` / `evaluate`, alias `watch` dédupliqué | `xiagents/control.ts`, `watch/cycles.ts` | D-auto5 | non | déduplication, pause, 409 |
| D-auto7 | API `autonomy`, bloc UI, création, garde-fous en lecture seule | `src/app/api/xiagents/[id]/autonomy/route.ts`, `watch-panel.tsx` (ou nouveau composant), `create/review.tsx` | D-auto6, route compte de 001 | non | route (révision, 404), rendu |
| D-auto8 | YAML `autonomy:` et documentation (`watch.md`, `operations.md` dont `XI_WORKER_CADENCE_SECONDS`, `xiagent-yaml.md`, `xiagents.md`) | `xiagents/yaml.ts`, `docs/*.md` | D-auto2 (YAML), D-auto7 (doc finale) | non | aller-retour YAML |

## Décisions techniques prises

Elles ne figurent pas dans les arbitrages ; elles sont prises ici et peuvent être
révisées sans arbitrage fonctionnel.

1. Natifs des limites : `collectLimit` 200 articles, `evaluationLimit` 30
   évaluations par cycle ; natifs des intervalles égaux aux planchers.
2. `collectLimit` compte des **articles intégrés** ; `evaluationLimit` des **jobs
   `evaluate-story` créés**, déduction faite de ceux déjà en attente.
3. Cadence connue par `XI_WORKER_CADENCE_SECONDS` (600, dev 60), plancher de fait
   des intervalles ; intervalle réel = multiple de la cadence, tolérance
   `min(60 s, cadence / 10)` ; avertissement si la dernière passe date de plus de
   deux cadences.
4. Mutualisation V1 = par fiche source (donc par propriétaire) : la source est
   demandée au démarrage du cycle de chaque agent intéressé et récupérée si
   `next_fetch_at` est échu ; `pollMinutes` devient la politesse minimale de la
   source. Pas de mutualisation entre comptes (hors politesse d'hôte existante).
5. Traitement individuel par repère d'intégration (`watermark`, rowid de
   `watch_item`) ; intégration après la fin des récupérations demandées ou 30 min.
6. Actualité majeure pour `proactive` : voie `immediate` ou importance ≥
   `alertThreshold`.
7. `level: manual` et `evaluationStrategy: manual` désactivent la détection
   légère ; la détection légère ignore le repère et garde `MAJOR_SIGNAL`.
8. Bilan hebdomadaire réservé à `autonomous`.
9. La planification reste au worker ; une commande manuelle pose une demande dans
   `xiagent_cycle`, exécutée à la passe suivante ; doublon → 409.
10. Migration de vault limitée à `level: autonomous`, avec filet de sécurité tant
    qu'elle n'est pas journalisée.
11. `collect-source` sans `agentId` dans le payload (`fair_key` propriétaire).
