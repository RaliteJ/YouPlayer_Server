import { createDiscoveryView } from './discovery-view.js';
import { createPlayerController } from './player-controller.js?v=20261012-playback-resume';
import { playerView } from './player-view.js';
import { createAccountView } from './account-view.js?v=20261012-playback-resume';
import { playlistView } from './playlist-view.js';
import { sponsorBlockView } from './sponsorblock.js';
import { artistView } from './artist-view.js';
import { lyricsView } from './lyrics-view.js';
import { libraryView } from './library-view.js';
import { bindQueueSwipe } from './track-gestures.js';
import {
	publicErrorMessage,
	LIKED_PLAYLIST,
	trackLikeKey,
	escapeHtml as escapeHtmlValue
} from './client-utils.js';
import { createSpotifyExplorer } from './spotify-explorer.js';
import { installAndroidPlayer } from './android-player.js';
import { audioDiagnostics } from './audio-diagnostics.js';
import { AudioCrossfade } from './audio-crossfade.js';
import { rediscoverPlaylist, SleepTimer } from './library-tools.js';
import { SWIPE_BACK_EDGE_PX } from './track-gestures.js';

const API_URL = window.location.origin;

const AUDIO_BACKGROUND_DEBUG = (() => {
    const queryValue = new URLSearchParams(window.location.search).get('audioDebug');
    if (queryValue !== null) return ['1', 'true', 'on'].includes(queryValue.toLowerCase());
    try {
        return window.localStorage.getItem('audioBackgroundDebug') === '1';
    } catch {
        return false;
    }
})();

