import { LIKED_PLAYLIST, trackLikeKey, formatTrackTitle as formatTrackTitleValue,
    getTrackArtwork as getTrackArtworkValue, playlistEntries as playlistEntriesValue } from './client-utils.js';
import { artistLinksMarkup } from './artist-view.js';
// Appel DIRECT (même pattern que player-view.js) : bindQueueReorder n'est
// PAS une méthode de l'App — l'appeler via `this.` jette un TypeError au
// premier rendu et laisse « En cours » vide.
import { bindQueueReorder } from './track-gestures.js';

// Keep App as the receiver for paging, gestures and playback actions.
export const playlistView = {
    bindPlaylistRename() {
        this.playlistRenameButton = document.getElementById('playlist-rename');
        this.playlistRenameForm = document.getElementById('playlist-rename-form');
        const input = document.getElementById('playlist-rename-title');
        this.playlistRenameButton?.addEventListener('click', () => {
            const playlist = this.availablePlaylists.find(item => item.name === this.previewedPlaylist);
            if (!playlist || playlist.name === LIKED_PLAYLIST) return;
            this.playlistRenameForm.dataset.playlist = playlist.name;
            input.value = playlist.title;
            this.playlistRenameForm.hidden = false;
            input.focus();
            input.select();
        });
        document.getElementById('playlist-rename-cancel')?.addEventListener('click', () => {
            this.playlistRenameForm.hidden = true;
            this.playlistRenameButton.focus();
        });
        this.playlistRenameForm?.addEventListener('submit', async event => {
            event.preventDefault();
            const name = this.playlistRenameForm.dataset.playlist;
            const userId = this.currentUser?.id;
            const submit = this.playlistRenameForm.querySelector('[type="submit"]');
            submit.disabled = true;
            try {
                const result = await this.apiFetch('/playlist/rename', 'POST', { playlist: name, title: input.value });
                if (!result || userId !== this.currentUser?.id) return;
                this.playlistRenameForm.hidden = true;
                await this.fetchAvailablePlaylists();
                if (userId !== this.currentUser?.id) return;
                if (this.playerState.currentTrack) this.updatePlayerDetails(this.playerState.currentTrack);
                const playlist = this.availablePlaylists.find(item => item.name === name);
                if (playlist && this.previewedPlaylist === name) {
                    await this.openPlaylistPreview(playlist);
                    this.playlistRenameButton.focus();
                }
                this.showNotice('Playlist renommée.');
            } finally { submit.disabled = false; }
        });
    },

    updatePlaylistRename(playlist) {
        if (this.playlistRenameButton) this.playlistRenameButton.hidden = !playlist?.name || playlist.name === LIKED_PLAYLIST;
        if (this.playlistRenameForm) this.playlistRenameForm.hidden = true;
    },

    playlistItemMarkup(item) {
        const title = this.escapeHtml(item.title || 'Titre inconnu');
        const artist = artistLinksMarkup(item);
        const album = this.escapeHtml(item.album || '');
        const cover = this.escapeHtml(item.albumCoverURL || item.thumbnail || '');

        if (!this.richPlaylistDisplay) {
            return `
                <div class="song-text">
                    <span class="song-title">${title}</span>
                    <span class="song-meta">${artist}</span>
                </div>
                ${this.likeButtonMarkup(item)}
                <button type="button" class="song-options" aria-label="Options du morceau" title="Options">⋯</button>
            `;
        }

        const metaParts = [artist, album].filter(Boolean).map(value => `<span>${value}</span>`).join('<span class="meta-separator">•</span>');
        const coverMarkup = cover
            ? `<img class="song-cover" src="${cover}" alt="" width="48" height="48" loading="lazy" decoding="async" draggable="false">`
            : `<div class="song-cover song-cover-placeholder" aria-hidden="true"></div>`;
        // La photo EST la poignée du même geste, mais pour l'ORDRE DE
        // LECTURE seulement (jamais la playlist persistée) : tap = lecture
        // (bulle .song-main), maintenir-glisser = réordonner la file.
        const handleMarkup = `<button type="button" class="queue-reorder-handle queue-reorder-cover playlist-cover-handle" aria-label="Changer l'ordre de lecture de ${title}" title="Maintenir puis glisser : change l'ordre de lecture, pas la playlist">${coverMarkup}</button>`;

        return `
            <div class="song-main">
                ${handleMarkup}
                <div class="song-text">
                    <span class="song-title">${title}</span>
                    <span class="song-meta">${metaParts || '&nbsp;'}</span>
                </div>
            </div>
            ${this.likeButtonMarkup(item)}
                <button type="button" class="song-options" aria-label="Options du morceau" title="Options">⋯</button>
        `;
    },

    formatTrackTitle(track) {
        return formatTrackTitleValue(track);
    },

    getTrackArtwork(track) {
        return getTrackArtworkValue(track, window.location.origin);
    },

    playlistEntries(playlists) {
        return playlistEntriesValue(playlists);
    },

    playlistCoverMarkup(playlist) {
        const image = playlist?.image || '';
        if (!image) {
            return '<div class="playlist-cover playlist-cover-placeholder"></div>';
        }

        return `<img class="playlist-cover" src="${this.escapeHtml(image)}" alt="">`;
    },

    playlistOptionMarkup(playlist) {
        return `<option value="${this.escapeHtml(playlist.name)}">${this.escapeHtml(playlist.title)}</option>`;
    },

    playlistPickerButtonMarkup(playlist) {
        return `<button type="button" data-playlist="${this.escapeHtml(playlist.name)}">${this.escapeHtml(playlist.title)}</button>`;
    },

    playlistPreviewTrackMarkup(item, index) {
        const title = this.escapeHtml(item.title || item.name || 'Titre inconnu');
        const metaParts = [artistLinksMarkup(item), ...[item.album, item.__libraryPlaylist?.title].filter(Boolean).map(value => this.escapeHtml(value))].filter(Boolean);
        const meta = metaParts.join(' • ') || this.escapeHtml(item.type || '');
        const cover = this.escapeHtml(item.albumCoverURL || item.thumbnail || '');
        const coverMarkup = cover
            ? `<img class="queue-cover" src="${cover}" alt="" width="42" height="42" loading="lazy">`
            : '<div class="queue-cover queue-cover-placeholder"></div>';

        return `
            <li class="playlist-preview-track" data-preview-index="${index}" tabindex="0" aria-label="Lire ${title}">
                ${coverMarkup}
                <div class="queue-text">
                    <span class="queue-title">${title}</span>
                    <span class="queue-meta">${meta || '&nbsp;'}</span>
                </div>
                <div class="playlist-preview-actions">
                    ${this.likeButtonMarkup(item)}
                    <button type="button" class="song-options" aria-label="Options pour ${title}" title="Options">⋯</button>
                </div>
            </li>
        `;
    },

    renderPlaylistPreview(playlist, tracks = []) {
        if (!this.playlistPreviewList) return;
        this.updatePlaylistRename(playlist);

        const title = playlist?.title || String(playlist?.name || '').replace(/\.json$/i, '') || 'Aperçu';
        const safeTracks = Array.isArray(tracks) ? tracks : [];
        const countLabel = `${safeTracks.length} titre${safeTracks.length > 1 ? 's' : ''}`;

        if (this.playlistPreviewTitle) this.playlistPreviewTitle.innerText = title;
        if (this.playlistPreviewCount) this.playlistPreviewCount.innerText = countLabel;

        if (!safeTracks.length) {
            this.clearTrackPageScrolling(this.playlistPreviewList);
            this.playlistPreviewList.innerHTML = '<li class="playlist-preview-empty">Playlist vide</li>';
            return;
        }
        this.renderTrackPages(this.playlistPreviewList, safeTracks, (track, index) => {
            const template = document.createElement('template');
            template.innerHTML = this.playlistPreviewTrackMarkup(track, index);
            const row = template.content.firstElementChild;
            const sourcePlaylist = track.__libraryPlaylist || playlist;
            const previewRequest = {
                previewPlaylist: sourcePlaylist.name, previewIndex: track.__playlistIndex, key: trackLikeKey(track)
            };
            this.bindQueueSwipe(row, previewRequest);
            row.addEventListener('click', event => {
                if (event.target.closest('button')) return;
                void this.enqueueNextSong(previewRequest, { playNow: true });
            });
            row.addEventListener('keydown', event => {
                if (event.target !== row || !['Enter', ' '].includes(event.key)) return;
                event.preventDefault();
                void this.enqueueNextSong(previewRequest, { playNow: true });
            });
            row.querySelector('.song-like')?.addEventListener('click', event => {
                event.stopPropagation();
                void this.togglePreviewLike(sourcePlaylist.name, track);
            });
            row.querySelector('.song-options')?.addEventListener('click', event => {
                event.stopPropagation();
                this.openSongActionMenu(event.currentTarget, track, { previewPlaylist: sourcePlaylist });
            });
            return row;
        });
    },

    clearTrackPageScrolling(container) {
        this.trackPageCleanups?.get(container)?.();
        this.trackPageCleanups?.delete(container);
    },

    renderTrackPages(container, tracks, renderRow) {
        this.clearTrackPageScrolling(container);
        container.innerHTML = '';
        let offset = 0;
        const appendPage = () => {
            container.querySelector('.track-list-more')?.remove();
            const fragment = document.createDocumentFragment();
            const end = Math.min(offset + 60, tracks.length);
            for (; offset < end; offset++) fragment.appendChild(renderRow(tracks[offset], offset));
            if (offset < tracks.length) {
                const more = document.createElement('li');
                more.className = 'track-list-more';
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'btn-small';
                button.textContent = `Afficher la suite (${offset} / ${tracks.length})`;
                button.addEventListener('click', appendPage);
                more.appendChild(button);
                fragment.appendChild(more);
            }
            container.appendChild(fragment);
            if (offset >= tracks.length) this.clearTrackPageScrolling(container);
            if (container === this.playlistContainer) {
                this.setCurrentHighlight(this.currentId);
                // Les rangées paginées reçoivent leur éligibilité avant contact.
                this.refreshPlaylistHandleEligibility();
            }
        };
        appendPage();
        if (offset >= tracks.length) return;

        const page = container.ownerDocument;
        const loadAtBottom = () => {
            if (!container.isConnected || !container.getClientRects().length || offset >= tracks.length) return;
            const more = container.querySelector('.track-list-more');
            if (!more) return;
            // Sur mobile, la vue parente defile ; sur ordinateur, l'apercu peut defiler seul.
            let scroller = container;
            while (scroller && !(scroller.clientHeight > 0 && scroller.scrollHeight > scroller.clientHeight + 1
                && /auto|scroll/.test(page.defaultView.getComputedStyle(scroller).overflowY))) {
                scroller = scroller.parentElement;
            }
            if (!scroller) return;
            const bottom = Math.min(scroller.getBoundingClientRect().bottom, page.defaultView.innerHeight);
            if (more.getBoundingClientRect().top <= bottom + 80) appendPage();
        };
        const positions = new WeakMap();
        for (let element = container; element; element = element.parentElement) {
            positions.set(element, element.scrollTop);
        }
        const onScroll = event => {
            const scroller = event.target === page ? page.scrollingElement : event.target;
            if (scroller !== container && !scroller?.contains?.(container)) return;
            const previous = positions.get(scroller) ?? 0;
            positions.set(scroller, scroller.scrollTop);
            if (scroller.scrollTop > previous) loadAtBottom();
        };
        const onWheel = event => { if (event.deltaY > 0) loadAtBottom(); };
        let touchY = null;
        const onTouchStart = event => { touchY = event.touches[0]?.clientY ?? null; };
        const onTouchMove = event => {
            const nextY = event.touches[0]?.clientY ?? null;
            if (touchY !== null && nextY !== null && nextY < touchY) loadAtBottom();
            touchY = nextY;
        };
        page.addEventListener('scroll', onScroll, { capture: true, passive: true });
        container.addEventListener('wheel', onWheel, { passive: true });
        container.addEventListener('touchstart', onTouchStart, { passive: true });
        container.addEventListener('touchmove', onTouchMove, { passive: true });
        this.trackPageCleanups ??= new WeakMap();
        this.trackPageCleanups.set(container, () => {
            page.removeEventListener('scroll', onScroll, true);
            container.removeEventListener('wheel', onWheel);
            container.removeEventListener('touchstart', onTouchStart);
            container.removeEventListener('touchmove', onTouchMove);
        });
    },

    async togglePreviewLike(playlistName, track, liked = !this.likedKeys.has(trackLikeKey(track))) {
        const key = trackLikeKey(track);
        if (!key || this.likeBusy || !Number.isInteger(track.__playlistIndex)) return;
        const userId = this.currentUser?.id;
        this.likeBusy = true;
        this.likesRevision++;
        this.renderLikeButtons();
        try {
            const data = await this.apiFetch('/liked_tracks', 'POST', {
                playlist: playlistName, index: track.__playlistIndex, key, liked
            });
            if (!data?.items || userId !== this.currentUser?.id) return;
            this.likedKeys = new Set(data.items.map(trackLikeKey));
            if (this.previewedPlaylist === LIKED_PLAYLIST) {
                await this.openPlaylistPreview({ name: LIKED_PLAYLIST, title: 'liked Youplayer' });
            }
        } finally {
            this.likeBusy = false;
            this.renderLikeButtons();
        }
    },

    async deletePreviewSong(playlist, track) {
        if (!Number.isInteger(track.__playlistIndex)) return;
        if (playlist.name === LIKED_PLAYLIST) {
            await this.togglePreviewLike(playlist.name, track, false);
            if (track.__libraryPlaylist) await this.searchLibraryTracks();
            return;
        }
        if (!confirm(`Supprimer "${track.title || 'cette musique'}" de la playlist ?`)) return;
        const result = await this.apiFetch('/delete_from_playlist', 'POST', {
            playlist: playlist.name, index: track.__playlistIndex, key: trackLikeKey(track)
        });
        if (!result) return;
        if (this.previewedPlaylist === playlist.name) await this.openPlaylistPreview(playlist);
        await this.fetchAvailablePlaylists();
        if (track.__libraryPlaylist) await this.searchLibraryTracks();
    },

    resetPlaylistPreview(countLabel = 'Aucune playlist ouverte') {
        this.updatePlaylistRename();
        this.previewedPlaylist = null;
        if (this.playlistPreviewTitle) this.playlistPreviewTitle.innerText = 'Aperçu';
        if (this.playlistPreviewCount) this.playlistPreviewCount.innerText = countLabel;
        if (this.playlistPreviewList) {
            this.clearTrackPageScrolling(this.playlistPreviewList);
            this.playlistPreviewList.innerHTML = '<li class="playlist-preview-empty">Aucune musique à afficher</li>';
        }
        this.markPreviewedPlaylist('');
    },

    markPreviewedPlaylist(playlistName) {
        const container = document.getElementById('playlists-container');
        if (!container) return;

        container.querySelectorAll('.playlist-selection-item').forEach((item) => {
            item.classList.toggle('is-previewed', item.dataset.playlist === playlistName);
        });
        // La barre latérale suit la même sélection (aria-current sur la rangée active).
        document.querySelectorAll('[data-sidebar-playlist]').forEach((button) => {
            const active = button.dataset.sidebarPlaylist === playlistName;
            button.classList.toggle('is-current', active);
            if (active) button.setAttribute('aria-current', 'true');
            else button.removeAttribute('aria-current');
        });
    },

    async openPlaylistPreview(playlist) {
        if (!playlist?.name || !this.playlistPreviewList) return;
        this.updatePlaylistRename();

        this.librarySearchRevision = (this.librarySearchRevision || 0) + 1;
        this.previewedPlaylist = playlist.name;
        const title = playlist.title || playlist.name.replace(/\.json$/i, '');
        if (this.playlistPreviewTitle) this.playlistPreviewTitle.innerText = title;
        if (this.playlistPreviewCount) this.playlistPreviewCount.innerText = 'Chargement...';
        this.clearTrackPageScrolling(this.playlistPreviewList);
        this.playlistPreviewList.innerHTML = '<li class="playlist-preview-empty">Chargement...</li>';
        this.markPreviewedPlaylist(playlist.name);

        const tracks = await this.apiFetch(`/playlist_preview?playlist=${encodeURIComponent(playlist.name)}`);
        if (this.previewedPlaylist !== playlist.name) return;
        if (!Array.isArray(tracks)) {
            if (this.playlistPreviewCount) this.playlistPreviewCount.innerText = 'Erreur';
            this.playlistPreviewList.innerHTML = '<li class="playlist-preview-empty">Impossible de charger cette playlist. <button type="button" class="btn-small">Réessayer</button></li>';
            this.playlistPreviewList.querySelector('button').onclick = () => this.openPlaylistPreview(playlist);
            return;
        }

        if (this.previewedPlaylist === playlist.name) {
            if (playlist.name === LIKED_PLAYLIST && !this.likeBusy) {
                this.likesRevision++;
                this.likedKeys = new Set(tracks.map(trackLikeKey));
                this.renderLikeButtons();
            }
            this.renderPlaylistPreview(playlist, tracks);
            if (playlist.name !== LIKED_PLAYLIST) void this.refreshLikes();
            // Complétion des anciens titres SoundCloud sans pochette :
            // déclenchée par cette consultation, ciblée (≤20) et auto-extinctive
            // — une fois le JSON complété, plus aucun appel n'est émis.
            void this.backfillSoundCloudPreviewArtworks(playlist, tracks);
        }
    },

    // Renseigne les jaquettes manquantes via le backfill serveur idempotent,
    // puis met à jour les rangées existantes sans re-rendre toute la liste.
    async backfillSoundCloudPreviewArtworks(playlist, tracks) {
        const pending = tracks.filter(track => track?.type === 'soundcloud'
            && !track.albumCoverURL && !track.thumbnail)
            .slice(0, 20)
            .map(track => ({
                playlist: playlist.name,
                index: track.__playlistIndex,
                key: trackLikeKey(track)
            }));
        if (pending.length === 0 || this.previewedPlaylist !== playlist.name) return;
        const response = await this.apiFetch('/soundcloud/artwork/backfill', 'POST', { items: pending }).catch(() => null);
        if (this.previewedPlaylist !== playlist.name || !Array.isArray(response?.results)) return;
        for (const result of response.results) {
            if (!result?.updated || typeof result.artwork !== 'string') continue;
            const row = this.playlistPreviewList?.querySelector(`[data-preview-index="${result.index}"]`);
            const placeholder = row?.querySelector('.queue-cover-placeholder');
            if (!placeholder) continue;
            const image = document.createElement('img');
            image.className = 'queue-cover';
            image.src = result.artwork;
            image.alt = '';
            image.width = 42;
            image.height = 42;
            image.loading = 'lazy';
            image.decoding = 'async';
            placeholder.replaceWith(image);
        }
    },

    // Éligibilité des poignées « En cours » AVANT tout contact : seules les
    // rangées présentes dans les 20 prochains morceaux reçoivent
    // `queue-reorder-eligible` (touch-action:none) ; les autres restent
    // scrollables (pan-y), non focalisables et annoncées hors file — mis à
    // jour à chaque état/rendu, SANS re-render du DOM.
    refreshPlaylistHandleEligibility() {
        if (!this.playlistContainer?.querySelectorAll) return;
        // Modèle optimiste (mouvements en attente inclus) ; repli sur l'état
        // confirmé si la méthode est absente (fixtures).
        const source = this.optimisticQueueModel
            ? this.optimisticQueueModel()
            : (this.lastPlaybackState?.queue || []);
        const queueIds = source
            .map(track => track?.__sessionIndex).filter(id => id != null);
        this.playlistContainer.querySelectorAll('.playlist-cover-handle').forEach((handle) => {
            const row = handle.closest?.('li[data-track-id]');
            const eligible = row != null && queueIds.includes(Number(row?.dataset.trackId));
            handle.classList.toggle('queue-reorder-eligible', eligible);
            handle.tabIndex = eligible ? 0 : -1;
            if (eligible) {
                handle.removeAttribute('aria-disabled');
                handle.setAttribute('title', "Maintenir puis glisser : change l'ordre de lecture, pas la playlist");
            } else {
                handle.setAttribute('aria-disabled', 'true');
                handle.setAttribute('title', "Hors des prochains morceaux : l'ordre de lecture ne peut pas être changé depuis ce titre");
            }
        });
    },

    // Projection VÉRIDIQUE de « En cours » en TROIS GROUPES STABLES :
    //   [ …hors file/courant/historique (ordre source)…, …COURANT…, …FILE… ]
    // — le bloc de file est CONTIGU et suit l'ORDRE DE LECTURE optimiste ;
    // playlistTracks et la playlist persistée ne sont JAMAIS mutés
    // (objets source conservés — likes/menu/clic par id) ; les ids de file
    // inconnus de la source sont IGNORÉS temporairement (le refresh discret
    // les ramène — pas de fallback global) ; doublons de file dédupliqués ;
    // le courant est exclu du bloc (défensif) et absent de la source = pas
    // de section courant ; fonction PURE (zéro réseau, zéro effet lecture).
    projectedPlaylistTracks() {
        const source = Array.isArray(this.playlistTracks) ? this.playlistTracks : [];
        const queue = this.optimisticQueueModel?.() ?? [];
        const currentRaw = this.currentId ?? this.lastPlaybackState?.currentId ?? null;
        const currentKey = currentRaw == null ? null : String(currentRaw);
        const keyOf = value => value == null ? null : String(value);
        const seen = new Set();
        const queueIds = [];
        for (const id of queue.map(track => track?.__sessionIndex)) {
            const key = keyOf(id);
            if (key === null || seen.has(key) || key === currentKey) continue;
            seen.add(key);
            queueIds.push(id);
            if (queueIds.length >= 20) break; // contrat serveur : 20 seulement
        }
        if (queueIds.length === 0) return source.slice();
        const byId = new Map(source.map(track => [keyOf(track?.__sessionIndex), track]));
        const nonQueue = [], currentSection = [];
        for (const track of source) {
            const key = keyOf(track?.__sessionIndex);
            if (currentKey !== null && key === currentKey) { currentSection.push(track); continue; }
            if (key !== null && seen.has(key)) continue; // membre de la file : placé ci-dessous
            nonQueue.push(track);
        }
        // Le bloc de file suit l'ORDRE DE LECTURE (queueIds), jamais l'ordre
        // source — c'était la cause des 3 échecs (substitution inverse).
        const queueBlock = queueIds
            .map(id => byId.get(keyOf(id)))
            .filter(Boolean);
        return [...nonQueue, ...currentSection, ...queueBlock];
    },

    // Signature de la projection : ids projetés + recherche + mode riche +
    // révision de chargement — les snapshots périodiques inchangés ne
    // relancent jamais renderTrackPages.
    computePlaylistProjectionSignature() {
        const search = (this.playlistSearchInput?.value || '').toLowerCase();
        return JSON.stringify([
            this.projectedPlaylistTracks().map(track => track?.__sessionIndex ?? null),
            search, this.richPlaylistDisplay === true, this.playlistLoadRevision || 0
        ]);
    },

    // Re-projection de « En cours » : SEULEMENT si la signature a changé ;
    // différée pendant un drag actif (flush au drop/cancel) ; scrollTop
    // préservé ; repagination au niveau déjà chargé (jamais réduire à la
    // première page).
    refreshPlaylistQueueProjection() {
        if (!this.playlistContainer) return;
        // Synchronisation d'ajouts vérifiée AVANT le court-circuit de
        // signature (un id manquant rend la projection IDENTIQUE — fallback
        // — sans jamais déclencher de re-rendu).
        this.checkSessionPlaylistSync();
        const signature = this.computePlaylistProjectionSignature();
        // Signature inchangée ET rien en attente : rien à faire. Une
        // projection DIFFÉRÉE (drag actif) re-rend même si la signature
        // n'a pas bougé depuis — la signature n'est consommée qu'au rendu
        // réel, jamais avant le check de drag (sinon le flush sauterait le
        // rendu et laisserait un DOM périmé).
        if (this.playlistProjectionSignature === signature && !this.playlistProjectionPending) return;
        if (this.playlistContainer.querySelector?.('.queue-reorder-dragging')) {
            this.playlistProjectionPending = true;
            return;
        }
        this.playlistProjectionPending = false;
        this.playlistProjectionSignature = signature;
        const previousLoaded = this.playlistContainer
            .querySelectorAll?.('li[data-track-id]')?.length ?? 0;
        const scrollTop = this.playlistContainer.scrollTop ?? 0;
        this.renderPlaylistTracks();
        if (this.playlistContainer) this.playlistContainer.scrollTop = scrollTop;
        // Repaginer : ne jamais réduire sous les pages déjà affichées.
        const targetPages = Math.ceil(previousLoaded / 60);
        for (let page = 1; page < targetPages; page++) {
            const moreButton = this.playlistContainer.querySelector?.('.track-list-more button');
            if (!moreButton) break;
            moreButton.click?.() ?? moreButton.dispatch?.('click', {});
        }
    },

    // Vue « En cours » active ? (garde sûre pour les faux DOM ; une vue
    // inactive sera rechargée par fetchPlaylist à l'ouverture — pas de GET).
    playlistViewActive() {
        const view = globalThis.document?.getElementById?.('view-playlist');
        return view?.classList?.contains?.('active') === true;
    },

    // Synchronisation d'ajouts de session : quand la file de lecture contient
    // un id ABSENT de « En cours » (ajout discovery, autre client, Android),
    // UN SEUL GET /playlist discret par NOUVEAU jeu d'ids manquants — jamais
    // à chaque snapshot périodique, jamais en boucle si /playlist ne l'inclut
    // pas (jeu retenu), jamais vue inactive.
    checkSessionPlaylistSync(force = false) {
        if (!Array.isArray(this.playlistTracks) || this.playlistTracks.length === 0) return;
        if (!this.playlistViewActive()) return;
        const queueIds = this.optimisticQueueModel
            ? this.optimisticQueueModel().map(track => track?.__sessionIndex)
            : (this.lastPlaybackState?.queue || []).map(track => track?.__sessionIndex);
        const known = new Set(this.playlistTracks.map(track => track?.__sessionIndex));
        const missing = [...new Set(queueIds.filter(id => id != null && !known.has(id)))]
            .sort((a, b) => a - b);
        if (missing.length === 0) {
            this.sessionPlaylistMissingKey = null;
            return;
        }
        const key = JSON.stringify(missing);
        // Jeu déjà demandé (même après une réponse sans ces ids) : retenu —
        // SAUF la passe finale (un refresh a été mis en attente pendant un
        // vol : il doit partir même si le check interne de l'adoption a déjà
        // renouvelé la clé).
        if (!force && this.sessionPlaylistMissingKey === key) return;
        this.sessionPlaylistMissingKey = key;
        this.refreshSessionPlaylistQuietly();
    },

    // GET /playlist DISCRET : jamais « Chargement... » ni fetchPlaylist
    // (qui peut démarrer nextSong) ; remplacement de playlistTracks SEULEMENT
    // si compte/génération, révision de chargement et révision du refresh
    // sont toujours les mêmes (réponses tardives après fetchPlaylist,
    // changement de playlist ou de compte ignorées) ; un seul en vol — les
    // ajouts rapprochés enchaînent une passe finale. Aucune lecture lancée.
    async refreshSessionPlaylistQuietly() {
        if (!Array.isArray(this.playlistTracks) || this.playlistTracks.length === 0) return;
        if (!this.playlistViewActive()) return;
        if (this.sessionPlaylistRefreshInFlight) {
            this.sessionPlaylistRefreshQueued = true;
            return;
        }
        const ownerId = this.currentUser?.id ?? null;
        const generation = this.accountPlaybackGeneration || 0;
        const loadRevision = this.playlistLoadRevision || 0;
        const myRevision = (this.sessionPlaylistRevision = (this.sessionPlaylistRevision || 0) + 1);
        this.sessionPlaylistRefreshInFlight = true;
        try {
            const data = await this.apiFetch('/playlist');
            const stale = (this.currentUser?.id ?? null) !== ownerId
                || (this.accountPlaybackGeneration || 0) !== generation
                || (this.playlistLoadRevision || 0) !== loadRevision
                || myRevision !== this.sessionPlaylistRevision;
            if (stale) return;
            if (!Array.isArray(data) || data.length === 0) return; // retenu
            this.playlistTracks = data.map((item, position) =>
                ({ ...item, __sessionIndex: item.__sessionIndex ?? position }));
            // La projection change (nouveaux ids connus) : re-projection discrète.
            this.playlistProjectionSignature = null;
            this.refreshPlaylistQueueProjection();
        } catch { /* silencieux : le jeu manquant reste retenu, sans boucle */ }
        finally {
            this.sessionPlaylistRefreshInFlight = false;
            if (this.sessionPlaylistRefreshQueued) {
                this.sessionPlaylistRefreshQueued = false;
                // Passe finale FORCÉE : la clé a pu être renouvelée par le
                // check interne de l'adoption pendant le vol.
                this.checkSessionPlaylistSync(true);
            }
        }
    },

    // --- AFFICHAGE DE LA PLAYLIST AVEC LA ROUE (⚙️) ---
    async fetchPlaylist() {
        const revision = ++this.playlistLoadRevision;
        this.playlistTracks = [];
        this.clearTrackPageScrolling(this.playlistContainer);
        this.playlistContainer.innerHTML = "Chargement de la playlist...";

        const data = await this.apiFetch("/playlist");
        if (revision !== this.playlistLoadRevision) return;

        if (!data || !Array.isArray(data)) {
            this.playlistContainer.innerHTML = '<li>Impossible de charger la lecture en cours. <button type="button" class="btn-small">Réessayer</button></li>';
            this.playlistContainer.querySelector('button').onclick = () => this.fetchPlaylist();
            return;
        }

        this.playlistTracks = data.map((item, position) => ({ ...item, __sessionIndex: item.__sessionIndex ?? position }));
        const onlyLikes = this.selectedPlaylists.length === 1 && this.selectedPlaylists[0] === LIKED_PLAYLIST;
        if (onlyLikes && !this.likeBusy) {
            this.likesRevision++;
            this.likedKeys = new Set(data.map(trackLikeKey));
            this.renderLikeButtons();
        }
        this.renderPlaylistTracks();
        if (!onlyLikes) void this.refreshLikes();
        await this.refreshPlaybackState();
        if (revision !== this.playlistLoadRevision) return;
        if (data.length && !this.playerBar.classList.contains('visible')) {
            await this.nextSong();
        }
    },

    renderPlaylistTracks() {
        // Ordre affiché = PROJECTION de l'ordre de lecture (substitution de
        // slots des upcoming) ; playlistTracks reste intègre ; la recherche
        // filtre APRÈS projection.
        const search = (this.playlistSearchInput?.value || '').toLowerCase();
        const tracks = this.projectedPlaylistTracks().filter(item => !search || [item.title, item.artist, item.album]
            .filter(Boolean).join(' ').toLowerCase().includes(search));
        if (!tracks.length) {
            this.clearTrackPageScrolling(this.playlistContainer);
            this.playlistContainer.innerHTML = search
                ? '<li>Aucun titre ne correspond à cette recherche.</li>'
                : '<li>Aucun titre dans la file. <button type="button" class="btn-small">Choisir une playlist</button></li>';
            const button = this.playlistContainer.querySelector('button');
            if (button) button.onclick = () => this.loadView('accueil');
            return;
        }
        this.renderTrackPages(this.playlistContainer, tracks, item => {
            const index = item.__sessionIndex;
            const li = document.createElement('li');
            li.id = index;
            li.dataset.trackId = index;

            li.className = this.richPlaylistDisplay ? 'playlist-item playlist-item-rich' : 'playlist-item';
            li.dataset.search = [item.title, item.artist, item.album].filter(Boolean).join(' ');
            li.innerHTML = this.playlistItemMarkup(item);
            this.bindQueueSwipe(li, index);
            // Photo = même geste, ORDRE DE LECTURE seulement : candidats =
            // rangées rendues présentes dans les 20 prochains (recalculé à
            // chaque geste) ; la liste En cours ne se réordonne JAMAIS
            // visuellement, la file (À suivre) se met à jour immédiatement.
            const queueIdsNow = () => {
                // Modèle optimiste (mouvements en attente inclus) — un drop
                // En cours pendant un drop file rapide reste juste ; repli
                // sur l'état confirmé si la méthode est absente (fixtures).
                const source = this.optimisticQueueModel
                    ? this.optimisticQueueModel()
                    : (this.lastPlaybackState?.queue || []);
                return source.map(track => track?.__sessionIndex).filter(id => id != null);
            };
            const eligibleRows = () => [...this.playlistContainer.querySelectorAll('li[data-track-id]')]
                .filter(candidate => queueIdsNow().includes(Number(candidate.dataset.trackId)));
            bindQueueReorder(li, {
                eligibleRows,
                snapshotOf: () => eligibleRows().map(candidate => Number(candidate.dataset.trackId)),
                onDrop: drop => {
                    const mapped = this.mapPlaylistDropToQueue(drop);
                    if (!mapped) return;
                    this.setQueueReorderStatus('Enregistrement de la file…');
                    void this.reorderQueueTracks(mapped);
                    // Rattrapage : rendu différé de la file + PROJECTION
                    // « En cours » (l'ordre de lecture y devient visible).
                    this.renderOptimisticQueue?.();
                },
                onCancel: reason => {
                    this.setQueueReorderStatus(reason === 'no-move'
                        ? 'Déplacement insuffisant : aucun changement.'
                        : 'Geste interrompu. Réessaie.');
                    // Fin du geste : flush de la projection différée éventuelle.
                    this.refreshPlaylistQueueProjection?.();
                }
            });
            li.querySelector('.song-like')?.addEventListener('click', event => {
                event.stopPropagation();
                void this.toggleTrackLike({ ...item, __sessionIndex: index });
            });

            // 1. Clic sur le texte => Lance la musique
            const mainArea = li.querySelector('.song-main');
            if (mainArea) {
                mainArea.addEventListener('click', () => this.add_song_playlist(index));
            } else {
                li.querySelector('.song-title').addEventListener('click', () => {
                    this.add_song_playlist(index);
                });
            }

            // 2. Clic sur la roue => Ouvre la popup
            li.querySelector('.song-options').addEventListener('click', (e) => {
                e.stopPropagation(); // Empêche de lancer la musique en cliquant sur la roue
                this.openSongActionMenu(e.currentTarget, {
                    title: item.title,
                    url: item.url,
                    type: item.type,
                    artist: item.artist,
                    spotifyArtists: item.spotifyArtists,
                    album: item.album,
                    id: item.id,
                    albumCoverURL: item.albumCoverURL,
                    trackNumber: item.trackNumber,
                    __playlist: item.__playlist,
                    __playlistIndex: item.__playlistIndex,
                    __queueId: item.__queueId,
                    __sessionIndex: index
                });
            });

            return li;
        });
        // Éligibilité posée AVANT tout contact (premier rendu) ; la
        // signature de projection est à jour (le refresh n'y reviendra pas).
        this.refreshPlaylistHandleEligibility();
        this.playlistProjectionSignature = this.computePlaylistProjectionSignature();
    },

    async deleteSong(songData) {
        if (!songData.__playlist || !Number.isInteger(songData.__playlistIndex)) {
            this.showNotice("Impossible de supprimer cette musique.");
            return;
        }

        const title = songData.title || "cette musique";
        if (!confirm(`Supprimer "${title}" de la playlist ?`)) {
            return;
        }

        const success = await this.apiFetch("/delete_from_playlist", "POST", {
            playlist: songData.__playlist,
            index: songData.__playlistIndex
        });

        if (!success) {
            this.showNotice("Erreur lors de la suppression.");
            return;
        }

        if (this.currentId === String(songData.__sessionIndex) || this.currentId === songData.__sessionIndex) {
            this.currentId = null;
        }
        await this.fetchPlaylist();
    },

};
