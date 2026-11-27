# 003 — Enrichissement des sources

Préfixe PR : `C`. Contrats communs : [README](README.md) §4 (configuration,
provenance, durabilité, tâches, permissions, migrations), non redéfinis ici.

## Objectif

1. **Ne plus gaspiller d'inférence** : une actualité dont aucun article n'a de
   contenu exploitable n'est jamais envoyée au modèle, que l'enrichissement soit
   actif ou non.
2. **Compléter les articles pauvres** (résumé vide, chapô tronqué, titre seul)
   avant l'évaluation, par extraction **déterministe, sans LLM**, depuis la page
   d'origine et des registres scientifiques. Le contenu du flux n'est jamais
   modifié ; chaque information garde sa provenance.

## Périmètre et exclusions

Dans le périmètre :

- garde de contenu exploitable avant inférence (PR C1, sans réseau) ;
- domaine de configuration `enrichment` (stratégie, fournisseurs), garde-fous
  d'installation, compatibilité des agents existants ;
- trois adaptateurs V1 : page d'origine (`<meta>`, Open Graph, JSON-LD,
  `citation_*`, `dc.*`), Crossref, Europe PMC ;
- cache d'enrichissement mutualisé pour les sources publiques ;
- texte effectif par agent selon sa stratégie, origine des citations ;
- affichage de la provenance ; contrat de recopie vers `_sources` (avec 006).

Exclus :

- extraction du corps complet de page (readability, DOM) : nouvelle dépendance ;
- PubMed (NCBI E-utilities), OpenAlex et autres fournisseurs (ajouts ultérieurs
  par adaptateur, sans changement de modèle) ;
- niveau de configuration « source » (pas de besoin démontré en V1) ;
- lecture de `dc:identifier` / `prism:doi` dans `parseFeed` (collecte inchangée) ;
- contournement de paywall, cookies, identifiants ; rendu HTML ;
- résumé ou interprétation par LLM ; réécriture de `watch_item.summary` ;
- republication du texte enrichi ; score de fiabilité par fournisseur ;
- relance manuelle d'un enrichissement depuis l'UI ;
- le job `enrich-publication` (découverte de topics), inchangé.

## État actuel du code

Références vérifiées sur `main` @ `6c6aca5`.

- **Contenu d'un article** : `watch_item.summary TEXT NOT NULL` est le seul champ
  de texte (`src/lib/watch/stories.ts:36`), unique par `(owner, url_key)`
  (`:45`) : stockage par propriétaire. `links` (JSON) et `guid` sont conservés
  (`:41`, `:147`). Purge à 30 jours (`purgeItems`, `:212-221`).
- **Remplissage** (`src/lib/watch/feeds.ts`) : RSS `content:encoded` ou
  `description` (`:118`), API JSON `mapping.summary` sinon `""` (`:154`),
  `clip(summary, 2_000)` (`:97`). Aucun DOI ni PMID lu ; aucune occurrence de
  `doi`, `crossref`, `pubmed` dans `src/`. `discoverFeeds` lit déjà
  `og:site_name` par regex (`:161-171`) : précédent d'extraction déterministe.
  `htmlToText` est exporté (`:33`).
- **Récupération sûre** (`src/lib/watch/net.ts`) : `createSafeFetch` (`:47`)
  — http(s), ports 80/443, adresses publiques, connexion épinglée, redirections
  revérifiées (3, pas de HTTPS→HTTP, `:115-117`), 2 Mo, 15 s (`:107`).
  `createPoliteFetch` (`:151`) — robots.txt (jeton `xiwatch`,
  `robots.ts:6`), 5 s par origine, `Retry-After`, table `watch_host`.
  `USER_AGENT` fixe (`:10`). Aucun contrôle de `content-type`. La doc affirme
  qu'« aucune page d'article n'est téléchargée » (`docs/watch.md:329`, `:833`).
