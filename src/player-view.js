import { artistLinksMarkup } from './artist-view.js';
import { bindQueueReorder } from './track-gestures.js';

export const playerView = {
    setCurrentHighlight(currentId) {
        if (!this.playlistContainer) return;

        this.playlistContainer.querySelectorAll('.is-current').forEach((item) => {
            item.classList.remove('is-current');
            item.removeAttribute('aria-current');
        });

        if (currentId === null || currentId === undefined) {
            this.currentId = null;
            return;
        }

        this.currentId = String(currentId);
        const currentEl = document.getElementById(this.currentId);
        if (currentEl) {
            currentEl.classList.add('is-current');
            currentEl.setAttribute('aria-current', 'true');
        }
    },

    renderedTrackTitle(currentId) {
        if (currentId === null || currentId === undefined) return '';
        const currentEl = document.getElementById(String(currentId));
        return currentEl?.querySelector('.song-title')?.innerText || currentEl?.innerText?.replace('⚙️', '').trim() || '';
    },

    renderUpcomingQueue(queue = []) {
        const containers = this.upcomingContainers?.length
            ? this.upcomingContainers
            : [this.upcomingContainer].filter(Boolean);
        if (containers.length === 0) return;

        const safeQueue = Array.isArray(queue) ? queue : [];
        const countLabel = `${safeQueue.length} titre${safeQueue.length > 1 ? 's' : ''}`;
        this.upcomingCounts?.forEach((count) => {
            count.innerText = countLabel;
        });

        if (safeQueue.length === 0) {
            containers.forEach((container) => {
                container.innerHTML = '<li class="queue-empty">Aucune musique à suivre</li>';
            });
            return;
        }

        const markup = safeQueue.map((track, index) => {
            const title = this.escapeHtml(track.title || track.name || 'Titre inconnu');
            const meta = [artistLinksMarkup(track), this.escapeHtml(track.album || '')].filter(Boolean).join(' • ') || this.escapeHtml(track.type || '');
            const cover = this.escapeHtml(track.albumCoverURL || track.thumbnail || '');
            const trackIndex = track.__sessionIndex ?? track.id ?? '';
            const coverMarkup = cover
                ? `<img class="queue-cover" src="${cover}" alt="" width="42" height="42" loading="lazy">`
                : '<div class="queue-cover queue-cover-placeholder"></div>';

            return `
                <li class="queue-track" data-track-id="${this.escapeHtml(trackIndex)}">
                    <span class="queue-position">${index + 1}</span>
                    ${coverMarkup}
                    <div class="queue-text">
                        <span class="queue-title">${title}</span>
                        <span class="queue-meta">${meta || '&nbsp;'}</span>
                    </div>
                </li>
            `;
        }).join('');

        containers.forEach((container) => {
            container.innerHTML = markup;
            // Réordonnancement par appui long (issue #48) : les deux listes
            // (bureau et tiroir) partagent le même geste ; le snapshot des
            // ids affichés est capturé au moment du geste.
            const snapshotOf = () => [...container.querySelectorAll('.queue-track[data-track-id]')]
                .slice(0, 20).map(row => Number(row.dataset.trackId));
            container.querySelectorAll('.queue-track').forEach((row) => {
                bindQueueReorder(row, {
                    snapshotOf,
                    onDrop: ({ from, to, snapshot }) => {
                        void this.reorderQueueTracks({ from, to, snapshot });
                    }
                });
            });
        });
    },

    async toggleQueueDrawer() {
        if (this.queueDrawerOpen) {
            this.closeQueueDrawer();
            return;
        }
        await this.openQueueDrawer();
    },

    async openQueueDrawer() {
        if (!this.queueDrawer || !this.queueOverlay) return;

        this.queueDrawer.hidden = false;
        this.queueOverlay.hidden = false;
        this.queueDrawer.classList.add('is-open');
        this.queueOverlay.classList.add('is-open');
        this.queueDrawer.setAttribute('aria-hidden', 'false');
        this.queueToggleButton?.setAttribute('aria-expanded', 'true');
        this.queueDrawerOpen = true;
        await this.refreshPlaybackState();
    },

    closeQueueDrawer() {
        if (!this.queueDrawer || !this.queueOverlay) return;

        if (this.queueDrawer.contains(document.activeElement)) {
            this.queueToggleButton?.focus();
        }
        this.queueDrawer.classList.remove('is-open');
        this.queueOverlay.classList.remove('is-open');
        this.queueDrawer.setAttribute('aria-hidden', 'true');
        this.queueToggleButton?.setAttribute('aria-expanded', 'false');
        this.queueDrawer.hidden = true;
        this.queueOverlay.hidden = true;
        this.queueDrawerOpen = false;
    },

    updateShuffleUi(enabled) {
        const checkbox = document.getElementById('shuffle-mode');
        if (checkbox) checkbox.checked = enabled;
        for (const id of ['overlayShuffle', 'miniShuffle']) {
            const button = document.getElementById(id);
            button?.setAttribute('aria-pressed', String(enabled));
            button?.setAttribute('title', enabled ? 'Désactiver la lecture aléatoire' : 'Activer la lecture aléatoire');
        }
    },

    async setShuffleMode(enabled) {
        this.updateShuffleUi(enabled);
        const hasActiveQueue = this.selectedPlaylists.length > 0
            || this.lastPlaybackState?.currentId != null
            || (this.lastPlaybackState?.queue?.length || 0) > 0;
        if (!hasActiveQueue) return;
        const controls = ['shuffle-mode', 'overlayShuffle', 'miniShuffle']
            .map(id => document.getElementById(id)).filter(Boolean);
        controls.forEach(control => { control.disabled = true; });
        try {
            const state = await this.apiFetch('/random', 'POST', { enabled });
            if (state) {
                this.updatePlaybackUi(state);
                this.clearNextTrackPrefetch();
                this.prefetchUpcomingTrack(state.queue || []);
            }
            else this.updateShuffleUi(this.lastPlaybackState?.random === true);
        } finally {
            controls.forEach(control => { control.disabled = false; });
        }
    },

    updatePlaybackUi(state = {}) {
        this.lastPlaybackState = state;
        const currentId = state.currentId ?? state.current?.id ?? null;
        this.currentId = currentId;
        this.playerState.currentTrack = currentId == null
            ? null
            : (state.current || this.playerState.currentTrack);
        void this.refreshSponsorBlock?.();
        this.refreshLyricsTrack?.();
        this.playerState.queue = Array.isArray(state.queue) ? state.queue : [];
        this.playerState.currentIndex = currentId;
        this.playerState.nextTrack = this.playerState.queue[0] || null;
        this.setCurrentHighlight(currentId);
        this.renderUpcomingQueue(state.queue || []);
        if (typeof state.random === 'boolean') this.updateShuffleUi(state.random);

        if (currentId !== null && currentId !== undefined) {
            this.showPlayer();
            const track = state.current || this.playerState.currentTrack;
            const fallbackTitle = this.renderedTrackTitle(currentId);
            this.updatePlayerDetails(track, fallbackTitle);
            this.updatePlayerArtwork(track);
        }
        this.renderPlayerTransport();
    },

    updatePlayerDetails(track, fallbackTitle = '') {
        const title = track?.title || track?.name || fallbackTitle || 'Titre inconnu';
        const artist = track?.artist || track?.channelTitle || 'Artiste inconnu';
        const context = track?.album
            || this.availablePlaylists?.find(playlist => playlist.name === track?.__playlist)?.title
            || String(track?.__playlist || '').replace(/\.json$/i, '')
            || 'YouPlayer';

        if (this.songTitle) this.songTitle.innerText = title;
        if (this.songArtist) this.songArtist.innerHTML = artistLinksMarkup(track) || this.escapeHtml(artist);
        // Grand lecteur : le titre vit dans son span mesurable (fallback au
        // conteneur s'il manque) avec le titre complet en info-bulle; le
        // défilement ne se recalcule que si le texte change et l'overlay est
        // ouvert — l'ouverture suivante relance la mesure.
        if (this.overlayTitle) {
            const span = this.overlayTitle.firstElementChild || this.overlayTitle;
            const textChanged = span.textContent !== title;
            if (textChanged) {
                span.textContent = title;
                this.overlayTitle.title = title;
            }
            if (textChanged && this.nowPlayingOverlay && !this.nowPlayingOverlay.hidden) {
                this.overlayTitle.classList.remove('track-title-overflow');
                this.applyTrackTitleScrolling(this.nowPlayingOverlay);
            }
        }
        if (this.overlayArtist) this.overlayArtist.innerHTML = artistLinksMarkup(track) || this.escapeHtml(artist);
        // Grand lecteur uniquement: badge statique du fournisseur, jamais de
        // mini-lecteur ni d'analyse d'URL.
        const providerBadge = this.nowPlayingOverlay?.querySelector('#overlay-provider');
        if (providerBadge) {
            const providerNames = { youtube: 'YouTube', soundcloud: 'SoundCloud', spotify: 'Spotify' };
            const provider = Object.hasOwn(providerNames, track?.type) ? providerNames[track.type] : null;
            if (provider) {
                providerBadge.textContent = provider;
                providerBadge.dataset.provider = track.type;
                providerBadge.hidden = false;
            } else {
                providerBadge.textContent = '';
                delete providerBadge.dataset.provider;
                providerBadge.hidden = true;
            }
        }
        if (this.overlayContext) this.overlayContext.innerText = context;
        this.updateMediaMetadata(track, title);
        this.renderLikeButtons();
    },

    updatePlayerArtwork(track) {
        const artwork = this.getTrackArtwork(track);
        [this.playerArtwork, this.overlayArtwork].filter(Boolean).forEach((container) => {
            container.classList.toggle('player-artwork-placeholder', !artwork);
            container.innerHTML = artwork
                ? `<img src="${this.escapeHtml(artwork)}" alt="">`
                : '<span>♫</span>';
        });
    },

    openNowPlaying() {
        if (!this.nowPlayingOverlay || !this.playerBar?.classList.contains('visible')) return;
        this.nowPlayingOverlay.hidden = false;
        this.nowPlayingOverlay.setAttribute('aria-hidden', 'false');
        document.body.classList.add('now-playing-open');
        this.nowPlayingOpen = true;
        this.updatePlayerProgress();
        this.renderPlayerTransport();
        this.nowPlayingClose?.focus();
        this.updateLyricsProgress?.({ force: true, instant: true });
        this.revealLyrics?.();
        this.applyTrackTitleScrolling(this.nowPlayingOverlay);
    },

    closeNowPlaying() {
        if (!this.nowPlayingOverlay || !this.nowPlayingOpen) return;
        if (this.nowPlayingOverlay.contains(document.activeElement)) {
            this.miniPlayerOpen?.focus();
        }
        this.nowPlayingOverlay.hidden = true;
        this.nowPlayingOverlay.setAttribute('aria-hidden', 'true');
        document.body.classList.remove('now-playing-open');
        this.nowPlayingOpen = false;
        this.releaseTrackTitleScrolling(this.nowPlayingOverlay);
    },

    bindNowPlayingSwipeToClose() {
        if (!this.nowPlayingOverlay) return;
        let startX = 0;
        let startY = 0;
        this.nowPlayingOverlay.addEventListener('touchstart', (event) => {
            const touch = event.changedTouches[0];
            if (!touch) return;
            startX = touch.clientX;
            startY = touch.clientY;
        }, { passive: true });
        this.nowPlayingOverlay.addEventListener('touchend', (event) => {
            const touch = event.changedTouches[0];
            if (!touch || !this.nowPlayingOpen) return;
            const deltaX = touch.clientX - startX;
            const deltaY = touch.clientY - startY;
            if (deltaX > 90 && deltaX > Math.abs(deltaY) * 1.2) this.closeNowPlaying();
        }, { passive: true });
    },

    togglePlayback() {
        const player = this.activeAudioPlayer();
        if (!player?.currentSrc) return;
        if (player.paused || player.ended) {
            void this.playCurrentTrackWithReporting(player, { trigger: 'play-pause-control' });
        } else {
            this.pauseAudioWithDiagnostics(player, 'play-pause-control');
        }
    },

    seekPlayer(position, { commit = false } = {}) {
        this.crossfade?.cancel();
        const player = this.activeAudioPlayer();
        if (!player) return;
        const offset = this.currentSpecialStream?.startPosition || 0;
        const relativeTarget = position - offset;
        // La cible RELATIVE doit tomber dans un range seekable réel (jamais
        // supposé) ; sinon, flux spécial → POST unique au commit (change),
        // jamais à l'input par pixel.
        let nativeSeekable = false;
        try {
            for (let index = 0; index < (player.seekable?.length || 0); index++) {
                if (relativeTarget >= player.seekable.start(index)
                    && relativeTarget <= player.seekable.end(index)) {
                    nativeSeekable = true;
                    break;
                }
            }
        } catch { nativeSeekable = false; }
        if (this.currentSpecialStream && !nativeSeekable) {
            if (!commit) {
                // Scrubbing : la cible est stockée en prévisualisation (les
                // jauges la gardent, timeupdate n'écrase plus) — pas de POST.
                this.streamSeekPreview = { stream: this.currentSpecialStream, position };
                return;
            }
            const preview = this.streamSeekPreview;
            if (preview && preview.stream !== this.currentSpecialStream) return;
            this.streamSeekPreview = null;
            void this.seekSpecialStream(preview?.position ?? position);
            return;
        }
        this.streamSeekPreview = null;
        if (!Number.isFinite(player.duration)) return;
        player.currentTime = Math.max(0, Math.min(relativeTarget, player.duration));
        this.syncStateFromAudio(true);
    },

    // Seek du flux spécial : la route serveur réutilise la source confirmée
    // du flux courant (aucun track/URL client), la durée confirmée arrive
    // dans la réponse (barre stable) ; garde compte/génération/identité,
    // une seule requête en vol, refus → ancien flux conservé + notice.
    async seekSpecialStream(position) {
        const stream = this.currentSpecialStream;
        if (!stream || this.streamSeekPending || this.nextSongLoading) return;
        const total = Number.isFinite(stream.durationSeconds) && stream.durationSeconds > 0
            ? stream.durationSeconds : null;
        if (!total) return;
        const target = Math.max(0, Math.min(Number(position) || 0, total - 0.1));
        const current = this.playerState.currentTime || 0;
        if (Math.abs(current - target) < 0.5) return;
        const playing = Boolean(this.activeAudioPlayer?.() && !this.activeAudioPlayer().paused);
        const ownerId = this.currentUser?.id ?? null;
        const generation = this.accountPlaybackGeneration || 0;
        // Le verrou porte l'ancien flux : les événements error/ended de CE
        // flux (détruit par le serveur pendant la requête) sont supprimés ;
        // le nouveau flux, lui, n'est jamais concerné.
        this.streamSeekPending = stream;
        try {
            const data = await this.apiFetch(`/audio/${encodeURIComponent(stream.id)}/seek`, 'POST', { position: target });
            const stale = this.currentSpecialStream !== stream
                || (this.currentUser?.id ?? null) !== ownerId
                || (this.accountPlaybackGeneration || 0) !== generation;
            // Réponse périmée : le nouveau flux (serveur) ne doit pas rester orphelin.
            if (stale) {
                if (data?.stream_id) void this.apiFetch(`/audio/${data.stream_id}/stop`, 'POST', { reason: 'seek_stale' }).catch(() => {});
                return;
            }
            if (data?.mode === 'special_stream') {
                await this.startSpecialPlayback(data, { playing });
            } else {
                this.showNotice('Impossible de changer la position.', true);
            }
        } catch {
            // Refus/erreur : l'ancien flux est conservé, notice discrète.
            this.showNotice('Impossible de changer la position. Réessaie dans un instant.', true);
        } finally {
            this.streamSeekPending = null;
        }
    },

    formatPlayerTime(seconds) {
        if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
        const minutes = Math.floor(seconds / 60);
        const remainingSeconds = Math.floor(seconds % 60).toString().padStart(2, '0');
        return `${minutes}:${remainingSeconds}`;
    },

    updatePlayerProgress() {
        const currentTime = this.playerState.currentTime || 0;
        const duration = this.playerState.duration || 0;
        const durationFinite = Number.isFinite(duration) && duration > 0;
        // Prévisualisation de seek (scrubbing sur flux) : les deux jauges
        // affichent la cible tant que le flux est le même — timeupdate ne
        // remet plus l'ancienne position.
        const preview = this.streamSeekPreview;
        const previewActive = preview && preview.stream === this.currentSpecialStream
            && Number.isFinite(preview.position);
        const displayedTime = previewActive ? Math.max(0, preview.position) : currentTime;
        const progress = durationFinite ? Math.min(100, (displayedTime / duration) * 100) : 0;
        if (this.miniPlayerProgress) {
            // Range natif en secondes, comme le grand lecteur; max/valeur
            // restent des entiers HTML valides. Le seek exige une durée finie,
            // plus un flux réellement seekable — ou un flux spécial dont la
            // durée totale a été publiée (seek via la route serveur). La jauge
            // reste lisible même désactivée.
            const player = this.activeAudioPlayer?.();
            const seekable = Boolean(player?.seekable?.length)
                || Boolean(this.currentSpecialStream && durationFinite);
            this.miniPlayerProgress.max = String(durationFinite ? duration : 100);
            this.miniPlayerProgress.value = String(durationFinite ? Math.max(0, Math.min(displayedTime, duration)) : 0);
            this.miniPlayerProgress.disabled = !(durationFinite && seekable);
            this.miniPlayerProgress.style.setProperty('--mini-player-progress', `${progress}%`);
            if (durationFinite) {
                this.miniPlayerProgress.setAttribute('aria-valuetext',
                    `${this.formatPlayerTime(displayedTime)} sur ${this.formatPlayerTime(duration)}`);
            } else {
                this.miniPlayerProgress.removeAttribute('aria-valuetext');
            }
        }
        if (this.playerSeek) {
            // Deux jauges : le seek reste désactivé tant que le flux n'est
            // pas réellement seekable (relais sans durée/range) ; valeur 0
            // quand la durée est inconnue, comme la mini jauge — et la
            // prévisualisation de scrubbing est affichée.
            const player = this.activeAudioPlayer?.();
            const seekable = Boolean(player?.seekable?.length)
                || Boolean(this.currentSpecialStream && durationFinite);
            this.playerSeek.max = String(duration || 100);
            this.playerSeek.value = String(durationFinite ? Math.min(displayedTime, duration) : 0);
            this.playerSeek.disabled = !(durationFinite && seekable);
            this.playerSeek.style.setProperty('--player-progress', `${progress}%`);
        }
        if (this.playerCurrentTime) this.playerCurrentTime.innerText = this.formatPlayerTime(displayedTime);
        // Total inconnu (flux sans durée extraite) : tiret, jamais une valeur inventée.
        if (this.playerDuration) this.playerDuration.innerText = durationFinite
            ? this.formatPlayerTime(duration) : '—';
        this.updateLyricsProgress?.();
    },

    renderPlayerTransport() {
        const player = this.activeAudioPlayer();
        const playing = Boolean(player?.currentSrc && !player.paused && !player.ended);
        const label = playing ? 'Pause' : 'Lecture';
        const symbol = playing ? '❚❚' : '▶';
        [this.miniPlayPause, this.overlayPlayPause].filter(Boolean).forEach((button) => {
            button.setAttribute('aria-label', label);
            button.classList.toggle('is-playing', playing);
            button.classList.toggle('is-loading', this.playerState.loading && !playing);
            const icon = button.querySelector('[aria-hidden="true"]');
            if (icon) icon.textContent = symbol;
        });
    },

};
