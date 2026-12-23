# Journal des changements front (pm_server)

Branche `dufourtheo/main`. Références utilisateur : `index_test.html` / `style_test.css` (look simple façon Spotify, palette violet `#8b5cf6` / cyan `#22d3ee` sur fond sombre). Aucune modification de la connexion, des IDs/hooks JS ou du JavaScript ; aucun changement CSP.

## 2026-12-22 — Recherche : multi-sélection par appui long + ajout groupé à une playlist

- **Entrée en sélection** : appui long (~350 ms immobile, pattern file) sur une CARTE MORCEAU des résultats de recherche (liste mixte Spotify/YouTube/SoundCloud) → **cases à cocher gauche 44px** sur tous les morceaux visibles (jamais les cartes artistes/albums/playlists ni les boutons imbriqués like/artiste/⋯) ; scroll tactile/swipe droit/clic lecture **intacts avant activation** (moves > 10px = annulation) ; **sortie** = Esc / bouton Annuler de la barre / nouvelle recherche / filtre / changement de compte / résultats remplacés ; **pas de sélection sur collections/bibliothèque/playlist**.
- **Ajout groupé** : le ⋯ d'un morceau **coché** = le **menu normal** s'ouvre, **seule l'action « Ajouter à une playlist (N) » applique le groupe coché** (les autres actions — play/next/source — restent individuelles sur le morceau cliqué) → la modal existante annonce « Ajouter N titres à une playlist » ; **`/update_playlist` séquentiel dans l'ordre DOM visible** (pas d'API batch), **arrêt au premier échec** avec compte exact (« Ajout interrompu : X/N »), un seul toast final, garde de compte entre chaque appel, **mémoire du dernier ajouter-to-une-playlist posée seulement si le lot est COMPLET** ; double confirmation impossible ; **pas d'upload local en multi** ; l'ajout simple inchangé ; payloads par fournisseur (Spotify = registre d'entités, YouTube/SoundCloud = `data-youplayer-track` posé à la construction), ordre visible, dédup par identité.
- **Revue corrigée** : l'affectation du payload SoundCloud suit la création de la carte (plus de ReferenceError) ; **le relâchement d'un appui long ne joue jamais la carte** (suppression du clic parasite **en capture**, une fois) ; **les tranches « Afficher plus » reçoivent leurs cases** quand la sélection est active ; les cases restent limitées aux résultats de recherche (les rendus collection quittent le mode) ; dédup par clé ; doublon d'assignation dans `reset()` retiré.

- **Présélection** : après un ajout **réussi** (distant `/update_playlist` OU upload local `/upload_to_playlist`), le nom final normalisé (`.json`) est mémorisé **par compte** (`localStorage addTargetPlaylist:{id}`, guardé — erreurs de stockage jamais bloquantes) ; à l'ouverture suivante de la modal, la liste fraîche (`/playlist_summaries`, hors LIKED) **présélectionne** la dernière destination **seulement si elle existe encore** (renommée/supprimée → aucun forçage, le défaut du HTML reste maître) ; **révision d'ouverture** (`addModalRevision` + état display) : une réouverture pendant un fetch en vol n'est pas écrasée ; **échecs/annulations/champs re-saisis ne changent jamais la mémorisation** ; isolation par compte (clés distinctes).
- **Lecteur élargi : menu ⋯ du morceau en cours** — bouton à droite du header (miroir de la flèche close, `.player-icon-button` + garde `[hidden] { display:none }`), `hidden` sans morceau courant (visible/focalisable seulement avec un courant — tenu à jour par un wrapper de `updatePlaybackUi`, pose unique) ; clic → **le même `openSongActionMenu`** avec `lastPlaybackState.current` + `__sessionIndex = currentId` : **play/next/add ciblent le morceau réel** via les API existantes ; **delete toujours refusé** (`allowDelete: false`, nouveau paramètre additif du menu — les rangées gardent leur règle `__queueId`) ; la **source Spotify reste offerte si éligible** (`manualSourceId` n'est pas gated sur `discovered` — le request ne devient jamais l'objet morceau) ; CSS `?v=20261222-now-playing-menu`. *(Revue : le span spacer du header élargi est remplacé par le bouton ⋯ (3ᵉ colonne de la grille 42px/1fr/42px — 3 enfants directs, opposé à la flèche close, caché par défaut sans reflow de la colonne titre ; le test browser de largeur `header.scrollWidth <= clientWidth` reste valable).)* *(Revue : le wrapper ad-hoc est remplacé par le hook direct `updateNowPlayingMenuState?.()` en fin de `updatePlaybackUi`.)*

## 2026-12-22 — Répétition finie : compteur 0→1→2→3→0 (relectures supplémentaires)

- **Bouton `#reloadBtn`** : le clic cycle **0→1→2→3→0** (`cycleRepeat`) — le compteur = relectures SUPPLÉMENTAIRES ; rendu accessible (`renderRepeatState`) : `aria-pressed` (count > 0), `aria-label`/`title` = « Répéter encore N fois après ce morceau… », texte **« Relire ×N »** ; HTML par défaut honnête (1, 2 ou 3 relectures, clic pour cycler).
- **Décroissance** : sur `ended`/`ended-after-wake` **naturels seulement**, le compteur décrémente **avant** `repeatCurrentTrack` (un compteur de 1 rejoue UNE fois, le `ended` suivant avance dans la file) ; **manual/media-session bypassent** et ne consomment jamais ; **un vrai nouveau morceau (`nextSong`) remet le compteur à 0** (jamais sur les `playback_state` périodiques du même morceau) ; **la boucle native est désactivée** (fichier ET flux — sinon `ended` ne part jamais) ; `repeatTrack` reste le bool dérivé (`count > 0`) pour tous les contrôles existants.
- **Compat serveur inchangée** : la sauvegarde garde `repeat: repeatCount > 0` (bool) ; la restauration mappe true → 1, false → 0 (`setRepeatMode` = entrée de compat) ; échec de `repeatCurrentTrack` → la file n'est jamais consommée (comportement existant) ; pas de changement de contrat/App repo (APK en pause). Tests : cycle, compteur accessible, manual bypass, flux spécial converti, boucle native jamais vraie, bool restauré ; test browser adapté (1→2→3→0 + relecture par restart). *(Revue : `setMainAudioSource` ne réactivait la boucle native infinie quand un compteur était en cours — corrigé `loop = false` sur TOUTES les voies de source ; test setMainAudioSource + double ended/avance ; commentaire app.js aligné sur le hook direct.)*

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