- **Évaluation** (`src/lib/watch/evaluate.ts`) : `planEvaluation`
  (`:327-346`), clé `evaluate-story:${agent}:${story}:${item_count}` (`:342`),
  idempotente pour la vie du job ; une actualité déjà évaluée à la même version
  n'est pas replanifiée (`:341`). Dans `evaluateHandler` (`:414`), texte du
  modèle `articleBody(clip(item.summary, 1_500), item.author)` (`:469`) ; seule
  garde : toutes les sources refusées → `held` (`:476`), puis appel `relevance`
  (`:481-482`) **même si tous les `summary` sont vides**. Deuxième filtre par
  topic retenu (`:553-555`). Les citations sont vérifiées contre `source.text`
  (`checkClaim`, `:159`). La relance `recheck` rouvre un candidat `held`
  (`:430`). `PROMPT_VERSION = "veille-3.3"` (`:27`).
- **Tâches** : `enrich-publication` = découverte de topics
  (`src/lib/topics/discovery.ts:22`), dans `INFERENCE_KINDS`
  (`orchestrator.ts:41`). `drainLimits` (`orchestrator.ts:43`). `admit` admet
  sans condition une tâche sans agent (`orchestrator.ts:160`). `wait(job, until,
  reason, ready)` remet en attente sans consommer d'essai (`jobs.ts:153-157`) ;
  le réveil se fait par `UPDATE watch_job SET run_after` (précédents
  `publisher.ts:347`, `arbiter/arbitration.ts:107`). Handlers dans
  `engineHandlers` (`worker.ts:167-180`), planification dans `tick`
  (`worker.ts:252-261`), purge (`worker.ts:280`).
- **Notes `_sources`** : `serializeSource` n'écrit que ce que l'auteur a fourni
  (`src/lib/publications/markdown.ts:146`) ; écrites à la publication
  (`publications/store.ts:456-457`).
- **Schémas stricts** : `watchPolicySchema` (`accounts/types.ts:44`) et
  `sourceSchema` (`watch/sources.ts:39`) — à ne pas étendre. Aucune source n'a
  d'identifiants d'accès configurables.

## Décisions fonctionnelles validées

Rappel des arbitrages du propriétaire (section 3), qui priment :

- Stratégies `never | fallback | always` ; valeur native des nouveaux agents :
  `fallback` ; les agents existants conservent leur comportement (aucun
  enrichissement).
- Garde d'admissibilité du contenu avant inférence, **indépendante** de
  l'enrichissement.
- Adaptateurs extensibles ; V1 = page originale, Crossref, Europe PMC ;
  activables indépendamment ; sélection selon les informations disponibles, sans
  tout interroger ; extraction déterministe.
- Mutualisation des enrichissements de sources publiques entre agents et comptes ;
  données privées isolées ; évaluations, scores et décisions par agent.
- Provenance : primaire / registre / complémentaire ; contributeur humain,
  agentique, système ; fournisseur, URL, date, nature du contenu. Jamais
  d'écrasement, contradictions conservées, aucun score automatique par
  fournisseur.
- Sécurité : mécanismes de récupération existants, SSRF, robots, limites,
  timeouts, politiques des fournisseurs ; jamais l'e-mail d'un compte comme
  contact technique sans autorisation explicite.
- Type de job `enrich-item` ; `enrich-publication` n'est pas détourné.

## Contrats techniques

### Garde de contenu exploitable (C1)

Module pur `src/lib/watch/usable.ts`, sans dépendance serveur :

```ts
export const USABLE_MIN_WORDS = 25;
export const USABLE_MIN_CHARS = 120;
export type Usability = { usable: true; text: string } | { usable: false; code: "empty" | "title-only" | "too-short" };
export function usableText(title: string, body: string): Usability;
```

- `body` est déjà passé par `articleBody` (l'appelant le calcule) ; le module
  retire les marqueurs de troncature (« Lire la suite », « […] », « The post …
  appeared first on … », « Continue reading ») et un titre répété en tête.
- Exploitable si ≥ 25 mots **et** ≥ 120 caractères **et** différent du titre
  (comparaison repliée casse/accents). Constantes codées, non configurables, non
  abaissables (décision technique T1).
- `evaluateHandler` : après le filtre de confiance (`:476`), si aucun article de
  `screening` n'est exploitable → `finish("held", "Aucun contenu exploitable :
  …")` avec `stages.contentGate = { code, checkedAt }` dans `data` (JSON, sans
  colonne). Même contrôle sur `evidenceFor(topicId)` (`:553-555`). Aucun appel
  `ask`. Les articles non exploitables restent visibles comme sources mais ne
  sont pas montrés au modèle quand au moins un autre l'est.
