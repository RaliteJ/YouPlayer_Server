# Journal des changements front (pm_server)

Branche `dufourtheo/main`. Références utilisateur : `index_test.html` / `style_test.css` (look simple façon Spotify, palette violet `#8b5cf6` / cyan `#22d3ee` sur fond sombre). Aucune modification de la connexion, des IDs/hooks JS ou du JavaScript ; aucun changement CSP.

## 2026-12-13 — Correctif connexion et structure (correctif précédent, historique)

- **Blocage booting réparé** : `body` initial repassé à `auth-required` (fin du `booting` permanent qui rendait la page invisible) ; le login initial est de nouveau visible.
- **Raccord des sélecteurs HTML/erreur** : la page d'auth porte les classes des deux mondes (`auth auth-screen`, `auth-panel auth-card`) et l'erreur `auth-error` + `error-msg`, sans changer le JavaScript.
- **Formulaire admin en double supprimé** : un seul panneau « Configuration locale » (`admin-config-form`), sans changement CSP.
- **Recherche unifiée** : la vue `add_spotify` est la recherche principale (Spotify + YouTube + SoundCloud, résultats façon Spotify) ; liens « Rechercher sur YouTube » / « Rechercher sur SoundCloud » sous Paramètres (`Recherches par service`).

## 2026-12-14 — Revue nav et mise en page

- **Nav principale** : `Rechercher` juste après Bibliothèque ; icônes SVG inline `aria-hidden` dimensionnées en règle commune (`.menu a svg` : 20px, `fill: currentColor`) ; labels Bibliothèque / Rechercher / En cours / Paramètres / Admin.
- **Rangement** : `Mes fichiers` dans Paramètres avant « Recherches par service » ; `session-box` dans Paramètres, hors `.settings-list` (visible aussi en mode management-only, IDs conservés).
- **Mobile (media 768px, en place, remplacé — pas empilé)** : nav en bas **dans le flux flex** — `.main { min-height: 0 }` puis `.sidebar { order: 1; flex-shrink: 0 }`, pas de `position: fixed`, pas de padding compensatoire ; safe area bas (`env(safe-area-inset-bottom)`), cibles 44px (`.menu a { min-height: 44px }`).
- **Anciennes règles mobile retirées** : sidebar-header, logo centré, session/menu/actions-add en header, transitions et `body.mobile-header-condensed` (elles masquaient la session déplacée dans Paramètres) ; `.actions-add` retiré du DOM et du CSS (desktop + mobile).
- **Desktop** : `.main { min-width: 0 }` + dégradé violet léger du prototype ; nav compacte (fond `#0a0b0e`, item actif `#1d2028`) ; couleurs du lecteur conservées (`#0a0b0e`, boutons contrastés).
- **Cache** : CSS versionné `?v=20261214-nav-review`.

## 2026-12-14 — Recherche mélangée (suite)

- **Liste « Titres » réellement mélangée** : plus de sections par fournisseur — les cartes YouTube et SoundCloud entrelacent les rangées Spotify en round-robin (Spotify → YouTube → SoundCloud, ordre de chaque service) directement dans `[data-spotify-results]`.
- **Pastille source par résultat** : `.source-badge` (Spotify vert, YouTube rouge, SoundCloud orange) ajoutée à chaque carte/rangée de la liste mélangée uniquement.
- **Déduplication** : un titre externe identique (titre + artiste normalisés) à un titre Spotify listé n'est pas dédoublé en tête.
- **Pannes indépendantes** : collecte des 3 services en parallèle (`Promise.all` + catch par service) ; échec reporté dans le statut compact (`data-spotify-status`), Spotify jamais masqué.
- **Architecture** : `app.js` passe `fetchExternalTracks` / `applyTitleScrolling` à `createSpotifyExplorer` (double écouteur submit supprimé) ; `discovery-view.js` : `searchOtherMusicProviders` remplacé par `collectExternalTracks` (collecte en mémoire, aucun DOM fournisseur, aucun observateur laissé sur un conteneur temporaire) ; les cartes gardent leurs actions (lecture/like/menu/swipe) via les producteurs existants.
- **DOM** : bloc `#unified-search-results` (sections YouTube/SoundCloud) supprimé ; garde compte/navigation conservée (`unifiedSearchState`).
- **Cache** : CSS versionné `?v=20261214-unified-mixed`.

## 2026-12-14 — Revue recherche mélangée

