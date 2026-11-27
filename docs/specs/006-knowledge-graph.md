# 006 — Graphe de connaissances et conservation des preuves

Préfixe PR : `E0`, `E1`. Contrats communs : [README §4.3](README.md#43-références-de-connaissances-propriétaire--006)
(propriétaire), [§4.5](README.md#45-durabilité-propriétaires--006-pour-la-règle-chaque-spec-pour-ses-données)
(propriétaire de la règle), §4.2 et §4.7 (consommateur). Les références `fichier:ligne` sont
relevées sur `main` au commit `6c6aca5`.

Légende : **[P]** décision validée par le propriétaire ; **[T]** décision technique prise dans
cette spec (justifiée en fin de document).

## 1. Objectif

1. **Conserver** dans le vault tout ce qu'une publication utilise (affirmations, preuves,
   sources, provenance) avant que les données techniques d'origine ne soient purgées.
2. **Adresser** chaque connaissance par une référence unique et durable (`KnowledgeRef`),
   construite sur les identifiants existants.
3. **Naviguer** dans les deux sens entre publications, messages, affirmations, preuves, sources,
   URL, topics et contributions (007), avec un contrôle `canRead` à chaque saut.

## 2. Périmètre et exclusions

Dans le périmètre :

- E0 : recopie de l'identifiant stable et des preuves des affirmations utilisées dans le
  frontmatter des brouillons de veille et dans les notes `_sources` ;
- le module client-safe `src/lib/knowledge/types.ts` (`KnowledgeRef`, `ContributorRef`,
  `SourceNature`, `Provenance`, `DurableClaim`, `DurableEvidence`) ;
- un index SQLite dérivé du vault (sources, affirmations, preuves) et son inverse (URL → publications) ;
- le service et la route de provenance, et un panneau en lecture seule.

Exclus :

- l'écriture de contributions et le registre des relations (007) ;
- l'enrichissement des sources lui-même (003), dont seul le contrat de provenance durable est fixé ici ;
- toute réécriture rétroactive des publications existantes (**[T]** §17.4) ;
- une vue canevas dédiée à la provenance (le mode existant de `/dashboard/graph` n'est pas modifié en V1) ;
- la suppression d'un ΞAgent, qui n'existe pas aujourd'hui (§3) et n'est pas ajoutée.

## 3. État actuel du code

| Sujet | Fait observé |
|---|---|
| Nœuds du graphe | `g:<uuid>`, `g:unassigned`, `p:<uuid>`, `m:<pub>/<n>` (`src/lib/graph/types.ts:22-31`). Le `n` d'un message n'est jamais réutilisé (`types.ts:17`). |
| Relations | Sémantiques entre messages seulement, `SEMANTIC_TYPES` (`types.ts:7`), validées par schéma zod à la lecture (`graph/format.ts:52`) ; colonne `graph_relation.type` sans `CHECK` (`graph/index-db.ts:24-38`). Structurelles dérivées (`types.ts:10`). |
| Affirmations | `watch_claim(id, agent_id, story_id, position, text, kind, attribution, status, reason, evidence, independent_count)` (`src/lib/watch/evaluate.ts:70-83`). `id` = `randomUUID()` **régénéré à chaque évaluation** : les lignes sont supprimées puis réinsérées (`evaluate.ts:305`, `:570-572`). Preuve : `{itemId, label, publisher, quote, lineage, official, trust, url}` (`evaluate.ts:128`). |
| Purges | `watch_claim` et `watch_candidate` à 30 jours après la dernière mise à jour (`evaluate.ts:391-396`) ; `watch_item` à 30 jours (`stories.ts:212-217`) ; appelées par le worker (`watch/worker.ts:279-281`). |
| Ce que garde la publication | Bloc frontmatter `watch` : `story`, `story_version`, `model`, `llm_instance`, `prompt_version`, scores, et `claims: [{text, kind, status, attribution}]` **sans id ni preuve** (`src/lib/watch/drafting.ts:276-282`). Le schéma accepte tout objet (`publications/store.ts:517`). |
| Lien preuve → source | `drafting.ts:243-262` : chaque citation d'une affirmation utilisée donne une note source par article (`order`), dont les « Faits utilisés » sont les citations exactes. La correspondance citation ↔ note est calculée puis perdue. |
| Notes sources | `serializeSource` : `type, url, title, publisher, published_at?, accessed_at` + sections « Faits utilisés » et « Réserves » (`publications/markdown.ts:146-153`). `parseSource` lit la clé `claims` **comme des faits** (`markdown.ts:177`) : une clé de ce nom ne peut pas porter des identifiants. |
| Index | Tables dérivées et version `INDEX_SCHEMA_VERSION = "8"` (`publications/index-db.ts:10-29`) ; aucun index inverse source/URL → publications. |
| Corrections | Une analyse publiée est immuable ; correction datée par nouvelle publication avec `previous_version` (`publications/store.ts:683`, `:754`). |
| Lecture | `canRead` : auteur humain, propriétaire d'un ΞAgent (`managedAgents`), sinon publié et public ou followers ; corbeille exclue (`publications/permissions.ts:13-18`). |
| Suppression d'un ΞAgent | **Aucune** : pas de route `DELETE` sous `src/app/api/xiagents/`, pas de fonction de suppression dans `src/lib/accounts/store.ts`. Seul cas réel : retrait manuel de `generators/<handle>/` dans le vault. |
| Effet d'un générateur disparu | `readGenerators` ne le liste plus (`publications/social.ts:20-45`) ; `managedAgents` l'exclut (`store.ts:903`) ; ses brouillons et publications privées deviennent illisibles par tous (`permissions.ts:16`) ; ses publications publiques restent lisibles et passent sous `g:unassigned` (`graph/types.ts:48`) ; le dossier `posts/_generators/<uuid>/` n'est jamais supprimé (`store.ts:114`, `:438-470`). L'identité lisible de l'agent (nom, handle, propriétaire) n'est écrite que dans le fichier du générateur. |
| Provenance existante | Mode « Connaissances » de Konstruktor : `conceptProvenance` (`src/lib/konstruktor/knowledge-graph-data.ts:152`), index privé `xi_agent_knowledge` (`konstruktor/knowledge.ts:15-18`), réservé au propriétaire. |
| Preuves de relations de topics | `evidenceSchema` avec `kind: publication|source|claim` (`src/lib/topics/relations.ts:27-29`, `:52-69`) ; masquage des preuves illisibles par `topic_relation_basis`. |

## 4. Décisions fonctionnelles validées [P]

- Les données techniques sont temporaires, les connaissances sont durables.
- Survivent aux purges : affirmations utilisées dans une publication, leurs identifiants
  stables, preuves, sources, provenance, contributions, corrections, relations.
- Une publication reste traçable après suppression de l'agent qui l'a rédigée ou disparition de
  la source originale. Les preuves vivent aussi longtemps que la connaissance, sauf suppression
  explicite de l'utilisateur.
- Une petite PR transversale de conservation des preuves précède la navigation de provenance.
- Réutiliser les entités existantes ; références unifiées si nécessaire ; pas de duplication.
- Navigation bidirectionnelle : publication → preuves et sources ; source → affirmations et
  publications ; contribution → connaissances ; connaissance → contributions. Permissions et
  visibilité respectées à chaque étape.

## 5. Règle de durabilité (README §4.5, détail)

**Règle** : au moment où une connaissance est écrite dans le vault, elle reçoit **une copie** de
tout ce qu'elle référence parmi les données techniques. Une référence vers une donnée technique
n'est conservée qu'à titre d'indice opaque (`origin`), jamais comme lien nécessaire.

| Donnée | Classe | Où elle survit |
|---|---|---|
| Affirmation utilisée par une publication | Connaissance | `watch.claims[]` de `index.md` (E0) |
| Preuve (citation exacte, éditeur, URL, voix, caractère officiel, confiance au moment de la rédaction) | Connaissance | `watch.claims[].evidence[]` (E0) |
| Article collecté (`watch_item`) | Technique | Résumé dans la note `_sources/<n>_…` (existant) |
| Affirmation non utilisée, candidat, `watch_claim.id` | Technique | Purgés ; `origin.claim` garde l'ancien id à titre d'indice |
| Enrichissement devenu preuve (003) | Connaissance | `provenance` de la preuve et de la note source (§6.4) |
| Identité de l'agent auteur | Connaissance | `watch.author` de `index.md` (E0) |
| Contribution, historique, relation | Connaissance | Fichiers de 007 et `relations/` (existant) |

Une purge technique ne lit ni n'écrit jamais le vault. Une suppression explicite (corbeille puis
suppression définitive d'une publication) emporte ses affirmations et preuves, puisqu'elles sont
dans son dossier ; les références qui pointaient vers elles se résolvent en `missing`.

## 6. Contrats techniques

### 6.1 `KnowledgeRef`

```ts
// src/lib/knowledge/types.ts — client-safe, aucune dépendance (ni zod, ni node)
export type KnowledgeKind =
  | "generator" | "publication" | "message" | "source" | "url"
  | "topic" | "claim" | "contribution" | "relation" | "comment";

export type KnowledgeRef =
  | `g:${string}`               // générateur (existant), g:unassigned compris
  | `p:${string}`               // publication (existant)
  | `m:${string}/${number}`     // message (existant)
  | `s:${string}/${number}`     // note _sources/<n>_… de la publication
  | `u:${string}`               // URL externe : 32 premiers hex de sha256(canonicalUrl)
  | `t:${string}`               // topic (commun ou personnel)
  | `a:${string}/${number}`     // affirmation publiée : <publicationUuid>/<k>
  | `x:${string}`               // contribution (007)
  | `r:${string}`               // relation de graphe (fichier relations/<uuid>.md)
  | `c:${string}`;              // commentaire (SQLite, non durable : lecture seule)

export const KNOWLEDGE_PREFIXES: Record<string, KnowledgeKind>;
export function parseKnowledgeRef(value: string): { kind: KnowledgeKind; id: string; n?: number } | null;
export function formatKnowledgeRef(kind: KnowledgeKind, id: string, n?: number): KnowledgeRef;
```

- `g:`, `p:`, `m:` sont identiques aux `NodeId` actuels : un `NodeId` est un `KnowledgeRef`.
  `graph/types.ts` n'est pas modifié ; la compatibilité est vérifiée par un test de types.
- **Affirmation durable `a:<pub>/<k>`** : `k` est la position 1-based de l'affirmation dans
  `watch.claims[]` de la publication. Le tableau est écrit une seule fois à la création du
  brouillon (`saveWatchDraft` est idempotent par id et ne réécrit pas, `store.ts:525-540`) ; la
  position est donc stable. E0 écrit aussi `n: k` explicitement ; pour une publication antérieure
  à E0, `k` est la position dans le tableau existant (même résultat, sans réécriture).
- `u:` est un condensat, jamais l'URL en clair dans une adresse de route : l'URL n'est révélée
  que par une note source lisible.
- `c:` ne désigne rien de durable (commentaires en SQLite seulement, `comments/server.ts:19`) ;
  il est accepté comme cible de lecture mais n'est pas suivi par la navigation V1.
- Pas de préfixe pour `watch_claim` (**[T]** §17.2) : il change d'id à chaque réévaluation.

### 6.2 Résolution

```ts
export type Resolved =
  | { state: "present"; ref: KnowledgeRef; kind: KnowledgeKind; label: string }
  | { state: "missing"; ref: KnowledgeRef }       // n'existe plus (supprimé, corbeille, fichier retiré)
  | { state: "withheld" };                          // existe peut-être, illisible : ni ref ni label
```

Côté serveur, un résolveur par préfixe (`src/lib/knowledge/resolve.ts`, E1-3) lit l'index
réconcilié puis le fichier. Une ressource illisible et une ressource inexistante sont
indiscernables pour un tiers : `withheld` n'est rendu que dans un **compteur** agrégé ; la route
publique rend 404 pour la racine illisible.

### 6.3 Affirmation et preuve durables

```ts
export type DurableEvidence = {
  source: number;            // n de la note _sources/<n>_… de la même publication
  quote: string;             // citation exacte (identique à un « Fait utilisé » de la note)
  publisher: string;
  url: string;
  lineage?: number;          // voix indépendante (docs/watch.md)
  official?: boolean;
  trust?: string;            // confiance de la source pour l'agent au moment de la rédaction
  provenance?: Provenance;   // présent si la preuve vient d'un enrichissement (003)
};
export type DurableClaim = {
  n: number;                 // k de a:<pub>/<k>
  text: string; kind: string; status: string; attribution: string | null;
  messages: number[];        // n des messages qui citent l'affirmation
  independent?: number;      // nombre de voix indépendantes
  evidence: DurableEvidence[];
  origin?: { claim: string; story: string; story_version: number }; // indice technique, peut ne plus exister
};
```

Une affirmation sans `evidence` (publication antérieure à E0) reste valide : la navigation affiche
« preuves non conservées pour cette publication » et rabat sur les notes sources des messages qui
la citent quand `messages` est connu, sinon sur toutes les notes de la publication.

### 6.4 Contrat pour 003 (enrichissement devenu preuve)

- 003 peut ajouter, dans chaque élément de `watch_claim.evidence.quotes[]`, un champ optionnel
  `provenance: Provenance` (README §4.2 : `nature`, `contributor`, `provider`, `url`,
  `retrievedAt`, `contentKind`). Une citation tirée d'un résumé Crossref porte par exemple
  `{ nature: "registry", contributor: { type: "system", component: "enrichment:crossref" },
  provider: "crossref", url, retrievedAt, contentKind: "abstract" }`.
- E0 recopie ce champ **tel quel** dans `DurableEvidence.provenance`, et ajoute à la note source
  concernée une liste `provenance:` dédoublonnée (même forme). Sans champ, la preuve est réputée
  `nature: "primary"` (texte de l'article collecté), sans l'écrire.
- Le contenu original n'est jamais remplacé : la note source garde son URL d'origine ; l'URL du
  registre est dans `provenance.url`.
- L'identifiant du cache d'enrichissement n'est jamais une référence durable.

### 6.5 Provenance (navigation)

```ts
export type ProvenanceEdge = {
  from: KnowledgeRef; to: KnowledgeRef;
  type: "has_message" | "cites_source" | "asserts" | "used_in" | "evidenced_by"
      | "points_to" | "about_topic" | "corrects" | "semantic" | "contributes";
  relation?: string;          // type sémantique (graphe, 007)
  quote?: string;             // pour evidenced_by
};
export type ProvenanceRequest = { ref: KnowledgeRef; direction: "down" | "up"; depth?: number; cursor?: string };
export type ProvenanceResponse = {
  root: Resolved;
  nodes: Extract<Resolved, { state: "present" | "missing" }>[];
  edges: ProvenanceEdge[];
  withheld: number;           // nœuds illisibles rencontrés, plafonné à "10+"
  truncated: boolean; nextCursor: string | null;
};
export const PROVENANCE_LIMITS = { maxDepth: 4, maxNodes: 200, maxFanout: 30 } as const;
```

Arêtes, toutes dérivées (aucune n'est stockée comme fichier par 006) :

| Arête | De → vers | Origine |
|---|---|---|
| `has_message` | `p` → `m` | ordre de `index.md` (existant) |
| `cites_source` | `m` → `s` | liens `## Sources` du message |
| `asserts` | `p` → `a` | `watch.claims[]` |
| `used_in` | `a` → `m` | `watch.claims[].messages` (E0) |
| `evidenced_by` | `a` → `s` | `watch.claims[].evidence[].source` (E0) |
| `points_to` | `s` → `u` | `url` de la note source |
| `about_topic` | `p` → `t` | `publication_topic` (existant) |
| `corrects` | `p` → `p` | `previous_version` (existant) |
| `semantic` | `m` ↔ `m` | `graph_relation` validées (existant) |
| `contributes` | `x` → cible | 007 (E2) |

`down` part d'une connaissance vers ce qui la fonde ; `up` vers ce qui l'utilise (URL → notes
sources → affirmations et publications ; connaissance → contributions). Un nœud illisible coupe
sa branche, incrémente `withheld` et n'apparaît jamais.

## 7. Modèle de données

### 7.1 Vault (E0, nouveaux brouillons seulement)

`index.md` d'un brouillon de veille, bloc `watch` existant complété :

```yaml
watch:
  story: …                       # existant
  model: qwen3:14b               # existant
  author:                        # nouveau : instantané de l'auteur
    agent_id: 4b0e…
    owner_id: u_…
    handle: veille-sante
    name: Veille santé
  claims:
    - n: 1                       # nouveau
      text: "…"                  # existant
      kind: fact                 # existant
      status: corroborated       # existant
      attribution: null          # existant
      messages: [1, 2]           # nouveau
      independent: 2             # nouveau
      evidence:                  # nouveau
        - { source: 1, quote: "…", publisher: Le Monde, url: "https://…", lineage: 1, official: false, trust: approved }
      origin: { claim: 9c1e…, story: …, story_version: 3 }   # nouveau, indice technique
```

Note source : frontmatter complété de `xi_claims: [1, 3]` (numéros `k` des affirmations qu'elle
prouve ; nom distinct de `claims`, lu comme des faits par `parseSource`, `markdown.ts:177`) et, si
003 l'a fourni, `provenance: [...]`. Les sections Markdown sont inchangées ; Obsidian affiche ces
propriétés telles quelles.

### 7.2 Index SQLite (E1-2, dérivé, reconstructible)

```sql
CREATE TABLE knowledge_source (publication_id TEXT NOT NULL, n INTEGER NOT NULL, file TEXT NOT NULL,
  url TEXT, url_hash TEXT, title TEXT NOT NULL, publisher TEXT, accessed_at TEXT,
  PRIMARY KEY (publication_id, n));
CREATE INDEX knowledge_source_url ON knowledge_source (url_hash);
CREATE TABLE knowledge_message_source (publication_id TEXT NOT NULL, message_n INTEGER NOT NULL,
  source_n INTEGER NOT NULL, PRIMARY KEY (publication_id, message_n, source_n));
CREATE TABLE knowledge_claim (publication_id TEXT NOT NULL, n INTEGER NOT NULL, text TEXT NOT NULL,
  kind TEXT NOT NULL, status TEXT NOT NULL, has_evidence INTEGER NOT NULL,
  PRIMARY KEY (publication_id, n));
CREATE TABLE knowledge_claim_link (publication_id TEXT NOT NULL, claim_n INTEGER NOT NULL,
  role TEXT NOT NULL, target_n INTEGER NOT NULL);    -- role : 'message' | 'source'
CREATE INDEX knowledge_claim_link_target ON knowledge_claim_link (publication_id, role, target_n);
```

Alimentées par la réconciliation de publication existante (même passage que
`publication_message`), ajoutées à `INDEX_TABLES` ; `INDEX_SCHEMA_VERSION` passe de `8` à `9`. Le
filtrage par lecteur réutilise `readablePublicationSql` (`graph/index-db.ts:2`). `url_hash` est
calculé avec `canonicalUrl` (`watch/stories.ts:63`) puis `sha256`.

## 8. API

Conventions des routes graphe (`graph/types.ts:103-109`) : 401 sans session, 400 entrée invalide,
404 racine illisible ou inexistante, `Cache-Control: private, no-store`.

| Route | Entrée | Sortie |
|---|---|---|
| `GET /api/knowledge/provenance` | `?ref=&direction=down|up&depth=&cursor=` | `ProvenanceResponse` |
| `GET /api/knowledge/resolve` | `?refs=` (≤ 50) | `Resolved[]` (les illisibles en `withheld`, sans ref) |

Aucune route d'écriture dans 006. Les URL ne transitent qu'en condensat `u:`.

## 9. Implications UI

- Page de publication : panneau repliable « D'où vient ceci ? » — par message, ses affirmations
  (texte, statut, voix), chaque preuve (citation, éditeur, lien vers la note source, badge de
  nature `primaire`, `registre`, `complémentaire`), puis l'URL. Liste arborescente accessible
  (rôles `tree`/`treeitem`), pas de canevas.
- Note source : « Citée aussi par… » (sens `up`) listant les publications lisibles, plus
  « N autres non visibles » si `withheld > 0`.
- Publication antérieure à E0 : mention « Preuves détaillées non conservées : seules les notes
  sources sont disponibles ».
- Publication d'un agent disparu : l'auteur est rendu depuis `watch.author` avec la mention
  « ΞAgent supprimé » ; nœud `missing` affiché grisé, jamais une erreur.
- Panneau de contributions : fourni par 007 sur le même emplacement.

## 10. Sécurité et permissions

- `canRead` est appelé **à chaque saut** sur la publication porteuse du nœud (`m`, `s`, `a` →
  leur publication ; `u` → au moins une note source lisible ; `t` → règles des topics ; `x` → 007).
- Une URL `u:` n'est résolue que si le lecteur lit au moins une note source qui la cite ; sinon 404.
- `withheld` est plafonné (`10+`) et jamais ventilé par type ou auteur : pas d'inférence sur des
  contenus privés.
- `origin.claim` et `watch.author.owner_id` ne sont rendus qu'au propriétaire de l'agent ; pour un
  autre lecteur, l'API ne renvoie que `handle` et `name`.
- Les citations exposées sont celles déjà présentes dans les notes sources lisibles : la
  navigation n'expose aucun contenu nouveau.
- Aucun contenu d'article collecté (`watch_item`) n'est lu par la navigation.

## 11. Compatibilité et migrations

- **Vault** : E0 ne touche que les brouillons créés après son déploiement. Aucune réécriture
  rétroactive : les publications existantes gardent `claims: [{text, kind, status, attribution}]`
  et restent valides. `contentRevision` des publications existantes est inchangée.
- **Ancien binaire** : ignore les clés nouvelles de `watch` (objet libre, `store.ts:517`) et
  `xi_claims`/`provenance` des notes sources (`parseSource` ne lit que ses clés).
- **SQLite** : montée de version d'index (8 → 9), reconstruction automatique, aucune donnée
  irremplaçable. À sérialiser avec toute autre montée (007 E2-2) par l'agent principal.
- **Retour arrière** : un binaire antérieur à E1-2 reconstruit l'index en version 8 et ignore
  les tables `knowledge_*` restantes (drop au prochain changement de version).
- Aucune migration `migrateX` : `migration-check.ts` n'est pas modifié par 006.

## 12. Dépendances

| Avec | Nature |
|---|---|
| 003 (C) | Consomme §6.4 pour la provenance d'un enrichissement devenu preuve. E0 ne dépend pas de 003 : sans champ `provenance`, rien n'est écrit. À séquencer si une PR C modifie aussi `drafting.ts` ou `serializeSource`. |
| 007 (E2) | Importe `KnowledgeRef`, `ContributorRef`, `Provenance` (E1-1) ; ajoute les arêtes `contributes` au service (E1-3). |
| 002 (B) | Aucune obligation ; `model`/`llm_instance` du bloc `watch` sont affichés tels quels. |
| 001 (A) | Aucune : `PROVENANCE_LIMITS` sont des constantes (**[T]** §17.7). |
| 004, 005, 008 | Aucune. |

## 13. Risques

| Risque | Atténuation |
|---|---|
| URL citée par des centaines de publications | `maxFanout`, pagination par curseur, test de performance. |
| Fuite par compteur `withheld` | Plafond `10+`, aucune ventilation. |
| Taille du frontmatter (12 affirmations × 6 preuves) | Citations déjà bornées à 600 caractères (`evaluate.ts:108`) ; au plus quelques dizaines de Ko, du même ordre que les notes sources. |
| Désaccord entre `facts` de la note et `evidence.quote` | Les deux viennent du même calcul (`drafting.ts:258`) ; test d'égalité. |
| Modification manuelle d'un `n` dans Obsidian | Une référence `a:` vers une position absente se résout en `missing`, jamais en erreur. |
| Brouillon relu et modifié par le propriétaire | `reviewWatchDraft` ne change que la prose (`store.ts:559-566`) ; `claims` reste l'état de la rédaction, ce que dit l'interface. |
| Générateur retiré à la main | Instantané `watch.author` ; voir §17.5 pour la lisibilité des publications privées. |

## 14. Critères d'acceptation

1. Un brouillon de veille créé après E0 contient, pour chaque affirmation utilisée, `n`,
   `messages`, `evidence[]` dont chaque `quote` figure dans les « Faits utilisés » de la note
   `source` indiquée, et `watch.author`.
2. Après `purgeCandidates` et `purgeItems` simulés à +31 jours, la provenance d'une telle
   publication est complète (p → m → a → s → u) et identique avant et après `graph:reindex`.
3. Une publication antérieure à E0 se navigue sans erreur, avec la mention de preuves non conservées.
4. Sens `up` depuis une URL : seules les publications lisibles sont listées ; les autres sont
   comptées dans `withheld`, jamais nommées.
5. Une publication privée d'un autre compte ne fuit ni par id, ni par titre, ni par URL (404).
6. Générateur retiré du vault : ses publications publiques restent navigables, l'auteur s'affiche
   depuis `watch.author`, aucune erreur.
7. Plafonds respectés et `truncated` signalé ; profondeur 2 (publication → source → URL) toujours servie.
8. Une preuve portant `provenance` (003) est recopiée telle quelle ; la note source garde son URL d'origine.
9. `pnpm test:graph`, `pnpm test:publications`, `pnpm test:watch` passent.

## 15. Stratégie de tests

- `tests/graph-knowledge-refs.test.ts` (E1-1) : `parseKnowledgeRef`/`formatKnowledgeRef`
  aller-retour, refus des formes invalides, compatibilité `NodeId` ; lancé par le glob existant
  `test:graph` (`package.json:21`), sans modifier `package.json`.
- `tests/watch-draft.test.ts` (E0, existant, étendu) : forme du bloc `claims`, égalité citation ↔
  fait, `xi_claims`, recopie de `provenance`, absence de `provenance` sans 003.
- `tests/graph-knowledge-index.test.ts` (E1-2) : vault temporaire avec une publication E0 et une
  publication antérieure, reindex, montée de version, `url_hash`.
- `tests/graph-provenance.test.ts` (E1-3) : deux sens, purge simulée, générateur retiré, `missing`.
- `tests/graph-provenance-security.test.ts` (E1-3) : matrice privé / followers / public /
  brouillon / corbeille, calquée sur `graph-security.test.ts`.
- Extension de `tests/graph-perf.test.ts` : URL citée 1 000 fois.
- Non-régression : `publication-sources.test.ts`, `graph-*`, `test:watch`.

## 16. Découpage en PR

| PR | Contenu | Fichiers touchés | Dépend de | Migration | Tests |
|---|---|---|---|---|---|
| **E1-1** | Types purs : `KnowledgeKind`, `KnowledgeRef`, `parse/formatKnowledgeRef`, `Resolved`, `DurableClaim`, `DurableEvidence`, `ProvenanceEdge/Request/Response`, `PROVENANCE_LIMITS` ; et README §4.2 : `ModelRef`, `ContributorRef`, `SourceNature`, `Provenance`. Aucun branchement. | `src/lib/knowledge/types.ts` (nouveau), `tests/graph-knowledge-refs.test.ts` | — | Non | `test:graph` |
| **E0** | Conservation des preuves : `drafting.ts` écrit `n`, `messages`, `independent`, `evidence[]`, `origin`, `watch.author` ; `serializeSource` accepte `xi_claims` et `provenance` optionnels. Le select de `drafting.ts:180` lit aussi `id` et `independent_count`. | `src/lib/watch/drafting.ts`, `src/lib/publications/markdown.ts`, `src/lib/publications/store.ts` (type `SourceInput` relayé par `draftSchema`, `:510-518`), `tests/watch-draft.test.ts`, `docs/watch.md`, `docs/publications.md` | E1-1 | Non (aucune réécriture) | `test:watch`, `test:publications` |
| **E1-2** | Index dérivé `knowledge_*`, alimenté par la réconciliation ; version 8 → 9 ; lecture des publications antérieures. | `src/lib/publications/index-db.ts`, `src/lib/knowledge/index-db.ts` (nouveau), `tests/graph-knowledge-index.test.ts`, `docs/graph.md` | E0 | Montée de version d'index (reconstruction) | `test:graph`, `test:publications` |
| **E1-3** | Résolveur par préfixe et service `provenance()` filtré par `canRead` à chaque saut, `withheld`, plafonds, curseur. | `src/lib/knowledge/resolve.ts`, `src/lib/knowledge/provenance.ts` (nouveaux), `tests/graph-provenance*.test.ts`, `tests/graph-perf.test.ts` | E1-2 | Non | `test:graph` |
| **E1-4** | Routes `GET /api/knowledge/provenance` et `/resolve`. | `src/app/api/knowledge/provenance/route.ts`, `src/app/api/knowledge/resolve/route.ts` | E1-3 | Non | test HTTP dans `graph-provenance-security.test.ts` |
| **E1-5** | Panneau « D'où vient ceci ? » et « Citée aussi par… ». | `src/components/knowledge/provenance-panel.tsx` (nouveau), page de détail de publication, vue de note source | E1-4 | Non | test composant + parcours e2e existant étendu |

**Indépendance de E1-1 dans la vague 1** : E1-1 crée un seul fichier source neuf
(`src/lib/knowledge/types.ts`) et un test neuf, n'importe rien (pas même zod), ne lit ni base ni
fichier. Il **ne modifie pas `graph/types.ts`** : la compatibilité avec `NodeId` est un
sous-typage vérifié par le test. Il ne touche ni `src/lib/config/` (A1), ni `src/lib/llm/` (B1),
ni `watch/evaluate.ts` (C1), ni `watch/jobs.ts` (D-fair1), ni `package.json` (le test entre dans le
glob `tests/graph-*.test.ts`), ni `migration-check.ts`. Aucun conflit possible avec la vague 1.

E0 n'est pas en vague 1 : il importe les types d'E1-1. Il touche `watch/drafting.ts` (aucune PR de
vague 1 ne le modifie ; C1 est dans `evaluate.ts`) et `publications/markdown.ts`.

## 17. Décisions techniques prises [T]

1. **Préfixes à une lettre** (`s:`, `u:`, `t:`, `a:`, `x:`, `r:`, `c:`) dans le prolongement des
   `NodeId` : un `NodeId` est un `KnowledgeRef` sans adaptation ; `graph/types.ts` intact.
2. **Identifiant d'affirmation scopé à la publication** (`a:<pub>/<k>`), et non `watch_claim.id` :
   ce dernier change à chaque réévaluation (`evaluate.ts:570-572`) et disparaît à 30 jours. Même
   principe que `m:<pub>/<n>`. L'ancien id n'est gardé que comme indice `origin.claim`.
3. **Preuves dans le frontmatter de `index.md`**, pas dans des notes séparées : un seul écrivain
   (`saveWatchDraft`), écriture atomique avec le dossier, lisible dans Obsidian ; les notes
   sources ne reçoivent qu'un renvoi (`xi_claims`) et la provenance.
4. **Pas de réécriture rétroactive** : les preuves des publications existantes ne sont plus
   récupérables de façon fiable (claims purgés ou réévalués) ; une réécriture changerait
   `contentRevision` et invaliderait les analyses de Konstruktor. Dégradation gracieuse à la place.
5. **Suppression d'agent** : aucune n'existe ; E0 enregistre l'instantané `watch.author` pour que
   l'auteur reste identifiable. Les publications **publiques** d'un générateur retiré restent
   traçables. Les **privées** restent illisibles, comme aujourd'hui (échec sûr) ; toute future
   fonction de suppression d'agent devra archiver le générateur (fichier conservé, marqué) plutôt
   que retirer son fichier, pour garder `managedAgents`. Elle fera l'objet de sa propre spec.
6. **Condensat `u:` = 32 hex de sha256(`canonicalUrl`)** : réutilise la normalisation de la veille,
   n'expose pas l'URL dans les adresses ni les journaux.
7. **Limites en constantes**, pas en domaine de configuration : rien ne justifie un réglage par
   compte ; évite une dépendance à 001.
8. **Pas de nœud `w:` pour `watch_claim`** (contrairement à l'analyse préparatoire) : une
   donnée technique ne doit pas devenir un nœud de connaissance.
9. **Arêtes toutes dérivées** : 006 n'écrit aucune relation ; les arêtes de provenance sont des
   lectures de l'index, reconstructibles.
10. **Index séparé `knowledge_*`** plutôt qu'une extension de `publication_message` : n'altère pas
    les requêtes existantes du graphe et du fil.
11. **`ModelRef` défini dans `knowledge/types.ts`** (`{ model; instance?; promptVersion? }`) :
    nécessaire à `ContributorRef` ; 002 peut l'importer. À signaler à l'agent principal.
12. **Konstruktor non dupliqué** : `conceptProvenance` reste la vue propriétaire des concepts ;
    la provenance générale s'arrête à `about_topic` et ne lit pas `xi_agent_knowledge`.