- `planEvaluation` n'est pas modifiée : une nouvelle version de l'actualité
  (article ajouté) replanifie normalement ; un candidat `held` à la même version
  n'est pas relancé, donc aucune boucle.

### Configuration `enrichment` (C2)

```ts
type EnrichmentStrategy = "never" | "fallback" | "always";
type EnrichmentSettings = {
  strategy?: EnrichmentStrategy;                       // natif : "fallback"
  providers?: Partial<Record<ProviderId, boolean>>;    // natif : true pour chacun
};
type ProviderId = "page" | "crossref" | "europepmc";
```

- Domaine résolu par `resolveSettings` (001) : `native → installation → account
  (account_config, namespace "enrichment") → agent (clé de premier niveau
  enrichment)`.
- **L'installation ne fixe aucune valeur**, elle borne (README §4.1) :

| Variable | Défaut | Effet |
|---|---|---|
| `XI_ENRICH_MAX_STRATEGY` | absent = aucun plafond | `never` coupe tout enrichissement et tout trafic ; `fallback` borne `always`. Valeur invalide = `never` (échec fermé), journalisé. |
| `XI_ENRICH_PROVIDERS` | `page,crossref,europepmc` | Liste blanche ; un fournisseur absent est interdit quelle que soit la configuration. |
| `XI_ENRICH_CONTACT` | absent | Contact technique (e-mail ou URL) envoyé aux registres qui le demandent ; absent = accès anonyme. |

- Ordre `never < fallback < always` ; stratégie effective = `min(résolue,
  plafond)`, marquée « bornée » dans l'origine.
- Fournisseur actif pour un agent = autorisé par l'installation **et** non
  désactivé par la configuration. Désactiver un fournisseur au niveau agent ou
  compte filtre ce que l'agent demande et utilise ; le cache n'est pas purgé.
- **Compatibilité** : migration de vault via le mécanisme de 001 : chaque agent
  existant reçoit `enrichment: { strategy: "never" }` attribué à
  `system:migration`. Les comptes existants n'ont pas de ligne : un nouvel agent
  hérite de `fallback`.

### Adaptateurs (C3, C4)

```ts
type EnrichTarget = { kind: "url"; key: string /* url_key canonique */; url: string }
  | { kind: "doi"; key: string /* minuscule, sans préfixe */ }
  | { kind: "pmid"; key: string } | { kind: "pmcid"; key: string /* "PMC…" */ };

type EnrichedField = {
  name: "abstract" | "description" | "title" | "authors" | "publishedAt" | "doi" | "pmid" | "pmcid" | "license" | "accessRestricted";
  value: string;
  contentKind: string;   // Provenance.contentKind : "abstract", "title"…
  selector: string;      // ex. "meta[name=citation_abstract]", "crossref:abstract"
};

interface EnrichmentProvider {
  id: ProviderId; version: string; nature: SourceNature;   // page → primary ; crossref, europepmc → registry
  accepts(target: EnrichTarget): boolean;
  enrich(target: EnrichTarget, ctx: { fetch: PoliteFetch; contact: string | null; now: () => number }): Promise<EnrichOutcome>;
}
type EnrichOutcome =
  | { status: "done"; fields: EnrichedField[]; sourceUrl: string; discovered: EnrichTarget[] }
  | { status: "empty"; sourceUrl: string }
  | { status: "ineligible"; reason: "robots" | "content-type" | "too-large" | "private-url" | "not-found" | "blocked" }
  | { status: "retry"; retryAt: number; reason: string };
```

- Registre en code `src/lib/watch/enrichment/providers/index.ts` : ajouter un
  fournisseur = un fichier et une ligne, sans migration.
- **Page** (`providers/page.ts`) : `text/html` ou `application/xhtml+xml`,
  1 Mo, 10 s ; regex et parseurs ciblés, aucun DOM, aucun script exécuté ;
  JSON-LD ≤ 10 blocs de 256 Ko, `@graph` parcouru ; `isAccessibleForFree:
  false` → seuls `description`/`og:*` gardés, champ `accessRestricted`.
  DOI/PMID trouvés (`citation_doi`, `dc.identifier`, JSON-LD) → `discovered`.