- **Section Titres unique toujours présente en mixte** (`.spotify-track-list` forcée même si Spotify renvoie 0 titre ou échoue) ; compte de section retiré en mixte ; « Meilleurs résultats » ne répète plus les titres (playlists seulement).
- **Déduplication par texte retirée** (elle masquait des versions par service).
- **Pastilles en flux** : badges dans `.spotify-track-main` / `.youtube-card-copy` (plus d'enfant de grille) ; pastille Spotify sur toutes les cartes de recherche (y compris filtres Artistes/Playlists), pas sur détails/imports ; style de liste appliqué même Spotify seul.
- **runSearch** : extraction `fetchSpotifySearch` (bridge + repli public) ; échec Spotify attrapé uniquement en mixte (`data={}` + « Spotify indisponible ») ; recherche obsolète : ni rendu ni statut d'erreur tardif.
- **Collecte (discovery)** : `isCurrent` vérifié pour chaque collecte ; garde du clic SoundCloud réduite au compte (carte jouable après retour d'une autre vue) ; « Aucun résultat SoundCloud » retiré quand la liste mixte a des titres.
- **Observateur** : clé stable `els.results` (applyTitleScrolling après remplacement) ; `releaseTitleScrolling` appelé au reset de l'explorer (navigation/déconnexion) — pas de fuite par liste détachée.
- **Cache** : CSS versionné `?v=20261214-mixed-review`.

## 2026-12-14 — Retouche finale mixed

- **`renderSearch(data, filter, external, mixedMode)`** : mode mixte explicite — forceList/topCards sans titres/pastille/compte et `mixExternalIntoTitles` uniquement en mixte ; hors mixte, rendu et statut inchangés (tests existants préservés).
- **`mixExternalIntoTitles`** : pastille Spotify retirée (doublon — `renderTrackRows(sourceBadge)` la porte déjà) ; liste vide → « Aucun titre trouvé » dans la liste commune.
- **`runSearch`** : statut compact = pannes réelles ; « Aucun résultat… » d'un fournisseur masqué quand la liste mixte a des titres (la branche dédiée reste dans `discovery-view.js`, hors périmètre de ce tour — édition refusée `Permission denied`).
- **`app.js`** : `releaseTitleScrolling: (container) => this.releaseTrackTitleScrolling(container)` injecté dans l'explorer.

## 2026-12-14 — Sélecteur de sources (recherche principale)

- **Sources** : menu natif `details/summary` « Sources » avant le bouton du formulaire — cases Spotify/YouTube/SoundCloud cochées par défaut (fieldset vertical, accessible, compact à côté du champ, adapté mobile).
- **Le DOM est la seule source de vérité** : les cases sont lues au submit (`els.searchForm.querySelectorAll('[data-provider]:checked')`) ; sans contrôles (tests, usage légué) → comportement historique. Aucune sélection → « Sélectionne au moins une source. » et zéro requête ; le submit précédent en vol est invalidé par les gardes existantes.
- **Zéro requête pour un service décoché** : Spotify (`fetchSpotifySearch` sauté, pas de faux « indisponible ») ; YouTube/SoundCloud (`collectExternalTracks(query, sources)` — pas de `/soundcloud/status` ni `/search` si décoché).
- **Filtres** : Spotify décoché → Artistes/Playlists repassés à « Tout » et options désactivées (pas de recherche auto au change).
- **Mode mixte conservé** (pastilles, liste commune) même avec une seule source ; tous les titres Spotify déjà récupérés participent au mélange (pas de slice avant).

## 2026-12-14 — Pastilles source en point

- Les pastilles deviennent un **point coloré 9px** (vert Spotify / rouge YouTube / orange SoundCloud) ; le texte source reste dans le DOM (identification conservée pour les lecteurs d'écran) et un `title="Source : …"` natif l'annonce au survol (`pointer-events` rétabli).
- Alignement : `margin-left` léger sur la pastille dans les rangées ; le tooltip natif remplace l'ancien texte visible.
- **Cache** : CSS versionné `?v=20261214-source-dots`.
- **Déduplication par titre normalisé** (casse/accents/espaces) dans l'ordre du mélange — première version gardée ; **10 titres initiaux** + bouton compact « Afficher plus de titres » (tranches de 10, caché à épuisement, nœuds/listeners réutilisés).
- **Cache** : CSS versionné `?v=20261214-provider-sources`.

## 2026-12-14 — Héros profils et panneau détail

- **Playlist (route + front)** : les métadonnées réelles (nom, couverture, propriétaire) transitent par `getSpotifyPlaylistTracksPage`/`playlistV2` ; le front affiche le vrai nom, la vraie pochette, sinon « Playlist Spotify » (fini le libellé technique `spotify-playlist`).
- **Profils SoundCloud / YouTube** : mêmes classes héros que Spotify (couverture/copy/actions) ; la chaîne YouTube expose un profil interne (nom, vignette de chaîne, « Ouvrir la chaîne »), retour aux résultats conservé.
- **Panneau détail** : caché par défaut, réservé aux fiches de titre ; la grille ne réserve plus de colonne vide.
- **Cache** : CSS versionné `?v=20261214-profile-hero`.

## 2026-12-17 — Répartition desktop en pourcentages

- **`.spotify-layout`** : la colonne fixe 280px devient une répartition **75/25 de la largeur disponible** (`minmax(0, 3fr) minmax(0, 1fr)`, gap 16px déduit) ; pleine largeur sans fiche et media queries existantes inchangées.

## 2026-12-17 — Raccourci « Mes playlists » (sidebar desktop)

- **Sous le menu desktop** : liste compacte des playlists (pochette 32px, titre, compte, ★ épinglées en premier via `orderLibrary` — la recherche du champ bibliothèque n'y filtre jamais) ; scroll interne, nav cédant sa hauteur ; **barre mobile inchangée**.
- **Comportement** : clic → `loadView('accueil', { refreshLibrary: false })` puis `openPlaylistPreview` (ouvre, ne lit jamais ; déjà sur accueil → pas de `loadView`) ; sélection suivie via `markPreviewedPlaylist` (`aria-current` sur la rangée latérale).
- **Requêtes** : aucune nouvelle — re-rendu branché en tête de `renderLibrary` (épinglage, renommage, suppression, import y passent déjà) ; boot : chargement unique via `app.init` seulement si la session n'ouvre pas sur accueil (jamais pour l'admin, jamais de doublon) ; conteneur vidé/masqué admin, session absente et déconnexion.
- **Cache** : CSS versionné `?v=20261217-sidebar-library`.

## 2026-12-17 — Nav et lecteur mobiles (web only)

- **Onglets bas (≤768px)** : inactifs atténués (`#9aa1ad`), actif en **pilule discrète** (fond `rgba(139,92,246,.16)`, texte `#c4b5fd`, gras) ; focus visible ; cibles 44px et safe-area existantes conservées — 3 onglets musique + Paramètres, Admin réservé à son rôle (aucun changement DOM).
- **Mini-lecteur** : **carte sombre arrondie** flottant au-dessus du menu (bordure/rayon 14px/ombre), couverture 44px, zone tactile du seek inchangée, titres tronqués correctement à 320px.
- Desktop inchangé ; aucun changement natif/APK.
- **Cache** : CSS versionné `?v=20261217-mobile-style`.

## 2026-12-17 — Priorité Spotify dans la recherche mélangée

- **Ordre « Titres »** : les rangées Spotify précèdent toujours les externes ; YouTube/SoundCloud alternent ensuite (helper pur `mixTitlesSpotifyFirst`, testé) — un doublon externe ne remplace jamais la version Spotify (dédup inchangée, premier arrivé gagne).
- Sélecteur de sources et pagination 10 + `▾` inchangés.

## 2026-12-17 — Mémoire Spotify → SoundCloud

- **Persistance** : `soundcloud-resolution-cache.js` — JSON borné (2000 entrées LRU, écriture atomique tmp+rename) voisin de `YOUPLAYER_DATA_FILE` (`soundcloud-resolution-cache.json`, `store.json` jamais touché) ; seuls identifiants publics (ID Spotify 22 caractères strict + permalink SoundCloud canonique revalidé à chaque lecture) — aucun secret, aucune URL temporaire ; best-effort (échecs journalisés, jamais bloquants).
- **Téléchargement (fichier)** : lien mémorisé essayé **avant la recherche SoundCloud** et, pour un titre Spotify déjà validé, avant la résolution YouTube ; succès → rafraîchi, échec → invalidé puis flux habituel (recherche SC, candidats ordonnés) sans retenter l'URL ; source manuelle et blocage queue/preview inchangés.
- **Relais (flux spécial)** : lien mémorisé utilisé au secours SoundCloud avant la recherche, invalidé si échec **avant audio**, candidats habituels repris ; mise en cache validée **seulement quand FFmpeg émet de l'audio** ; ordre YouTube initial inchangé.
- **Tests** : `test/server/soundcloud-resolution-cache.test.js` (persistance/relecture, entrée invalide, invalidation exacte, LRU, absence de secrets).

## 2026-12-17 — Pertinence de la recherche mélangée

- **Correspondances d'abord** : les nœuds dont **titre + artiste/chaîne** contiennent tous les termes normalisés de la requête passent devant les approximatifs (tri stable, helper pur `orderMixedByRelevance`) ; les hors-sujet restent affichés derrière, jamais jetés.
- **Tri AVANT dédup** : un vrai match SoundCloud n'est plus masqué par un hors-sujet Spotify portant le même titre ; à pertinence égale, la priorité Spotify et l'ordre alternance YT/SC sont conservés.
- Pagination 10 + `▾` et sélecteur de sources inchangés.

## À vérifier au navigateur (coordinateur)

- Mobile 768px : nav en bas sans scroll horizontal, cibles 44px, contenu non masqué ; focus clavier/tactile.
- Mode `management-only` (admin) : session visible dans Paramètres, panneau réduit.
- Le look correspond aux références `index_test.html`/`style_test.css` (inchangées).