const App = {
    ...artistView,
    ...lyricsView,
    ...audioDiagnostics,
    ...playerView,
    ...createPlayerController({ apiUrl: API_URL }),
    ...createDiscoveryView({ apiUrl: API_URL }),
    ...libraryView,
    ...sponsorBlockView,
    ...playlistView,
    ...createAccountView({ apiUrl: API_URL }),
    currentId: null,
    selectedPlaylists: [],
    songPendingAdd: null, // Mémorise la musique à ajouter via la modale
    wakeLock: null,
    richPlaylistDisplay: false,
    controlledPlayback: false,
    controlledPlaybackUser: null,
    songActionMenu: null,
    spotifyActionMenu: null,
    lastPlaybackState: null,
    nextSongLoading: false,
    nextTrackPrefetch: null,
    nextTrackPrefetchPromise: null,
    prefetchGeneration: 0,
    pendingPrefetchedTransitions: [],
    prefetchedTransitionSyncPromise: null,
    userPausedAudio: false,
    queueDrawerOpen: false,
    nowPlayingOpen: false,
    nowPlayingOptionsButton: null,
    // ⋯ du header élargi : visible/focalisable seulement quand un morceau
    // courant existe ; tenu à jour par le wrapper de updatePlaybackUi.
    updateNowPlayingMenuState() {
        const button = this.nowPlayingOptionsButton;
        if (!button) return;
        button.hidden = this.currentId == null;
    },
    previousSongLoading: false,
    queueEditPromise: null,
    repeatTrack: false,
    repeatCount: 0,
    currentUser: null,
    availablePlaylists: [],
    viewHistory: [],
    viewHistoryBusy: false,
    libraryPreferences: { pinned: [], recent: [] },
    draftPlaylists: null,
    libraryWritePromise: null,
    libraryLoading: false,
    libraryPlayLoading: false,
    authEnabled: true,
    previewedPlaylist: null,
    playlistTracks: [],
    playlistLoadRevision: 0,
    lastApiError: null,
    likedKeys: new Set(),
    likeBusy: false,
    likesRevision: 0,
    noticeTimer: null,
    spotifyExplorer: null,
    spotifyOAuthEnabled: false,
    currentSpecialStream: null,
    suppressSpecialPlayerEvents: false,
    suppressMainPlayerEvents: false,
    mediaSessionInitialized: false,
    lastPositionStateSecond: -1,
    mobileHeaderCondensed: false,
    consecutivePlaybackErrors: 0,
    handledPlaybackErrorKey: null,
    audioBackgroundDebug: AUDIO_BACKGROUND_DEBUG,
    audioDiagnosticsBound: false,
    pageDiagnosticsBound: false,
    heartbeatTimer: null,
    audioDiagnosticRequestSequence: 0,
    audioDiagnosticEntries: [],
    lastPlayRejection: null,
    lastPauseRequest: null,
    recentBackgroundAutoStart: null,
    playerState: {
        currentTrack: null,
        queue: [],
        currentIndex: null,
        playing: false,
        loading: false,
        currentTime: 0,
        duration: 0,
        nextTrack: null
    },

    async init() {
        this.cacheDOM();
        this.initLibraryControls();
        this.initSponsorBlock();
        this.initArtistLinks();
        this.initLyrics();
        this.initAudioDiagnostics();
        this.bindEvents();
        await this.refreshAuthProviders();
        const authenticated = await this.refreshAuth();
        if (authenticated) {
            const redirectView = this.handleSpotifyRedirectNotice();
            const target = this.currentUser?.role === 'admin' ? 'admin' : redirectView || 'accueil';
            this.loadView(target);
            // Sidebar « Mes playlists » : si la session ne s'ouvre pas sur la
            // bibliothèque, le chargement commun part d'ici — une seule fois,
            // jamais pour l'admin, et sans doublon quand on arrive sur accueil
            // (loadView charge déjà la bibliothèque dans ce cas).
            if (target !== 'accueil' && target !== 'admin') this.fetchAvailablePlaylists();
        }
    },

    cacheDOM() {
        this.authScreen = document.getElementById('auth') || document.getElementById('auth-screen');
        this.appNotice = document.getElementById('app-notice');
        this.loginForm = document.getElementById('login-form');
        this.loginPseudo = this.loginForm?.elements.namedItem('username') || document.getElementById('login-pseudo') || document.getElementById('login-email');
        this.loginPassword = this.loginForm?.elements.namedItem('password') || document.getElementById('login-password');
        this.loginError = document.getElementById('auth-error') || document.getElementById('login-error');
        this.spotifyLoginButton = document.getElementById('spotify-login-button');
        this.sessionUser = document.getElementById('session-user');
        this.logoutButton = document.getElementById('logout-button');
        this.adminNav = document.querySelector('.nav-admin');
        this.adminCreateUserForm = document.getElementById('admin-create-user');
        this.adminIntegrationCheck = document.getElementById('admin-integrations-check');
        this.adminReleaseStatus = document.getElementById('admin-release-status');
        this.adminReleaseCheck = document.getElementById('admin-release-check');
        this.adminReleaseInstall = document.getElementById('admin-release-install');
        this.adminConfigForm = document.getElementById('admin-config-form');
        this.adminConfigFields = document.getElementById('admin-config-fields');
        this.adminConfigStatus = document.getElementById('admin-config-status');
        this.passwordChangeForm = document.getElementById('password-change-form');
        this.passwordChangeMessage = document.getElementById('password-change-message');
        this.spotifySettingsStatus = document.getElementById('spotify-settings-status');
        this.spotifySettingsConnect = document.getElementById('spotify-settings-connect');
        this.spotifySettingsDisconnect = document.getElementById('spotify-settings-disconnect');
        this.spotifyConnectPanel = document.getElementById('spotify-connect-panel');
        this.spotifyConnectTitle = document.getElementById('spotify-connect-title');
        this.spotifyConnectCopy = document.getElementById('spotify-connect-copy');
        this.spotifyConnectStatus = document.getElementById('spotify-connect-status');
        this.spotifyConnectButton = document.getElementById('spotify-connect-button');
        this.spotifyDisconnectButton = document.getElementById('spotify-disconnect-button');
        this.spotifyExplorerRoot = document.getElementById('spotify-explorer');
        this.adminUsers = document.getElementById('admin-users');
        this.adminLoginEvents = document.getElementById('admin-login-events');
        this.adminAuditLogs = document.getElementById('admin-audit-logs');
        this.lecteur = document.getElementById('lecteur');
        // Le flux spécial utilise le lecteur actif, y compris après un fondu.
        this.specialPlayer = this.lecteur;
        if (!window.YouPlayerNative?.postMessage) {
            this.crossfade = new AudioCrossfade(this.lecteur);
            const setting = document.getElementById('crossfade-duration');
            const value = document.getElementById('crossfade-duration-value');
            try {
                const stored = localStorage.getItem('crossfade-duration');
                this.crossfade.setDuration(stored ?? (localStorage.getItem('crossfade-enabled') === 'false' ? 0 : 5));
            } catch {}
            const renderDuration = () => {
                setting.value = String(this.crossfade.duration);
                value.textContent = this.crossfade.duration === 0 ? 'Désactivé (0 s)' : `${this.crossfade.duration} s`;
                setting.setAttribute('aria-valuetext', value.textContent);
            };
            renderDuration();
            setting.addEventListener('input', () => {
                this.crossfade.setDuration(setting.value);
                renderDuration();
                try { localStorage.setItem('crossfade-duration', String(this.crossfade.duration)); } catch {}
            });
            setting.addEventListener('change', () => {
                void this.prepareCrossfade();
            });
            // AudioContext activation must follow a real user gesture.
            document.addEventListener('pointerdown', () => void this.prepareCrossfade());
            document.addEventListener('keydown', () => void this.prepareCrossfade());
        } else {
            document.getElementById('crossfade-setting').hidden = true;
        }
        this.songTitle = document.getElementById('actual_song');
        this.songArtist = document.getElementById('actual_artist');
        this.playerArtwork = document.getElementById('player-artwork');
        this.miniPlayerOpen = document.getElementById('miniPlayerOpen');
        this.miniPlayPause = document.getElementById('miniPlayPause');
        this.miniShuffle = document.getElementById('miniShuffle');
        this.miniPrev = document.getElementById('miniPrev');
        this.miniNext = document.getElementById('miniNext');
        this.nowPlayingOverlay = document.getElementById('now-playing-overlay');
        this.nowPlayingClose = document.getElementById('nowPlayingClose');
        this.overlayArtwork = document.getElementById('overlay-artwork');
        this.overlayTitle = document.getElementById('overlay-title');
        this.overlayArtist = document.getElementById('overlay-artist');
        this.overlayContext = document.getElementById('overlay-context');
        this.overlayPlayPause = document.getElementById('overlayPlayPause');
        this.overlayLike = document.getElementById('overlayLike');
        this.playerSeek = document.getElementById('playerSeek');
        this.playerCurrentTime = document.getElementById('playerCurrentTime');
        this.playerDuration = document.getElementById('playerDuration');
        this.playlistContainer = document.getElementById('playlist-list');
        this.ytResults = document.getElementById('results-yt');
        this.views = document.querySelectorAll('.view');
        this.viewsContainer = document.querySelector('.views-container');
        this.navLinks = document.querySelectorAll('.nav-link');
        this.playerBar = document.querySelector('.player-controls');
        this.miniPlayerProgress = document.getElementById('miniPlayerProgress');
        this.fileInput = document.getElementById('fileInput');
        this.richPlaylistToggle = document.getElementById('rich-playlist-display');
        this.controlledPlaybackToggle = document.getElementById('controlled-playback');

        // --- Éléments de la popup (Modale) ---
        this.modal = document.getElementById('playlist-modal');
        this.modalSelect = document.getElementById('modal-playlist-select');
        this.modalInputNew = document.getElementById('modal-new-playlist');
        this.modalLocalMetadata = document.getElementById('modal-local-metadata');
        this.modalLocalTitle = document.getElementById('modal-local-title');
        this.modalLocalArtist = document.getElementById('modal-local-artist');
        this.modalLocalArtwork = document.getElementById('modal-local-artwork');
        this.playlistSearchInput = document.getElementById('playlist-search');
        this.playlistPreviewTitle = document.getElementById('playlist-preview-title');
        this.playlistPreviewCount = document.getElementById('playlist-preview-count');
        this.playlistPreviewList = document.getElementById('playlist-preview-list');
        this.upcomingContainer = document.getElementById('upcoming-list');
        this.upcomingCount = document.getElementById('upcoming-count');
        this.upcomingContainers = [
            document.getElementById('upcoming-list'),
            document.getElementById('queue-drawer-list')
        ].filter(Boolean);
        this.upcomingCounts = [
            document.getElementById('upcoming-count'),
            document.getElementById('queue-drawer-count')
        ].filter(Boolean);
        this.queueDrawer = document.getElementById('queue-drawer');
        this.queueOverlay = document.getElementById('queue-drawer-overlay');
        this.queueToggleButton = document.getElementById('queueToggleBtn');
        this.queueCloseButton = document.getElementById('queueCloseBtn');
    },

    initLibraryControls() {
        document.getElementById('library-search')?.addEventListener('input', () => {
            this.librarySearchRevision = (this.librarySearchRevision || 0) + 1;
            this.renderLibrary();
        });
        document.getElementById('library-search')?.addEventListener('keydown', event => {
            if (event.key === 'Enter') { event.preventDefault(); void this.searchLibraryTracks(); }
        });
        document.getElementById('library-search-tracks')?.addEventListener('click', () => this.searchLibraryTracks());
        document.getElementById('library-multi-select')?.addEventListener('change', event => {
            document.getElementById('playlist-selection-form').classList.toggle('is-multi-select', event.target.checked);
        });
        document.getElementById('library-sort')?.addEventListener('change', () => this.renderLibrary());
        document.getElementById('library-rediscover')?.addEventListener('click', () => {
            const playlist = rediscoverPlaylist(this.availablePlaylists, this.libraryPreferences.recent);
            if (playlist) void this.playLibraryPlaylist(playlist.name);
            else this.showNotice('Ajoute des titres à une playlist pour commencer.');
        });
        const timerControls = document.getElementById('sleep-timer-controls');
        if (window.YouPlayerNative?.postMessage) {
            if (timerControls) timerControls.hidden = true;
            return;
        }
        this.sleepTimer = new SleepTimer({
            onExpire: () => {
                this.crossfade?.cancel();
                this.pauseAudioWithDiagnostics(this.activeAudioPlayer(), 'sleep-timer');
                this.userPausedAudio = true;
                this.showNotice('Minuterie terminée. La lecture est en pause.');
            },
            onChange: () => {
                const status = document.getElementById('sleep-timer-status');
                if (status) status.textContent = this.sleepTimer?.deadline
                    ? `Arrêt à ${new Date(this.sleepTimer.deadline).toLocaleTimeString('fr', { hour: '2-digit', minute: '2-digit' })}`
                    : this.sleepTimer?.expired ? 'Lecture arrêtée' : '';
                if (!this.sleepTimer?.deadline) document.getElementById('sleep-timer').value = '0';
            }
        });
        document.getElementById('sleep-timer')?.addEventListener('change', (event) => {
            const minutes = Number(event.target.value);
            this.sleepTimer.set(minutes);
            event.target.value = String(minutes);
        });
    },

    bindEvents() {
        this.bindPlaylistTransfer();
        this.bindPlaylistRename();
        this.bindPageDiagnostics();
        this.bindAdminTabs();
        if (this.loginForm) {
            this.loginForm.onsubmit = (e) => this.handleLogin(e);
        }
        if (this.spotifyLoginButton) {
            this.spotifyLoginButton.onclick = () => this.connectSpotify();
        }
        if (this.logoutButton) {
            this.logoutButton.onclick = () => this.logout();
        }
        if (this.spotifySettingsConnect) {
            this.spotifySettingsConnect.onclick = () => this.connectSpotify();
        }
        if (this.spotifySettingsDisconnect) {
            this.spotifySettingsDisconnect.onclick = () => this.disconnectSpotify();
        }
        if (this.spotifyConnectButton) {
            this.spotifyConnectButton.onclick = () => this.connectSpotify();
        }
        if (this.spotifyDisconnectButton) {
            this.spotifyDisconnectButton.onclick = () => this.disconnectSpotify();
        }
        if (this.adminCreateUserForm) {
            this.adminCreateUserForm.onsubmit = (e) => this.createAdminUser(e);
        }
        if (this.adminIntegrationCheck) this.adminIntegrationCheck.onclick = () => this.checkIntegrations();
        if (this.adminReleaseCheck) this.adminReleaseCheck.onclick = () => this.fetchReleaseStatus(true);
        if (this.adminReleaseInstall) this.adminReleaseInstall.onclick = () => this.installRelease();
        if (this.adminConfigForm) this.adminConfigForm.onsubmit = (event) => this.saveAdminConfig(event);
        if (this.passwordChangeForm) {
            this.passwordChangeForm.onsubmit = (e) => this.changeOwnPassword(e);
        }

        // Navigation
        this.navLinks.forEach(link => {
            link.addEventListener('click', (e) => {
                e.preventDefault();
                this.loadView(link.dataset.view);
            });
        });

        // Retour mobile : swipe gauche→droite depuis le bord gauche (même
        // seuil que le grand lecteur). Priorités : overlay lecteur et file
        // (leurs propres gestes), puis fiche inline ouverte via son bouton
        // (vue active seulement), sinon la vue précédente mémorisée.
        let swipeStart = null;
        const swipeBackAllowed = (startX, deltaX, deltaY, target) => {
            if (deltaX < 90 || Math.abs(deltaX) <= Math.abs(deltaY) * 1.2) return false;
            if (startX > SWIPE_BACK_EDGE_PX) return false;
            if (this.nowPlayingOpen || this.queueDrawerOpen) return false;
            // Écran de connexion, modales et dialogues : jamais de retour par balayage.
            if (document.body?.classList?.contains('auth-required')) return false;
            const modal = document.querySelector('.modal-overlay');
            if (modal && modal.style.display !== 'none' && modal.style.display !== '') return false;
            if (document.querySelector('dialog[open]')) return false;
            if (target?.closest?.('input, select, textarea, button, a, label, .player-controls, .queue-drawer, .queue-drawer-overlay, .now-playing-overlay')) return false;
            return true;
        };
        document.addEventListener('touchstart', event => {
            if (!window.matchMedia('(max-width: 768px)').matches) { swipeStart = null; return; }
            if (event.touches.length !== 1) { swipeStart = null; return; }
            const touch = event.touches[0];
            swipeStart = { x: touch.clientX, y: touch.clientY, target: event.target };
        }, { passive: true });
        document.addEventListener('touchcancel', () => { swipeStart = null; }, { passive: true });
        document.addEventListener('touchend', event => {
            const start = swipeStart;
            swipeStart = null;
            if (!start) return;
            const touch = event.changedTouches[0];
            if (!touch) return;
            if (!swipeBackAllowed(start.x, touch.clientX - start.x, touch.clientY - start.y, start.target)) return;
            const backControl = document.querySelector('.view.active [data-profile-back]:not([hidden])');
            if (backControl) { backControl.click(); return; }
            // Vue Spotify seulement : un détail visible d'abord, puis une
            // fiche (playlist/album/artiste) ouverte après une recherche
            // revient à cette recherche ; sinon la vue précédente.
            if (document.getElementById('view-add_spotify')?.classList.contains('active')) {
                if (this.spotifyExplorer?.hasVisibleDetail?.()) { this.spotifyExplorer.closeDetail(); return; }
                if (this.spotifyExplorer?.restoreLastSearch?.()) return;
            }
            this.backFromView();
        }, { passive: true });

        // Croix d'effacement des recherches : vide le champ, invalide les
        // requêtes en vol qui sinon repeupleraient, déclenche les re-rendus
        // existants (événement input) et rend le focus ; jamais d'autre
        // donnée effacée, jamais de submit.
        document.querySelectorAll('[data-search-clear]').forEach(button => {
            const input = document.getElementById(button.dataset.searchClear);
            if (!input) return;
            const sync = () => { button.hidden = !input.value; };
            input.addEventListener('input', sync);
            sync();
            button.addEventListener('click', () => {
                input.value = '';
                this.invalidateActiveSearches(button.dataset.searchClear);
                input.dispatchEvent(new Event('input', { bubbles: true }));
                sync();
                input.focus();
            });
        });

        if (this.viewsContainer) {
            this.viewsContainer.addEventListener('scroll', () => this.updateMobileHeader(), { passive: true });
            window.addEventListener('resize', () => this.updateMobileHeader());
        }

        // Contrôles Audio
        document.getElementById('next').onclick = () => this.advanceToNextSong('manual');
        document.getElementById('prev').onclick = () => this.previousTrack();
        // Répétition finie : le clic cycle le compteur 0→1→2→3→0.
        document.getElementById('reloadBtn').onclick = () => this.cycleRepeat();
        this.miniPlayerOpen?.addEventListener('click', () => this.openNowPlaying());
        this.playerArtwork?.addEventListener('click', () => this.openNowPlaying());
        this.nowPlayingClose?.addEventListener('click', () => this.closeNowPlaying());
        // ⋯ du header élargi : menu d'actions du MORCEAU EN COURS (request =
        // l'identifiant de session courant → play/next/add via les API
        // existantes ; le delete y est toujours refusé ; la source Spotify
        // reste offerte si éligible — sans `discovered`, le request ne
        // devient jamais l'objet morceau).
        this.nowPlayingOptionsButton = document.getElementById('nowPlayingOptions');
        this.nowPlayingOptionsButton?.addEventListener('click', event => {
            event.stopPropagation();
            if (this.currentId == null) return;
            this.openSongActionMenu(event.currentTarget, {
                ...(this.lastPlaybackState?.current || {}),
                __sessionIndex: this.currentId
            }, { allowDelete: false });
        });
        // L'état du bouton est tenu à jour par le hook direct
        // updateNowPlayingMenuState?.() en fin de updatePlaybackUi (player-view).
        this.bindNowPlayingSwipeToClose();
        this.miniPlayPause?.addEventListener('click', () => this.togglePlayback());
        this.miniShuffle?.addEventListener('click', () =>
            this.setShuffleMode(!document.getElementById('shuffle-mode').checked));
        this.miniPrev?.addEventListener('click', () => this.previousTrack());
        this.miniNext?.addEventListener('click', () => this.advanceToNextSong('manual'));
        this.overlayPlayPause?.addEventListener('click', () => this.togglePlayback());
        this.playerSeek?.addEventListener('input', (e) => this.seekPlayer(Number(e.target.value)));
        this.miniPlayerProgress?.addEventListener('input', (e) => this.seekPlayer(Number(e.target.value)));
        // Flux spécial : le seek part au relâchement (change), jamais par pixel.
        this.playerSeek?.addEventListener('change', (e) => this.seekPlayer(Number(e.target.value), { commit: true }));
        this.miniPlayerProgress?.addEventListener('change', (e) => this.seekPlayer(Number(e.target.value), { commit: true }));

        // Options
        document.getElementById('shuffle-mode').onchange = (e) => this.setShuffleMode(e.target.checked);
        this.overlayLike?.addEventListener('click', () => {
            const track = this.playerState.currentTrack;
            if (track) void this.toggleTrackLike({ ...track, __sessionIndex: Number(this.currentId) });
        });
        document.getElementById('overlayShuffle').onclick = () =>
            this.setShuffleMode(!document.getElementById('shuffle-mode').checked);

        if (this.queueToggleButton) {
            this.queueToggleButton.onclick = () => this.toggleQueueDrawer();
        }
        if (this.queueCloseButton) {
            this.queueCloseButton.onclick = () => this.closeQueueDrawer();
        }
        if (this.queueOverlay) {
            this.queueOverlay.onclick = () => this.closeQueueDrawer();
        }

        // Formulaire Playlists
        document.getElementById('playlist-selection-form').onsubmit = (e) => this.handlePlaylistSubmit(e);

        if (this.richPlaylistToggle) {
            const storedPreference = localStorage.getItem('richPlaylistDisplay');
            this.richPlaylistDisplay = storedPreference === null || storedPreference === 'true';
            this.richPlaylistToggle.checked = this.richPlaylistDisplay;
            this.richPlaylistToggle.onchange = (e) => {
                this.richPlaylistDisplay = e.target.checked;
                localStorage.setItem('richPlaylistDisplay', String(this.richPlaylistDisplay));
                if (document.getElementById('view-playlist').classList.contains('active')) {
                    this.fetchPlaylist();
                }
            };
        }

        if (this.controlledPlaybackToggle) {
            this.controlledPlaybackToggle.onchange = event => {
                this.controlledPlayback = event.target.checked;
                try {
                    window.localStorage.setItem(`controlledPlayback:${this.currentUser?.id ?? 'local'}`, String(this.controlledPlayback));
                } catch { /* The option still works for this session. */ }
            };
        }

        // Recherches
        document.getElementById('youtube-search-form').onsubmit = (event) => {
            event.preventDefault();
            void this.searchYoutube();
        };
        const soundcloudForm = document.getElementById('soundcloud-search-form');
        if (soundcloudForm) soundcloudForm.onsubmit = (event) => {
            event.preventDefault();
            void this.searchSoundCloud();
        };
        const legacySpotifySearchButton = document.getElementById('btn-search-spotify');
        if (legacySpotifySearchButton) {
            legacySpotifySearchButton.onclick = () => this.searchSpotify();
        }
        const spotifyPlaylistActionsButton = document.getElementById('btn-spotify-playlist-actions');
        if (spotifyPlaylistActionsButton) {
            spotifyPlaylistActionsButton.onclick = (e) => {
                e.stopPropagation();
                this.openSpotifyActionMenu(e.currentTarget);
            };
        }
        if (this.spotifyExplorerRoot) {
            this.spotifyExplorer = createSpotifyExplorer({
                root: this.spotifyExplorerRoot,
                apiFetch: (endpoint, method, body) => this.apiFetch(endpoint, method, body),
                apiErrorMessage: (fallback) => this.apiErrorMessage(fallback),
                escapeHtml: (value) => this.escapeHtml(value),
                playlistEntries: (playlists) => this.playlistEntries(playlists),
                openAddModal: (track) => this.openAddModal(track),
                playTrack: (track, context = {}) => this.enqueueNextSong(track, { playNow: true, ...context }),
                playCollection: (collection, collectionIndex = 0) => this.enqueueNextSong(collection[collectionIndex], { playNow: true, collection, collectionIndex }),
                isControlledPlayback: () => this.controlledPlayback,
                openTrackMenu: (button, track) => this.openSongActionMenu(button, track, {
                    discovered: true,
                    onPlay: () => button.closest('.spotify-track-row').click()
                }),
                bindQueueSwipe: (row, track) => this.bindQueueSwipe(row, track),
                toggleLike: (track) => this.toggleDiscoveredTrackLike(track),
                likeButtonMarkup: (track) => this.likeButtonMarkup(track),
                renderLikeButtons: () => this.renderLikeButtons(),
                showNotice: (message, isError = false) => this.showNotice(message, isError),
                getCurrentUser: () => this.currentUser,
                fetchExternalTracks: (query, sources, filter) => this.collectExternalTracks(query, sources, filter),
                soundcloudArtistPhoto: (slug) => this.fetchSoundCloudArtistAvatar(slug),
                openChannelProfile: (payload) => this.openYoutubeChannelHero(payload),
                closeChannelProfile: () => this.closeYoutubeChannelProfile(),
                applyTitleScrolling: (container) => this.applyTrackTitleScrolling(container),
                releaseTitleScrolling: (container) => this.releaseTrackTitleScrolling(container)
            });
            this.spotifyExplorer.init();
        }
        this.bindAudioEvents();
        if (this.crossfade) this.bindAudioEvents(this.crossfade.nextAudio);

        // Fichier local : au lieu d'uploader, on ouvre la modale avec le fichier en mémoire !
        if (this.fileInput) {
            this.fileInput.addEventListener('change', (e) => {
                const file = e.target.files[0];
                if (file) {
                    const cleanTitle = file.name.replace(/\.[^/.]+$/, "");

                    this.openAddModal({
                        title: cleanTitle,
                        file: file, // ⬅️ On sauvegarde le VRAI fichier ici !
                        type: "local"
                    });
                }
            });
        }

        // --- Événements de la Popup ---
        if (this.modal) {
            // Bouton "Annuler"
            document.getElementById('btn-modal-close').onclick = () => {
                this.modal.style.display = 'none';
                this.songPendingAdd = null;
            };

            // Bouton "Ajouter à celle-ci"
            document.getElementById('btn-modal-add-existing').onclick = () => {
                const playlistName = this.modalSelect.value;
                if (playlistName) this.confirmAddSong(playlistName);
                else this.showNotice("Veuillez sélectionner une playlist.");
            };

            // Bouton "Créer & Ajouter"
            document.getElementById('btn-modal-create-add').onclick = () => {
                const newName = this.modalInputNew.value.trim();
                if (newName) this.confirmAddSong(newName);
                else this.showNotice("Veuillez entrer un nom.");
            };
        }
        if (this.playlistSearchInput) {
            this.playlistSearchInput.addEventListener('input', () => this.renderPlaylistTracks());
        }

        document.addEventListener('click', () => {
            this.closeSongActionMenu();
            this.closeSpotifyActionMenu();
        });

        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
                if (this.songActionMenu) { this.closeSongActionMenu(); return; }
                if (this.queueDrawerOpen) this.closeQueueDrawer();
                else this.closeNowPlaying();
            }
        });

        document.addEventListener('visibilitychange', () => {
            if (document.hidden) this.savePlaybackPosition(true);
            this.sleepTimer?.check();
            this.logPageDiagnostic('visibilitychange');
            console.debug('[Player] background:', document.hidden);
            if (!document.hidden) {
                void this.reconcilePlaybackAfterWake();
            }
        });

        window.addEventListener('focus', () => {
            this.logPageDiagnostic('focus');
            void this.reconcilePlaybackAfterWake();
        });
        window.addEventListener('pagehide', () => this.savePlaybackPosition(true));
    },

    escapeHtml(value) {
        return escapeHtmlValue(value);
    },

    likeButtonMarkup(track) {
        const key = trackLikeKey(track);
        const liked = this.likedKeys.has(key);
        return `<button type="button" class="song-like" data-like-key="${this.escapeHtml(key)}"
            aria-pressed="${liked}" aria-label="${liked ? 'Retirer des likes' : 'Aimer ce morceau'}"
            title="${liked ? 'Retirer des likes' : 'Aimer ce morceau'}" ${!key ? 'disabled' : ''}>${liked ? '♥' : '♡'}</button>`;
    },

    renderLikeButtons() {
        if (this.overlayLike) this.overlayLike.dataset.likeKey = trackLikeKey(this.playerState.currentTrack);
        document.querySelectorAll?.('[data-like-key]').forEach(button => {
            const key = button.dataset.likeKey;
            const liked = this.likedKeys.has(key);
            button.textContent = liked ? '♥' : '♡';
            button.setAttribute('aria-pressed', String(liked));
            button.setAttribute('aria-label', liked ? 'Retirer des likes' : 'Aimer ce morceau');
            button.title = liked ? 'Retirer des likes' : 'Aimer ce morceau';
            button.disabled = !key || this.likeBusy;
        });
    },

    async refreshLikes() {
        const userId = this.currentUser?.id;
        const revision = this.likesRevision;
        try {
            const response = await fetch(`${API_URL}/liked_tracks`, {
                credentials: 'include', signal: globalThis.AbortSignal?.timeout?.(8000)
            });
            if (!response.ok) return;
            const data = await response.json();
            if (userId !== this.currentUser?.id || revision !== this.likesRevision || this.likeBusy) return;
            this.likedKeys = new Set((data.items || []).map(trackLikeKey));
            this.renderLikeButtons();
        } catch { /* Keep the last known state when disconnected. */ }
    },

    async toggleTrackLike(track) {
        const key = trackLikeKey(track);
        if (!key || this.likeBusy || !Number.isInteger(track.__sessionIndex)) return;
        const userId = this.currentUser?.id;
        this.likeBusy = true;
        this.likesRevision++;
        this.renderLikeButtons();
        try {
            const data = await this.apiFetch('/liked_tracks', 'POST', {
                trackId: track.__sessionIndex, key, liked: !this.likedKeys.has(key)
            });
            if (!data || userId !== this.currentUser?.id) return;
            this.likedKeys = new Set(data.items.map(trackLikeKey));
            const summary = this.availablePlaylists.find(item => item.name === LIKED_PLAYLIST);
            if (summary) summary.count = data.items.length;
            if (this.selectedPlaylists.includes(LIKED_PLAYLIST)
                && document.getElementById('view-playlist')?.classList.contains('active')) {
                await this.fetchPlaylist();
            }
        } finally {
            this.likeBusy = false;
            this.renderLikeButtons();
        }
    },

    async toggleDiscoveredTrackLike(track) {
        const key = trackLikeKey(track);
        if (!key || this.likeBusy) return;
        const userId = this.currentUser?.id;
        this.likeBusy = true;
        this.likesRevision++;
        this.renderLikeButtons();
        try {
            const data = await this.apiFetch('/liked_tracks', 'POST', {
                song: track, key, liked: !this.likedKeys.has(key)
            });
            if (!data?.items || userId !== this.currentUser?.id) return;
            this.likedKeys = new Set(data.items.map(trackLikeKey));
            const summary = this.availablePlaylists.find(item => item.name === LIKED_PLAYLIST);
            if (summary) summary.count = data.items.length;
        } finally {
            this.likeBusy = false;
            this.renderLikeButtons();
        }
    },

    showNotice(message, isError = false) {
        if (!this.appNotice || !message) return;
        // Floating error banners overlay and block the interface (e.g. the
        // close control); errors are reported inline or via dedicated
        // surfaces instead, so they never reveal this banner.
        if (isError) return;
        clearTimeout(this.noticeTimer);
        this.appNotice.innerText = message;
        this.appNotice.hidden = false;
        this.noticeTimer = setTimeout(() => {
            this.appNotice.hidden = true;
        }, 3500);
    },

    apiErrorMessage(fallback = 'Action impossible.') {
        return publicErrorMessage(this.lastApiError?.status, fallback);
    },

    async responseErrorMessage(response, fallback = 'Action impossible.') {
        return publicErrorMessage(response.status, fallback);
    },

    updateMobileHeader(forceExpanded = false) {
        const isMobile = window.matchMedia('(max-width: 768px)').matches;
        const shouldCondense = !forceExpanded
            && isMobile
            && (this.viewsContainer?.scrollTop || 0) > 28;

        if (shouldCondense === this.mobileHeaderCondensed) return;
        this.mobileHeaderCondensed = shouldCondense;
        document.body.classList.toggle('mobile-header-condensed', shouldCondense);
    },

    loadView(viewName, { activateSpotify = true, refreshLibrary = true, recordHistory = true } = {}) {
        if (this.currentUser?.role === 'admin' && !['admin', 'parametres'].includes(viewName)) {
            viewName = 'admin';
        }
        if (viewName === 'admin' && this.currentUser?.role !== 'admin') {
            viewName = 'accueil';
        }

        // Historique de navigation réel : la vue QUITTÉE est mémorisée (max 20,
        // pas de doublon consécutif, jamais pendant un retour ni quand
        // recordHistory est false, jamais une vue sans cible existante).
        const previousView = document.querySelector('.view.active')?.id?.replace(/^view-/, '');
        if (recordHistory && !this.viewHistoryBusy && previousView && previousView !== viewName
            && document.getElementById(`view-${viewName}`)) {
            this.viewHistory.push(previousView);
            if (this.viewHistory.length > 20) this.viewHistory.shift();
        }

        this.closeSongActionMenu();
        this.views.forEach(v => v.classList.remove('active'));
        this.navLinks.forEach(l => l.classList.remove('active'));

        document.getElementById(`view-${viewName}`)?.classList.add('active');
        document.querySelector(`[data-view="${viewName}"]`)?.classList.add('active');

        if (this.viewsContainer) this.viewsContainer.scrollTop = 0;
        this.updateMobileHeader(true);
        if (viewName === 'add_soundcloud') void this.openSoundCloudTab();
        else this.resetSoundCloudTab();

        if (viewName === 'playlist') return this.fetchPlaylist();
        if (viewName === 'accueil' && refreshLibrary) this.fetchAvailablePlaylists();
        if (viewName === 'admin') this.fetchAdminData();
        if (viewName === 'add_spotify' && activateSpotify) this.spotifyExplorer?.activate();
        if (viewName === 'parametres' && this.currentUser?.role !== 'admin') this.spotifyExplorer?.refreshConnection();
    },

    // Retour à la vue précédente (swipe mobile) : sans re-requête pour les
    // vues de recherche ; les vues de données (playlist/admin) peuvent
    // s'actualiser. Pile vide → ne quitte jamais l'application.
    backFromView() {
        if (this.viewHistoryBusy) return false;
        const target = this.viewHistory.pop();
        if (!target) return false;
        this.viewHistoryBusy = true;
        try {
            this.loadView(target, { activateSpotify: false, refreshLibrary: false, recordHistory: false });
        } finally {
            this.viewHistoryBusy = false;
        }
        return true;
    },

    // Retour depuis une fiche (bouton) : si la pile se termine déjà par la
    // cible, la consommer (backFromView) ; sinon navigation sans empiler —
    // la pile ne grossit jamais pendant un retour.
    returnToView(target) {
        if (this.viewHistoryBusy) return false;
        const last = Array.isArray(this.viewHistory)
            ? this.viewHistory[this.viewHistory.length - 1] : undefined;
        if (last === target) return this.backFromView();
        this.viewHistoryBusy = true;
        try {
            this.loadView(target, { activateSpotify: false, refreshLibrary: false, recordHistory: false });
        } finally {
            this.viewHistoryBusy = false;
        }
        return true;
    },

    // Croix d'effacement : au-delà de l'invalidation, les résultats et les
    // états de chargement disparaissent ; seuls les états de recherche sont
    // touchés (filtres/options/cible d'import, disponibilités conservées).
    invalidateActiveSearches(inputId) {
        if (inputId === 'library-search') {
            this.librarySearchRevision = (this.librarySearchRevision || 0) + 1;
            // L'aperçu « recherche titres » s'efface seulement si aucune
            // playlist n'est ouverte (un aperçu réel reste affiché).
            if (this.previewedPlaylist == null) this.resetPlaylistPreview?.();
            return;
        }
        if (inputId === 'query_sc') {
            // Disponibilité/état conservés : requête en vol invalidée,
            // résultats et statut effacés.
            if (this.soundcloudSearchState) this.soundcloudSearchState.request += 1;
            const results = document.getElementById('results-sc');
            if (results) {
                results.classList.remove('is-profile');
                results.replaceChildren();
                this.releaseTrackTitleScrolling(results);
            }
            const status = document.getElementById('soundcloud-status');
            if (status) status.textContent = '';
            return;
        }
        if (inputId === 'query_yt') {
            this.youtubeSearchSeq = (this.youtubeSearchSeq || 0) + 1;
            const results = document.getElementById('results-yt');
            if (results) {
                results.classList.remove('channel-profile-open');
                results.innerHTML = '<div class="youtube-empty"><span aria-hidden="true">♫</span><h2>La musique commence ici</h2><p>Recherche un morceau ou une playlist pour commencer.</p></div>';
                this.releaseTrackTitleScrolling(results);
            }
            return;
        }
        if (inputId === 'playlist-search') return; // filtrage local, re-rendu par l'input
        // Recherche unifiée : requête annulée + résultats/chargement effacés.
        this.spotifyExplorer?.clearSearch?.();
        this.resetUnifiedSearch?.();
    },

    // --- APPELS API ---
    async apiFetch(endpoint, method = 'GET', body = null) {
        const user = this.currentUser?.id;
        const revision = this.accountRevision || 0;
        const isCurrent = () => user === this.currentUser?.id && revision === (this.accountRevision || 0);
        this.lastApiError = null;
        const options = { method, credentials: 'include' };
        const diagnosticRequest = this.isPlaybackDiagnosticEndpoint(endpoint);
        const requestId = diagnosticRequest
            ? `audio-${++this.audioDiagnosticRequestSequence}`
            : null;
        const requestStartedAt = Date.now();
        if (body) {
            options.headers = { "Content-Type": "application/json" };
            options.body = JSON.stringify(body);
        }
        if (diagnosticRequest) {
            this.logNextDiagnostic('REQUEST_START', {
                requestId,
                endpoint,
                method
            });
        }

        try {
            const response = await fetch(`${API_URL}${endpoint}`, options);
            if (!isCurrent()) return null;
            if (response.status === 401) {
                this.lastApiError = { status: 401 };
                if (diagnosticRequest) {
                    this.logNextDiagnostic('REQUEST_ERROR', {
                        requestId,
                        endpoint,
                        method,
                        status: response.status,
                        elapsedMs: Date.now() - requestStartedAt,
                        message: 'Authentication required'
                    }, true);
                }
                this.currentUser = null;
                this.showAuth();
                return null;
            }

            if (!response.ok) {
                const message = response.status === 502 && endpoint === '/add_song_ecoute' && body?.song?.type === 'soundcloud'
                    ? 'Téléchargement SoundCloud indisponible : audio inaccessible ou téléchargement échoué.'
                    : publicErrorMessage(response.status);
                if (diagnosticRequest) {
                    this.logNextDiagnostic('REQUEST_ERROR', {
                        requestId,
                        endpoint,
                        method,
                        status: response.status,
                        elapsedMs: Date.now() - requestStartedAt,
                        message
                    }, true);
                }
                this.lastApiError = { status: response.status, message };
                this.showNotice(message, true);
                return null;
            }

            const contentType = response.headers.get("content-type");
            const data = contentType && contentType.includes("application/json")
                ? await response.json()
                : await response.text();
            if (!isCurrent()) return null;

            if (diagnosticRequest) {
                this.logNextDiagnostic('REQUEST_SUCCESS', {
                    requestId,
                    endpoint,
                    method,
                    status: response.status,
                    elapsedMs: Date.now() - requestStartedAt
                });
            }
            return data;
        } catch (error) {
            if (!isCurrent()) return null;
            if (diagnosticRequest) {
                this.logNextDiagnostic('REQUEST_ERROR', {
                    requestId,
                    endpoint,
                    method,
                    elapsedMs: Date.now() - requestStartedAt,
                    name: error?.name || 'Error',
                    message: error?.message || String(error)
                }, true);
            }
            console.error(`Erreur réseau sur ${endpoint}:`, error);
            this.lastApiError = { status: 0 };
            this.showNotice(publicErrorMessage(0), true);
            return null;
        }
    },

    bindQueueSwipe,


};

export { App };

// Lancement
document.addEventListener('DOMContentLoaded', () => {
    installAndroidPlayer(App);
    void App.init();
});

function fmtTime(sec) {
  sec = Math.max(0, Math.floor(Number(sec) || 0));
  const m = Math.floor(sec / 60), s = sec % 60;
  if (m >= 60) return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function cleanTrack(t) {
  // Garde uniquement les champs du format commun (retire item_id, etc.).
  const { key, title, artist, album, duration, artwork, local, ref } = t;
  return { key, title, artist, album, duration, artwork, local, ref };
}