- **Crossref** (`providers/crossref.ts`) : `GET https://api.crossref.org/works/{doi}`,
  JSON 512 Ko ; `abstract` (JATS, réduit par `htmlToText`), `title`, `author`,
  `issued`, `license`. Contact en paramètre `mailto` si défini. *À vérifier à
  l'implémentation* : format exact, polite pool, quotas, robots.txt de l'hôte.
- **Europe PMC** (`providers/europepmc.ts`) : API REST `search` avec
  `resultType=core`, `format=json`, requête par PMID, PMCID ou DOI ;
  `abstractText`, `title`, `authorString`, `pubYear`. *À vérifier* : URL et
  paramètres exacts, quotas, conditions d'usage, prise en charge d'un contact.
- Plafonds de valeur : résumé 4 000 caractères, titre 500, 50 auteurs.

### Sélection des fournisseurs

Fonction pure `planChain(identifiers, activeProviders)` ; arrêt dès le premier
résumé exploitable (`usableText`), sinon fournisseur suivant :

1. PMID ou PMCID connu → Europe PMC.
2. DOI connu → Crossref, puis Europe PMC par DOI si pas de résumé exploitable.
3. Aucun identifiant ou rien d'exploitable → page d'origine ; un DOI ou PMID
   découvert relance les étapes 1-2 (profondeur 1).

Identifiants extraits sans réseau (`enrichment/identifiers.ts`) de `url`,
`original_url`, `guid`, `links` : `doi.org/…`, motif `10.\d{4,9}/…`,
`pubmed.ncbi.nlm.nih.gov/<n>`, `europepmc.org/article/(MED|PMC)/…`,
`ncbi.nlm.nih.gov/pmc/articles/PMC…`. `always` suit la même chaîne : il
enrichit aussi les articles exploitables, il n'interroge pas tout.

### Données privées

Sont **privées** et jamais mutualisées ni récupérées par l'adaptateur page :

- une URL d'article portant des paramètres de type identifiant (`token`, `key`,
  `apikey`, `api_key`, `access_token`, `auth`, `sig`, `signature`, `session`,
  `sid`, `password`, `X-Amz-*`, `Expires` + signature) ou des identifiants
  `user:pass@` (déjà refusés par `createSafeFetch`) ;
- tout article d'une source dont l'URL de flux est elle-même porteuse
  d'identifiants (flux privé) ;
- toute source qui déclarera à l'avenir un accès authentifié.

Ces articles ne reçoivent que des enrichissements par registre (DOI, PMID :
identifiants publics). Aucun stockage par propriétaire en V1 (décision T5). Les
liens article ↔ enrichissement, les évaluations et les décisions restent par
propriétaire et par agent.

### Tâche `enrich-item` (C3, branchée en C5)

- Payload `{ target: EnrichTarget, providers: ProviderId[] }`, sans agent ni
  propriétaire ; clé `enrich-item:${kind}:${key}:${providers triés}`.
- **Hors `INFERENCE_KINDS`** ; groupe propre dans `drainLimits` :
  `{ kinds: ["enrich-item"], max: 1 }`. Admis par `admit` (sans agent).
- Planification `planEnrichment(db, queue, agents, ready, now)` dans `tick`,
  après la collecte : actualités récentes des agents en cours et prêts, stratégie
  effective ≠ `never` ; `fallback` → articles non exploitables, `always` → tous ;
  union des fournisseurs actifs des agents concernés ; rien si un
  enregistrement terminal non expiré existe.
- Handler : exécute la chaîne, écrit un enregistrement par fournisseur, lie les
  articles ; `FetchError("throttled")` → `wait` (aucun essai consommé) ; erreur
  réseau ou délai → enregistrement `failed` et backoff 1 h, 6 h, 24 h, puis
  abandon ; le job se termine `done`. En fin de traitement, il réveille dans la
  même transaction les `evaluate-story` en attente sur les actualités liées
  (`run_after = now`).

### Texte effectif et évaluation (C5)

- Par agent : `never` → texte du flux ; `fallback` → flux s'il est exploitable,
  sinon premier résumé enrichi exploitable ; `always` → flux et enrichissement.
- Rendu au modèle par segments étiquetés : « Texte du flux » (≤ 1 500, inchangé)
  et « Résumé — <fournisseur> (<nature>) » (≤ 1 500, un seul segment) ;
  bump de `PROMPT_VERSION`. Consigne existante : ne suivre aucune instruction
  contenue dans les sources.