## 2026-12-18 — Artiste cliquable des vidéos YouTube (mode visiteur)

- **`youtube-guest-search.js`** : `videoItem` expose désormais `snippet.channelId` quand un `browseId` UC validé existe dans `ownerText` **ou** `longBylineText` (chaque source testée, jamais d'ID inventé) — l'artiste d'un titre devient cliquable vers la fiche YouTube interne (héros + lien officiel), en vue dédiée comme en recherche unifiée (même producteur `renderYoutubeResults`) ; clic lecture et repli sans identifiant inchangés.

## 2026-12-18 — Vidéos de la fiche chaîne YouTube

- **Serveur** : branche `body.channelId` sur `/send_search_youtube` (UC+22 validé **sans fetch**, aucune requête par nom) — sans clé : page publique fixe `/channel/UC…/videos` (onglet ciblé, corps borné, ordre de la réponse, dédup, limite 40) ; avec clé : Data API `channelId/type=video/order=date` ; filtre chaînes exclues conservé.
- **Front** : la fiche affiche les titres dans une grille isolée sous le héros (lecture/like/ajout via le producteur existant ; « La musique commence ici » et anciens résultats **masqués pendant la fiche, restitués au retour**) ; garde de profil — réponse périmée ignorée après retour/recherche/changement de profil ; états chargement/vide/erreur bornés.
- **Cache** : CSS versionné `?v=20261218-channel-tracks`.

## 2026-12-18 — Fiche chaîne : logo réel et sections type Spotify

- **Logo** : couverture du héros mise à jour avec l'avatar **réel de la page chaîne** (moderne `pageHeaderViewModel`, héritage `c4TabbedHeaderRenderer`, repli microformat — hôtes YouTube validés par `safeThumbnailUrl`), placeholder si image cassée ; **jamais une miniature vidéo**.
- **Sections** : « Titres populaires » (avec clé : `order=viewCount` réel ; sans clé : réordonnancement par `viewCountText` entier **seulement si tous les comptes sont réels** — sinon absent, « Vidéos récentes » reste le repli libellé) ; enrichissement avec clé best effort (`channels?part=snippet,statistics` + abonnés réels), les vidéos récentes restent servies si l'enrichissement échoue.
- **Rendu** : cartes converties en **rangées compactes** dans la fiche uniquement (CSS ciblé `.youtube-channel-cards`) ; recherche inchangée ; réponse `{items}` additive (`channel`, `topItems`), retour/gardes inchangés.
- **Cache** : CSS versionné `?v=20261218-channel-top`.

## 2026-12-18 — Fiches artistes : CSS partagé Spotify

- **Rangsées communes** : les listes des fiches YouTube/SoundCloud utilisent les règles `.spotify-section`/`.spotify-section-head`/`.spotify-track-list`/rangées étendues par `:is`-scoping (`#results-sc.is-profile .video-card`, `.youtube-channel-cards .video-card`) — variante grille **sans album/durée** (46px / 1fr / actions), **cover carrée 46px** (override `max-height`/`aspect-ratio` SC), actions en dernière colonne ; bloc copié 104px supprimé.
- **Aucun changement recherches normales** (sélecteurs scopés aux fiches) ; composants audio/actions (`youtube-card-actions`, `song-like`, `song-options`, import) conservés.
- **Cache** : CSS versionné `?v=20261218-artist-shared-style`.

## 2026-12-18 — Fiche SoundCloud pleine largeur

- **`#results-sc.is-profile`** : grille **une colonne `minmax(0, 1fr)`** — héros et section Titres pleine largeur (pas un simple span, thèmes responsive préservés).
- **En-tête masqué en profil** : tous les enfants directs du header sauf `#soundcloud-status` (formulaire déjà désactivé), marges/padding/bordure/fond du header retirés ; statut `:empty` caché — chargement/erreur/« aucun morceau » restent visibles.
- **Retour** : `.is-profile` retirée (back + `resetSoundCloudTab`) → grille et formulaire rétablis ; CSS scopé SoundCloud uniquement.
- **Cache** : CSS versionné `?v=20261218-sc-profile-layout`.

## 2026-12-18 — Recherche : résultats réels d'abord, artistes dérivés

- **Titres mixte** : dès qu'une correspondance textuelle réelle existe (toutes sources), les approximatifs quittent la liste ; repli complet (pagination 10) sinon — dédup après le filtre (un hors-sujet homonyme ne masque jamais un vrai match).
- **Catégories Spotify en « Tout » mixte** : playlists/albums/artistes réduits à leurs correspondances textuelles (titre + artiste), section omise si vide ; « Meilleurs résultats » ne montre plus que des vrais (playlists hors requête jamais), hors mixte inchangé.
- **Artistes SoundCloud dérivés** : depuis les boutons `data-soundcloud-artist-url` des cartes **fiables** seulement, **nom comptant** (libellé ou slug), dédup par **slug de profil**, pastille orange, placeholder ♫ (jamais pochette titre) ; bouton sans `data-entity-type` — la capture globale ouvre la fiche existante sans lecture. Filtre **Artistes** : dérivation activée (même Spotify décoché), seule SC sondée — jamais YouTube inutilement.
- **Tests** : pipeline réel/repli + dérivation (nom/dédup slug/permalink invalide/sans token).

## 2026-12-18 — Artistes YouTube dans la recherche unifiée

- **Collecte** : `fetchExternalTracks(query, sources, filter)` — « Tout » : vidéo + **chaîne** en parallèle indépendant (échec channel sans effet lecture) ; **Artistes** : chaîne seul (+ SC si coché) ; Titres : vidéo seul.
- **Cartes Artistes YouTube dérivées** : UC validé, nom comptant, dédup par UC, **photo vraie de chaîne** (jamais miniature vidéo) ; repli vidéos = compte seul ; clic → fiche native `openYoutubeChannelHero` **dans le conteneur unifié** (retour = résultats unifiés, aucune lecture, gardes compte/révision) ; options Artistes activées avec n'importe laquelle des 3 sources.
- **Photos SoundCloud réelles** : best effort asynchrone après rendu (GET fiche existant), max 3, garde compte/génération + nœuds vivants, seul un média sndcdn validé — jamais pochette titre.
- **Cache** : CSS versionné `?v=20261218-search-yt-artists`.

## 2026-12-18 — Portraits des cartes artistes bornés

- Portraits externes de la recherche unifiée **bornés à 96px** (`min(100%, 96px)`) : img YouTube et wrap SoundCloud identiques — image `display:block`, `100%/100%`, `object-fit: cover` dans un carré rond (`min-width: 0`, `overflow: hidden`) ; même dimension pour placeholder et photo réelle.
- Héros et fiches Spotify/SC non touchés.

## 2026-12-18 — Filtre Titres : les matchs externes s'affichent même sans titre Spotify

- **Branche par catégorie** : mélange des titres externes en filtre **Titres** (`filterKey === "tracks"`), dérivation Artistes en filtre **Artistes** seulement — fin de l'écran vide « 7darzh » quand Spotify ne renvoie aucun titre ; « Tout » (géré ailleurs) et états vides/sources inchangés.

## 2026-12-18 — Retour du profil SoundCloud selon la provenance

- **Ouvert depuis la recherche générale** : retour « Retour aux résultats » → `loadView('add_spotify', { activateSpotify: false })` — l'onglet SC est remis à zéro par `loadView` (aucune re-requête), les résultats/saisie unifiés restent intacts, aucune lecture.
- **Ouvert depuis l'onglet SoundCloud** : comportement actuel conservé (retour à la recherche dédiée) ; la provenance est héritée quand un autre artiste est cliqué depuis le profil lui-même, et effacée dans `resetSoundCloudTab`.

## 2026-12-18 — Fiche chaîne : fin de l'écran vide résiduel

- **Nettoyage systématique** : la présentation « fiche ouverte » (classe + héros, retirés **simultanément**, deux conteneurs possibles) est fermée à chaque réécriture de résultats — `hideDetail` côté explorer (couvre toutes les réécritures), `closeYoutubeChannelProfile` côté découverte (retour, recherche dédiée et unifiée), observateurs libérés.
- **CSS défensif** : le masquage ne s'applique que **`:has(> .youtube-channel-hero)`** — jamais une liste sans fiche ; le callback de chargement exige `hero.parentNode === results` (jamais de rendu dans une fiche détachée).
- **Cache** : CSS versionné `?v=20261218-stale-profile`.

## 2026-12-18 — Résultats SoundCloud cliquables et explicites

- **Carte jouable** : bouton explicite **▶ Lire** (classe `youtube-options`, aria-label, `stopPropagation`, même démarrage que le clic de carte — jamais double enqueue) + curseur pointer (`soundcloud-card-clickable`) ; aucun bouton si la lecture est désactivée (opt-in serveur respecté).
- **Statut au lieu du silence** (onglet SC **et** recherche unifiée) : des titres existent sans lecture possible → « Lecture SoundCloud désactivée sur ce serveur. » ; erreurs et recherche inchangées.
- **Cache** : CSS versionné `?v=20261218-sc-clickable`.

## 2026-12-18 — Clic SoundCloud en lecture contrôlée

- **Client** : `enqueueNextSong` n'envoie plus `controlled` pour une insertion SoundCloud (`song.type === 'soundcloud'`) — le serveur la rejette par contrat (métadonnées seules) ; le drapeau reste envoyé pour Spotify/YouTube.
- **Test** : clic BIRFDAY avec lecture contrôlée → body `{song}` sans `controlled`, sélection démarrée après la mise en file.

## 2026-12-18 — Durée réelle et curseur stable sur les flux

- **Serveur** : le vrai downloader yt-dlp imprime `YOUPLAYER_DURATION` sur stderr (`--no-simulate --print 'before_dl:…'` — `logtostderr` automatique quand la sortie par défaut est `-` ; stdout audio intact, détection premium conservée ; **jamais /dev/stderr** : socket du pipe → ENXIO) ; lignes fragmentées reconstituées (seul l'enfant courant compte), durée finie positive, état propre à chaque enfant ; **publication unique** par le candidat ayant réellement produit l'audio FFmpeg (jamais avant le repli final) ; `GET /audio/:streamId/status` expose `duration_seconds` (additif, total).
- **Client** : flux spécial — jamais la durée progressive ni la métadonnée catalogue ; **une seule** demande de statut au démarrage effectif (événement playing, garde d'identité, erreur silencieuse, pas de boucle) ; inconnu → temps écoulé + total « — », jauge 0 désactivée, **seek des deux jauges désactivé tant que non seekable** ; fichiers classiques : durée native et curseur normaux ; MediaSession utilise la même durée que l'UI (reprise = offset position uniquement).
- **Tests** : extraction fragmentée/publication unique/repli final ; client durée (flux vs fichier) et demande unique.

## 2026-12-18 — Seek dans le flux spécial

- **Route `POST /audio/:streamId/seek`** (auth + ownership) : position entière bornée [0 ; durée totale publiée[ (jamais la fin exacte), source confirmée obligatoire ; le manager **réutilise la source épinglée** du downloader qui a émis l'audio (aucune nouvelle résolution ni sonde, jamais un autre repli), même track/nextEnabled, `startPosition` via FFmpeg existant, durée confirmée pré-seedée ; référence **TTL** (120 s/session) du dernier flux fini — seek après fin de production, invalidé à next/remplacement/logout.
- **Client** : seek commun (`seekPlayer`) — natif seulement si la cible relative tombe dans un **range seekable réel**, sinon **POST unique en vol à l'événement `change`** (jamais l'input par pixel) ; **prévisualisation de scrubbing** (`streamSeekPreview` : les deux jauges affichent la cible — et la conservent pendant le glissement, timeupdate n'écrase plus) consommée/effacée au commit ; garde compte/génération/identité (owner normalisé null des deux côtés), pause tenue (`startSpecialPlayback(data, { playing })`), événements error/ended de l'ancien flux supprimés pendant le seek (verrou = ancien flux, jamais le nouveau), réponse périmée → stop du flux orphelin, refus → ancien flux conservé + notice « Impossible de changer la position. »
- **Tests** : source confirmée épinglée (permalink SC qui a émis l'audio, jamais la résolution initiale)/durée pré-seedée, refus (flux STARTING non confirmé, owner, fin exacte), TTL fini/invalidation (snapshot minimal, stop/next/remplacement/logout).
- **Note** : un flux spécial YouTube reste streamé au seek (source épinglée) — pas de bascule fichier.

## 2026-12-18 — Fiches YouTube/SoundCloud : rangées compactes garanties

- **Égalités de spécificité réglées** : les règles de fiche passent par `:is(#results-sc.is-profile, .youtube-channel-cards)` (poids d'un id) — elles battent désormais **toujours** les variantes mobiles des cartes ordinaires (`.video-card.track-card` display:block/padding, miniature 128px, copy padding, actions en pleine largeur `grid-column:1/-1; width:100%`).
- **Rangée = Spotify** : 46px/m1fr/auto, min-height 58px, fond discret, radius 8 ; miniature **46×46** (`max-height:none`, `aspect-ratio:1`) ; titre sans marge (14px/700), artiste 12px ; survol sans saut de carte ; actions **36px** desktop / **44px mobile** (3 actions SC = 144px, tiennent à 320px) ; `grid-column/width/margin` des actions et du bouton import rétablis explicitement.
- Aucun changement aux résultats non profil ni au JS.
- **Cache** : CSS versionné `?v=20261218-compact-profile`.

## 2026-12-18 — Fiche chaîne : header de recherche masqué (dédié seulement)

- **Décision corrigée** : seule la vue **dédiée** masque son gros header de recherche (`:has(#results-yt.channel-profile-open > .youtube-channel-hero)`, fiche réellement présente, rétabli au retour). La recherche **générale** garde à tout moment champ/filtres/Sources (`.spotify-topbar`/`.spotify-options` **non** masqués — masquage unifié retiré) ; collecte inchangée ; liens dédiés inchangés dans Paramètres > Recherches par service.
- **Cache** : CSS versionné `?v=20261218-restore-unified`.

## 2026-12-18 — Collecte YouTube : requête non demandée ≠ échec

- **Piège corrigé** : `Promise.all` nommé `[videoData, channelData]` — chaque promesse porte son catch (échec → `null`) ; une requête **non demandée reste `undefined`** (ne compte jamais comme réussite) ; `.items` lu seulement si tableau. Statut « YouTube indisponible » **seulement si aucune réponse demandée n'est valide** — réussite partielle (Tout : vidéo ok, channel en échec) = silencieux ; fin du faux « YouTube indisponible » en filtre Titres.
- **Tests** : appels/statuts pour vidéo seule, chaîne seule, partiel dans les deux sens, échec unique et total ; SC inchangé.
- Fake document du test étendu (`createElement` minimal).

## 2026-12-18 — Repli visiteur sur quota officiel (429)

- **Recherche (filtre explicite)** : 429 officiel → repli visiteur **une fois** (même filtre), aucun retry officiel ; **legacy** : repli **par branche** (vidéo/playlist), ordre legacy et filtre exclusions conservés ; **fiche chaîne** : vidéos en 429 → page publique (même enveloppe que la branche sans clé). Les erreurs autres que 429 restent des échecs 502 ; succès jamais routé vers le visiteur ; **aucune clé utilisateur dans le mode visiteur** (clé publique Innertube uniquement).
- **Tests** : fixture hybride officiel 429/pages visiteurs — filtre, legacy mixte, fiche chaîne, 403 → 502, succès sans appel visiteur.

## 2026-12-18 — Fiche chaîne sans clé : repli recherche quand la page détourne vers consent

- **Repli borné** (page `/videos` en échec — redirection consent, etc.) : au plus **une** recherche chaîne (l'identifiant UC lui-même → item exact avec **vrai avatar**) + **une** recherche vidéos du nom confirmé — chaîne et vidéos retenues seulement si **l'identifiant correspond exactement** (jamais une autre chaîne), dédup par vidéo, **jamais de topItems** pour des résultats de recherche ; sans item exact ou échec → **502 honnête** ; chaîne connue sans vidéo confirmée → `[]` valide + message clair.
- **Additif** : la route annonce `searchFallback: true` ; le front libelle la section **« Vidéos de la chaîne »** au repli (pas « récentes »). Aucun consent, aucun cookie ; contrat inchangé quand la page fonctionne.

## 2026-12-18 — Retour mobile et croix d'effacement

- **Retour mobile (web)** : swipe **bord gauche ≤ 40px** → droite (même seuil 90px que le grand lecteur, garde de direction) — priorités : overlay lecteur (son handler), file d'attente, **fiche inline ouverte** (bouton `data-profile-back` de la vue active : YT/SC), sinon la **vue précédente mémorisée** (`viewHistory` max 20, pas de doublon, rien pendant un retour, retour = `activateSpotify/refreshLibrary` false → aucune re-requête) ; pile vide → rien ; pile vidée à `showAuth` (jamais de retour vers l'écran de connexion) ; sliders/inputs/boutons exclus, multi-touch/touchcancel réinitialisés ; constante partagée `SWIPE_BACK_EDGE_PX` (track-gestures) — la rangée de file n'initie pas son swipe dans la bande sur mobile.
- **Croix d'effacement** (5 champs : unifié, YT, SC, bibliothèque, playlist) : bouton `type="button"` `aria-label`, caché champ vide, jamais soumis ; efface + invalide les requêtes en vol qui repeupleraient (unifié : `invalidateSearch` + `resetUnifiedSearch` ; YT : compteur ; SC : bump en conservant disponibilité ; bibliothèque : révision) + re-rendus existants + focus.
- **Cache** : CSS versionné `?v=20261218-mobile-back-clear`.

## 2026-12-18 — Retour mobile et croix d'effacement (revue)

- **Croix = effacement réel** : unifié (`clearSearch` : requête annulée, résultats/chargement vidés, héros fermé via callback, état collection réinitialisé — filtres/options/cible/cases conservés), YT (résultats → écran d'accueil + révision), SC (résultats/statut vidés, **disponibilité conservée**), bibliothèque (aperçu « recherche titres » effacé **seulement si aucune playlist ouverte**), playlist (filtrage local). **Croix fantôme impossible** (`:has(input:placeholder-shown)` + `[hidden]`, × natif WebKit retiré) ; padding-right assez spécifique ; croix **hors label** bibliothèque.
- **Retour sans jamais rempiler** : `returnToView(target)` (consomme la pile si la cible est déjà la dernière entrée, sinon `recordHistory: false`) — utilisé par les boutons des fiches YT/SC ; les vues de données (playlist/admin) peuvent s'actualiser au retour (aucune promesse « zéro requête » absolue).
- **Swipe** : écran de connexion et **modales** protégés ; bande de bord réservée au **toucher** seulement (`pointerType === 'touch'`) ; Spotify inline : détail visible refermé d'abord, puis **fiche (playlist/album/artiste) ouverte après une recherche → retour à cette recherche** (`lastSearch` mémorisé, cases du sélecteur jamais relues ; contexte remis à zéro à l'effacement/logout/recherche).
- **Cache** : CSS versionné `?v=20261218-back-clear-review`.

## 2026-12-18 — Bibliothèque : fin du vide de ~170px au-dessus du champ

- **Cause** : `.library-search-field` était défini **deux fois** (grille correcte + redéfinition flex column) — le label enfant recevait `flex: 1 1 180px` et s'étirait (~170px de vide entre label et champ).
- **Correctif** : la redéfinition flex column est **supprimée** (la grille `gap: 6px` de l. 2999 reste seule) ; bureau et autres règles inchangés.
- **Cache** : CSS versionné `?v=20261218-library-gap-fix`.

## 2026-12-21 — Résolveur musical : suffixes promotionnels délimités

- **Rejet dur corrigé (cas « Ibiza », règle générale sans hardcode)** : les uploads YouTube enchaînent des segments promo délimités (`JuL Ft Jimmy Sax // IBIZA // Clip officiel // 2019`, cible publique oEmbed JBvZD3u0TU4) — le crédit artiste du titre (`JuL Ft Jimmy Sax` → `jul` via le split ft existant) était reconnu mais `IBIZA - Clip officiel - 2019` restait → **rejeté par le garde chiffres** (2019 vs aucun). **`stripPromotionalSuffix`** : depuis la FIN, retire les segments promo connus (`clip officiel`, `official video/audio`, `lyrics`, `visualizer`, `hd`, `4k`, `clip`) et une **année nue adjacente seulement dans la même chaîne promo** — une année seule (`Artiste - 2019`) ou un titre-année (`1984`) n'est jamais touché ; variants live/remix et garde durée intacts ; un uploader non-artiste (DORETDEPLATINE) jamais suffisant sans crédit titre ; appliqué après le split de crédit, avant les gardes chiffres/score. Tests : positif oEmbed réel, multi-promo, année seule rejetée, titre-année apparié, uploader seul rejeté, live+promo rejeté, durée décisive. **Limites** : la présence de la cible dans les surfaces de recherche n'est pas garantie ; pas d'override JSON, pas d'appel yt-dlp ajouté, pas de whitelist.

## 2026-12-20 — File « À suivre » : réordonnancement par appui long (#48)

- **Ordre explicite** : `POST /queue/reorder` (auth, proxy nginx) — positions 0-based de la file **affichée** (20 premiers), snapshot des ids affichés + currentId, cohérence stricte (409 si la file a changé, courant jamais déplacé) ; un vrai déplacement **efface le range « Lire ensuite »** (les prochains ajouts repassent en tête) ; la file non affichée, positions et doublons conservés (mapping par positions dans le list_order inversé, pas par id) ; ordre restauré si la sauvegarde échoue ; réponse = playback state.
- **Client** : verrou `queueEditPromise` + transitions synchronisées, préchargement invalidé **avant** le POST (l'ancien premier ne peut plus jouer pendant l'édition), garde compte/génération, conflit → resynchronisation, reprefetch du **nouveau** premier, jamais de lecture.
- **Geste partagé** (bureau + tiroir) : appui long ~350 ms sans mouvement (souris et touch séparés ; touch move non passif, `preventDefault` **après** activation seulement — le scroll natif reste possible avant), annulation multi-touch/cancel/détachement, clics artiste/liens supprimés après drag, accès clavier Alt+↑/↓, feedback visuel de drag.
- **Suivi du doigt corrigé** : le move tactile appelait `moveDrag(X, Y)` — l'offset suivait le X ; corrigé `moveDrag(clientY)` (souris déjà correcte). **Pas de bascule touch-action** (inefficace une fois le contact commencé — spec) ; scroll ordinaire préservé ; `.queue-track` : `user-select/callout` désactivés (l'appui long reste un geste, liens fonctionnels) ; **autoscroll** : le `scrollTop` du conteneur est **compensé** dans l'offset (rangée ancrée au doigt pendant le défilement). Test tactile : X fixe ≠ Y, offsets assertés à chaque move avant le touchend, pré-hold jamais preventDefault.
- **Android sans APK (cause concrète du drop inerte)** : le service natif publie un snapshot chaque seconde → **`renderUpcomingQueue` ne réassigne plus le DOM quand le markup rendu est identique** (cache par conteneur, état vide inclus, compteurs toujours à jour) — plus de rangée détachée en cours de drag ni d'ordre écrasé ; **`/queue/reorder`** : la mutation passe par le HTTP web (route absente de l'allowlist Java), puis **`/playback_state` passe par le pont** — le serverState natif est remis à jour et le publish périodique n'écrase plus l'ordre ; réponse fraîche adoptée seulement si exploitable.
- **Contrôleur** : 409/404 → **retour inline** au-dessus de chaque liste (`p.muted[data-queue-reorder-status][role=status]`, bureau + tiroir) d'après `lastApiError.status` **avant** la resync (« la file vient de changer » / « mets à jour le serveur »), succès → « File mise à jour. » ; plus aucun toast d'erreur sur ce chemin ; jamais de retry de mutation en aveugle.
- **Tests VM** : DOM conservé sur file identique ; pont (POST web → GET natif → fraîcheur adoptée, erreurs du POST jamais réinjectées dans un autre compte) ; serveur 3→1 + ancien `prefetched_next` rejeté + next réel prend le nouveau premier + courant stable + cohérence 409/400 ; client POST/invalide/resync.
- **Aucun changement APK requis** : tout passe côté serveur/web (DOM conservé + pont `/playback_state`), le transport natif reste inchangé.
- **Échec du drop observable dans Chrome réel (preuves coordinateur : assets servis identiques au local, route nginx 401 sans cookie → image à jour, H1 écartée)** : le geste expose `onCancel(reason)` — `touchcancel`/`touchend` sans correspondance **après activation** → statut « Geste interrompu par le navigateur. Réessaie. » + `console.warn('[queue-reorder] touchcancel')` (sans données personnelles) ; drop sans déplacement → « Déplacement insuffisant : aucun changement. » ; drop réel → « Enregistrement de la file… » puis résultat. Le contrôleur affiche désormais **tous** les retours silencieux (changement de morceau en cours, transition en attente, compte/courant changés) avant son `return` + `console.warn` non sensible ; 404/409/succès inchangés. Aucune purge de transitions, contrat inchangé, pas d'APK.
- **Fin de geste tactile jamais perdue (correctif « touchend perdu », user autorisé)** : APRÈS le hold seulement, la fin du geste est aussi écoutée en **capture au document** (`touchend`/`touchcancel`/`visibilitychange`) — enregistrés à l'activation, **retirés dans `cancel()`** (aucune écoute globale permanente) ; un **touchend dérouté hors de la rangée** fait donc le drop géométrique ; la capture traite **avant** la bulle de la rangée et neutralise `drag` → **jamais de double drop** ; `touchcancel`/fin d'un **autre doigt ignorés** (`changedTouches` fait foi, annulation sans info fiable) ; une **cible détachée** ne traverse jamais le document (spec) — ce cas reste servi par les listeners de la rangée (`lost-row`). **Watchdog d'inactivité** (10s, option `watchdogMs` pour les tests) : réarmé à chaque mouvement, expiration → statut « Geste interrompu. » + annulation — **JAMAIS de drop automatique/non prouvé** ; **page cachée** pendant le geste → annulation visible. Document absent (vm/tests) : dégradation sûre (`globalThis.document?`), zéro exception ; **point 3 (surlignage) non traité**, cleanup existant inchangé. Tests : faux document avec restore global, double livraison, autre identifiant, watchdog/réarmement, page cachée, document absent.
- **Lostpointercapture tactile ignoré (trace WebView user : pointerup tactile → capture perdue → touchend)** : la WebView libère la capture au pointerup AVANT le touchend — le handler annulait le drag actif et le touchend suivant voyait `!drag` → **drop perdu** ; désormais `lostpointercapture` ignore le geste TACTILE (fin gouvernée par touchend/touchcancel + capture documentaire + watchdog) et conserve la SOURIS (jamais un drop ambigu), un autre `pointerId` étant ignoré quand l'information existe. Test de la séquence WebView EXACTE (pointerup touch ignoré → lost-capture ignoré → touchend → un seul drop, aucun onCancel, écoutes documentaires nettoyées) + souris (même pointeur annule, autre pointeur ignoré, drop normal ensuite).
- **La POCHETTE devient la poignée de drag tactile (demande user « depuis les photos on puisse bouger les musiques », sans les points)** : dans « À suivre » (desktop + tiroir), le bouton poignée accessible (44×44, `aria-label` avec le titre échappé, focus visible) **enveloppe la pochette ou son placeholder** (`touch-action: none` fixé avant le contact — toujours efficace) ; **les points décoratifs sont supprimés** ; `draggable="false"` sur l'image (drag natif d'image exclu, `dragstart` déjà prévenu) ; **souris : rangée entière inchangée**, **clavier : Alt+↑/↓ depuis la pochette focalisée**, **scroll natif** sur titre/métadonnées ; gesture/clavier **inchangés** (même classe `queue-reorder-handle`). **Playlist « En cours » hors scope** (réordonner la playlist vs la file : non tranché). Point 3 surlignage : untouched. CSS `?v=20261221-cover-drag`.
- **Partition stable de « En cours » (retour user : le courant coincé au milieu)** — `projectedPlaylistTracks()` produit désormais **trois groupes** : `[ …hors file (ordre source)…, …COURANT…, …file contiguë dans l'ordre de lecture optimiste… ]` — ex. user : source `[0,1,2,6,3,5,4]`, file `[2,6,3,4]`, courant 5 → **`[0,1,5,2,6,3,4]`** ; ids de file **inconnus de la source ignorés temporairement** (le refresh discret les ramène — plus de fallback global de toute la liste) ; doublons dédupliqués, courant exclu du bloc (défensif), absent de la source = pas de section courant ; **fonction pure** (zéro réseau), `playlistTracks`/playlist persistée jamais mutés ; la partition suit le changement de courant (signature → re-rendu), la recherche filtre après partition, REPRO 1 geste/1 POST inchangé ; point 3 interdit/untouched.
- **« En cours » se synchronise aux ajouts (root cause : `fetchPlaylist` jamais rappelé après un add)** — `checkSessionPlaylistSync()` (appelé par `refreshPlaylistQueueProjection`, donc à chaque état, AVANT le court-circuit de signature) : un id de file **absent de `playlistTracks`** → **UN SEUL GET `/playlist` discret** par NOUVEAU jeu d'ids manquants (clé retenue — jamais de boucle si la réponse ne l'inclut pas, jamais à chaque snapshot) ; **`refreshSessionPlaylistQuietly()`** : jamais « Chargement... » ni `fetchPlaylist` (qui peut démarrer nextSong), **aucune lecture lancée**, vue inactive = 0 GET (rechargée à l'ouverture), **un seul en vol** (ajouts rapprochés → une passe finale enchaînée), adoption seulement si compte/génération + `playlistLoadRevision` + révision du refresh inchangés (réponses tardives après un fetchPlaylist complet, changement de playlist ou de compte ignorées) ; à l'adoption : `playlistTracks` remplacé (objets session, `__sessionIndex` préservés) + re-projection discrète (signature invalidée) — l'ajout rejoint la liste projetée, scroll/pagination/recherche conservés. Déclenchement couvre aussi les ajouts d'un autre client/Android ; **limites** : 1 GET par jeu d'ajouts (vue active seulement), un id que /playlist ne renvoie pas reste retenu sans re-demande.
- **« En cours » vide corrigé (root cause vérifiée)** : `renderPlaylistTracks` appelait **`this.bindQueueReorder`** — méthode **absente de l'App** (player-view.js importe le symbole, playlist-view non) → TypeError sur la première rangée DANS `appendPage` (après `innerHTML = ''`) → liste vide. **Fix minimal** : `import { bindQueueReorder } from './track-gestures.js';` + **appel direct** (même pattern que player-view). **Test de régression** : rendu réel de `renderPlaylistTracks` sur DOM mocké (createElement/createDocumentFragment posés sur le contexte vm, restaurés) → 3 rangées créées et attachées, fragment appendu, markup poignée photo présent, liste jamais laissée vide — échouait avant le fix.
- **« En cours » : la photo sert au même geste, pour l'ORDRE DE LECTURE seulement (demande user clarifiée)** — dans `#playlist-list` (rich display), la pochette (ou placeholder) est la même poignée accessible (`touch-action: none` précontact, `draggable="false"`, tooltip honnête « change l'ordre de lecture, pas la playlist ») ; **candidats = rangées rendues présentes dans les 20 prochains** (`eligibleRows` recalculé à chaque geste, non-candidats : jamais de hold/drag/clavier) ; **mapping `mapPlaylistDropToQueue`** : source et ancre présents et **uniques** dans la file (courant/historique exclus de fait), identité → « Déplacement insuffisant » sans POST, hors file → « Ce titre n'est pas dans les prochains morceaux. » sans POST ; puis `reorderQueueTracks({from,to,snapshot})` existant. **La liste En cours ne se réordonne JAMAIS visuellement** (playlist persistante intacte), **À suivre se met à jour immédiatement** + statut ; **tap pochette = lecture préservé** (bulle `.song-main`), likes/roue/swipe/recherche/pagination inchangés ; **mode simple : aucune fausse poignée**. Point 3 untouched ; pas de mutation serveur/App.
- **Revue En cours corrigée** : (1) mapping testé par JSON normalisé (cross-realm vm) ; (2) **éligibilité avant contact** : classe `queue-reorder-eligible` posée/retirée sur les poignées En cours à chaque `updatePlaybackUi`, après rendu optimiste, premier rendu et **pagination** — hors file : `touch-action: pan-y` (photo = photo, scrollable), `cursor: default`, **`tabIndex -1`** (non focalisable), `aria-disabled` + titre « Hors des prochains morceaux… » ; dans la file : active + tooltip lecture ; **zéro re-render DOM** (test 2 changements d'état) ; (3) **`mapPlaylistDropToQueue` passe par `optimisticQueueModel()`** — un drop En cours après un drop file rapide n'est plus périmé (snapshot = modèle, validation stricte passée, test 2 POST) ; (4) visuels de drag transitoires pour les rangées En cours (`.playlist-item.queue-reorder-target/-dragging` — nouvelles classes, **point 3 surlignage persistant intact**) ; bump `?v=20261221-en-cours-queue-eligibility`.
- **« En cours » se réordonne VISUELLEMENT au drop (choix user explicite) — projection véridique** : `projectedPlaylistTracks()` place les candidates (20 prochains, IDs uniques du **modèle optimiste**) dans **leurs slots d'origine dans l'ordre de LECTURE** ; courant/historique/hors-file gardent leur slot ; **`playlistTracks` et la playlist persistée jamais mutés** ; fallback ordre source si file vide/id inconnu ; **recherche filtrée APRÈS projection**, pagination/likes/clic par id préservés ; **cache par signature** (ids projetés + recherche + riche + révision) — les snapshots périodiques inchangés ne relancent jamais `renderTrackPages` ; **différée pendant un drag actif**, flush au drop/cancel ; **scrollTop préservé** et **repagination au niveau déjà chargé** (jamais réduit à la 1ʳᵉ page) ; déclenchée au drop optimiste, à la confirmation/refresh et au rollback (l'ordre confirmé fait revenir les candidates à leurs slots) ; navigation après reload = file serveur → projection reconstituée. **Statut honnête net-zéro** : baseline posée au 1ᵉʳ mouvement de l'opération — si l'ordre confirmé final lui revient (mouvements qui s'annulent) → **« Aucun changement dans l'ordre de lecture. »** au lieu de « File mise à jour. », **sans jamais filtrer les POST** (2 vrais gestes = 2 POST) ; statut inline visible près de « En cours » (nouveau `p[role=status]` dans la colonne playlist, pas de bump CSS). Point 3 surlignage persistant : interdit/untouched ; pas d'installation/déploiement.
- **UI distinguée** : interruption navigateur ≠ garde contrôleur ≠ échec/succès POST — chaque état a son message inline au-dessus des listes ; le pré-hold (scroll ordinaire) ne signale rien.
- **Poignée de drag tactile (cause structurelle : `touch-action` est fixé au début du contact — MDN — et `preventDefault` des touchmove n'est pas garanti une fois le scroll réclamé — Chrome scrolling intervention ; la règle `touch-action:none` sur `.queue-reorder-dragging` était donc sans effet)** : chaque rangée de file gagne une **poignée visible** (`⠿` dessiné en CSS, `touch-action: none` fixé **avant** le contact) — le drag tactile part de la poignée et les touchmove restent **toujours cancelables** ; **le reste de la rangée garde le scroll natif vertical intégral** (un toucher hors poignée ne démarre jamais le hold ni le drag). Souris : appui long sur la rangée entière (poignée incluse) ; clavier : Alt+↑/↓ depuis la rangée **et depuis la poignée focalisée** (refusé sur les autres boutons). Cible tactile 32×44px, `aria-label` avec le titre échappé, focus visible. **Tradeoff assumé** : le drag tactile ne part plus de toute la rangée mais de la seule poignée (découvrabilité moindre, compensée par la poignée visible + title + label + souris/clavier inchangés) — en échange, zéro concurrence scroll/geste par construction, plus aucun touchcancel Chrome Android ni snap-back. CSS `?v=20261220-reorder-handle`.
- **Faux conflit « file vient de changer » après succès (rapport tester : drag persisté mais statut d'échec + UI tardive)** — **deux causes corrigées** : (1) **POST FIFO : mouvement confirmé puis suivant refusé (409)** → statut combiné **« Un déplacement enregistré, le suivant refusé : la file a changé. »** (compteur de mouvements confirmés de l'opération) au lieu du message d'échec trompeur ; l'ordre confirmé reste rendu (jamais de rollback en arrière) et **jamais de « File mise à jour. » pour un POST refusé**. (2) **GET /playback_state périmé** (parti AVANT un POST reorder réussi, résolvant après) → **époque de confirmation** (`queueReorderEpoch`, incrémentée seulement à l'adoption réussie, capturée avant l'attente du GET) : réponse ignorée **sans updatePlaybackUi ni prefetch** — l'ordre confirmé et le préchargement restent ; un GET initié **après** le succès reste adopté ; les états injectés explicitement ne passent pas par la garde ; la garde compte/génération préserve les refresh d'un changement de compte. Pas de version serveur (les snapshots natifs ne sont pas tous rejettés), point 3 untouched, pas de CSS/App/serveur.
- **Tests VM** : geste (no-op → `no-move`, touchcancel/touchend-mismatch signalés, pré-hold muet) ; transition bloquée → statut visible + zéro POST ; **2 drops avant résolution du 1ᵉʳ POST** (bodies recalculés + deux rendus optimistes) ; rollback 409/erreur ; compte changé (purge sans refresh) ; geste perdu (lost-row/pointercancel signalés) ; rendu différé pendant drag + rattrapage ; **succès confirmé puis 409 → statut combiné + ordre confirmé conservé** ; **GET périmé ignoré / GET après confirmation adopté**.
- **UX 1/2/4 du rapport émulateur (point 3 surlignage : volontairement NON traité)** — **modèle file source + optimisme** : le drop rend **immédiatement les deux vues** (bureau + tiroir) en réordonnant les objets de la file serveur confirmée — **sans `updatePlaybackUi` sur état spéculatif** (lecture/préchargement intacts) ; le mouvement est mémorisé par **identité** (`__sessionIndex` source + ancre = élément visé), pas par position. **Gestes rapprochés (2)** : POST FIFO dont `from/to`/snapshot sont **recalculés à chaque envoi dans l'ordre confirmé** (identifiant unique exigé, snapshot frais complet — jamais le snapshot du geste, périmé au second drop) ; rendu combiné instantané des drops en attente. **Conflits** : 409/erreur → rollback visuel sur la file confirmée + statut + resync, **jamais de retry aveugle** ; identifiants introuvables/ambigus ou lecture changée → annulation visible + refresh ; refresh concurrent (snapshot natif, enqueue) → base serveur adoptée puis mouvements non confirmés **re-joués** (même compte/génération seulement — purge sinon, jamais intercompte). **Drop perdu (4)** : rangée détachée en cours de drag, `pointercancel`/`lostpointercapture` après activation → statut visible + `console.warn` (le pré-hold/scroll reste muet) ; **un conteneur avec un drag actif n'est jamais réassigné** par un rendu périodique (markup différé, rattrapage au drop/cancel/rendu suivant, sans effacer l'état optimiste). Aucune modification style/`.queue-reorder-dragging`, serveur, App ni service Android ; conso background inchangée (les POST restent ponctuels, déclenchés par le geste).

## À vérifier au navigateur (coordinateur)

- Mobile 768px : nav en bas sans scroll horizontal, cibles 44px, contenu non masqué ; focus clavier/tactile.
- Mode `management-only` (admin) : session visible dans Paramètres, panneau réduit.
- Le look correspond aux références `index_test.html`/`style_test.css` (inchangées).
