import { LIKED_PLAYLIST, publicErrorMessage, trackLikeKey, spotifyTrackIdForSource, youtubeVideoIdForSource } from './client-utils.js';
import { artistLinksMarkup, soundcloudTrackPermalink } from './artist-view.js';

export function createDiscoveryView({ apiUrl: API_URL, fetchImpl = (...args) => fetch(...args) }) {
    return {
    closeSongActionMenu() {
        if (this.songActionMenu) {
            const anchor = this.songActionMenu.anchor;
            const hadFocus = this.songActionMenu.contains(document.activeElement);
            this.songActionMenu.remove();
            if (hadFocus) anchor?.focus();
            this.songActionMenu = null;
        }
    },

    openSongActionMenu(button, songData, { previewPlaylist = null, discovered = false, onPlay = null, allowDelete = true } = {}) {
        this.closeSongActionMenu();
        // Mode multi-sélection de la RECHERCHE : le ⋯ d'un morceau coché
        // ouvre le menu NORMAL — seule l'action « Ajouter à une playlist »
        // applique le GROUPE coché ; les autres actions restent individuelles.
        const group = this.spotifyExplorer?.groupAddPayloads?.(button) ?? null;
        const groupSize = Array.isArray(group?.multiAdd) ? group.multiAdd.length : 0;

        const manualSourceId = this.currentUser?.role === 'user' ? spotifyTrackIdForSource(songData) : null;
        const menu = document.createElement('div');
        menu.className = 'song-action-menu';
        menu.innerHTML = `
            <button type="button" data-action="play">Lire maintenant</button>
            <button type="button" data-action="next">Lire ensuite</button>
            <button type="button" data-action="add">Ajouter à une playlist${groupSize ? ` (${groupSize})` : ''}</button>
            ${discovered && songData.type === 'spotify' ? '<button type="button" data-action="open">Ouvrir dans Spotify</button>' : ''}
            ${manualSourceId ? '<button type="button" data-action="source">Changer la source</button>' : ''}
            ${!discovered && allowDelete !== false && (previewPlaylist || !songData.__queueId) ? '<button type="button" data-action="delete" class="danger">Supprimer</button>' : ''}
        `;

        const request = previewPlaylist
            ? { previewPlaylist: previewPlaylist.name, previewIndex: songData.__playlistIndex, key: trackLikeKey(songData) }
            : discovered ? songData : songData.__sessionIndex;
        menu.addEventListener('click', async (e) => {
            e.stopPropagation();
            const action = e.target.dataset.action;
            if (action === 'play' || action === 'next') {
                this.closeSongActionMenu();
                if (action === 'play' && onPlay) await onPlay();
                else await this.enqueueNextSong(request, { playNow: action === 'play' });
            }
            if (action === 'open') {
                this.closeSongActionMenu();
                window.open(songData.url, '_blank', 'noopener,noreferrer');
            }
            if (action === 'add') {
                this.closeSongActionMenu();
                // Mode multi : le GROUPE coché ; sinon le morceau individuel.
                this.openAddModal(group ?? songData);
            }
            if (action === 'source') {
                this.closeSongActionMenu();
                this.openSourceDialog(songData, manualSourceId);
            }
            if (action === 'delete') {
                this.closeSongActionMenu();
                if (previewPlaylist) await this.deletePreviewSong(previewPlaylist, songData);
                else await this.deleteSong(songData);
            }
        });

        document.body.appendChild(menu);
        const rect = button.getBoundingClientRect();
        const menuRect = menu.getBoundingClientRect();
        const top = Math.min(rect.bottom + 6, window.innerHeight - menuRect.height - 8);
        const left = Math.min(rect.right - menuRect.width, window.innerWidth - menuRect.width - 8);
        menu.style.top = `${Math.max(8, top)}px`;
        menu.style.left = `${Math.max(8, left)}px`;
        menu.anchor = button;
        this.songActionMenu = menu;
        menu.querySelector('button')?.focus();
    },

    closeSourceDialog() {
        const dialog = this.sourceDialog;
        if (!dialog) return;
        // Any in-flight callback becomes inert; the native close is never blocked.
        this.sourceDialogState = null;
        if (dialog.open) dialog.close();
    },

    setSourceDialogStatus(message = '') {
        const status = this.sourceDialog?.querySelector('[data-source-status]');
        if (status) status.textContent = message;
    },

    sourceOperationValid(state) {
        const dialog = this.sourceDialog;
        return Boolean(dialog?.open
            && state
            && this.sourceDialogState === state
            && state.userId != null
            && this.currentUser?.id === state.userId);
    },

    async openSourceDialog(songData, trackId) {
        this.closeSourceDialog();
        const dialog = document.getElementById('source-dialog');
        if (!dialog) return;
        this.sourceDialog = dialog;
        const state = { trackId, userId: this.currentUser?.id ?? null };
        this.sourceDialogState = state;
        const name = dialog.querySelector('[data-source-track-name]');
        if (name) name.textContent = songData?.title || songData?.name || 'Morceau Spotify';
        const input = dialog.querySelector('#source-url-input');
        if (input) input.value = '';
        dialog.querySelector('[data-source-reset]').hidden = true;
        const test = dialog.querySelector('[data-source-test]');
        if (test) test.setAttribute('href', '#');
        this.setSourceDialogStatus('Chargement de la source actuelle…');
        this.bindSourceDialog(dialog);
        if (typeof dialog.showModal === 'function') dialog.showModal();
        else dialog.setAttribute('open', '');
        state.pending = 'load';
        const stored = await this.apiFetch(`/playback/source/${encodeURIComponent(trackId)}`);
        state.pending = null;
        if (!this.sourceOperationValid(state)) return;
        if (stored === null) {
            this.setSourceDialogStatus('Source actuelle indisponible. Réessaie dans un instant.');
            return;
        }
        if (stored.url) {
            if (input) input.value = stored.url;
            dialog.querySelector('[data-source-reset]').hidden = false;
            this.setSourceDialogStatus('Une source manuelle est enregistrée pour ce morceau.');
        } else {
            this.setSourceDialogStatus('Recherche automatique active pour ce morceau.');
        }
    },

    bindSourceDialog(dialog) {
        if (dialog.dataset.sourceBound === '1') return;
        dialog.dataset.sourceBound = '1';
        const input = dialog.querySelector('#source-url-input');
        const resetButton = dialog.querySelector('[data-source-reset]');

        dialog.querySelector('[data-source-test]').addEventListener('click', event => {
            const videoId = youtubeVideoIdForSource(input?.value);
            if (!videoId) {
                event.preventDefault();
                this.setSourceDialogStatus('Colle un lien YouTube ou YouTube Music exact (watch?v=… ou youtu.be/…).');
                return;
            }
            // Only the canonical YouTube page opens in a new tab: nothing is
            // saved and no YouPlayer playback is touched.
            event.currentTarget.setAttribute('href', `https://www.youtube.com/watch?v=${videoId}`);
        });

        dialog.querySelector('[data-source-save]').addEventListener('click', async () => {
            const state = this.sourceDialogState;
            if (!this.sourceOperationValid(state) || state.pending) return;
            const videoId = youtubeVideoIdForSource(input?.value);
            if (!videoId) {
                this.setSourceDialogStatus('Lien invalide : utilise un lien YouTube ou YouTube Music exact.');
                return;
            }
            this.setSourceDialogStatus('Enregistrement…');
            state.pending = 'save';
            const response = await this.apiFetch(`/playback/source/${encodeURIComponent(state.trackId)}`, 'PUT', {
                url: input.value.trim()
            });
            state.pending = null;
            if (!this.sourceOperationValid(state)) return;
            if (!response) {
                this.setSourceDialogStatus('Enregistrement impossible. Réessaie dans un instant.');
                return;
            }
            input.value = response.url;
            resetButton.hidden = false;
            this.setSourceDialogStatus('Source manuelle enregistrée pour ce morceau.');
            this.clearNextTrackPrefetch();
            void this.refreshPlaybackState();
        });

        resetButton.addEventListener('click', async () => {
            const state = this.sourceDialogState;
            if (!this.sourceOperationValid(state) || state.pending) return;
            this.setSourceDialogStatus('Rétablissement…');
            state.pending = 'reset';
            const response = await this.apiFetch(`/playback/source/${encodeURIComponent(state.trackId)}`, 'DELETE', {});
            state.pending = null;
            if (!this.sourceOperationValid(state)) return;
            if (!response) {
                this.setSourceDialogStatus('Rétablissement impossible. Réessaie dans un instant.');
                return;
            }
            input.value = '';
            resetButton.hidden = true;
            this.setSourceDialogStatus('Recherche automatique rétablie pour ce morceau.');
            this.clearNextTrackPrefetch();
            void this.refreshPlaybackState();
        });

        dialog.addEventListener('close', () => {
            // In-flight callbacks become inert, but a dialog already reopened
            // keeps its fresh state: only a really closed one lets it go.
            if (!dialog.open) this.sourceDialogState = null;
        });
    },

    closeSpotifyActionMenu() {
        if (this.spotifyActionMenu) {
            this.spotifyActionMenu.remove();
            this.spotifyActionMenu = null;
        }
    },

    getSpotifyPlaylistUrl() {
        const url = (document.getElementById("query_spotify")?.value || "").trim();
        if (!url.includes("open.spotify.com/playlist/")) {
            this.showNotice("Colle d'abord un lien de playlist Spotify.");
            return "";
        }
        return url;
    },

    positionMenu(menu, anchor) {
        document.body.appendChild(menu);
        const rect = anchor.getBoundingClientRect();
        const menuRect = menu.getBoundingClientRect();
        const top = Math.min(rect.bottom + 6, window.innerHeight - menuRect.height - 8);
        const left = Math.min(rect.right - menuRect.width, window.innerWidth - menuRect.width - 8);
        menu.style.top = `${Math.max(8, top)}px`;
        menu.style.left = `${Math.max(8, left)}px`;
    },

    async openSpotifyActionMenu(anchor) {
        this.closeSpotifyActionMenu();

        const menu = document.createElement('div');
        menu.className = 'song-action-menu spotify-action-menu';
        menu.innerHTML = `
            <button type="button" data-action="create">Créer une playlist</button>
            <button type="button" data-action="append">Intégrer à une playlist</button>
        `;

        menu.addEventListener('click', async (e) => {
            e.stopPropagation();
            const action = e.target.dataset.action;
            if (action === 'create') {
                this.closeSpotifyActionMenu();
                await this.importSpotifyPlaylist();
            }
            if (action === 'append') {
                await this.openSpotifyPlaylistPicker(menu);
            }
        });

        this.positionMenu(menu, anchor);
        this.spotifyActionMenu = menu;
    },

    async openSpotifyPlaylistPicker(menu) {
        const playlists = await this.apiFetch('/playlist_summaries');
        if (!playlists) {
            this.showNotice(this.apiErrorMessage("Impossible de charger les playlists."));
            return;
        }

        const playlistEntries = this.playlistEntries(playlists).filter(item => item.name !== LIKED_PLAYLIST);
        menu.innerHTML = `
            <button type="button" data-action="back">Retour</button>
            ${playlistEntries.map((playlist) => this.playlistPickerButtonMarkup(playlist)).join('')}
        `;

        menu.onclick = async (e) => {
            e.stopPropagation();
            if (e.target.dataset.action === 'back') {
                this.closeSpotifyActionMenu();
                const button = document.getElementById('btn-spotify-playlist-actions');
                if (button) this.openSpotifyActionMenu(button);
                return;
            }
            if (e.target.dataset.playlist) {
                const playlist = e.target.dataset.playlist;
                this.closeSpotifyActionMenu();
                await this.importSpotifyPlaylist(playlist);
            }
        };
    },

    async importSpotifyPlaylist(playlist = null) {
        const url = this.getSpotifyPlaylistUrl();
        if (!url) return;

        const response = await this.apiFetch('/spotify_import_playlist', 'POST', { url, playlist });
        if (!response) {
            this.showNotice(this.apiErrorMessage("Erreur pendant l'import de la playlist Spotify."));
            return;
        }

        this.showNotice(`Playlist importée: ${response.playlist} (${response.count} titres)`);
        document.getElementById("query_spotify").value = "";
        this.fetchAvailablePlaylists();
    },

    async openYoutubePlaylistActionMenu(anchor, playlistData) {
        this.closeSongActionMenu();

        const menu = document.createElement('div');
        menu.className = 'song-action-menu';
        menu.innerHTML = `
            <button type="button" data-action="create">Créer une playlist</button>
            <button type="button" data-action="append">Intégrer à une playlist</button>
        `;

        menu.addEventListener('click', async (e) => {
            e.stopPropagation();
            const action = e.target.dataset.action;
            if (action === 'create') {
                this.closeSongActionMenu();
                await this.importYoutubePlaylist(playlistData);
            }
            if (action === 'append') {
                await this.openYoutubePlaylistPicker(menu, playlistData);
            }
        });

        this.positionMenu(menu, anchor);
        this.songActionMenu = menu;
    },

    async openYoutubePlaylistPicker(menu, playlistData) {
        const playlists = await this.apiFetch('/playlist_summaries');
        if (!playlists) {
            this.showNotice(this.apiErrorMessage("Impossible de charger les playlists."));
            return;
        }

        const playlistEntries = this.playlistEntries(playlists).filter(item => item.name !== LIKED_PLAYLIST);
        menu.innerHTML = `
            <button type="button" data-action="back">Retour</button>
            ${playlistEntries.map((playlist) => this.playlistPickerButtonMarkup(playlist)).join('')}
        `;

        menu.onclick = async (e) => {
            e.stopPropagation();
            if (e.target.dataset.action === 'back') {
                this.closeSongActionMenu();
                this.openYoutubePlaylistActionMenu(document.getElementById('btn-search-yt'), playlistData);
                return;
            }
            if (e.target.dataset.playlist) {
                this.closeSongActionMenu();
                await this.importYoutubePlaylist(playlistData, e.target.dataset.playlist);
            }
        };
    },

    async importYoutubePlaylist(playlistData, playlist = null) {
        const response = await this.apiFetch('/youtube_import_playlist', 'POST', {
            playlistId: playlistData.playlistId,
            title: playlistData.title,
            playlist
        });

        if (!response) {
            this.showNotice(this.apiErrorMessage("Erreur pendant l'import de la playlist YouTube."));
            return;
        }

        this.showNotice(`Playlist importée: ${response.playlist} (${response.count} titres)`);
        await this.fetchAvailablePlaylists();
    },

    // --- Dernière playlist d'ajout RÉUSSI (par compte, localStorage guardé) ---
    // Échecs, annulations et champs re-saisis ne changent jamais la
    // mémorisation ; l'admin/anonyme utilise la clé « local ».
    lastAddTargetKey() {
        return `addTargetPlaylist:${this.currentUser?.id ?? 'local'}`;
    },

    rememberLastAddTarget(playlistName, ownerId) {
        if (!playlistName) return;
        // Ne mémoriser que pour le compte de l'ajout : un changement de
        // compte pendant la requête (réponse tardive) ne fuit jamais la
        // sélection vers le stockage d'un autre utilisateur.
        if (ownerId !== undefined && (this.currentUser?.id ?? null) !== ownerId) return;
        try { window.localStorage.setItem(this.lastAddTargetKey(), String(playlistName)); }
        catch { /* stockage indisponible : aucune préselection, jamais bloquant */ }
    },

    lastAddTarget() {
        try { return window.localStorage.getItem(this.lastAddTargetKey()); }
        catch { return null; }
    },

    // --- LOGIQUE DE LA POPUP ---
    async openAddModal(songData) {
        this.songPendingAdd = songData;
        this.modal.style.display = 'flex';
        this.modalInputNew.value = ""; // On vide le champ au cas où
        const isLocalUpload = songData?.type === 'local' && Boolean(songData.file);
        this.modalLocalMetadata.hidden = !isLocalUpload || Boolean(songData?.multiAdd);
        this.modalLocalTitle.value = isLocalUpload ? songData.title || '' : '';
        this.modalLocalArtist.value = isLocalUpload ? songData.artist || '' : '';
        this.modalLocalArtwork.value = '';
        // Ajout GROUPÉ (multi-sélection de recherche) : le titre le dit.
        const groupSize = Array.isArray(songData?.multiAdd) ? songData.multiAdd.length : 0;
        const heading = this.modal?.querySelector?.('h3');
        if (heading) heading.textContent = groupSize
            ? `Ajouter ${groupSize} titres à une playlist`
            : 'Enregistrer la musique';

        // Révision : une réouverture pendant un fetch en vol n'est pas
        // écrasée par la réponse de l'ancienne ouverture.
        const revision = (this.addModalRevision = (this.addModalRevision || 0) + 1);

        // Récupération des playlists existantes pour la liste déroulante
        const playlists = await this.apiFetch('/playlist_summaries');
        if (revision !== this.addModalRevision || this.modal.style.display !== 'flex') return;

        const entries = playlists
            ? this.playlistEntries(playlists).filter(item => item.name !== LIKED_PLAYLIST)
            : [];
        this.modalSelect.innerHTML = entries.length
            ? entries.map((playlist) => this.playlistOptionMarkup(playlist))
            .join('')
            : '<option value="">Aucune playlist trouvée</option>';
        // Préselection du DERNIER AJOUT RÉUSSI (par compte) : seulement si
        // la playlist existe encore dans la liste fraîche (jamais supprimée/
        // renommée obsolète) ; à défaut, le défaut du HTML reste maître.
        const last = this.lastAddTarget();
        const finalName = last ? (last.endsWith('.json') ? last : `${last}.json`) : '';
        if (finalName && entries.some(item => item.name === finalName)) {
            this.modalSelect.value = finalName;
        }
    },

async confirmAddSong(playlistName) {
        if (!this.songPendingAdd) return;

        // On s'assure que le nom finit bien par .json
        const finalPlaylistName = playlistName.endsWith('.json') ? playlistName : `${playlistName}.json`;
        // Le compte de l'ajout est capturé AU DÉBUT : la mémorisation après
        // la réponse ne fuit jamais vers un compte changé entre-temps.
        const addOwnerId = this.currentUser?.id ?? null;

        // ----------------------------------------------------
        // CAS 0 : AJOUT GROUPÉ (multi-sélection de recherche) — les uploads
        // locaux n'y entrent jamais ; `/update_playlist` séquentiel dans
        // l'ordre visible, arrêt au PREMIER échec avec le compte exact, un
        // seul toast final, double confirmation impossible, mémoire du
        // dernier ajouter-to-une-playlist posée SEULEMENT si tout est passé.
        // ----------------------------------------------------
        if (Array.isArray(this.songPendingAdd.multiAdd) && this.songPendingAdd.multiAdd.length) {
            if (this.confirmAddBusy) return;
            this.confirmAddBusy = true;
            const items = this.songPendingAdd.multiAdd;
            let added = 0;
            try {
                for (const song of items) {
                    if ((this.currentUser?.id ?? null) !== addOwnerId) {
                        this.showNotice(`Ajout interrompu : ${added}/${items.length} (compte changé).`, true);
                        return;
                    }
                    try {
                        const response = await fetchImpl(`${API_URL}/update_playlist`, {
                            method: 'POST',
                            credentials: 'include',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ arg: { playlist: finalPlaylistName, song } })
                        });
                        if (!response.ok) {
                            this.showNotice(`Ajout interrompu : ${added}/${items.length}. ${await this.responseErrorMessage(response, "Erreur lors de l'ajout.")}`, true);
                            return;
                        }
                        added += 1;
                    } catch (error) {
                        this.showNotice(`Ajout interrompu : ${added}/${items.length}.`, true);
                        return;
                    }
                }
                this.showNotice(`${items.length} titres ajoutés à ${playlistName}.`);
                this.modal.style.display = 'none';
                this.rememberLastAddTarget(finalPlaylistName, addOwnerId);
            } finally {
                this.confirmAddBusy = false;
            }
            return;
        }

        // ----------------------------------------------------
        // CAS 1 : C'EST UN FICHIER LOCAL A UPLOADER
        // ----------------------------------------------------
        if (this.songPendingAdd.type === "local" && this.songPendingAdd.file) {
            const formData = new FormData();
            formData.append('file', this.songPendingAdd.file); // Le fichier audio
            formData.append('playlist', finalPlaylistName);    // Le nom de la playlist
            const title = this.modalLocalTitle.value.trim();
            if (!title) {
                this.showNotice('Indique un titre pour cette musique.', true);
                return;
            }
            formData.append('title', title);
            formData.append('artist', this.modalLocalArtist.value.trim());

            try {
                const artwork = this.modalLocalArtwork.files?.[0];
                if (artwork) formData.append('albumCoverURL', await this.localArtworkDataUrl(artwork));
                const response = await fetchImpl(`${API_URL}/upload_to_playlist`, {
                    method: 'POST',
                    credentials: 'include',
                    body: formData // Le navigateur gère le Content-Type tout seul
                });

                if (response.ok) {
                    this.showNotice(`Fichier envoyé et ajouté à ${playlistName}.`);
                    this.modal.style.display = 'none';
                    this.fileInput.value = ""; // On vide l'input
                    // Succès d'upload local : mémorise la destination (le
                    // compte doit toujours être celui de l'ajout).
                    this.rememberLastAddTarget(finalPlaylistName, addOwnerId);
                } else {
                    this.showNotice(await this.responseErrorMessage(response, "Erreur lors de l'envoi du fichier."));
                }
            } catch (error) {
                this.showNotice(error?.localMessage || publicErrorMessage(0), true);
            }
        }
        // ----------------------------------------------------
        // CAS 2 : C'EST YOUTUBE OU SPOTIFY (Texte/JSON)
        // ----------------------------------------------------
        else {
            const payload = {
                playlist: finalPlaylistName,
                song: this.songPendingAdd
            };

            try {
                const response = await fetchImpl(`${API_URL}/update_playlist`, {
                    method: 'POST',
                    credentials: 'include',

                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({arg:payload})
                });

                if (response.ok) {
                    this.showNotice('Ajouté avec succès.');
                    this.modal.style.display = 'none';
                    // Succès d'ajout distant : mémorise la destination (le
                    // compte doit toujours être celui de l'ajout).
                    this.rememberLastAddTarget(finalPlaylistName, addOwnerId);
                } else {
                    this.showNotice(await this.responseErrorMessage(response, "Erreur lors de l'ajout."));
                }
            } catch (e) {
                console.error("Erreur ajout web:", e);
                this.showNotice(publicErrorMessage(0), true);
            }
        }
    },

    async localArtworkDataUrl(file) {
        if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 8 * 1024 * 1024) {
            throw Object.assign(new Error('Image non prise en charge'), { localMessage: 'Choisis une image PNG, JPEG ou WebP de moins de 8 Mo.' });
        }
        const objectUrl = URL.createObjectURL(file);
        try {
            const image = new Image();
            image.src = objectUrl;
            await image.decode();
            const ratio = Math.min(1, 320 / Math.max(image.naturalWidth, image.naturalHeight));
            const canvas = document.createElement('canvas');
            canvas.width = Math.max(1, Math.round(image.naturalWidth * ratio));
            canvas.height = Math.max(1, Math.round(image.naturalHeight * ratio));
            canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
            const dataUrl = canvas.toDataURL('image/webp', 0.78);
            if (dataUrl.length > 175000) throw Object.assign(new Error('Image trop volumineuse'), { localMessage: 'Cette image reste trop volumineuse. Choisis-en une autre.' });
            return dataUrl;
        } catch (error) {
            if (error?.localMessage) throw error;
            throw Object.assign(new Error('Image illisible'), { localMessage: 'Cette image est illisible. Choisis-en une autre.' });
        } finally {
            URL.revokeObjectURL(objectUrl);
        }
    },

    // --- LOGIQUE DE VUE ---

	    async searchSpotify() {
	        const query = document.getElementById("query_spotify").value;
	        if (!query) return this.showNotice("Colle un lien Spotify.");

        if (query.includes("open.spotify.com/playlist/")) {
            const button = document.getElementById('btn-spotify-playlist-actions');
            if (button) {
                this.openSpotifyActionMenu(button);
            } else {
                await this.importSpotifyPlaylist();
            }
	            return;
	        }

	        if (!query.includes("open.spotify.com/track/")) {
	            this.showNotice("Colle un lien de piste ou de playlist Spotify.");
	            return;
	        }

	        const response = await this.apiFetch("/spotify_test", "POST", {
	            action: "track",
	            url: query
	        });
	        const track = response?.data;
	        if (!track) {
	            this.showNotice("Impossible de lire cette piste Spotify.");
	            return;
	        }

	        this.openAddModal({
	            title: track.name || "Titre inconnu",
	            artist: (track.artists || []).map((artist) => artist.name).filter(Boolean).join(", "),
            spotifyArtists: track.artists || [],
	            album: track.album?.name || "",
	            albumCoverURL: track.album?.images?.[0]?.url || "",
	            trackNumber: track.track_number || 0,
	            ...(Number(track.duration_ms) > 0 ? { duration_ms: track.duration_ms } : {}),
	            url: track.external_urls?.spotify || query,
	            type: "spotify"
	        });
	    },

    resetSoundCloudTab() {
        this.resetUnifiedSearch();
        this.soundcloudSearchState = null;
        this.soundcloudProfileProvenance = null;
        const input = document.getElementById('query_sc');
        const button = document.getElementById('btn-search-sc');
        const status = document.getElementById('soundcloud-status');
        const results = document.getElementById('results-sc');
        if (input) { input.value = ''; input.disabled = true; }
        if (button) button.disabled = true;
        if (status) status.textContent = '';
        if (results) {
            results.classList.remove('is-profile');
            results.replaceChildren();
            this.releaseTrackTitleScrolling(results);
        }
    },

    resetUnifiedSearch() {
        // La liste mélangée est pilotée par l'explorateur Spotify ; ce state
        // ne sert qu'à la garde compte/navigation des collectes externes.
        this.unifiedSearchState = null;
    },

    // Collecte asynchrone pour la recherche principale mélangée : cartes DOM
    // prêtes (mêmes producteurs que les vues dédiées), sans toucher au DOM
    // des résultats. Aucun observateur de titre n'est laissé sur un
    // conteneur temporaire. `sources` limite les services interrogés ;
    // `filter` choisit les requêtes YouTube (Titres = vidéo seul, Artistes =
    // chaîne seule, Tout = les deux en parallèle indépendantes).
    async collectExternalTracks(query, sources = null, filter = 'all') {
        const wanted = (provider) => !sources || sources.includes(provider);
        if (!query || (this.authEnabled !== false && !this.currentUser) || this.currentUser?.role === 'admin') return null;
        const youtubeWanted = wanted('youtube');
        const soundcloudWanted = wanted('soundcloud');
        if (!youtubeWanted && !soundcloudWanted) return null;
        // Une recherche ferme la fiche de chaîne (réponse périmée ignorée).
        this.closeYoutubeChannelProfile();
        const state = { account: this.currentUser?.id, revision: this.accountRevision };
        this.unifiedSearchState = state;
        const isCurrent = () => this.unifiedSearchState === state
            && this.currentUser?.id === state.account && this.accountRevision === state.revision;

        const collect = async (label, build) => {
            try {
                return await build(isCurrent);
            } catch {
                return isCurrent() ? { cards: [], status: `${label} indisponible` } : null;
            }
        };

        const [youtube, soundcloud] = await Promise.all([
            youtubeWanted ? collect('YouTube', async (isCurrent) => {
                // « Tout » : deux requêtes parallèles indépendantes — chaque
                // promesse porte son propre catch (échec -> null) ; une
                // requête NON demandée reste undefined (elle ne compte
                // JAMAIS comme une réussite). Cartes construites seulement
                // si les items sont un tableau ; « indisponible » ne sort
                // que si AUCUNE réponse demandée n'est valide (réussite
                // partielle = silencieux).
                const [videoData, channelData] = await Promise.all([
                    filter !== 'artists'
                        ? this.apiFetch('/send_search_youtube', 'POST', { arg: query, type: 'video' }).catch(() => null)
                        : undefined,
                    filter === 'all' || filter === 'artists'
                        ? this.apiFetch('/send_search_youtube', 'POST', { arg: query, type: 'channel' }).catch(() => null)
                        : undefined
                ]);
                if (!isCurrent()) return null;
                const videoOk = Array.isArray(videoData?.items);
                const channelOk = Array.isArray(channelData?.items);
                let cards = [];
                if (videoOk) {
                    const temp = document.createElement('div');
                    this.renderYoutubeResults(videoData, temp);
                    // Les cartes portent leurs propres listeners ; l'observateur
                    // de titre du conteneur temporaire est relâché ici.
                    this.releaseTrackTitleScrolling(temp);
                    cards = [...temp.querySelectorAll('.video-card')];
                }
                return {
                    cards,
                    channels: channelOk
                        ? channelData.items.filter(item => item?.id?.kind === 'youtube#channel')
                        : [],
                    status: videoOk || channelOk ? '' : 'YouTube indisponible'
                };
            }) : Promise.resolve(null),
            soundcloudWanted ? collect('SoundCloud', async (isCurrent) => {
                if (query.length > 120) {
                    return { cards: [], status: 'SoundCloud est limité à 120 caractères' };
                }
                const availability = await this.apiFetch('/soundcloud/status');
                if (!isCurrent()) return null;
                if (!availability) throw new Error('soundcloud');
                if (availability.enabled !== true) {
                    return { cards: [], status: 'SoundCloud non activé' };
                }
                const data = await this.apiFetch('/soundcloud/search', 'POST', { query });
                if (!isCurrent()) return null;
                if (!Array.isArray(data?.tracks)) throw new Error('soundcloud');
                // La garde du clic ne porte que sur le compte : une carte reste
                // jouable après un retour d'une autre vue ou d'une autre recherche.
                const accountGuard = () => this.currentUser?.id === state.account
                    && this.accountRevision === state.revision;
                const cards = data.tracks.map(track => this.soundcloudTrackCard(track, availability, accountGuard)).filter(Boolean);
                // Des titres existent mais la lecture est désactivée : le
                // statut l'explique au lieu du silence (le compact de
                // l'explorer l'affiche même avec des titres mélangés).
                return { cards, status: availability.downloadEnabled === true
                    ? '' : 'Lecture SoundCloud désactivée sur ce serveur.' };
            }) : Promise.resolve(null)
        ]);
        if (!isCurrent()) return null;
        return { youtube, soundcloud };
    },

    async openSoundCloudTab() {
        this.resetSoundCloudTab();
        const input = document.getElementById('query_sc');
        const button = document.getElementById('btn-search-sc');
        const status = document.getElementById('soundcloud-status');
        if (!input || !button || !status) return;
        const state = { enabled: false, request: 0 };
        this.soundcloudSearchState = state;
        status.textContent = 'Vérification de SoundCloud…';
        const data = await this.apiFetch('/soundcloud/status');
        if (this.soundcloudSearchState !== state) return;
        state.enabled = data?.enabled === true;
        state.downloadEnabled = data?.downloadEnabled === true;
        input.disabled = button.disabled = !state.enabled;
        status.textContent = data?.mode === 'web' ? 'Recherche dans la page publique de SoundCloud, sans clé API.'
            : state.enabled ? '' : data?.enabled === false
            ? 'La recherche SoundCloud n’est pas configurée sur ce serveur.'
            : 'La recherche SoundCloud est indisponible.';
    },

    soundcloudMediaUrl(value) {
        let parsed;
        try { parsed = new URL(String(value || '')); } catch { return null; }
        if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port
            || parsed.search || parsed.hash
            || !/(?:^|\.)sndcdn\.com$/i.test(parsed.hostname)) return null;
        return parsed.href;
    },

    // Photo réelle d'un profil SoundCloud via le GET existant : seule une
    // URL média sndcdn validée ressort (jamais la pochette d'un titre) ;
    // best effort — null sur toute indisponibilité.
    async fetchSoundCloudArtistAvatar(slug) {
        if (typeof slug !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(slug)) return null;
        try {
            const profile = await this.apiFetch(`/soundcloud/artist/${encodeURIComponent(slug)}`);
            return this.soundcloudMediaUrl(profile?.avatar);
        } catch {
            return null;
        }
    },

    // The track artwork of a result card is pure decoration: the title
    // already carries the information, and any absence, invalid address or
    // loading error falls back to the same neutral 16/9 placeholder.
    soundcloudArtworkElement(artworkUrl) {
        const placeholder = document.createElement('div');
        placeholder.className = 'soundcloud-artwork-placeholder';
        placeholder.textContent = '♫';
        const url = this.soundcloudMediaUrl(artworkUrl);
        if (!url) return placeholder;
        const image = document.createElement('img');
        image.className = 'soundcloud-artwork';
        image.alt = '';
        image.setAttribute('aria-hidden', 'true');
        image.loading = 'lazy';
        image.decoding = 'async';
        image.onerror = () => image.replaceWith(placeholder);
        image.src = url;
        return image;
    },

    // Profile photos are pure decoration: the scanned name or button carries
    // the information, so the image stays hidden from screen readers and any
    // absence or loading error falls back to the same neutral placeholder.
    soundcloudAvatarElement(avatarUrl, { size = 'card' } = {}) {
        const wrapper = document.createElement('span');
        wrapper.className = 'soundcloud-avatar-wrap';
        const placeholder = document.createElement('span');
        placeholder.className = 'soundcloud-avatar-placeholder';
        placeholder.textContent = '♫';
        const showPlaceholder = () => wrapper.replaceChildren(placeholder);
        const url = this.soundcloudMediaUrl(avatarUrl);
        if (!url) {
            showPlaceholder();
            return wrapper;
        }
        const image = document.createElement('img');
        image.className = 'soundcloud-avatar';
        image.alt = '';
        image.setAttribute('aria-hidden', 'true');
        image.width = size === 'profile' ? 64 : 28;
        image.height = size === 'profile' ? 64 : 28;
        image.loading = 'lazy';
        image.decoding = 'async';
        image.onerror = showPlaceholder;
        image.src = url;
        wrapper.append(image);
        return wrapper;
    },

    soundcloudTrackCard(track, state, isCurrent = () => this.soundcloudSearchState === state) {
        if (typeof track?.url !== 'string' || typeof track.title !== 'string' || typeof track.artist !== 'string') return null;
        let url;
        try { url = new URL(track.url); } catch { return null; }
        if (url.origin !== 'https://soundcloud.com' || url.username || url.password || url.search || url.hash
            || url.pathname.split('/').filter(Boolean).length < 2) return null;
        const song = (() => {
            const cover = this.soundcloudMediaUrl(track.artwork);
            return { type: 'soundcloud', url: url.href, title: track.title, artist: track.artist,
                ...(cover ? { albumCoverURL: cover } : {}) };
        })();
        const card = document.createElement('article');
        card.className = 'video-card soundcloud-card track-card';
        // Identité de multi-sélection : le payload complet vit sur la carte.
        card.dataset.youplayerTrack = JSON.stringify(song);
        const copy = document.createElement('div');
        copy.className = 'youtube-card-copy';
        const title = document.createElement('p');
        title.className = 'track-title';
        title.title = track.title;
        const titleScroll = document.createElement('span');
        titleScroll.textContent = track.title;
        title.append(titleScroll);
        const artist = document.createElement('span');
        artist.className = 'youtube-channel';
        // Shared cards: the artist becomes an internal profile button when the
        // track URL is canonical, otherwise the plain escaped name stays.
        artist.innerHTML = artistLinksMarkup({ type: 'soundcloud', url: url.href, artist: track.artist, title: track.title });
        copy.append(title, artist);
        // One shared action: the whole card starts the playback directly. The
        // card itself carries the loading state and the re-click lock.
        let loading = false;
        const startDownload = async () => {
            if (loading || !isCurrent()) return;
            loading = true;
            card.classList.add('soundcloud-card-loading');
            try {
                await this.enqueueNextSong(song, { playNow: true });
            } finally {
                loading = false;
                card.classList.remove('soundcloud-card-loading');
            }
        };
        if (state?.downloadEnabled) {
            card.tabIndex = 0;
            card.setAttribute('aria-label', `Lire ${track.title}`);
            card.classList.add('soundcloud-card-clickable');
            card.onclick = () => void startDownload();
            card.onkeydown = event => {
                if (event.target !== card || !['Enter', ' '].includes(event.key)) return;
                event.preventDefault();
                card.click();
            };
        }
        // Same outcome actions as the YouTube results: like and the contextual
        // menu — adding to a playlist lives inside the menu now, like YouTube.
        const actions = document.createElement('div');
        actions.className = 'youtube-card-actions';
        // Bouton explicite Lire (lecture disponible seulement) : réutilise
        // exactement le même démarrage que le clic de carte — une seule
        // enqueue possible via le verrou de la carte.
        if (state?.downloadEnabled) {
            const play = document.createElement('button');
            play.type = 'button';
            play.className = 'youtube-options soundcloud-play';
            play.textContent = '▶';
            play.setAttribute('aria-label', `Lire ${track.title}`);
            play.title = `Lire ${track.title}`;
            play.onclick = event => {
                event.stopPropagation();
                void startDownload();
            };
            actions.append(play);
        }
        const likeWrap = document.createElement('span');
        likeWrap.innerHTML = this.likeButtonMarkup(song).replace('class="song-like"', 'class="song-like soundcloud-like"');
        const like = likeWrap.querySelector('button.song-like');
        if (like) {
            like.onclick = event => {
                event.stopPropagation();
                void this.toggleDiscoveredTrackLike(song);
            };
        }
        const options = document.createElement('button');
        options.type = 'button';
        options.className = 'youtube-options soundcloud-options';
        options.textContent = '⋯';
        options.setAttribute('aria-label', 'Options du morceau');
        options.title = 'Options du morceau';
        options.setAttribute('aria-haspopup', 'true');
        options.onclick = event => {
            event.stopPropagation();
            this.openSongActionMenu(event.currentTarget, song, { discovered: true });
        };
        actions.append(likeWrap, options);
        // Result cards show the track artwork, like the YouTube thumbnails;
        // the artist profile photo stays reserved to the profile header.
        card.append(this.soundcloudArtworkElement(track.artwork), copy, actions);
        this.bindQueueSwipe(card, song);
        return card;
    },

    // Défilement horizontal du titre des cartes morceaux, partagé YouTube et
    // SoundCloud. Un seul observer par conteneur recalcule toutes les paires;
    // la classe ne dépend que de la distance, la media query CSS seule décide
    // de l'animation (préférence de mouvement suivie en direct). Aucun timer
    // permanent, et chaque remplacement de résultats déconnecte l'observer
    // du conteneur avant d'enregistrer le nouveau.
    releaseTrackTitleScrolling(container) {
        this.trackTitleObservers?.get(container)?.disconnect();
        this.trackTitleObservers?.delete(container);
    },

    applyTrackTitleScrolling(container) {
        this.trackTitleObservers ??= new Map();
        this.releaseTrackTitleScrolling(container);
        if (!container || typeof ResizeObserver === 'undefined') return;
        const pairs = [...container.querySelectorAll('.track-title')]
            .map(viewport => ({ viewport, content: viewport.firstElementChild }))
            .filter(({ content }) => Boolean(content));
        if (pairs.length === 0) return;
        const refresh = () => {
            for (const { viewport, content } of pairs) {
                const distance = Math.max(0, content.scrollWidth - viewport.clientWidth);
                viewport.classList.toggle('track-title-overflow', distance > 0);
                viewport.style.setProperty('--track-title-shift', `${-distance}px`);
                viewport.style.setProperty('--track-title-duration', `${Math.max(6, Math.round(distance / 12))}s`);
            }
        };
        const observer = new ResizeObserver(refresh);
        for (const { viewport, content } of pairs) {
            observer.observe(viewport);
            observer.observe(content);
        }
        refresh();
        this.trackTitleObservers.set(container, observer);
    },

    async searchSoundCloud() {
        const state = this.soundcloudSearchState;
        const query = document.getElementById('query_sc')?.value.trim();
        const status = document.getElementById('soundcloud-status');
        const results = document.getElementById('results-sc');
        if (!state?.enabled || !query || query.length > 120 || !status || !results) return;
        const request = ++state.request;
        status.textContent = 'Recherche en cours…';
        this.releaseTrackTitleScrolling(results);
        results.replaceChildren();
        const data = await this.apiFetch('/soundcloud/search', 'POST', { query });
        if (this.soundcloudSearchState !== state || state.request !== request) return;
        if (!Array.isArray(data?.tracks)) {
            status.textContent = 'La recherche SoundCloud a échoué. Réessaie dans un instant.';
            return;
        }
        const cards = [];
        for (const track of data.tracks) {
            const card = this.soundcloudTrackCard(track, state);
            if (card) cards.push(card);
        }
        results.replaceChildren(...cards);
        this.applyTrackTitleScrolling(results);
        // Des titres existent mais la lecture est désactivée : l'explication
        // s'affiche au lieu du silence ; erreurs et recherche préservées.
        status.textContent = !cards.length ? 'Aucun résultat SoundCloud.'
            : state.downloadEnabled ? '' : 'Lecture SoundCloud désactivée sur ce serveur.';
    },

    async openSoundCloudArtistProfile(trackUrl, { fromUnified = false } = {}) {
        const permalink = soundcloudTrackPermalink(trackUrl);
        const status = document.getElementById('soundcloud-status');
        const results = document.getElementById('results-sc');
        if (!permalink || !status || !results) return;
        // Provenance (retour) : général → résultats unifiés ; dédié → onglet SC.
        this.soundcloudProfileProvenance = fromUnified ? 'unified' : 'dedicated';
        const slug = new URL(permalink).pathname.split('/').filter(Boolean)[0];
        // Own state: any search or tab status render still in flight is
        // silently discarded, including the checks that opened this view.
        const state = { enabled: false, downloadEnabled: false, request: 0 };
        const request = ++state.request;
        this.soundcloudSearchState = state;
        status.textContent = 'Chargement du profil SoundCloud…';
        const header = document.createElement('section');
        // Même présentation que les héros Spotify (couverture/copy/actions) :
        // les données restent celles du profil public SoundCloud.
        header.className = 'spotify-hero soundcloud-profile-header';
        const back = document.createElement('button');
        back.type = 'button';
        back.className = 'btn-small';
        back.dataset.profileBack = 'true';
        back.textContent = fromUnified ? '← Retour aux résultats' : '← Retour à la recherche';
        back.onclick = () => {
            if (fromUnified) {
                // Retour aux résultats unifiés via le helper (pile consommée
                // si la cible est déjà la dernière entrée, jamais rempilée) ;
                // loadView repasse par resetSoundCloudTab, aucune lecture.
                this.returnToView('add_spotify');
                return;
            }
            results.classList.remove('is-profile');
            this.resetSoundCloudTab();
            void this.openSoundCloudTab();
        };
        const avatarSlot = this.soundcloudAvatarElement(null, { size: 'profile' });
        avatarSlot.className = 'spotify-hero-cover soundcloud-profile-avatar';
        const profileTitle = document.createElement('h2');
        profileTitle.textContent = slug;
        const profileMeta = document.createElement('div');
        profileMeta.className = 'spotify-hero-meta';
        const officialLink = document.createElement('a');
        officialLink.className = 'btn-small';
        officialLink.href = `https://soundcloud.com/${slug}`;
        officialLink.target = '_blank';
        officialLink.rel = 'noopener noreferrer';
        officialLink.textContent = 'Ouvrir SoundCloud';
        const heroCopy = document.createElement('div');
        heroCopy.className = 'spotify-hero-copy';
        heroCopy.append(
            Object.assign(document.createElement('span'), { className: 'muted', textContent: 'Artiste · SoundCloud' }),
            profileTitle,
            profileMeta,
            Object.assign(document.createElement('div'), { className: 'spotify-hero-actions' })
        );
        heroCopy.querySelector('.spotify-hero-actions').append(back, officialLink);
        header.append(avatarSlot, heroCopy);
        // Même gabarit de section que l'explorer Spotify : les cartes partagent
        // le rendu rangée commun (couverture carrée 46px, actions conservées).
        const section = document.createElement('section');
        section.className = 'spotify-section';
        const sectionHead = document.createElement('div');
        sectionHead.className = 'spotify-section-head';
        sectionHead.append(Object.assign(document.createElement('h2'), { textContent: 'Titres' }));
        const trackList = document.createElement('div');
        trackList.className = 'spotify-track-list';
        section.append(sectionHead, trackList);
        results.replaceChildren(header);
        results.classList.add('is-profile');
        this.releaseTrackTitleScrolling(results);
        const [statusData, profileData] = await Promise.all([
            this.apiFetch('/soundcloud/status').catch(() => null),
            this.apiFetch(`/soundcloud/artist/${encodeURIComponent(slug)}`).catch(() => null)
        ]);
        if (this.soundcloudSearchState !== state || state.request !== request) return;
        state.enabled = statusData?.enabled === true;
        state.downloadEnabled = statusData?.downloadEnabled === true;
        if (!Array.isArray(profileData?.tracks)) {
            // The back button stays: the failure is recoverable locally.
            status.textContent = 'Le profil SoundCloud est indisponible.';
            return;
        }
        if (typeof profileData.name === 'string' && profileData.name.trim()) {
            profileTitle.textContent = profileData.name.trim();
        }
        // The real profile photo replaces the loading placeholder, still with
        // the same fallback if it is missing or fails to load. The hero cover
        // classes ride along so the size matches the Spotify hero.
        const realAvatar = this.soundcloudAvatarElement(profileData.avatar, { size: 'profile' });
        realAvatar.classList.add('spotify-hero-cover', 'soundcloud-profile-avatar');
        avatarSlot.replaceWith(realAvatar);
        for (const track of profileData.tracks) {
            const card = this.soundcloudTrackCard(track, state);
            if (card) trackList.append(card);
        }
        results.replaceChildren(header, section);
        this.applyTrackTitleScrolling(results);
        status.textContent = trackList.children.length ? '' : 'Aucun morceau public pour cet artiste.';
    },

    async searchYoutube() {
        const query = document.getElementById('query_yt').value.trim();
        if (!query) return;
        // Une nouvelle recherche ferme la fiche de chaîne (réponse périmée ignorée).
        this.closeYoutubeChannelProfile();
        // Compteur de recherche : une croix d'effacement l'incrémente pour
        // invalider la réponse en vol.
        const searchSeq = this.youtubeSearchSeq = (this.youtubeSearchSeq || 0) + 1;
        const filter = document.getElementById('youtube-search-filter')?.value || 'all';

        this.releaseTrackTitleScrolling(this.ytResults);
        this.ytResults.innerHTML = '<p class="youtube-empty">Recherche en cours…</p>';
        const data = await this.apiFetch('/send_search_youtube', 'POST', { arg: query, type: filter });
        if (searchSeq !== this.youtubeSearchSeq) return; // recherche effacée/obsolète
        if (!data) {
            this.ytResults.innerHTML = '<p class="youtube-empty">La recherche a échoué. Réessaie dans un instant.</p>';
            return;
        }

        this.renderYoutubeResults(data);
    },

    renderYoutubeResults(data, results = this.ytResults) {
        const channelIdPattern = /^UC[\w-]{22}$/;
        // Ignore null or incomplete entries once: both the rendering and the
        // card bindings below work on the verified source list only.
        const items = (Array.isArray(data?.items) ? data.items : [])
            .filter(item => item?.id && item?.snippet);
        results.innerHTML = items.map(item => {
            const kind = item.id?.kind;
            const isPlaylist = kind === 'youtube#playlist';
            const isChannel = kind === 'youtube#channel';
            // Only a validated channel id produces a link; anything malformed
            // is skipped rather than rendering an undefined card.
            const channelId = isChannel ? (item.id.channelId || '') : '';
            const id = isPlaylist ? item.id.playlistId : isChannel ? channelId : item.id?.videoId;
            if (!id || (isChannel && !channelIdPattern.test(channelId))) return '';
            const thumbnail = item.snippet?.thumbnails?.medium?.url || item.snippet?.thumbnails?.default?.url || '';
            const title = this.escapeHtml(item.snippet.title);

            if (isChannel) {
                return `
                    <div class="video-card channel-result-card" data-id="${this.escapeHtml(channelId)}" data-kind="channel">
                        <img src="${this.escapeHtml(thumbnail)}" alt="" loading="lazy">
                        <span class="result-badge">Chaîne</span>
                        <div class="youtube-card-copy"><p>${title}</p><span class="youtube-channel">${this.escapeHtml(item.snippet.channelTitle || 'YouTube')}</span></div>
                        <button type="button" class="btn-small youtube-channel-link" data-channel-profile="${this.escapeHtml(channelId)}" data-channel-title="${this.escapeHtml(item.snippet.title || item.snippet.channelTitle || 'YouTube')}" data-channel-thumb="${this.escapeHtml(thumbnail)}">Voir le profil</button>
                    </div>
                `;
            }

            return `
                <div class="video-card ${isPlaylist ? 'playlist-result-card' : 'track-card'}" data-id="${this.escapeHtml(id)}" data-kind="${isPlaylist ? 'playlist' : 'video'}">
                    <img src="${this.escapeHtml(thumbnail)}" alt="" loading="lazy">
                    ${isPlaylist ? '<span class="result-badge">Playlist</span>' : ''}
                    <div class="youtube-card-copy"><p class="${isPlaylist ? '' : 'track-title'}" ${isPlaylist ? '' : `title="${title}"`}>${isPlaylist ? title : `<span>${title}</span>`}</p><span class="youtube-channel">${isPlaylist ? this.escapeHtml(item.snippet.channelTitle || 'YouTube') : artistLinksMarkup({ type: 'youtube', title: item.snippet.title, channelTitle: item.snippet.channelTitle })}</span></div>
                    ${isPlaylist ? '<button type="button" class="btn-small import-youtube-playlist">Importer playlist</button>' : `<div class="youtube-card-actions"><button type="button" class="song-like youtube-like" aria-label="Aimer ce morceau" title="Aimer ce morceau">♡</button><button type="button" class="youtube-options" aria-label="Options du morceau" title="Options du morceau" aria-haspopup="true">⋯</button></div>`}
                </div>
            `;
        }).join('') || '<div class="youtube-empty"><h2>Aucun résultat</h2><p>Essaie un autre titre ou le nom de l’artiste.</p></div>';

        results.querySelectorAll('.video-card').forEach(card => {
            if (card.dataset.kind !== 'video') return;
            const result = items.find(item => item.id.videoId === card.dataset.id);
            const song = {
                title: result?.snippet?.title || card.querySelector('p').innerText,
                url: `https://www.youtube.com/watch?v=${card.dataset.id}`,
                type: 'youtube',
                thumbnail: result?.snippet?.thumbnails?.high?.url || result?.snippet?.thumbnails?.default?.url || '',
                channelTitle: result?.snippet?.channelTitle || ''
            };
            // Identité de multi-sélection : le payload complet vit sur la carte.
            card.dataset.youplayerTrack = JSON.stringify(song);
            card.querySelector('.youtube-like').outerHTML = this.likeButtonMarkup(song).replace('class="song-like"', 'class="song-like youtube-like"');
            card.tabIndex = 0;
            card.setAttribute('aria-label', `Lire ${song.title}`);
            card.onclick = () => void this.enqueueNextSong(song, { playNow: true });
            card.onkeydown = event => {
                if (event.target !== card || !['Enter', ' '].includes(event.key)) return;
                event.preventDefault();
                card.click();
            };
            card.querySelector('.youtube-options').onclick = event => {
                event.stopPropagation();
                this.openSongActionMenu(event.currentTarget, song, { discovered: true });
            };
            card.querySelector('.youtube-like').onclick = event => {
                event.stopPropagation();
                void this.toggleDiscoveredTrackLike(song);
            };
            this.bindQueueSwipe(card, song);
            // Artiste vidéo avec chaîne identifiée par l'API : le nom devient
            // un bouton de profil interne (sans miniature vidéo en avatar).
            const channelId = result?.snippet?.channelId;
            if (channelId && /^UC[\w-]{22}$/.test(channelId)) {
                const channel = card.querySelector('.youtube-channel');
                if (channel && !channel.querySelector('[data-channel-profile]')) {
                    const button = document.createElement('button');
                    button.type = 'button';
                    button.className = 'channel-profile-link';
                    button.dataset.channelProfile = channelId;
                    button.dataset.channelTitle = result.snippet.channelTitle || '';
                    button.textContent = result.snippet.channelTitle || 'Chaîne';
                    channel.replaceChildren(button);
                }
            }
        });
        // Profil interne de chaîne : bouton sur les résultats Chaînes et sur
        // l'artiste d'une vidéo quand l'API expose un channelId valide —
        // jamais de devinette pour les résultats sans chaîne identifiée.
        results.querySelectorAll('[data-channel-profile]').forEach(button => {
            button.onclick = event => {
                event.stopPropagation();
                const fromDedicatedView = Boolean(button.closest('#results-yt'));
                void this.openYoutubeChannelHero({
                    channelId: button.dataset.channelProfile,
                    title: button.dataset.channelTitle,
                    thumbnail: button.dataset.channelThumb,
                    returnTo: fromDedicatedView ? null : 'add_spotify',
                    navigate: !fromDedicatedView
                });
            };
        });

        this.applyTrackTitleScrolling(results);

        results.querySelectorAll('.import-youtube-playlist').forEach(button => {
            button.onclick = (e) => {
                e.stopPropagation();
                const card = e.currentTarget.closest('.video-card');
                const result = items.find(item => item.id.playlistId === card.dataset.id);
                this.openYoutubePlaylistActionMenu(e.currentTarget, {
                    playlistId: card.dataset.id,
                    title: result?.snippet?.title || card.querySelector('p').innerText
                });
            };
        });

    },


    // Fermeture de toute fiche de chaîne (retour ou nouvelle recherche) :
    // héros retiré ET classe de présentation retirée simultanément, dans les
    // deux conteneurs possibles — jamais une classe résiduelle sans fiche
    // (écran vide), jamais un héros orphelin ; observateurs libérés.
    closeYoutubeChannelProfile() {
        this.youtubeChannelProfile = null;
        for (const container of [document.getElementById('results-yt'), document.querySelector('.spotify-results')]) {
            if (!container) continue;
            const hero = container.querySelector('.youtube-channel-hero');
            if (hero) {
                this.releaseTrackTitleScrolling(hero.querySelector('.youtube-channel-tracks'));
                hero.remove();
            }
            container.classList.remove('channel-profile-open');
        }
    },

    // Profil interne de chaîne YouTube : même présentation que les héros
    // Spotify, avec les seules données réelles de la recherche (nom, vignette
    // de CHAÎNE le cas échéant — jamais la miniature d'une vidéo). Le clic
    // n'entraîne aucune lecture ; le retour ramène à la vue d'origine. Un
    // `container` explicite cible la recherche unifiée (retour = résultats
    // unifiés, gardes compte/révision) au lieu de la vue dédiée.
    openYoutubeChannelHero({ channelId, title, thumbnail, returnTo = null, navigate = false, container = null }) {
        const results = container || document.getElementById('results-yt');
        if (!results || !channelId || !/^UC[\w-]{22}$/.test(channelId)) return;
        if (navigate) this.loadView('add_youtube');
        results.querySelector('.youtube-channel-hero')?.remove();
        // Garde de profil : une réponse périmée (retour, nouvelle recherche,
        // autre profil, autre compte/révision ou vue quittée) est ignorée ;
        // les anciens résultats restent dans le DOM, simplement masqués
        // pendant la fiche.
        const profile = {
            id: channelId,
            account: this.currentUser?.id,
            revision: this.accountRevision
        };
        this.youtubeChannelProfile = profile;
        const isCurrent = () => this.youtubeChannelProfile === profile
            && this.currentUser?.id === profile.account
            && this.accountRevision === profile.revision
            // Vue dédiée seulement : dans la recherche unifiée, le conteneur
            // explicite est déjà la garde de vue.
            && (container !== null || document.getElementById('view-add_youtube')?.classList.contains('active'));
        results.classList.add('channel-profile-open');
        const hero = document.createElement('section');
        hero.className = 'spotify-hero youtube-channel-hero';
        const cover = document.createElement('div');
        cover.className = 'spotify-hero-cover';
        const channelImage = typeof thumbnail === 'string' && thumbnail.startsWith('https://') ? thumbnail : '';
        if (channelImage) {
            const image = document.createElement('img');
            image.src = channelImage;
            image.alt = title || '';
            image.loading = 'lazy';
            cover.append(image);
        }
        const copy = document.createElement('div');
        copy.className = 'spotify-hero-copy';
        const kicker = document.createElement('span');
        kicker.className = 'muted';
        kicker.textContent = 'Chaîne · YouTube';
        const heading = document.createElement('h2');
        heading.textContent = title || 'Chaîne YouTube';
        const meta = document.createElement('div');
        meta.className = 'spotify-hero-meta';
        meta.hidden = true;
        const actions = document.createElement('div');
        actions.className = 'spotify-hero-actions';
        const back = document.createElement('button');
        back.type = 'button';
        back.className = 'btn-small';
        back.dataset.profileBack = 'true';
        back.textContent = '← Retour aux résultats';
        back.onclick = () => {
            this.closeYoutubeChannelProfile();
            // Retour sans jamais faire grossir la pile (consommée si la cible
            // est déjà la dernière entrée).
            if (returnTo) this.returnToView(returnTo);
        };
        const official = document.createElement('a');
        official.className = 'btn-small';
        official.href = `https://www.youtube.com/channel/${encodeURIComponent(channelId)}`;
        official.target = '_blank';
        official.rel = 'noopener noreferrer';
        official.textContent = 'Ouvrir la chaîne';
        actions.append(back, official);
        copy.append(kicker, heading, meta, actions);
        // Logo réel de la chaîne : la couverture est mise à jour en réception
        // (jamais une miniature vidéo) ; une image cassée retombe sur le
        // fond neutre du placeholder.
        const applyChannelAvatar = url => {
            cover.replaceChildren();
            if (typeof url !== 'string' || !url) return;
            const image = document.createElement('img');
            image.src = url;
            image.alt = heading.textContent || '';
            image.loading = 'lazy';
            image.onerror = () => cover.replaceChildren();
            cover.append(image);
        };
        applyChannelAvatar(typeof thumbnail === 'string' && thumbnail.startsWith('https://') ? thumbnail : '');
        // Sections type vue artiste Spotify : « Titres populaires » seulement
        // quand un top réel existe, « Vidéos récentes » toujours (repli clairement
        // libellé) ; cartes converties en rangées compactes par le CSS du profil.
        const sectionHeader = text => {
            const head = document.createElement('div');
            head.className = 'spotify-section-head';
            head.append(Object.assign(document.createElement('h2'), { textContent: text }));
            return head;
        };
        const sectionCards = () => {
            const cards = document.createElement('div');
            cards.className = 'spotify-track-list youtube-channel-cards';
            return cards;
        };
        const tracksArea = document.createElement('div');
        tracksArea.className = 'youtube-channel-tracks';
        const topSection = document.createElement('section');
        topSection.className = 'spotify-section';
        const topHeading = sectionHeader('Titres populaires');
        const topCards = sectionCards();
        topSection.append(topHeading, topCards);
        topSection.hidden = true;
        const recentSection = document.createElement('section');
        recentSection.className = 'spotify-section';
        const recentHeading = sectionHeader('Vidéos récentes');
        const recentCards = sectionCards();
        recentSection.append(recentHeading, recentCards);
        const status = document.createElement('p');
        status.className = 'muted youtube-channel-status';
        status.textContent = 'Chargement des vidéos de la chaîne…';
        tracksArea.append(status, topSection, recentSection);
        hero.append(cover, copy, tracksArea);
        results.prepend(hero);
        this.apiFetch('/send_search_youtube', 'POST', { channelId }).then(data => {
            if (!isCurrent()) return;
            // Jamais un rendu dans une fiche détachée (retour ou réécriture).
            if (hero.parentNode !== results) return;
            // apiFetch renvoie null sur échec HTTP : l'échec borné s'affiche,
            // jamais un rendu de données invalides.
            if (!Array.isArray(data?.items)) {
                status.textContent = 'Vidéos de la chaîne indisponibles.';
                return;
            }
            const channel = data.channel || {};
            if (channel.name) heading.textContent = channel.name;
            if (channel.subscribers) {
                meta.textContent = channel.subscribers;
                meta.hidden = false;
            }
            if (channel.avatar) applyChannelAvatar(channel.avatar);
            status.remove();
            // Recherche de secours : l'étiquette ne promet pas la récence —
            // le h2 du gabarit Spotify est préservé (label d'origine sinon).
            if (data.searchFallback) recentHeading.querySelector('h2').textContent = 'Vidéos de la chaîne';
            const topItems = Array.isArray(data.topItems) && data.topItems.length ? data.topItems : null;
            if (topItems) {
                topSection.hidden = false;
                this.renderYoutubeResults({ items: topItems }, topCards);
            }
            if (data.items.length === 0) {
                // Chaîne connue mais aucune vidéo confirmée : message clair.
                recentCards.innerHTML = '<p class="youtube-empty">Aucune vidéo trouvée pour cette chaîne.</p>';
            } else {
                this.renderYoutubeResults({ items: data.items }, recentCards);
            }
        }).catch(() => {
            if (!isCurrent()) return;
            status.textContent = 'Vidéos de la chaîne indisponibles.';
        });
    },

    async uploadLocalFile(file) {
        const formData = new FormData();
        formData.append('playlist', "playlist.json");
        formData.append('file', file);

        try {

            const response = await fetchImpl(`${API_URL}/upload_to_playlist`, {
                method: 'POST',
                credentials: 'include',
                body: formData
            });

            if (!response.ok) {
                throw new Error(`Erreur serveur: ${response.status}`);
            }


            this.fileInput.value = "";

        } catch (error) {
            console.error("Erreur lors de l'upload :", error);
            this.showNotice("L'upload a échoué.");
        }
    },

    // --- MEDIA SESSION ---

    };
}