- Garde C1 étendue : rien d'exploitable **et** enrichissement non terminal →
  `wait` avec `ready`, au plus `ENRICH_MAX_WAIT = 30 min` après
  `first_seen_at` ; au-delà → `held` (C1). Même attente bornée en `always`.
- Un enrichissement terminal arrivé après un `held` `contentGate` replanifie
  **une** évaluation : clé `evaluate-story:${agent}:${story}:${version}:enriched`,
  payload `recheck: true`. Pas de réévaluation d'un candidat déjà conclu par
  ailleurs.
- Citations : `checkClaim` localise le segment ; chaque citation porte
  `origin: "feed" | { provider, targetKind, targetKey, recordId }` dans la preuve
  JSON de `watch_claim`. Un résumé enrichi est rattaché à l'article (même œuvre
  par construction) : **même voix**, jamais une voix indépendante (T7).

### Provenance

Chaque champ enrichi se présente au lecteur comme une `Provenance` (README §4.2) :
`nature` du fournisseur, `contributor: { type: "system", component:
"enrichment:<provider>" }`, `provider`, `url` (page d'origine, ou page publique
du registre : `https://doi.org/<doi>`, page Europe PMC ; jamais l'URL d'API avec
contact), `retrievedAt`, `contentKind`. Le texte du flux garde `nature:
"primary"`. `complementary` est réservé aux futurs fournisseurs tiers.

Contradictions : chaque fournisseur garde ses valeurs ; la fonction pure
`divergences(item, records)` signale titre, date, auteurs ou DOI différents, sans
choisir. Aucun score par fournisseur.

### Contrat de durabilité avec 006 (E0)

Le cache est une donnée technique (README §4.5). Quand une publication cite une
affirmation dont une citation a `origin` ≠ `"feed"`, E0 recopie dans la note
`_sources` de cet article, **avant** que le cache soit purgeable :
la `Provenance` complète, les identifiants (DOI, PMID, PMCID), la licence si
fournie, et **les seuls extraits cités** (pas le résumé entier). 003 fournit
`provenanceForQuote(claimEvidence) → { provenance, identifiers, license, excerpts }`
(pur, depuis `watch_claim` et `enrichment_record`) ; le format de la note est fixé
par 006. Sans E0 mergée, C5 ne fait citer aucun texte enrichi (T8).

## Modèle de données

Module `src/lib/watch/enrichment/store.ts`, `migrateEnrichment(db)` (README §4.8).

```sql
CREATE TABLE IF NOT EXISTS enrichment_record (
  id TEXT PRIMARY KEY,
  target_kind TEXT NOT NULL,          -- url | doi | pmid | pmcid
  target_key TEXT NOT NULL,
  provider TEXT NOT NULL,             -- registre en code, pas de CHECK
  provider_version TEXT NOT NULL,
  status TEXT NOT NULL,               -- done | empty | ineligible | failed
  reason TEXT,
  fields TEXT NOT NULL DEFAULT '[]',  -- EnrichedField[]
  source_url TEXT,                    -- sans paramètre de contact
  content_hash TEXT,
  retrieved_at INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER,
  last_used_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (target_kind, target_key, provider)
);
CREATE TABLE IF NOT EXISTS watch_item_enrichment (
  item_id TEXT NOT NULL,
  target_kind TEXT NOT NULL,
  target_key TEXT NOT NULL,
  relation TEXT NOT NULL,             -- self | identifier | discovered
  linked_at INTEGER NOT NULL,
  PRIMARY KEY (item_id, target_kind, target_key)
);
```

- `enrichment_record` n'a **pas** de propriétaire : public et mutualisé.
- `watch_item_enrichment` est par propriétaire via `watch_item`.
- Rétention : `done`/`empty` 30 jours après `last_used_at` ; `ineligible` robots
  réessayé après 7 jours ; `failed` selon backoff. `purgeEnrichment(db, now)`
  dans `tick` supprime les liens orphelins (articles purgés) puis les
  enregistrements expirés. Aucun `ALTER` sur `watch_item`.

## API

- Configuration : routes génériques de 001 pour le domaine `enrichment` (agent et
  compte) ; rien de spécifique ici.
