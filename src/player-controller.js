import { trackLikeKey } from './client-utils.js';

export function createPlayerController({ apiUrl: API_URL, fetchImpl = (...args) => fetch(...args) }) {
    return {
    playbackStorageKey() {
        if (this.currentUser?.role === 'admin' || (!this.currentUser && this.authEnabled !== false)) return null;
        return `playbackResume:${this.currentUser?.id ?? 'local'}`;
    },

    savePlaybackPosition(force = false, nativeSnapshot = null) {
        const key = this.playbackStorageKey();
        const audio = nativeSnapshot ? {
            ...nativeSnapshot, paused: nativeSnapshot.paused === true, ended: false,
            currentSrc: 'native', readyState: 1
        } : this.activeAudioPlayer();
        const trackKey = trackLikeKey(this.playerState.currentTrack);
        if (!key || !audio || !trackKey || this.currentId == null || this.restoringPlayback || this.pendingPlaybackSeek
            || this.suppressMainPlayerEvents || this.suppressSpecialPlayerEvents
            || !audio.currentSrc || audio.readyState < 1 || !Number.isFinite(audio.currentTime)) return;
        const now = Date.now();
        if (!force && now - (this.lastPlaybackSave || 0) < 1000) return;
        const saved = {
                version: 1, trackId: Number(this.currentId), trackKey,
                position: audio.ended ? 0 : audio.currentTime + (nativeSnapshot ? 0 : this.currentSpecialStream?.startPosition || 0),
                playing: !audio.paused && !audio.ended, repeat: this.repeatTrack === true
        };
        try {
            window.localStorage.setItem(key, JSON.stringify(saved));
        } catch { /* Private browsing or full storage must not interrupt playback. */ }
        this.lastPlaybackSave = now;
        if (this.currentUser && this.accountPlaybackReady && !this.accountPlaybackBlocked) {
            return this.persistAccountPlayback(saved);
        }
    },

    persistAccountPlayback(saved) {
        // Serialize checkpoints, retaining the latest one while a request runs.
        // A slow earlier request must never overwrite a newer position.
        this.accountPlaybackQueued = saved;
        if (this.accountPlaybackWritePending) return this.accountPlaybackWritePending;
        const userId = this.currentUser?.id;
        const generation = this.accountPlaybackGeneration || 0;
        const pending = (async () => {
            while (this.accountPlaybackQueued && this.currentUser?.id === userId
                && (this.accountPlaybackGeneration || 0) === generation && !this.accountPlaybackBlocked) {
                const checkpoint = this.accountPlaybackQueued;
                this.accountPlaybackQueued = null;
                const claim = this.accountPlaybackClaimRequested === true;
                try {
                    const response = await fetchImpl(`${API_URL}/account_playback`, {
                        method: 'POST', credentials: 'include', keepalive: true,
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ ...checkpoint, claim }), signal: AbortSignal.timeout(5000)
                    });
                    if (this.currentUser?.id !== userId || (this.accountPlaybackGeneration || 0) !== generation) return;
                    if (response.ok && claim) this.accountPlaybackClaimRequested = false;
                    if (response.status === 409 && (await response.json()).transferred) {
                        this.accountPlaybackBlocked = true;
                        this.accountPlaybackQueued = null;
                        this.crossfade?.cancel();
                        this.pauseAudioWithDiagnostics(this.lecteur, 'playback-transferred');
                        this.showNotice('Lecture reprise sur un autre appareil.');
                    }
                } catch { /* Keep the local checkpoint during a temporary connection loss. */ }
            }
        })().finally(() => {
            if (this.accountPlaybackWritePending === pending) this.accountPlaybackWritePending = null;
        });
        this.accountPlaybackWritePending = pending;
        return pending;
    },

    clearPlaybackPosition() {
        const key = this.playbackStorageKey();
        try { if (key) window.localStorage.removeItem(key); } catch {}
        this.playbackRestoreGeneration = (this.playbackRestoreGeneration || 0) + 1;
        this.accountPlaybackGeneration = (this.accountPlaybackGeneration || 0) + 1;
        this.restoringPlayback = false;
        this.accountPlaybackReady = false;
        this.accountPlaybackClaimRequested = false;
        this.accountPlaybackQueued = null;
        this.pendingPlaybackSeek = false;
    },

    cancelPlaybackRestore() {
        this.playbackRestoreGeneration = (this.playbackRestoreGeneration || 0) + 1;
        this.restoringPlayback = false;
        this.pendingPlaybackSeek = false;
    },

    async restorePlaybackPosition() {
        const key = this.playbackStorageKey();
        if (!key || !this.activeAudioPlayer() || this.restoringPlayback || this.lecteur.currentSrc) return;
        const generation = (this.playbackRestoreGeneration || 0) + 1;
        this.playbackRestoreGeneration = generation;
        this.restoringPlayback = true;
        const stillCurrent = () => this.playbackRestoreGeneration === generation
            && this.playbackStorageKey() === key && !this.lecteur.currentSrc;
        try {
            let saved;
            let resumed;
            if (this.currentUser) {
                this.accountPlaybackBlocked = false;
                resumed = await this.apiFetch('/account_playback/restore', 'POST', {});
                if (!stillCurrent()) return;
                if (resumed === null) return;
                this.accountPlaybackReady = true;
                if (resumed?.resume) saved = { ...resumed.resume, trackId: resumed.currentId };
            }
            if (!saved) {
                try { saved = JSON.parse(window.localStorage.getItem(key)); } catch { return; }
                if (saved?.version !== 1 || !Number.isInteger(saved.trackId) || saved.trackId < 0
                    || typeof saved.trackKey !== 'string' || !Number.isFinite(saved.position) || saved.position < 0) return;
                const state = await this.apiFetch('/playback_state');
                if (!state || !stillCurrent() || state.currentId !== saved.trackId
                    || trackLikeKey(state.current) !== saved.trackKey) return;
                resumed = await this.apiFetch('/resume_playback', 'POST', {
                    trackId: saved.trackId, trackKey: saved.trackKey, position: saved.position, playing: saved.playing === true
                });
            }
            if (!resumed || !stillCurrent()) return;
            // Show the restored track on the current page while its private
            // audio file is being prepared, without advancing the queue.
            this.updatePlaybackUi(resumed);
            this.setRepeatMode(saved.repeat === true);
            this.playerState.currentTime = saved.position;
            this.playerState.loading = true;
            if (resumed.mode === 'special_stream') {
                await this.startSpecialPlayback(resumed);
                return;
            }
            const path = await this.waitForTrackReady(saved.trackId, 90000, { isCurrent: stillCurrent });
            if (!path || !stillCurrent()) {
                if (stillCurrent()) this.playerState.loading = false;
                return;
            }
            this.setMainAudioSource(path, { trigger: 'restore-playback', nextTrackId: saved.trackId });
            // Seeking waits for metadata, including when autoplay is disallowed.
            const audio = this.lecteur;
            const source = audio.src;
            this.pendingPlaybackSeek = true;
            const seek = () => {
                if (this.playbackRestoreGeneration !== generation || audio.src !== source) return;
                audio.currentTime = Number.isFinite(audio.duration)
                    ? Math.min(saved.position, Math.max(0, audio.duration - 0.1)) : saved.position;
                this.pendingPlaybackSeek = false;
                this.syncStateFromAudio(true);
            };
            if (audio.readyState >= 1) seek();
            else audio.addEventListener('loadedmetadata', seek, { once: true });
            this.userPausedAudio = saved.playing !== true;
            if (saved.playing === true) {
                const played = await this.playCurrentTrackWithReporting(audio, { trigger: 'restore-playback' });
                if (played === null) return;
            }
            void this.prefetchUpcomingTrack(resumed.queue || []);
        } catch {
            if (this.playbackRestoreGeneration === generation) {
                this.showNotice('La reprise est momentanément indisponible. Réessaie dans un instant.', true);
            }
        } finally {
            if (this.playbackRestoreGeneration === generation) this.restoringPlayback = false;
        }
    },

    bindAudioEvents(audio = this.lecteur) {
        if (!audio) return;
        this.audioEventPlayers ||= new WeakSet();
        if (this.audioEventPlayers.has(audio)) return;
        this.audioEventPlayers.add(audio);

        const eventsSuppressed = () => audio !== this.lecteur
            || this.suppressMainPlayerEvents || this.suppressSpecialPlayerEvents;
        const playerRole = () => this.currentSpecialStream ? 'special-stream-player' : 'main-player';

        audio.addEventListener('loadstart', () => {
            if (eventsSuppressed()) return;
            this.playerState.loading = true;
            this.renderPlayerTransport();
            console.debug('[Player] loading', this.currentId);
        });
        audio.addEventListener('loadedmetadata', () => { if (!eventsSuppressed()) this.syncStateFromAudio(true); });
        audio.addEventListener('canplay', () => {
            if (eventsSuppressed()) return;
            this.playerState.loading = false;
            this.syncStateFromAudio(true);
        });
        audio.addEventListener('playing', () => {
            if (eventsSuppressed()) return;
            if (this.sleepTimer?.check()) {
                this.crossfade?.cancel();
                this.pauseAudioWithDiagnostics(this.lecteur, 'sleep-timer');
                this.userPausedAudio = true;
                return;
            }
            this.userPausedAudio = false;
            this.consecutivePlaybackErrors = 0;
            this.handledPlaybackErrorKey = null;
            this.playFailureReportedKey = null;
            this.playerState.playing = true;
            this.playerState.loading = false;
            this.updateMediaPlaybackState('playing');
            this.syncStateFromAudio(true);
            // Démarrage effectif : la durée réelle du flux (une fois).
            if (this.currentSpecialStream) this.fetchStreamDurationOnce();
            console.debug('[Player] playing', this.currentId);
        });
        audio.addEventListener('pause', () => {
            const pauseDiagnostic = this.logObservedPause(audio, playerRole());
            if (eventsSuppressed()) return;
            this.playerState.playing = false;
            this.updateMediaPlaybackState(this.lecteur.ended ? 'none' : 'paused');
            if (!this.currentSpecialStream && this.isUnexpectedBackgroundPause(this.lecteur, pauseDiagnostic)) {
                this.logUnexpectedBackgroundPause(this.lecteur);
            }
            if (!this.lecteur.ended && !this.nextSongLoading) {
                this.userPausedAudio = true;
            }
            this.renderPlayerTransport();
            this.savePlaybackPosition(true);
        });
        audio.addEventListener('ended', () => {
            if (eventsSuppressed()) return;
            this.playerState.playing = false;
            this.updateMediaPlaybackState('none');
            this.renderPlayerTransport();
            console.debug('[Player] ended', this.currentId);
            if (this.currentSpecialStream) {
                void this.handleSpecialStreamEnded();
            } else {
                void this.advanceToNextSong('ended');
            }
        });
        audio.addEventListener('error', () => {
            if (eventsSuppressed()) return;
            if (this.currentSpecialStream) {
                void this.handleSpecialStreamError();
            } else {
                void this.handleMainAudioError();
            }
        });
        audio.addEventListener('timeupdate', () => {
            if (eventsSuppressed()) return;
            this.sleepTimer?.check();
            if (this.skipNonMusic?.()) return;
            this.syncStateFromAudio();
            this.crossfade?.tick(!this.repeatTrack && !this.currentSpecialStream
                && !this.nextSongLoading && !this.queueEditPromise, this.nextTrackPrefetch?.path);
        });
        audio.addEventListener('waiting', () => {
            if (!eventsSuppressed()) {
                this.playerState.loading = true;
                this.renderPlayerTransport();
            }
        });
        audio.addEventListener('seeked', () => { if (!eventsSuppressed()) this.syncStateFromAudio(true); });
    },

    syncStateFromAudio(forcePositionUpdate = false) {
        const player = this.activeAudioPlayer();
        if (!player) return;
        const offset = this.currentSpecialStream?.startPosition || 0;
        this.playerState.currentTime = Number.isFinite(player.currentTime) ? player.currentTime + offset : offset;
        // Flux spécial : JAMAIS la durée progressive du média ni la métadonnée
        // catalogue (peuvent différer du vrai flux) — la durée totale vient du
        // vrai downloader via /audio/:id/status. Fichiers classiques : durée
        // native conservée (curseur normal).
        if (this.currentSpecialStream) {
            const total = Number.isFinite(this.currentSpecialStream.durationSeconds)
                && this.currentSpecialStream.durationSeconds > 0
                ? this.currentSpecialStream.durationSeconds : 0;
            this.playerState.duration = total;
        } else {
            this.playerState.duration = Number.isFinite(player.duration) ? player.duration + offset : 0;
        }
        this.playerState.playing = !player.paused && !player.ended;
        this.updatePlayerProgress();
        this.renderPlayerTransport();
        this.updateMediaPositionState(player, forcePositionUpdate);
        this.savePlaybackPosition(forcePositionUpdate);
    },

    // Durée réelle du flux : UNE seule demande par stream, déclenchée au
    // démarrage effectif (événement playing) ; garde d'identité du stream,
    // erreur silencieuse (temps écoulé et total —), jamais de boucle.
    async fetchStreamDurationOnce() {
        const stream = this.currentSpecialStream;
        if (!stream || stream.durationFetched || stream.durationSeconds != null) return;
        stream.durationFetched = true;
        try {
            const status = await this.apiFetch(`/audio/${encodeURIComponent(stream.id)}/status`);
            if (this.currentSpecialStream !== stream) return;
            const duration = Number(status?.duration_seconds);
            if (Number.isFinite(duration) && duration > 0) {
                stream.durationSeconds = duration;
                this.syncStateFromAudio(true);
            }
        } catch { /* silencieux : temps écoulé et total — */ }
    },

    reportUnplayableTrack(reason, target = {}) {
        const trackId = target.trackId ?? this.currentId;
        const key = trackLikeKey(target.track ?? this.lastPlaybackState?.current);
        if (trackId == null || !key) return;
        void this.apiFetch('/playback/unplayable', 'POST', { trackId: Number(trackId), key, reason });
    },

    playFailureSourceKey(audio, trackId) {
        const source = audio?.currentSrc || audio?.src || '';
        if (trackId == null || !source) return '';
        return `${Number(trackId)}:${source}`;
    },

    // Distinct from handledPlaybackErrorKey: a promise-side failure claim must
    // never suppress the media error path's own notices or advance rules.
    claimPlayFailureReport(failureKey) {
        if (!failureKey) return false;
        if (this.playFailureReportedKey === failureKey) return false;
        this.playFailureReportedKey = failureKey;
        return true;
    },

    // Definitive play() rejections publish one failure entry per source, with
    // the track and account identities captured before playback started so a
    // concurrent change cancels the report instead of misattributing it.
    async playCurrentTrackWithReporting(audio, context = {}) {
        if (!audio) return false;
        const trackId = this.currentId;
        const track = this.lastPlaybackState?.current;
        const trackKey = trackLikeKey(track);
        const ownerId = this.currentUser?.id ?? null;
        const generation = this.accountPlaybackGeneration || 0;
        const source = audio.currentSrc || audio.src || '';
        const stream = this.currentSpecialStream;
        const played = await this.playAudioWithDiagnostics(audio, context);
        // Only the captured context may publish a failure: same track (id and
        // key), same player source, same account and generation, and for the
        // special stream the very same stream object.
        if (played !== false
            || Number(this.currentId) !== Number(trackId)
            || trackKey === ''
            || trackLikeKey(this.lastPlaybackState?.current) !== trackKey
            || source === ''
            || (audio.currentSrc || audio.src || '') !== source
            || (this.currentUser?.id ?? null) !== ownerId
            || (this.accountPlaybackGeneration || 0) !== generation) {
            return played;
        }
        if (stream
            && this.currentSpecialStream === stream
            && audio === this.specialPlayer
            && this.lastPlayRejection?.name !== 'NotAllowedError'
            && this.lastPlayRejection?.name !== 'AbortError') {
            // The still-current special stream owns the failure routine
            // (Spotify recovery plus a single report and its advance rules);
            // a later error event would otherwise add a duplicate entry or a
            // false positive once Spotify has recovered.
            await this.handleSpecialStreamError();
            return played;
        }
        if (this.lastPlayRejection?.name !== 'NotAllowedError'
            && this.lastPlayRejection?.name !== 'AbortError'
            && this.claimPlayFailureReport(this.playFailureSourceKey(audio, trackId))) {
            this.reportUnplayableTrack('play_failed', { trackId, track });
        }
        return played;
    },

    async handleMainAudioError() {
        if (!this.lecteur?.currentSrc || this.currentId == null) return;
        if (this.spotifyStreamRecovery?.trackId === this.currentId) return;
        if (this.nextSongLoading) {
            this.logNextDiagnostic('AUDIO_ERROR_DEFERRED_TO_TRANSITION', {
                trackId: this.currentId,
                code: this.lecteur.error?.code || null,
                src: this.lecteur.currentSrc
            }, true);
            return;
        }
        const errorKey = `${this.currentId}:${this.lecteur.currentSrc}`;
        if (this.handledPlaybackErrorKey === errorKey) return;
        this.handledPlaybackErrorKey = errorKey;
        // Keep the existing error handling; only the duplicate report is claimed.
        if (this.claimPlayFailureReport(errorKey)) this.reportUnplayableTrack('media_error');
        this.consecutivePlaybackErrors += 1;
        console.error('[Player] media error', {
            trackId: this.currentId,
            code: this.lecteur.error?.code || null
        });

        if (this.consecutivePlaybackErrors >= 3) {
            this.showNotice('Plusieurs musiques sont indisponibles. Lecture arrêtée.', true);
            return;
        }
        this.showNotice('Musique indisponible. Passage à la suivante.', true);
        await this.advanceToNextSong('error');
    },

    // Répétition FINIE (issue : 0→1→2→3→0 = relectures SUPPLÉMENTAIRES) :
    // setRepeatMode reste l'entrée de compat bool (restauration serveur :
    // true = 1 relecture) ; le clic du bouton passe par cycleRepeat ; la
    // boucle NATIVE n'est jamais utilisée (fichier ou flux) — sinon 'ended'
    // ne part jamais et le compteur ne décrémente pas.
    setRepeatMode(enabled) {
        this.setRepeatCount(enabled === true ? 1 : 0);
    },

    setRepeatCount(count) {
        const remaining = Number.isInteger(count) && count > 0 ? Math.min(count, 3) : 0;
        this.repeatCount = remaining;
        this.repeatTrack = remaining > 0;
        this.crossfade?.cancel();
        if (this.lecteur) this.lecteur.loop = false;
        if (this.specialPlayer) this.specialPlayer.loop = false;
        this.renderRepeatState?.();
    },

    cycleRepeat() {
        this.setRepeatCount(((this.repeatCount || 0) + 1) % 4);
    },

    // Le compteur restant est rendu accessible (bouton #reloadBtn).
    renderRepeatState() {
        const button = document.getElementById?.('reloadBtn');
        const count = this.repeatCount || 0;
        button?.setAttribute('aria-pressed', String(count > 0));
        const label = count > 0
            ? `Répéter encore ${count} fois après ce morceau (clic pour changer)`
            : 'Répéter le morceau : 1, 2 ou 3 relectures (clic pour cycler)';
        button?.setAttribute('title', label);
        button?.setAttribute('aria-label', label);
        const text = button?.querySelector?.('span:last-child');
        if (text) text.textContent = count > 0 ? `Relire ×${count}` : 'Relire';
    },

    async repeatCurrentTrack() {
        if (!this.currentSpecialStream) {
            this.restartCurrentTrack();
            return;
        }
        const trackId = this.currentId;
        const track = this.lastPlaybackState?.current;
        const ownerId = this.currentUser?.id ?? null;
        const generation = this.accountPlaybackGeneration || 0;
        this.nextSongLoading = true;
        try {
            await this.stopSpecialPlayback('finished', { preserveAudio: true });
            const path = await this.waitForTrackReady(trackId);
            if (!path) {
                // Identity is still reliable: the same account still has the
                // same current track that never became ready.
                if (this.currentId === trackId
                    && (this.currentUser?.id ?? null) === ownerId
                    && (this.accountPlaybackGeneration || 0) === generation) {
                    this.reportUnplayableTrack('not_ready', { trackId, track });
                }
                return;
            }
            if (this.currentId !== trackId) return;
            await this.loadAndPlayMainSource(path, { trigger: 'repeat-current-track', nextTrackId: trackId });
        } finally {
            this.nextSongLoading = false;
        }
    },

    async previousTrack() {
        if (this.nextSongLoading || this.previousSongLoading) return;
        const time = (this.activeAudioPlayer()?.currentTime ?? 0) + (this.currentSpecialStream?.startPosition || 0);
        if (time >= 4) return this.restartCurrentTrack();
        this.previousSongLoading = true;
        try {
            await this.queueEditPromise;
            await this.syncPrefetchedTransitions();
            if (this.pendingPrefetchedTransitions.length > 0) return;
            const state = await this.apiFetch('/playback_state');
            if (!state) return;
            if (state.previousId == null) return this.restartCurrentTrack();
            await this.nextSong('previous');
        } finally {
            this.previousSongLoading = false;
        }
    },

    restartCurrentTrack() {
        if (this.currentSpecialStream?.startPosition) return this.repeatCurrentTrack();
        this.crossfade?.cancel();
        const player = this.activeAudioPlayer();
        if (!player) return;
        player.currentTime = 0;
        return this.playCurrentTrackWithReporting(player, { trigger: 'restart-current-track' });
    },

    async playAudioWithDiagnostics(audio, context = {}, { reportRejection = true } = {}) {
        if (!audio) return false;
        if (['play-pause-control', 'media-session-play', 'restart-current-track'].includes(context.trigger)) {
            this.accountPlaybackBlocked = false;
            this.accountPlaybackClaimRequested = true;
        }
        if (['play-pause-control', 'media-session-play', 'restart-current-track'].includes(context.trigger)) this.sleepTimer?.resume();
        // A transition may resolve after the timer. Its source can be prepared,
        // but leave it paused without treating the user's pause as a play failure.
        if (this.sleepTimer?.check()) {
            this.crossfade?.cancel();
            this.pauseAudioWithDiagnostics(audio, 'sleep-timer');
            return true;
        }
        const request = this.pendingPlay = { audio };
        const source = audio.src;
        const isCurrent = () => this.pendingPlay === request && audio.src === source && this.activeAudioPlayer() === audio;
        this.lastPlayRejection = null;
        this.logNextDiagnostic('BEFORE_PLAY', {
            ...this.audioDiagnosticSnapshot(audio),
            ...context
        });

        try {
            this.logNextDiagnostic('CALL_PLAY', {
                playerInstanceId: this.diagnosticInstanceId(audio),
                src: audio.currentSrc || audio.src,
                paused: audio.paused,
                ...context
            });
            const result = audio.play();
            const returnedPromise = Boolean(result && typeof result.then === 'function');
            this.logNextDiagnostic('PLAY_RETURNED', {
                playerInstanceId: this.diagnosticInstanceId(audio),
                returnedPromise,
                ...context
            });
            if (returnedPromise) await result;
            if (!isCurrent()) return null;
            this.logNextDiagnostic('PLAY_RESOLVED', {
                playerInstanceId: this.diagnosticInstanceId(audio),
                paused: audio.paused,
                ended: audio.ended,
                currentTime: audio.currentTime,
                readyState: audio.readyState,
                ...context
            });
            return true;
        } catch (error) {
            // A replaced source or explicit pause cancels play; it is not a failed track.
            if (!isCurrent()) {
                this.logNextDiagnostic('PLAY_CANCELLED', { ...context, name: error?.name });
                return null;
            }
            this.lastPlayRejection = error;
            this.logNextDiagnostic('PLAY_REJECTED', {
                playerInstanceId: this.diagnosticInstanceId(audio),
                name: error?.name || 'Error',
                message: error?.message || String(error),
                stack: error?.stack || '',
                ...context
            }, true);
            if (reportRejection) this.handlePlayRejection(error);
            return false;
        }
    },

    handlePlayRejection(err) {
        console.error('[Player] play rejected', err);
        const blocked = err?.name === 'NotAllowedError';
        this.showNotice(
            blocked
                ? 'Touchez Lecture pour autoriser le navigateur à démarrer le son.'
                : 'La lecture audio n’a pas pu démarrer.',
            true
        );
    },

    clearMainAudio() {
        this.crossfade?.clear();
        if (!this.lecteur) return;
        this.suppressMainPlayerEvents = true;
        try {
            this.pauseAudioWithDiagnostics(this.lecteur, 'clear-main-audio');
            this.logNextDiagnostic('REMOVE_SRC', {
                operation: 'clear-main-audio',
                playerInstanceId: this.diagnosticInstanceId(this.lecteur)
            });
            this.lecteur.removeAttribute('src');
            this.logNextDiagnostic('CALL_LOAD', {
                operation: 'clear-main-audio',
                playerInstanceId: this.diagnosticInstanceId(this.lecteur)
            });
            this.lecteur.load();
        } finally {
            this.suppressMainPlayerEvents = false;
        }
        this.playerState.playing = false;
        this.playerState.loading = false;
        this.playerState.currentTime = 0;
        this.playerState.duration = 0;
    },

    setMainAudioSource(path, context = {}) {
        this.pendingPlay = null;
        if (context.trigger !== 'restore-playback') {
            this.cancelPlaybackRestore();
        }
        this.pendingPlaybackSeek = false;
        this.crossfade?.cancel();
        this.handledPlaybackErrorKey = null;
        this.playFailureReportedKey = null;
        this.lastPositionStateSecond = -1;
        this.playerState.loading = true;
        const nextUrl = `${API_URL}${path}`;
        if (this.audioBackgroundDebug) {
            const payload = {
                event: 'active',
                timestamp: this.diagnosticTimestamp(),
                role: 'main-player',
                playerInstanceId: this.diagnosticInstanceId(this.lecteur),
                elementId: this.lecteur?.id || null,
                nextTrackId: context.nextTrackId ?? null
            };
            this.recordAudioDiagnostic('[PLAYER_INSTANCE]', 'active', payload);
            console.log('[PLAYER_INSTANCE]', payload);
        }
        this.logNextDiagnostic('SET_SRC', {
            playerInstanceId: this.diagnosticInstanceId(this.lecteur),
            nextUrl,
            ...context
        });
        // JAMAIS de boucle native : le compteur de relectures gouverne (le
        // 'ended' doit partir pour décrémenter) — fichier ET flux.
        this.lecteur.loop = false;
        this.lecteur.src = nextUrl;
        this.logNextDiagnostic('CALL_LOAD', {
            playerInstanceId: this.diagnosticInstanceId(this.lecteur),
            src: this.lecteur.src,
            ...context
        });
        this.lecteur.load();
    },

    mediaPathForRetry(path, attempt) {
        const diagnosticParameter = this.audioBackgroundDebug ? 'audio_debug=1' : '';
        const retryParameter = attempt > 0 ? `youplayer_retry=${Date.now()}-${attempt}` : '';
        const parameters = [diagnosticParameter, retryParameter].filter(Boolean);
        if (parameters.length === 0) return path;
        const separator = String(path).includes('?') ? '&' : '?';
        return `${path}${separator}${parameters.join('&')}`;
    },

    async loadAndPlayMainSource(path, context = {}, maxAttempts = 2) {
        const incoming = context.crossfadeHandoff ? this.crossfade?.take(path) : null;
        if (incoming) {
            this.cancelPlaybackRestore();
            this.pendingPlaybackSeek = false;
            this.lecteur = incoming;
            this.specialPlayer = incoming;
            this.handledPlaybackErrorKey = null;
            this.consecutivePlaybackErrors = 0;
            this.playerState.loading = false;
            this.updateMediaPlaybackState('playing');
            this.syncStateFromAudio(true);
            this.markRecentBackgroundAutoStart(incoming, context);
            return true;
        }
        for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
            const candidatePath = this.mediaPathForRetry(path, attempt);
            this.setMainAudioSource(candidatePath, {
                ...context,
                sourceAttempt: attempt + 1,
                maxSourceAttempts: maxAttempts
            });
            const playResolved = await this.playAudioWithDiagnostics(this.lecteur, {
                ...context,
                sourceAttempt: attempt + 1,
                maxSourceAttempts: maxAttempts
            }, {
                reportRejection: attempt === maxAttempts - 1
            });
            if (playResolved === null) return null;
            if (playResolved) {
                this.markRecentBackgroundAutoStart(this.lecteur, context);
                return true;
            }

            const errorName = this.lastPlayRejection?.name || 'Error';
            if (errorName === 'NotAllowedError') {
                this.handlePlayRejection(this.lastPlayRejection);
                this.logNextDiagnostic('SOURCE_RETRY_CANCELLED_AUTOPLAY_BLOCKED', {
                    ...context,
                    sourceAttempt: attempt + 1
                }, true);
                return false;
            }
            if (attempt < maxAttempts - 1) {
                this.logNextDiagnostic('SOURCE_RETRY', {
                    ...context,
                    failedAttempt: attempt + 1,
                    nextAttempt: attempt + 2,
                    name: errorName,
                    message: this.lastPlayRejection?.message || ''
                }, true);
            }
        }
        return false;
    },


    async revealCurrentTrack() {
        if (this.currentId === null || this.currentId === undefined) return;
        await this.loadView('playlist');
        const current = document.getElementById(String(this.currentId));
        current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        current?.focus?.({ preventScroll: true });
    },

    async reconcilePlaybackAfterWake() {
        this.logNextDiagnostic('WAKE_RECONCILE_START', {
            pendingTransitions: this.pendingPrefetchedTransitions.length,
            mainAudioEnded: this.lecteur?.ended ?? null
        });
        await this.syncPrefetchedTransitions();
        if (this.pendingPrefetchedTransitions.length === 0) await this.refreshPlaybackState();
        await this.recoverEndedPlayback();
        this.logNextDiagnostic('WAKE_RECONCILE_COMPLETE', {
            pendingTransitions: this.pendingPrefetchedTransitions.length,
            mainAudioEnded: this.lecteur?.ended ?? null
        });
    },

    async refreshPlaybackState(state = null) {
        if (!state && this.pendingPrefetchedTransitions.length > 0) {
            await this.syncPrefetchedTransitions();
            if (this.pendingPrefetchedTransitions.length > 0) return this.lastPlaybackState;
        }
        // Époque de confirmation des réordres : capturée AVANT l'attente du
        // GET. Un POST /queue/reorder réussi pendant l'attente invalide la
        // réponse (partie d'avant le POST) — ignorée SANS updatePlaybackUi ni
        // prefetch pour ne pas écraser l'ordre confirmé ; les états injectés
        // explicitement (paramètre) ne passent jamais par cette garde, et la
        // garde compte/génération préserve les refresh d'un changement de
        // compte (aucun refresh supprimé pour un autre compte).
        const reorderEpoch = this.queueReorderEpoch || 0;
        const ownerId = this.currentUser?.id ?? null;
        const generation = this.accountPlaybackGeneration || 0;
        const data = state || await this.apiFetch('/playback_state');
        if (!data || typeof data !== 'object') return null;
        if (!state && (this.queueReorderEpoch || 0) !== reorderEpoch
            && (this.currentUser?.id ?? null) === ownerId
            && (this.accountPlaybackGeneration || 0) === generation) {
            console.warn('[queue-reorder] ignore-stale-refresh');
            return this.lastPlaybackState;
        }
        this.updatePlaybackUi(data);
        if (data.first_track_special_pending === true) {
            this.clearNextTrackPrefetch();
        } else {
            this.prefetchUpcomingTrack(data.queue || []);
        }
        return data;
    },

    clearNextTrackPrefetch() {
        this.crossfade?.clear();
        this.prefetchGeneration += 1;
        this.nextTrackPrefetch = null;
        this.nextTrackPrefetchPromise = null;
    },

    // --- File optimiste (UX 1/2/4) : la base est la file serveur confirmée
    // (lastPlaybackState.queue) ; les mouvements en attente sont identifiés
    // par __sessionIndex UNIQUE + ancre (l'élément visé, déplacé vers le bas)
    // et re-joués sur la base à chaque rendu — jamais updatePlaybackUi sur un
    // état spéculatif (préchargement/lecture intacts). pendingQueueBaseIds
    // mémorise la base confirmée sur laquelle l'optimisme est fondé : si la
    // file confirmée change extérieurement, l'optimisme est annulé (jamais
    // de POST aveugle sur une base inconnue).
    optimisticQueueModel() {
        const base = Array.isArray(this.lastPlaybackState?.queue) ? this.lastPlaybackState.queue : [];
        const model = base.slice();
        for (const move of this.pendingQueueMoves || []) {
            const from = model.findIndex(track => track?.__sessionIndex === move.trackId);
            if (from < 0) continue; // introuvable : sera purgé au POST (statut)
            const [moved] = model.splice(from, 1);
            let to = model.length - 1;
            if (move.anchorId != null) {
                const anchorIndex = model.findIndex(track => track?.__sessionIndex === move.anchorId);
                if (anchorIndex >= 0) to = anchorIndex;
            }
            model.splice(Math.max(0, to), 0, moved);
        }
        return model;
    },

    // Rendu optimiste des DEUX vues (bureau + tiroir) sans toucher l'état
    // de lecture ni le préchargement.
    renderOptimisticQueue() {
        this.renderUpcomingQueue(this.optimisticQueueModel());
        // Éligibilité des poignées « En cours » maintenue avant tout contact.
        this.refreshPlaylistHandleEligibility?.();
        // L'ordre de lecture devient VISIBLE dans « En cours » (projection
        // par slots, différée si un drag y est actif).
        this.refreshPlaylistQueueProjection?.();
    },

    // Drag « En cours » (#playlist-list) : la photo sert au MÊME geste mais
    // ne réordonne JAMAIS la playlist persistée — mapping vers la file de
    // LECTURE via le MODÈLE OPTIMISTE (les mouvements en attente inclus —
    // un drop En cours après un drop file rapide n'est jamais périmé) : la
    // source et l'ancre doivent y être présentes et uniques (le courant/
    // l'historique n'y sont jamais) ; sinon statut visible, jamais de POST.
    // from/to sont des positions de l'ordre playlist rendu (snapshot des
    // candidats) → positions dans l'espace du modèle (recomputés ensuite en
    // espace confirmé par identités, comme la file).
    mapPlaylistDropToQueue({ from, to, snapshot }) {
        const ids = Array.isArray(snapshot) ? snapshot : [];
        const sourceId = ids[from];
        const anchorId = ids.filter((_, index) => index !== from)[to] ?? null;
        const queueIds = this.optimisticQueueModel()
            .map(track => track?.__sessionIndex).filter(id => id != null);
        const occurrences = id => queueIds.filter(item => item === id).length;
        if (sourceId == null || occurrences(sourceId) !== 1
            || (anchorId != null && occurrences(anchorId) !== 1)) {
            this.setQueueReorderStatus("Ce titre n'est pas dans les prochains morceaux.");
            return null;
        }
        const fromQ = queueIds.indexOf(sourceId);
        const toQ = anchorId == null
            ? queueIds.length - 1
            : queueIds.filter(id => id !== sourceId).indexOf(anchorId);
        if (fromQ === toQ) {
            // Déjà à cette place dans l'ordre de lecture : pas de POST.
            this.setQueueReorderStatus('Déplacement insuffisant : aucun changement.');
            return null;
        }
        return { from: fromQ, to: toQ, snapshot: queueIds };
    },

    // Appelé par updatePlaybackUi après l'adoption d'un état serveur.
    renderQueueWithPendingMoves() {
        if (!Array.isArray(this.pendingQueueMoves) || this.pendingQueueMoves.length === 0) return;
        const currentOwner = this.currentUser?.id ?? null;
        const currentGeneration = this.accountPlaybackGeneration || 0;
        // Purge sélective : les mouvements d'un autre compte/époque partent
        // silencieusement ; ceux du compte courant sont jugés sur la base.
        this.pendingQueueMoves = this.pendingQueueMoves.filter(
            move => move.ownerId === currentOwner && move.generation === currentGeneration);
        if (this.pendingQueueMoves.length === 0) return;
        // La file confirmée a changé extérieurement (autre appareil, refresh)
        // : l'optimisme n'est plus fondé sur la base → annulé, le rendu
        // serveur (state.queue) fait foi — aucun POST aveugle au prochain
        // tour ; statut visible pour le même compte, sans refresh ajouté.
        const confirmedIds = (this.lastPlaybackState?.queue || []).map(track => track?.__sessionIndex ?? null);
        if (JSON.stringify(confirmedIds) !== JSON.stringify(this.pendingQueueBaseIds ?? null)) {
            console.warn('[queue-reorder] cancel', { reason: 'confirmed-changed-externally' });
            this.pendingQueueMoves = [];
            this.pendingQueueBaseIds = null;
            this.setQueueReorderStatus('Réordonnancement annulé : la file a changé. Réessaie.');
            return;
        }
        this.renderOptimisticQueue();
    },

    // Statut honnête de fin d'opération : si l'ordre confirmé final revient
    // à la baseline du premier mouvement (mouvements qui s'annulent), ne
    // PAS annoncer « File mise à jour. » ; la baseline n'est comparable que
    // si elle existe (posée au premier push) et plus rien n'est en attente.
    queueNetZeroStatus(finalIds) {
        const baseline = Array.isArray(this.queueOperationBaselineIds)
            ? this.queueOperationBaselineIds : null;
        this.queueOperationBaselineIds = null;
        const netZero = baseline != null
            && JSON.stringify(finalIds ?? []) === JSON.stringify(baseline);
        return netZero ? "Aucun changement dans l'ordre de lecture." : 'File mise à jour.';
    },

    // Réordonnancement de la file « À suivre » (issue #48) : drop → rendu
    // optimiste immédiat des deux vues, mouvement mis en attente ; les POST
    // partent en FIFO et sont RECALCULÉS à chaque fois dans l'ordre confirmé
    // (from/to par __sessionIndex unique + snapshot frais complet — jamais
    // le snapshot du geste, périmé dès le second geste rapproché). 409/erreur
    // → rollback visuel + resync, JAMAIS de retry aveugle ; identifiants
    // introuvables/ambigus, lecture changée ou base confirmée changée →
    // annulation visible. Gardes compte/génération/courant avant et après
    // chaque attente ; statut succès seulement quand TOUT est confirmé ;
    // jamais de lecture lancée.
    reorderQueueTracks({ from, to, snapshot }) {
        if (this.nextSongLoading || this.streamSeekPending) {
            const reason = this.nextSongLoading ? 'nextSongLoading' : 'streamSeekPending';
            console.warn('[queue-reorder] skip', { reason });
            this.setQueueReorderStatus('Impossible de réordonner : un changement de morceau est en cours.');
            return Promise.resolve();
        }
        // Captures AVANT l'attente et l'assignation de la tâche (normalisées).
        const ownerId = this.currentUser?.id ?? null;
        const generation = this.accountPlaybackGeneration || 0;
        const currentId = this.lastPlaybackState?.currentId ?? null;
        // Mouvements déjà CONFIRMÉS par cette opération : le statut d'un
        // 409 sur un suivant doit refléter le succès partiel réel.
        let confirmedMoves = 0;
        // Identité du mouvement depuis l'ordre AFFICHÉ : le snapshot du geste
        // doit correspondre EXACTEMENT au modèle optimiste (longueur ET ordre)
        // — un DOM périmé (refresh pendant drag) rend les positions ambiguës
        // → annulation visible sans POST.
        const model = this.optimisticQueueModel();
        const modelIds = model.map(track => track?.__sessionIndex ?? null);
        if (!Number.isInteger(from) || !Number.isInteger(to)
            || !Array.isArray(snapshot) || snapshot.length !== modelIds.length
            || !modelIds.every((id, index) => id === snapshot[index])
            || from < 0 || to < 0 || from >= model.length || to > model.length - 1
            || snapshot[from] == null || from === to) {
            // Geste incohérent avec le modèle (file changée extérieurement) :
            // annulation visible, resync — jamais de POST au hasard.
            console.warn('[queue-reorder] skip', { reason: 'stale-model' });
            this.setQueueReorderStatus('Réordonnancement annulé : la file a changé. Réessaie.');
            return this.refreshPlaybackState();
        }
        const sourceId = snapshot[from];
        const anchorId = snapshot.filter((_, index) => index !== from)[to] ?? null;
        this.pendingQueueMoves ||= [];
        // Première opération en vol : la base confirmée est mémorisée (les
        // suivants s'y ajoutent, la base ne change que par confirmation) ;
        // la BASELINE (ordre avant tout mouvement de l'opération) sert au
        // statut honnête net-zéro.
        if (this.pendingQueueMoves.length === 0) {
            this.pendingQueueBaseIds = (this.lastPlaybackState?.queue || [])
                .map(track => track?.__sessionIndex ?? null);
            this.queueOperationBaselineIds = [...this.pendingQueueBaseIds];
        }
        this.pendingQueueMoves.push({ trackId: sourceId, anchorId, ownerId, generation });
        // Point UX 1 : rendu immédiat des deux vues (état spéculatif rendu
        // SANS updatePlaybackUi — lecture/préchargement intacts).
        this.renderOptimisticQueue();
        // Abandon de CETTE opération : purge de ses mouvements seulement
        // (jamais ceux d'un autre compte), rollback visuel sur la file
        // confirmée, statut — l'UI spéculative ne reste jamais bloquée.
        const abandonOwnMoves = message => {
            this.pendingQueueMoves = (this.pendingQueueMoves || [])
                .filter(move => !(move.ownerId === ownerId && move.generation === generation));
            this.pendingQueueBaseIds = this.pendingQueueMoves.length > 0 ? this.pendingQueueBaseIds : null;
            // L'opération est finie : la baseline net-zéro n'a plus de sens.
            this.queueOperationBaselineIds = null;
            if ((this.currentUser?.id ?? null) !== ownerId
                || (this.accountPlaybackGeneration || 0) !== generation) return;
            this.renderUpcomingQueue(Array.isArray(this.lastPlaybackState?.queue) ? this.lastPlaybackState.queue : []);
            this.setQueueReorderStatus(message);
        };
        const previous = this.queueEditPromise || Promise.resolve();
        const task = previous.catch(() => {}).then(async () => {
            while (this.pendingQueueMoves.length > 0) {
                // Garde re-vérifiée à chaque mouvement : l'état a pu changer.
                if (this.nextSongLoading || this.streamSeekPending) {
                    const reason = this.nextSongLoading ? 'nextSongLoading' : 'streamSeekPending';
                    console.warn('[queue-reorder] skip', { reason });
                    abandonOwnMoves('Réordonnancement annulé : un changement de morceau est en cours.');
                    return;
                }
                await this.syncPrefetchedTransitions();
                if (this.pendingPrefetchedTransitions.length > 0) {
                    console.warn('[queue-reorder] skip',
                        { reason: 'pendingPrefetchedTransitions', count: this.pendingPrefetchedTransitions.length });
                    abandonOwnMoves('Réordonnancement annulé : une transition de morceau est en cours. Réessaie dans un instant.');
                    return;
                }
                // Compte/génération changés : purge de NOS mouvements
                // seulement, aucun rendu ni statut pour l'autre compte.
                if ((this.currentUser?.id ?? null) !== ownerId
                    || (this.accountPlaybackGeneration || 0) !== generation) {
                    console.warn('[queue-reorder] skip', { reason: 'account-or-generation-changed' });
                    this.pendingQueueMoves = (this.pendingQueueMoves || [])
                        .filter(move => !(move.ownerId === ownerId && move.generation === generation));
                    return;
                }
                if ((this.lastPlaybackState?.currentId ?? null) !== currentId) {
                    console.warn('[queue-reorder] skip', { reason: 'current-changed' });
                    abandonOwnMoves('Réordonnancement annulé : la lecture a changé.');
                    await this.refreshPlaybackState();
                    return;
                }
                // Recalcul dans l'ordre CONFIRMÉ : identifiant unique exigé
                // (ambiguïté = doublon → annulation visible), snapshot frais
                // complet — jamais le snapshot périmé du geste.
                const confirmed = Array.isArray(this.lastPlaybackState?.queue) ? this.lastPlaybackState.queue : [];
                const move = this.pendingQueueMoves[0];
                const fromOccurrences = confirmed.filter(track => track?.__sessionIndex === move.trackId).length;
                const anchorOccurrences = move.anchorId == null ? 0
                    : confirmed.filter(track => track?.__sessionIndex === move.anchorId).length;
                if (fromOccurrences !== 1 || (move.anchorId != null && anchorOccurrences !== 1)
                    || confirmed.length === 0) {
                    console.warn('[queue-reorder] abort', { reason: 'identity-ambiguous' });
                    abandonOwnMoves('Réordonnancement annulé : la file a changé. Réessaie.');
                    await this.refreshPlaybackState();
                    return;
                }
                // La base confirmée doit être celle sur laquelle l'optimisme
                // a été construit ; sinon annulation (jamais de POST aveugle).
                const confirmedIds = confirmed.map(track => track?.__sessionIndex ?? null);
                if (JSON.stringify(confirmedIds) !== JSON.stringify(this.pendingQueueBaseIds ?? null)) {
                    console.warn('[queue-reorder] abort', { reason: 'confirmed-changed-externally' });
                    abandonOwnMoves('Réordonnancement annulé : la file a changé. Réessaie.');
                    await this.refreshPlaybackState();
                    return;
                }
                const postFrom = confirmed.findIndex(track => track?.__sessionIndex === move.trackId);
                let postTo;
                if (move.anchorId == null) {
                    postTo = confirmed.length - 1;
                } else {
                    const anchorIndex = confirmed.findIndex(track => track?.__sessionIndex === move.anchorId);
                    // L'ancre est l'élément visé : après retrait de la source,
                    // il remonte d'un cran si elle était après lui.
                    postTo = anchorIndex > postFrom ? anchorIndex - 1 : anchorIndex;
                }
                if (postFrom === postTo) {
                    // Mouvement devenu no-op après rebasage (gestes rapprochés,
                    // réponse serveur divergente) : consommé SANS POST
                    // (l'endpoint rejetterait un déplacement nul) ; rendu de
                    // l'état confirmé + restants, statut final honnête.
                    console.warn('[queue-reorder] skip', { reason: 'no-op-after-rebase' });
                    this.pendingQueueMoves.shift();
                    this.renderOptimisticQueue();
                    if (this.pendingQueueMoves.length === 0) {
                        this.pendingQueueBaseIds = null;
                        this.setQueueReorderStatus(this.queueNetZeroStatus(confirmedIds));
                    }
                    continue;
                }
                this.clearNextTrackPrefetch();
                const data = await this.apiFetch('/queue/reorder', 'POST', {
                    from: postFrom, to: postTo,
                    snapshot: confirmedIds,
                    currentId
                });
                // Après l'attente : jamais d'adoption ni de refresh d'un autre compte.
                if ((this.currentUser?.id ?? null) !== ownerId
                    || (this.accountPlaybackGeneration || 0) !== generation) {
                    console.warn('[queue-reorder] skip', { reason: 'account-or-generation-changed-after-post' });
                    this.pendingQueueMoves = (this.pendingQueueMoves || [])
                        .filter(move => !(move.ownerId === ownerId && move.generation === generation));
                    this.pendingQueueBaseIds = this.pendingQueueMoves.length > 0 ? this.pendingQueueBaseIds : null;
                    return;
                }
                if (!data || !Array.isArray(data.queue)) {
                    // File changée (409) ou route indisponible (404) : rollback
                    // visuel + statut inline d'après lastApiError, resync —
                    // JAMAIS de retry de mutation en aveugle. Si des mouvements
                    // de cette opération sont déjà confirmés (persistés), le
                    // statut reflète le succès partiel au lieu d'un échec
                    // trompeur ; jamais de « File mise à jour. » pour un POST
                    // refusé.
                    const status = this.lastApiError?.status;
                    abandonOwnMoves(status === 409
                        ? (confirmedMoves > 0
                            ? 'Un déplacement enregistré, le suivant refusé : la file a changé.'
                            : 'Impossible de réordonner : la file vient de changer.')
                        : status === 404
                            ? 'Réordonnancement indisponible : mets à jour le serveur.'
                            : 'Impossible de réordonner. Réessaie dans un instant.');
                    await this.refreshPlaybackState();
                    return;
                }
                // Confirmé : mouvement consommé AVANT l'adoption (le hook de
                // updatePlaybackUi ne doit pas le rejouer) ; la base confirmée
                // est mise à jour avant l'adoption (le hook y retrouve son
                // optimisme pour les mouvements restants) ; l'époque de
                // confirmation invalide les GET /playback_state partis avant.
                this.pendingQueueMoves.shift();
                this.pendingQueueBaseIds = data.queue.map(track => track?.__sessionIndex ?? null);
                this.queueReorderEpoch = (this.queueReorderEpoch || 0) + 1;
                confirmedMoves += 1;
                this.updatePlaybackUi(data);
                this.clearNextTrackPrefetch();
                if (!data.first_track_special_pending) {
                    void this.prefetchUpcomingTrack(data.queue || []);
                }
                // Statut succès seulement quand TOUT est confirmé (aucun
                // « succès » si un nouveau mouvement est en vol) et honnête :
                // l'ordre final égal à la baseline = net zéro.
                if (this.pendingQueueMoves.length === 0) {
                    this.setQueueReorderStatus(this.queueNetZeroStatus(
                        data.queue.map(track => track?.__sessionIndex ?? null)));
                }
            }
        }).finally(() => {
            if (this.queueEditPromise === task) this.queueEditPromise = null;
        });
        this.queueEditPromise = task;
        return task.catch(error => {
            console.warn('[queue-reorder] error', { name: error?.name || 'Error' });
            // Purge SÉLECTIVE : seulement les mouvements de CETTE opération
            // (propriétaire/époque) — ceux d'un nouveau compte sont préservés.
            this.pendingQueueMoves = (this.pendingQueueMoves || [])
                .filter(move => !(move.ownerId === ownerId && move.generation === generation));
            this.pendingQueueBaseIds = this.pendingQueueMoves.length > 0 ? this.pendingQueueBaseIds : null;
            this.queueOperationBaselineIds = null;
            // Garde AVANT le rendu/statut/refresh : jamais rien toucher pour
            // un compte changé — ses états restent intacts.
            if ((this.currentUser?.id ?? null) !== ownerId
                || (this.accountPlaybackGeneration || 0) !== generation) return;
            this.renderUpcomingQueue(Array.isArray(this.lastPlaybackState?.queue) ? this.lastPlaybackState.queue : []);
            this.setQueueReorderStatus('Impossible de réordonner. Réessaie dans un instant.');
            return this.refreshPlaybackState();
        });
    },

    async prefetchUpcomingTrack(queue = []) {
        const nextTrack = Array.isArray(queue) ? queue[0] : null;
        const nextTrackId = nextTrack?.__sessionIndex;
        // SoundCloud plays through the direct relay stream: /next_song opens
        // it, no hidden /play_status polling is needed here.
        if (nextTrack?.type === 'soundcloud' || !Number.isInteger(nextTrackId)) {
            this.clearNextTrackPrefetch();
            return null;
        }

        if (this.nextTrackPrefetch?.trackId === nextTrackId && this.nextTrackPrefetch?.path) {
            return this.nextTrackPrefetch;
        }

        if (this.nextTrackPrefetchPromise?.trackId === nextTrackId) {
            return this.nextTrackPrefetchPromise.promise;
        }

        this.clearNextTrackPrefetch();
        const generation = this.prefetchGeneration;
        const promise = (async () => {
            const readyPath = await this.waitForTrackReady(nextTrackId, 120000, { silent: true });
            if (generation !== this.prefetchGeneration) return null;
            if (!readyPath) {
                if (this.nextTrackPrefetchPromise?.trackId === nextTrackId) {
                    this.nextTrackPrefetchPromise = null;
                }
                return null;
            }

            const prefetched = {
                trackId: nextTrackId,
                path: readyPath,
                track: nextTrack
            };
            this.nextTrackPrefetch = prefetched;
            void this.crossfade?.prepare(prefetched);
            this.logNextDiagnostic('PREFETCH_READY', {
                trackId: nextTrackId,
                path: readyPath,
                strategy: 'readiness-only'
            });
            console.debug('[Player] loading next', nextTrackId);
            if (this.nextTrackPrefetchPromise?.trackId === nextTrackId) {
                this.nextTrackPrefetchPromise = null;
            }
            return prefetched;
        })();

        this.nextTrackPrefetchPromise = {
            trackId: nextTrackId,
            promise
        };
        return promise;
    },

    async recoverEndedPlayback() {
        if (!this.lecteur || this.userPausedAudio || this.nextSongLoading) return;
        if (this.lecteur.ended) {
            this.logNextDiagnostic('ENDED_DETECTED_AFTER_WAKE', {
                playerInstanceId: this.diagnosticInstanceId(this.lecteur)
            });
            await this.advanceToNextSong('ended-after-wake');
        }
    },

    async advanceToNextSong(reason = 'auto') {
        // Remplacement de flux en vol (seek) : aucune transition ne part.
        if (this.streamSeekPending) return;
        if (['manual', 'media-session'].includes(reason)) this.sleepTimer?.resume();
        if (this.sleepTimer?.check()) return;
        if (this.queueEditPromise) await this.queueEditPromise;
        if (this.nextSongLoading) return;
        if (['ended', 'ended-after-wake'].includes(reason)) {
            // Compteur de relectures : décrémenté AVANT le restart — un
            // compteur de 1 rejoue UNE fois puis le prochain 'ended' avance
            // dans la file ; manual/media-session ne passent jamais ici.
            if ((this.repeatCount || 0) > 0) {
                this.repeatCount -= 1;
                this.repeatTrack = this.repeatCount > 0;
                this.renderRepeatState?.();
                await this.repeatCurrentTrack();
                return;
            }
        }
        this.logNextDiagnostic('START', {
            reason,
            hasSpecialStream: Boolean(this.currentSpecialStream),
            hasPrefetchedTrack: Boolean(this.nextTrackPrefetch?.path),
            nextSongLoading: this.nextSongLoading
        });
        try {
            if (this.currentSpecialStream) {
                const naturalEnd = reason === 'ended' || reason === 'ended-after-wake';
                if (!this.currentSpecialStream.nextEnabled && !naturalEnd && reason !== 'error') {
                    this.logNextDiagnostic('SKIP_SPECIAL_NEXT_DISABLED', { reason });
                    return;
                }
                // Keep the media element active and start the prepared track in
                // this event turn, even if the background network is suspended.
                const stopReason = naturalEnd
                    ? 'finished' : reason === 'error' ? 'error' : 'next';
                void this.stopSpecialPlayback(stopReason, { preserveAudio: true });
            }
            const prefetched = this.nextTrackPrefetch;
            if (prefetched?.path && Number.isInteger(prefetched.trackId)) {
                this.logNextDiagnostic('USE_PREFETCHED_TRACK', {
                    reason,
                    nextTrackId: prefetched.trackId,
                    path: prefetched.path
                });
                await this.playPrefetchedNextTrack(prefetched, reason);
                return;
            }
            this.logNextDiagnostic('USE_NETWORK_NEXT_TRACK', { reason });
            await this.nextSong(reason);
        } catch (error) {
            this.logNextDiagnostic('ERROR', {
                reason,
                name: error?.name || 'Error',
                message: error?.message || String(error),
                stack: error?.stack || ''
            }, true);
        }
    },

    activeAudioPlayer() {
        return this.currentSpecialStream ? this.specialPlayer : this.lecteur;
    },

    async startSpecialPlayback(data, { playing = true } = {}) {
        if (!this.specialPlayer || !data?.stream_id || !data?.audio_url) {
            throw new Error('Lecteur spécial indisponible');
        }
        this.cancelPlaybackRestore();
        if (this.currentSpecialStream) {
            await this.stopSpecialPlayback('replaced');
        }

        this.clearMainAudio();
        this.currentSpecialStream = {
            id: data.stream_id,
            startPosition: data.start_position || 0,
            audioUrl: data.audio_url,
            nextEnabled: data.first_track_next_enabled !== false,
            // Durée confirmée du downloader (seek) : barre stable dès le remplacement.
            durationSeconds: Number.isFinite(data.duration_seconds) && data.duration_seconds > 0
                ? data.duration_seconds : null
        };
        // A new stream is a new attempt and may report a failure again.
        this.playFailureReportedKey = null;
        if (this.audioBackgroundDebug) {
            const payload = {
                event: 'active',
                timestamp: this.diagnosticTimestamp(),
                role: 'special-stream-player',
                playerInstanceId: this.diagnosticInstanceId(this.specialPlayer),
                elementId: this.specialPlayer?.id || null,
                streamId: data.stream_id
            };
            this.recordAudioDiagnostic('[PLAYER_INSTANCE]', 'active', payload);
            console.log('[PLAYER_INSTANCE]', payload);
        }
        // Le seek en pause adopte le nouveau flux sans démarrer le son.
        this.userPausedAudio = playing !== true;
        this.lastPositionStateSecond = -1;
        this.playerState.loading = true;
        const nextUrl = `${API_URL}${data.audio_url}`;
        this.logNextDiagnostic('SET_SRC', {
            playerRole: 'special-stream-player',
            playerInstanceId: this.diagnosticInstanceId(this.specialPlayer),
            nextUrl
        });
        this.specialPlayer.loop = false;
        this.specialPlayer.src = nextUrl;
        const stream = this.currentSpecialStream;
        const ownerId = this.currentUser?.id ?? null;
        const generation = this.accountPlaybackGeneration || 0;
        if (!playing) return;
        const playResolved = await this.playAudioWithDiagnostics(this.specialPlayer, {
            trigger: 'start-special-playback',
            streamId: data.stream_id
        });
        if (playResolved === null) return;
        this.logNextDiagnostic('SPECIAL_STREAM_PLAY_RESULT', {
            streamId: data.stream_id,
            playResolved
        }, !playResolved);
        if (playResolved === false
            && this.currentSpecialStream === stream
            && (this.currentUser?.id ?? null) === ownerId
            && (this.accountPlaybackGeneration || 0) === generation
            && this.lastPlayRejection?.name !== 'NotAllowedError'
            && this.lastPlayRejection?.name !== 'AbortError') {
            // A lone terminal rejection must not be lost: run the exact same
            // failure routine as the stream's error event (Spotify recovery plus
            // a single report and the event advance rules). The per-stream
            // guard keeps a later error event from repeating it.
            await this.handleSpecialStreamError();
            return;
        }
        this.requestWakeLock();
        this.prefetchUpcomingTrack(data.queue || []);
    },

    async stopSpecialPlayback(reason = 'stop', { notifyBackend = true, preserveAudio = false } = {}) {
        const stream = this.currentSpecialStream;
        if (!stream) return;
        this.suppressSpecialPlayerEvents = true;
        this.suppressMainPlayerEvents = true;
        try {
            if (!preserveAudio) {
                this.pauseAudioWithDiagnostics(this.specialPlayer, 'stop-special-player', { reason });
                this.logNextDiagnostic('REMOVE_SRC', {
                    operation: 'stop-special-player',
                    reason,
                    playerInstanceId: this.diagnosticInstanceId(this.specialPlayer)
                });
                this.specialPlayer?.removeAttribute('src');
                this.logNextDiagnostic('CALL_LOAD', {
                    operation: 'stop-special-player',
                    reason,
                    playerInstanceId: this.diagnosticInstanceId(this.specialPlayer)
                });
                this.specialPlayer?.load();
            }
        } finally {
            this.currentSpecialStream = null;
            this.suppressSpecialPlayerEvents = false;
            this.suppressMainPlayerEvents = false;
        }

        if (notifyBackend) {
            const endpoint = `/audio/${encodeURIComponent(stream.id)}/stop`;
            const requestId = `audio-${++this.audioDiagnosticRequestSequence}`;
            const startedAt = Date.now();
            this.logNextDiagnostic('REQUEST_START', { requestId, endpoint, method: 'POST', reason });
            try {
                const response = await fetchImpl(`${API_URL}${endpoint}`, {
                    method: 'POST',
                    credentials: 'include',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ reason }),
                    keepalive: true
                });
                const details = {
                    requestId,
                    endpoint,
                    method: 'POST',
                    status: response.status,
                    elapsedMs: Date.now() - startedAt
                };
                this.logNextDiagnostic(
                    response.ok ? 'REQUEST_SUCCESS' : 'REQUEST_ERROR',
                    details,
                    !response.ok
                );
            } catch (error) {
                this.logNextDiagnostic('REQUEST_ERROR', {
                    requestId,
                    endpoint,
                    method: 'POST',
                    elapsedMs: Date.now() - startedAt,
                    name: error?.name || 'Error',
                    message: error?.message || String(error)
                }, true);
            }
        }
    },

    async handleSpecialStreamEnded() {
        if (!this.currentSpecialStream || this.suppressSpecialPlayerEvents) return;
        // Seek en vol : la destruction de l'ancien flux (serveur) est attendue,
        // jamais une fin réelle — seulement ce flux, jamais le nouveau.
        if (this.streamSeekPending === this.currentSpecialStream) return;
        this.logNextDiagnostic('SPECIAL_ENDED_HANDLER_START', {
            streamId: this.currentSpecialStream.id
        });
        this.logNextDiagnostic('SPECIAL_ENDED_BEFORE_ADVANCE');
        await this.advanceToNextSong('ended');
    },

    async handleSpecialStreamError() {
        if (!this.currentSpecialStream || this.suppressSpecialPlayerEvents) return;
        // Seek en vol : la destruction de l'ancien flux (serveur) est attendue,
        // jamais une erreur réelle — la routine n'est même pas revendiquée.
        if (this.streamSeekPending === this.currentSpecialStream) return;
        // One failure routine per stream: a play() rejection and its media
        // error event must not repeat the recovery, the report or the advance.
        if (this.currentSpecialStream.failureHandled) return;
        this.currentSpecialStream.failureHandled = true;
        this.logNextDiagnostic('SPECIAL_ERROR_HANDLER_START', {
            streamId: this.currentSpecialStream.id
        }, true);
        if (['spotify', 'youtube'].includes(this.lastPlaybackState?.current?.type) && this.currentId != null) {
            const recovery = { trackId: this.currentId };
            this.spotifyStreamRecovery = recovery;
            const isCurrent = () => this.spotifyStreamRecovery === recovery
                && this.currentId === recovery.trackId && !this.currentSpecialStream && !this.userPausedAudio;
            const stopping = this.stopSpecialPlayback('source_error', { preserveAudio: true });
            this.showNotice('Recherche d’une autre source pour ce morceau…');
            try {
                if (this.lastPlaybackState?.current?.type === 'youtube') await stopping;
                if (!isCurrent()) return;
                const path = await this.waitForTrackReady(recovery.trackId, 120000, { silent: true, isCurrent });
                if (!isCurrent()) return;
                if (path) {
                    const played = await this.loadAndPlayMainSource(path, {
                        trigger: 'spotify-stream-recovery', nextTrackId: recovery.trackId
                    });
                    if (played !== false) return;
                }
                if (!isCurrent() || this.lastPlayRejection?.name === 'NotAllowedError') return;
            } finally {
                if (this.spotifyStreamRecovery === recovery) this.spotifyStreamRecovery = null;
            }
        }
        if (this.lastPlaybackState?.current?.type === 'soundcloud') {
            this.showNotice('Lecture SoundCloud impossible. Passage au titre suivant.', true);
        } else {
            this.showNotice('Le flux du premier titre a échoué. Passage au titre suivant.', true);
        }
        this.reportUnplayableTrack('stream_error');
        await this.advanceToNextSong('error');
    },

    async prepareCrossfade() {
        if (!this.crossfade) return;
        await this.crossfade.unlock();
        await this.crossfade.prepare(this.nextTrackPrefetch);
    },

    async playPrefetchedNextTrack(prefetched, reason = 'auto') {
        if (this.nextSongLoading) {
            this.logNextDiagnostic('SKIP_ALREADY_LOADING', { reason, path: 'prefetched' });
            return;
        }
        this.nextSongLoading = true;
        let failedTransition = false;
        let autoplayBlocked = false;
        let failedTrack = null;
        const playbackOwnerId = this.currentUser?.id ?? null;
        const playbackGeneration = this.accountPlaybackGeneration || 0;

        try {
            const previousTrackId = this.currentId === null ? null : Number(this.currentId);
            const transition = {
                id: globalThis.crypto?.randomUUID?.()
                    || `prefetch-${Date.now()}-${Math.random().toString(16).slice(2)}`,
                previousTrackId,
                expectedTrackId: prefetched.trackId
            };
            this.pendingPrefetchedTransitions.push(transition);
            this.showPlayer();
            this.currentId = prefetched.trackId;
            this.userPausedAudio = false;
            const remainingQueue = (this.lastPlaybackState?.queue || []).slice(1);
            this.updatePlaybackUi({
                currentId: prefetched.trackId,
                current: prefetched.track,
                queue: remainingQueue,
                random: this.lastPlaybackState?.random
            });

            const playResolved = await this.loadAndPlayMainSource(prefetched.path, {
                trigger: 'prefetched-next-track',
                crossfadeHandoff: reason === 'ended' || reason === 'ended-after-wake',
                reason,
                nextTrackId: prefetched.trackId,
                path: 'prefetched'
            });
            if (playResolved === null) {
                void this.syncPrefetchedTransitions();
                return;
            }
            this.clearNextTrackPrefetch();
            if (!playResolved) {
                autoplayBlocked = this.lastPlayRejection?.name === 'NotAllowedError';
                failedTransition = !autoplayBlocked;
                if (failedTransition && this.lastPlayRejection?.name !== 'AbortError') {
                    // Capture the failed element, account and source identity
                    // before any advance can change the playback scope. An
                    // abort keeps the existing sync and advance control without
                    // reporting anything.
                    failedTrack = {
                        trackId: prefetched.trackId,
                        track: prefetched.track,
                        ownerId: playbackOwnerId,
                        generation: playbackGeneration,
                        failureKey: this.playFailureSourceKey(this.lecteur, prefetched.trackId)
                    };
                }
                if (failedTransition) this.consecutivePlaybackErrors += 1;
                this.logNextDiagnostic(
                    autoplayBlocked ? 'ADVANCE_WAITING_FOR_USER_PLAY' : 'ADVANCE_PLAY_FAILED',
                    {
                        reason,
                        trackId: prefetched.trackId,
                        path: 'prefetched',
                        name: this.lastPlayRejection?.name || 'Error',
                        message: this.lastPlayRejection?.message || ''
                    },
                    true
                );
            } else {
                void this.requestWakeLock();
                void this.prefetchUpcomingTrack(remainingQueue);
                void this.syncPrefetchedTransitions();
                this.logNextDiagnostic('COMPLETE', {
                    reason,
                    trackId: prefetched.trackId,
                    path: 'prefetched',
                    playResolved: true
                });
                console.debug('[Player] advanced', { reason, trackId: prefetched.trackId });
            }
        } finally {
            this.nextSongLoading = false;
        }

        if (failedTransition || autoplayBlocked) {
            await this.syncPrefetchedTransitions();
        }
        if (failedTransition) {
            // Report only after the transition sync accepted this element; a
            // rejected sync keeps the queue authoritative elsewhere.
            if (failedTrack
                && this.pendingPrefetchedTransitions.length === 0
                && Number(this.currentId) === Number(failedTrack.trackId)
                && (this.currentUser?.id ?? null) === failedTrack.ownerId
                && (this.accountPlaybackGeneration || 0) === failedTrack.generation
                && this.claimPlayFailureReport(failedTrack.failureKey)) {
                this.reportUnplayableTrack('play_failed', {
                    trackId: failedTrack.trackId,
                    track: failedTrack.track
                });
            }
            if (this.consecutivePlaybackErrors >= 3) {
                this.showNotice('Plusieurs musiques sont indisponibles. Lecture arrêtée.', true);
                return;
            }
            this.showNotice('Connexion audio interrompue. Passage au titre suivant.', true);
            this.logNextDiagnostic('RECOVER_AFTER_PLAY_FAILURE', {
                failedTrackId: prefetched.trackId,
                consecutivePlaybackErrors: this.consecutivePlaybackErrors
            });
            await this.advanceToNextSong('play-rejected');
        }
    },

    async syncPrefetchedTransitions() {
        if (this.prefetchedTransitionSyncPromise) return this.prefetchedTransitionSyncPromise;

        this.prefetchedTransitionSyncPromise = (async () => {
            while (this.pendingPrefetchedTransitions.length > 0) {
                const transition = this.pendingPrefetchedTransitions[0];
                const data = await this.apiFetch('/prefetched_next', 'POST', {
                    transitionId: transition.id,
                    previousTrackId: transition.previousTrackId,
                    expectedTrackId: transition.expectedTrackId
                });
                if (!data) break;
                this.pendingPrefetchedTransitions.shift();

                const newId = data.currentId ?? data[0];
                if (Number(this.currentId) === Number(newId)) {
                    const serverState = {
                        currentId: newId,
                        current: data.current,
                        queue: data.queue || [],
                        random: data.random
                    };
                    this.updatePlaybackUi(serverState);
                    void this.prefetchUpcomingTrack(serverState.queue);
                }
            }
        })().finally(() => {
            this.prefetchedTransitionSyncPromise = null;
        });

        return this.prefetchedTransitionSyncPromise;
    },


    enqueueNextSong(trackId, { playNow = false, collection, collectionIndex = 0 } = {}) {
        if (playNow) {
            this.accountPlaybackBlocked = false;
            this.accountPlaybackClaimRequested = true;
        }
        if (playNow) this.sleepTimer?.resume();
        let startPlayback = false;
        const previous = this.queueEditPromise || Promise.resolve();
        const task = previous.catch(() => {}).then(async () => {
            if (this.nextSongLoading) {
                this.showNotice('Changement de morceau en cours. Réessayez dans un instant.');
                return;
            }
            await this.syncPrefetchedTransitions();
            if (this.pendingPrefetchedTransitions.length > 0) return;
            const body = typeof trackId === 'object'
                ? (trackId.previewPlaylist
                    ? { playlist: trackId.previewPlaylist, index: trackId.previewIndex, key: trackId.key }
                    : { song: trackId })
                : { arg: Number(trackId) };
            // Contrat serveur : addSoundCloudTrack rejette toute présence de
            // controlled — insertion SC = métadonnées seules, relais direct.
            if (playNow && this.controlledPlayback && body.song?.type !== 'soundcloud') body.controlled = true;
            if (playNow && collection) {
                body.collection = collection;
                body.collectionIndex = collectionIndex;
            }
            if (!playNow) body.enqueue = true;
            const response = await this.apiFetch('/add_song_ecoute', 'POST', body);
            if (!response?.queue) return;
            startPlayback = playNow || response.currentId === null || this.activeAudioPlayer()?.ended === true;
            this.updatePlaybackUi({ ...this.lastPlaybackState, ...response });
            this.clearNextTrackPrefetch();
            if (!response.first_track_special_pending && !startPlayback) void this.prefetchUpcomingTrack(response.queue);
            if (!playNow) this.showNotice(startPlayback ? 'Musique ajoutée à la file de lecture.' : 'Musique ajoutée aux prochains titres.');
        }).finally(() => {
            if (this.queueEditPromise === task) this.queueEditPromise = null;
        });
        this.queueEditPromise = task;
        return task.then(() => {
            // Start outside the queue edit: nextSong waits for that edit to finish.
            if (startPlayback) return this.nextSong(playNow ? 'select' : 'auto');
        });
    },

    selectLibraryPlaylists(selectedFiles) {
        const previous = this.queueEditPromise || Promise.resolve();
        const task = previous.catch(() => {}).then(() => this.applyLibraryPlaylists(selectedFiles)).finally(() => {
            if (this.queueEditPromise === task) this.queueEditPromise = null;
        });
        this.queueEditPromise = task;
        return task;
    },

    async applyLibraryPlaylists(selectedFiles) {
        if (selectedFiles.length === 0) {
            this.showNotice("Veuillez sélectionner au moins une playlist.");
            return;
        }

        this.sleepTimer?.resume();

        const shuffleEnabled = document.getElementById('shuffle-mode').checked;
        if (this.nextSongLoading) {
            this.showNotice('Changement de morceau en cours. Réessaie dans un instant.');
            return false;
        }
        await this.syncPrefetchedTransitions();
        if (this.pendingPrefetchedTransitions.length > 0) return false;
        this.clearNextTrackPrefetch();
        const success = await this.apiFetch("/playlist_used", "POST", {
            arg: selectedFiles,
            preservePlayback: true,
            random: shuffleEnabled
        });

        if (success) {
            this.pendingPrefetchedTransitions = [];
            if (success.preserved) {
                this.updatePlaybackUi(success);
                void this.prefetchUpcomingTrack(success.queue || []);
            } else {
                await this.stopSpecialPlayback('playlist_replaced');
                this.clearMainAudio();
                this.currentId = null;
                this.lastPlaybackState = null;
                this.renderUpcomingQueue([]);
                if (this.playerBar) this.playerBar.classList.remove('visible');
                this.closeNowPlaying();
            }

            const msg = document.getElementById('selection-message');
            msg.style.display = 'block';
            setTimeout(() => msg.style.display = 'none', 3000);

            this.selectedPlaylists = selectedFiles;
            this.draftPlaylists = new Set(selectedFiles);
            for (const playlist of [...selectedFiles].reverse()) {
                await this.changeLibraryPreference({ action: 'visit', playlist });
            }
        }
        return Boolean(success);
    },

    async waitForTrackReady(trackId, timeoutMs = 90000, { silent = false, isCurrent = () => true } = {}) {
        const startedAt = Date.now();
        let notified = false;

        while (isCurrent() && Date.now() - startedAt < timeoutMs) {
            const status = await this.apiFetch(`/play_status/${encodeURIComponent(trackId)}`);
            if (!isCurrent() || !status) return null;
            if (status.status === 'ready') {
                return status.path || `/play/${trackId}`;
            }
            if (status.status !== 'pending') {
                if (!silent) {
                    this.showNotice('Ce titre ne peut pas être lu pour le moment. Essaie un autre morceau.', true);
                }
                return null;
            }
            if (!silent && !notified) {
                this.showNotice('Téléchargement en cours...');
                notified = true;
            }
            await new Promise(resolve => setTimeout(resolve, 1000));
        }

        if (isCurrent() && !silent) {
            this.showNotice('Le téléchargement de la musique a expiré.', true);
        }
        return null;
    },

    async nextSong(reason = 'auto') {
        // Remplacement de flux en vol (seek) : aucune transition ne part.
        if (this.streamSeekPending) return;
        if (['select', 'previous'].includes(reason)) this.sleepTimer?.resume();
        if (this.sleepTimer?.check()) return;
        if (this.queueEditPromise) await this.queueEditPromise;
        if (this.nextSongLoading) {
            this.logNextDiagnostic('SKIP_ALREADY_LOADING', { reason, path: 'network' });
            return;
        }
        if (this.pendingPrefetchedTransitions.length > 0) {
            this.logNextDiagnostic('SYNC_PENDING_TRANSITIONS', {
                reason,
                count: this.pendingPrefetchedTransitions.length
            });
            await this.syncPrefetchedTransitions();
            if (this.pendingPrefetchedTransitions.length > 0) {
                this.logNextDiagnostic('SKIP_PENDING_TRANSITIONS', {
                    reason,
                    count: this.pendingPrefetchedTransitions.length
                });
                return;
            }
        }
        if (this.currentSpecialStream) {
            if (!this.currentSpecialStream.nextEnabled && !['previous', 'select'].includes(reason)) return;
            void this.stopSpecialPlayback('next', { preserveAudio: true });
        }
        this.cancelPlaybackRestore();
        if (['manual', 'media-session', 'select', 'previous'].includes(reason)) {
            this.accountPlaybackBlocked = false;
            this.accountPlaybackClaimRequested = true;
        }
        this.nextSongLoading = true;
        this.clearNextTrackPrefetch();

        try {
            for (let attempt = 0; attempt < (reason === 'previous' ? 1 : 3); attempt += 1) {
                this.logNextDiagnostic('NEXT_REQUEST_ATTEMPT', { reason, attempt: attempt + 1 });
                const data = reason === 'previous'
                    ? await this.apiFetch('/previous_song', 'POST')
                    : await this.apiFetch(reason === 'select' ? '/next_song?reason=select' : '/next_song');
                if (!data) {
                    this.logNextDiagnostic('NEXT_REQUEST_NO_DATA', { reason, attempt: attempt + 1 }, true);
                    return;
                }

                this.showPlayer();
                const newId = data.currentId ?? data[0];
                const path = data.path ?? data[1];
                this.currentId = newId;
                // VRAI nouveau morceau : le compteur de relectures repart à
                // zéro (il ne s'appliquait qu'au morceau précédent).
                this.setRepeatCount(0);
                this.userPausedAudio = false;
                this.playerState.loading = true;
                this.updatePlaybackUi({
                    currentId: newId,
                    current: data.current,
                    queue: data.queue || [],
                    random: data.random
                });

                if (data.mode === 'special_stream') {
                    this.logNextDiagnostic('SPECIAL_STREAM_SELECTED', {
                        reason,
                        nextTrackId: newId,
                        streamId: data.stream_id
                    });
                    await this.startSpecialPlayback(data);
                    return;
                }

                this.logNextDiagnostic('WAIT_FOR_TRACK_READY', {
                    reason,
                    nextTrackId: newId,
                    candidatePath: path
                });
                const readyPath = await this.waitForTrackReady(newId);
                if (!readyPath) {
                    this.reportUnplayableTrack('not_ready');
                    this.consecutivePlaybackErrors += 1;
                    this.logNextDiagnostic('TRACK_NOT_READY', {
                        reason,
                        nextTrackId: newId,
                        attempt: attempt + 1
                    }, true);
                    console.error('[Player] unavailable', newId);
                    continue;
                }
                const playResolved = await this.loadAndPlayMainSource(readyPath || path, {
                    trigger: 'network-next-track',
                    reason,
                    nextTrackId: newId,
                    path: 'network'
                });
                if (playResolved === null) return;
                if (!playResolved) {
                    if (this.lastPlayRejection?.name === 'NotAllowedError') {
                        this.logNextDiagnostic('ADVANCE_WAITING_FOR_USER_PLAY', {
                            reason,
                            trackId: newId,
                            path: 'network'
                        }, true);
                        return;
                    }
                    this.reportUnplayableTrack('play_failed');
                    this.consecutivePlaybackErrors += 1;
                    this.logNextDiagnostic('ADVANCE_PLAY_FAILED', {
                        reason,
                        trackId: newId,
                        path: 'network',
                        attempt: attempt + 1,
                        name: this.lastPlayRejection?.name || 'Error',
                        message: this.lastPlayRejection?.message || ''
                    }, true);
                    continue;
                }
                void this.requestWakeLock();
                void this.prefetchUpcomingTrack(data.queue || []);
                this.logNextDiagnostic('COMPLETE', {
                    reason,
                    trackId: newId,
                    path: 'network',
                    playResolved: true
                });
                return;
            }
            this.logNextDiagnostic('ERROR', {
                reason,
                message: 'Three consecutive tracks were unavailable'
            }, true);
            this.showNotice(reason === 'previous'
                ? 'Le morceau précédent est indisponible.'
                : 'Plusieurs musiques sont indisponibles. Lecture arrêtée.', true);
        } finally {
            this.nextSongLoading = false;
        }

    },

    // --- ASTUCE ANTI-VEILLE (WAKE LOCK) ---
    async requestWakeLock() {
        if (document.hidden) {
            this.logNextDiagnostic('WAKE_LOCK_SKIPPED_HIDDEN');
            return;
        }
        if ('wakeLock' in navigator) {
            try {
                this.wakeLock = await navigator.wakeLock.request('screen');

                this.wakeLock.addEventListener('release', () => {
                    this.wakeLock = null;
                });
            } catch (err) {
                console.error(`Erreur Wake Lock : ${err.name}, ${err.message}`);
            }
        } else {
            this.wakeLock = null;
        }
    },


	    showPlayer() {
        if (this.playerBar && !this.playerBar.classList.contains('visible')) {

            this.playerBar.classList.add('visible');
            this.initMediaSession();
        }
    },

    async add_song_playlist(key) {
        return this.enqueueNextSong(Number(key), { playNow: true });
    },

    initMediaSession() {
        if (!('mediaSession' in navigator) || this.mediaSessionInitialized) return;
        this.mediaSessionInitialized = true;

        const withDiagnosticLog = (action, handler) => (details) => {
            if (this.audioBackgroundDebug) {
                const payload = {
                    timestamp: this.diagnosticTimestamp(),
                    hidden: document.hidden,
                    visibilityState: document.visibilityState,
                    playerInstanceId: this.diagnosticInstanceId(this.activeAudioPlayer()),
                    details: details || null
                };
                this.recordAudioDiagnostic('[MEDIA_SESSION]', action, payload);
                console.log(`[MEDIA_SESSION] ${action}`, payload);
            }
            return handler(details);
        };
        const handlers = {
            previoustrack: withDiagnosticLog('previoustrack', () => this.previousTrack()),
            nexttrack: withDiagnosticLog('nexttrack', () => this.advanceToNextSong('media-session')),
            pause: withDiagnosticLog('pause', () => this.pauseAudioWithDiagnostics(
                this.activeAudioPlayer(),
                'media-session-pause'
            )),
            play: withDiagnosticLog('play', () => this.playCurrentTrackWithReporting(
                this.activeAudioPlayer(),
                { trigger: 'media-session-play' }
            )),
            seekto: withDiagnosticLog('seekto', (details) => {
                // Seek commun : natif si seekable, POST flux spécial sinon.
                if (!Number.isFinite(details.seekTime)) return;
                void this.seekPlayer(details.seekTime, { commit: true });
            }),
            stop: withDiagnosticLog('stop', () => {
                if (this.currentSpecialStream) {
                    void this.stopSpecialPlayback('stop');
                } else {
                    this.pauseAudioWithDiagnostics(this.lecteur, 'media-session-stop');
                }
            })
        };
        for (const [action, handler] of Object.entries(handlers)) {
            try {
                navigator.mediaSession.setActionHandler(action, handler);
            } catch {
                // Les actions disponibles varient selon le navigateur.
            }
        }
    },

    updateMediaPlaybackState(state) {
        if ('mediaSession' in navigator) {
            navigator.mediaSession.playbackState = state;
        }
    },

    updateMediaPositionState(player, force = false) {
        if (!('mediaSession' in navigator)
            || typeof navigator.mediaSession.setPositionState !== 'function') return;
        const offset = this.currentSpecialStream?.startPosition || 0;
        // Même durée que l'interface (totale réelle du flux, native sinon) ;
        // la reprise n'ajoute que l'offset à la position.
        const duration = this.playerState.duration;
        const position = player?.currentTime + offset;
        if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(position)) return;

        const positionSecond = Math.floor(position);
        if (!force && positionSecond === this.lastPositionStateSecond) return;
        this.lastPositionStateSecond = positionSecond;
        try {
            navigator.mediaSession.setPositionState({
                duration,
                playbackRate: player.playbackRate || 1,
                position: Math.max(0, Math.min(position, duration))
            });
        } catch {
            // Certains navigateurs refusent les flux sans durée exploitable.
        }
    },

    updateMediaMetadata(track, fallbackTitle = '') {
        if (!('mediaSession' in navigator) || typeof MediaMetadata === 'undefined') {
            return;
        }

        const title = track?.title || track?.name || fallbackTitle || 'Titre inconnu';
        const artist = track?.artist || track?.channelTitle || '';
        const album = track?.album || '';
        const artworkSrc = this.getTrackArtwork(track);
        const metadata = {
            title,
            artist: artist || 'Artiste inconnu',
            album: album || 'YouPlayer'
        };

        if (artworkSrc) {
            metadata.artwork = [
                { src: artworkSrc, sizes: '512x512' }
            ];
        }

        navigator.mediaSession.metadata = new MediaMetadata(metadata);
    }
    };
}
