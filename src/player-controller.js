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

    setRepeatMode(enabled) {
        this.crossfade?.cancel();
        this.repeatTrack = enabled;
        // Private live streams must switch to the downloaded file at their end.
        if (this.lecteur) this.lecteur.loop = enabled && !this.currentSpecialStream;
        const button = document.getElementById('reloadBtn');
        button?.setAttribute('aria-pressed', String(enabled));
        button?.setAttribute('title', enabled ? 'Désactiver la répétition du morceau' : 'Activer la répétition du morceau');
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
        this.lecteur.loop = this.repeatTrack;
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
        const data = state || await this.apiFetch('/playback_state');
        if (!data || typeof data !== 'object') return null;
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

    // Réordonnancement de la file « À suivre » (issue #48) : même pattern
    // d'édition de file que enqueueNextSong (verrou assigné synchro + finally) ;
    // transitions synchronisées puis vérifiées ; préchargement invalidé AVANT
    // le POST (l'ancien premier ne peut plus jouer pendant l'édition) ;
    // gardes compte/génération/courant avant et après l'attente ; conflit →
    // resynchronisation ; reprefetch du NOUVEAU premier sauf flux spécial
    // en attente ; jamais de lecture lancée.
    reorderQueueTracks({ from, to, snapshot }) {
        if (this.nextSongLoading || this.streamSeekPending) return Promise.resolve();
        // Captures AVANT l'attente et l'assignation de la tâche (normalisées).
        const ownerId = this.currentUser?.id ?? null;
        const generation = this.accountPlaybackGeneration || 0;
        const currentId = this.lastPlaybackState?.currentId ?? null;
        const previous = this.queueEditPromise || Promise.resolve();
        const task = previous.catch(() => {}).then(async () => {
            // Garde re-vérifiée dans la tâche : l'état a pu changer.
            if (this.nextSongLoading || this.streamSeekPending) return;
            await this.syncPrefetchedTransitions();
            if (this.pendingPrefetchedTransitions.length > 0) return;
            // Avant le POST : compte/génération/courant inchangés.
            if ((this.currentUser?.id ?? null) !== ownerId
                || (this.accountPlaybackGeneration || 0) !== generation
                || (this.lastPlaybackState?.currentId ?? null) !== currentId) return;
            this.clearNextTrackPrefetch();
            const data = await this.apiFetch('/queue/reorder', 'POST', { from, to, snapshot, currentId });
            // Après l'attente : jamais d'adoption ni de refresh d'un autre compte.
            if ((this.currentUser?.id ?? null) !== ownerId
                || (this.accountPlaybackGeneration || 0) !== generation) return;
            if ((this.lastPlaybackState?.currentId ?? null) !== currentId) {
                await this.refreshPlaybackState();
                return;
            }
            if (!data || !Array.isArray(data.queue)) {
                // File changée (409) : resynchroniser l'état affiché.
                await this.refreshPlaybackState();
                return;
            }
            this.updatePlaybackUi(data);
            this.clearNextTrackPrefetch();
            if (!data.first_track_special_pending) {
                void this.prefetchUpcomingTrack(data.queue || []);
            }
        }).finally(() => {
            if (this.queueEditPromise === task) this.queueEditPromise = null;
        });
        this.queueEditPromise = task;
        return task.catch(() => {
            // Le catch ne touche jamais un autre compte.
            if ((this.currentUser?.id ?? null) !== ownerId
                || (this.accountPlaybackGeneration || 0) !== generation) return;
            this.showNotice('Réordonnancement impossible. Réessaie dans un instant.', true);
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
        if (this.repeatTrack && (reason === 'ended' || reason === 'ended-after-wake')) {
            await this.repeatCurrentTrack();
            return;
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