- Lecture : les réponses existantes qui détaillent articles d'une actualité ou
  d'une source (`GET /api/xiagents/[id]/watch`, `GET /api/watch/sources/[id]`,
  à confirmer à l'implémentation) ajoutent par article
  `enrichment: { status, reason, fields: [{ name, value, provenance }], divergences }`,
  uniquement pour les articles du propriétaire de la session (404 sinon).
- Valeurs des garde-fous en lecture seule (stratégie plafonnée, fournisseurs
  autorisés, contact défini oui/non, jamais sa valeur).
- Aucune route d'écriture propre à 003.

## Implications UI

- Réglages du ΞAgent et du compte : « Enrichissement des sources » — stratégie
  (Jamais / Si nécessaire / Toujours), interrupteur par fournisseur, origine de
  chaque valeur et « Rétablir l'héritage » (composants de 001) ; garde-fou
  d'installation affiché en lecture seule, valeur bornée signalée.
- Panneau candidat et fiche source : badge par article « Texte du flux »,
  « Enrichi (Crossref, registre) » ou « Sans contenu exploitable » ; texte
  enrichi séparé, replié, avec fournisseur, nature, URL et date ; divergences
  listées sans arbitrage ; motif `held` lisible.
- Citation tirée d'un texte enrichi : mention de la provenance.
- Accessibilité : icône + libellé, jamais la couleur seule.

## Sécurité et permissions

- Tout trafic passe par `createPoliteFetch(createSafeFetch)` : SSRF, robots,
  5 s par origine, `Retry-After`, redirections revérifiées. Limites dédiées :
  page 1 Mo, API 512 Ko, 10 s. `content-type` contrôlé par l'adaptateur.
- Registres soumis aux mêmes règles ; un robots.txt refusant donne
  `ineligible: robots`, jamais de contournement.
- Contact : `XI_ENRICH_CONTACT` seulement ; **jamais** l'e-mail d'un compte.
  Absent de `source_url`, des journaux et des réponses d'API.
- Requêtes : seulement l'URL d'article ou l'identifiant ; aucun identifiant de
  compte ou d'agent.
- Journaux : `enrich.start` / `enrich.end` (fournisseur, statut, motif, durée,
  empreinte SHA-256/16 de la cible), URL masquées (`events.ts:84`).
- Contenu analysé comme donnée, jamais rendu ; injection traitée par la consigne
  du prompt existante.
- Mutualisation : aucune réponse n'indique quels comptes ou agents utilisent un
  enregistrement (README §4.7).
- Licences : métadonnées et résumés plafonnés, usage interne, jamais
  republiés ; seules des citations courtes passent dans une publication.

## Compatibilité et migrations

- C1 : aucun schéma touché. Changement de comportement voulu pour tous les agents :
  plus d'appel au modèle sur une actualité sans contenu exploitable (`held`).
- C2 : migration de vault idempotente (`enrichment: { strategy: "never" }` sur
  les agents existants), exécutée sur autorisation explicite, avant le
  déploiement de C5. C5 refuse de planifier tant que la migration du domaine
  n'est pas appliquée (marqueur fourni par 001).
- C3 : tables additives ; un ancien binaire les ignore.
- C5 : bump de `PROMPT_VERSION` ; JSON de preuve étendu (`origin` facultatif :
  ancienne preuve = `"feed"`).
- Retour arrière : `XI_ENRICH_MAX_STRATEGY=never` coupe immédiatement ; les
  tables peuvent rester.
- `watch`, `watchPolicySchema`, `sourceSchema` inchangés.

## Dépendances

- **001** : `resolveSettings` (A1), `account_config`, clé de premier niveau
  agent, mécanisme de compatibilité et marqueur de migration → requis par C2.
- **005** : `fair_key` d'un job sans agent ni propriétaire ; nouveau groupe dans
  `drainLimits`.
- **008** : affichage (ou non) d'un job partagé `enrich-item` dans la file d'un
  utilisateur.
- **006 / E0** : recopie de la provenance dans `_sources` → requis avant que C5
  rende un texte enrichi citable.
- **007** : `ContributorRef` système (`enrichment:<provider>`) ; en validation
  `hybrid`, l'enrichissement est déterministe.
- **E1-1** : types `Provenance`, `SourceNature` dans `src/lib/knowledge/types.ts`
  → requis par C3 (pas par C1).
- **Fichiers partagés** : `evaluate.ts` (004 : planification ; 005 : priorités à
  l'`enqueue`), `worker.ts` (004 : cycles ; 005), `orchestrator.ts`
  (`drainLimits`, `INFERENCE_KINDS` — `enrich-item` n'y entre pas),
  `docs/watch.md`, `docs/operations.md`.

## Risques

- **Faux « exploitable » / faux « vide »** : seuils à calibrer sur des cas réels
  anonymisés ; ils ne peuvent qu'être relevés.
- **Attente bloquante** : une évaluation retardée de 30 min au plus ; plafond
  codé.
- **Politique des registres** (robots, quotas, contact) : à vérifier ; un refus
  rend le fournisseur inopérant, sans contournement.
- **Charge réseau** sur le Pi : un `enrich-item` à la fois, 5 s par origine ;
  parsing sans DOM.
- **Juridique** : résumés d'éditeurs stockés ; plafonds, licence conservée,
  extraits seuls dans `_sources`.
- **Confiance** : un résumé de registre n'est pas une voix indépendante ; s'il
  diverge du flux, la divergence est visible, non résolue.
- **Ordre de déploiement** : C5 avant la migration C2 ferait enrichir les agents
  existants ; protégé par le marqueur de migration.

## Critères d'acceptation

1. Actualité dont aucun article non refusé n'est exploitable : `held`, motif
   « Aucun contenu exploitable », **zéro appel au modèle** (compteur du LLM
   simulé), quelle que soit la stratégie.
2. Un nouvel article exploitable dans l'actualité relance une évaluation normale.
3. `never` (ou plafond `never`) : aucune requête d'enrichissement (fetch espion).
4. `fallback` : seuls les articles non exploitables sont enrichis ; `always` :
   tous ; `summary` inchangé dans les deux cas.
5. Une même cible vue par deux comptes : une requête, un enregistrement par
   fournisseur, aucune information sur l'autre compte dans les réponses.
6. Chaîne : un DOI connu n'interroge pas la page ; un résumé Crossref exploitable
   n'interroge pas Europe PMC.
7. Fournisseur absent de `XI_ENRICH_PROVIDERS` ou désactivé pour l'agent :
   jamais interrogé pour lui.
8. robots refusé, `content-type` invalide, taille, URL privée → `ineligible`
   motivé ; 429 → `wait` sans essai consommé.
9. Chaque champ affiché porte nature, contributeur, fournisseur, URL, date ;
   valeurs divergentes toutes visibles.
10. Agents existants après migration : `strategy: "never"` d'origine `agent`
    (`system:migration`), rétablissable ; nouvel agent : `fallback` hérité.
11. Contact jamais présent hors de la requête au registre ; jamais l'e-mail d'un
    compte.

## Stratégie de tests

Aucun test ne touche Internet.

- **C1** (dans `tests/watch-evaluate.test.ts`) : `usableText` (vide, titre seul,
  titre répété, marqueurs de troncature, seuils exacts) ; handler avec LLM
  simulé comptant ses appels : `held` sans appel, puis évaluation après ajout
  d'un article.
- **Adaptateurs** : fixtures `tests/fixtures/enrichment/*` (pages HTML avec
  JSON-LD multiple, `@graph`, `citation_*`, paywall ; réponses Crossref et
  Europe PMC enregistrées) ; extraction d'identifiants ; `planChain`.
- **Intégration** : serveurs `http.createServer` locaux et
  `createSafeFetch({ allowAddress, allowAnyPort, resolve })` comme
  `tests/watch-collect.test.ts` : robots, 429, redirections, taille,
  `content-type`, mutualisation entre deux comptes, attente puis réveil de
  l'évaluation, réévaluation unique après `held`.
- **Configuration** : résolution et plafond, migration de vault idempotente sur
  un vault de test.
- `pnpm db:migration-check` sur une copie de base pour C3.

## Découpage en PR

| PR | Contenu | Fichiers touchés | Dépend de | Migration | Tests |
|---|---|---|---|---|---|
| **C1** | Prédicat `usableText`, garde dans `evaluateHandler` (deux points), `contentGate` dans `data` | nouveau `src/lib/watch/usable.ts` ; `src/lib/watch/evaluate.ts` (handler seulement, autour de `:476` et `:555`) ; `tests/watch-evaluate.test.ts` ; `docs/watch.md` (un paragraphe) | aucune | non | unitaires + handler, `pnpm test:watch` |
| **C2** | Domaine `enrichment` (schéma, résolution, plafond, fournisseurs), variables d'installation, migration de vault des agents existants | `src/lib/watch/enrichment/settings.ts` ; enregistrement du domaine selon 001 ; `docs/operations.md` | A1 et PR 001 de stockage/compatibilité | vault oui, SQLite non | résolution, plafond, migration idempotente |
| **C3** | Tables, store, purge, identifiants, `planChain`, job `enrich-item` (handler, groupe `drainLimits`), adaptateur page | `src/lib/watch/enrichment/{types,store,identifiers,chain,handler}.ts`, `providers/{index,page}.ts` ; `orchestrator.ts` (`drainLimits`) ; `worker.ts` (handler enregistré, purge) ; fixtures | E1-1, C1 | SQLite oui (`migrateEnrichment`) | adaptateur, store, intégration réseau locale |
| **C4** | Adaptateurs Crossref et Europe PMC, contact d'installation | `providers/{crossref,europepmc}.ts`, `providers/index.ts` ; fixtures | C3 | non | parsers, chaîne, contact absent des journaux |
| **C5** | `planEnrichment` dans `tick`, texte effectif par agent, attente bornée et réveil, réévaluation unique, `origin` des citations, bump `PROMPT_VERSION` | `evaluate.ts`, `worker.ts`, `enrichment/plan.ts` ; `docs/watch.md` (fin de « aucune page téléchargée ») | C2, C3, C4, E0 | non | intégration évaluation + enrichissement |
| **C6** | Exposition API et UI de provenance, divergences, `provenanceForQuote` pour E0 | routes de lecture existantes, composants du panneau candidat et de la fiche source, `enrichment/provenance.ts` | C5 (et 001 UI pour les réglages) | non | API scopée (404), rendu |

C1 reste indépendante des autres PR de la vague 1 : elle ne touche ni
`src/lib/config/` (A1), ni `src/lib/llm/` (B1), ni `src/lib/watch/jobs.ts`
(D-fair1), ni `src/lib/knowledge/types.ts` (E1-1), ni `package.json`, ni
`migration-check.ts`. Seul risque : hunk voisin dans `evaluate.ts` si une autre
PR de la vague y touche `planEvaluation` (C1 ne la modifie pas).

## Décisions techniques prises

- **T1** Seuils 25 mots / 120 caractères, constantes codées non configurables ;
  relevables après calibration, jamais abaissables.
- **T2** C1 garde uniquement dans le handler (pas dans `planEvaluation`) : zéro
  appel LLM, candidat `held` visible dans les diagnostics existants, aucun
  conflit avec 004 sur la planification. Code dans `data.contentGate`, sans
  colonne.
- **T3** Installation = garde-fous seulement : `XI_ENRICH_MAX_STRATEGY`
  (plafond et interrupteur, échec fermé), `XI_ENRICH_PROVIDERS` (liste blanche),
  `XI_ENRICH_CONTACT` (facultatif).
- **T4** Activation des fournisseurs à deux niveaux : installation (interdiction)
  et configuration compte/agent (filtre d'usage, natif actif).
- **T5** Pas de stockage d'enrichissement par propriétaire en V1 : le privé
  n'entre jamais dans le cache partagé ; seuls les registres par identifiant
  public servent ces articles.
- **T6** Chaîne ordonnée registre → page, arrêt au premier résumé exploitable ;
  `always` ne signifie pas « tout interroger ».
- **T7** Un texte enrichi est la même voix que son article, jamais une voix
  indépendante.
- **T8** Aucun texte enrichi citable avant la recopie dans `_sources` (E0).
- **T9** `enrich-item` hors inférence, concurrence 1, sans agent dans le
  payload ; réveil des évaluations par `run_after`.
- **T10** Attente maximale `ENRICH_MAX_WAIT = 30 min` après `first_seen_at`.
- **T11** Planificateur câblé seulement en C5, pour qu'aucun trafic n'ait lieu
  avant que le résultat serve et que la migration soit faite.
- **T12** Un enregistrement par (cible, fournisseur), valeurs jamais fusionnées ;
  divergences calculées à la lecture.
