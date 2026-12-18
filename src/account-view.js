import { publicErrorMessage } from './client-utils.js';

// Groupes et libellés de la page Configuration (affichage seulement). Les
// clés inconnues vont dans « Autres variables » ; la clé brute reste visible
// en secondaire ; le statut ne prétend jamais connaître la valeur.
const ADMIN_CONFIG_GROUPS = [
    { title: 'Serveur et lecture', keys: new Set([
        'PORT', 'YOUPLAYER_LOG_LEVEL', 'YOUPLAYER_SESSION_SECRET', 'YOUPLAYER_SESSION_MAX_AGE_MS',
        'YOUPLAYER_COOKIE_SECURE', 'YOUPLAYER_TRUST_PROXY', 'YOUPLAYER_REQUIRE_ORIGIN', 'YOUPLAYER_CORS_ORIGINS',
        'YOUPLAYER_ADMIN_PSEUDO', 'YOUPLAYER_ADMIN_PASSWORD', 'YOUPLAYER_MUSIQ_DIR', 'YOUPLAYER_LOCAL_SONG_DIR',
        'YOUPLAYER_REDIS_URL',
        'FIRST_TRACK_SPECIAL_STREAM', 'FIRST_TRACK_SPECIAL_STREAM_NEXT', 'FIRST_TRACK_STREAM_START_TIMEOUT_MS',
        'FIRST_TRACK_STREAM_MAX_DURATION_MS', 'YOUPLAYER_DOWNLOAD_CONCURRENCY', 'YOUPLAYER_UPLOAD_MAX_BYTES'
    ]) },
    { title: 'YouTube', service: 'youtube', keys: new Set([
        'YOUPLAYER_YOUTUBE_API_KEY'
    ]) },
    { title: 'Spotify', service: 'spotify', keys: new Set([
        'YOUPLAYER_SPOTIFY_CLIENT_ID', 'YOUPLAYER_SPOTIFY_CLIENT_SECRET', 'YOUPLAYER_SPOTIFY_REDIRECT_URI'
    ]) },
    { title: 'SoundCloud', service: 'soundcloud', keys: new Set([
        'YOUPLAYER_SOUNDCLOUD_ENABLED', 'YOUPLAYER_SOUNDCLOUD_WEB_SEARCH_ENABLED',
        'YOUPLAYER_SOUNDCLOUD_DOWNLOAD_ENABLED', 'YOUPLAYER_SOUNDCLOUD_CLIENT_ID', 'YOUPLAYER_SOUNDCLOUD_CLIENT_SECRET'
    ]) }
];

const ADMIN_CONFIG_FIELDS = {
    PORT: { label: 'Port d’écoute', kind: 'number',
        help: 'Port TCP d’écoute du serveur HTTP backend. Le changer demande un redémarrage du service.' },
    YOUPLAYER_LOG_LEVEL: { label: 'Niveau de journalisation', kind: 'loglevel',
        help: 'Niveau de détail des journaux du backend : debug, info, warn, error ou silent.' },
    YOUPLAYER_SESSION_SECRET: { label: 'Secret de session', kind: 'secret',
        help: 'Secret signant les cookies de session. Le changer déconnecte tous les comptes.' },
    YOUPLAYER_SESSION_MAX_AGE_MS: { label: 'Durée de session (millisecondes)', kind: 'number',
        help: 'Durée de vie maximale d’une session, en millisecondes.' },
    YOUPLAYER_COOKIE_SECURE: { label: 'Cookies sécurisés (HTTPS)', kind: 'boolean',
        help: 'Quand activé, les cookies de session ne sont envoyés qu’en HTTPS.' },
    YOUPLAYER_TRUST_PROXY: { label: 'Proxy de confiance', kind: 'boolean',
        help: 'N’activer que derrière un proxy inverse de confiance : les en-têtes X-Forwarded-* déterminent alors l’origine et l’adresse des clients.' },
    YOUPLAYER_REQUIRE_ORIGIN: { label: 'Exiger l’origine sur les écritures', kind: 'boolean',
        help: 'Quand activé, les requêtes d’écriture doivent présenter une origine autorisée.' },
    YOUPLAYER_CORS_ORIGINS: { label: 'Origines CORS autorisées', kind: 'secret',
        help: 'Origines tierces autorisées à appeler l’API, séparées par des virgules. Vide, aucune origine tierce n’est acceptée.' },
    YOUPLAYER_YOUTUBE_API_KEY: { label: 'Clé API YouTube', kind: 'secret',
        help: 'Clé API YouTube Data du serveur, utilisée pour la recherche et les diagnostics.' },
    YOUPLAYER_REDIS_URL: { label: 'Adresse du serveur Redis', kind: 'secret',
        help: 'Adresse du serveur Redis qui stocke les sessions. Redis est requis en production lorsque l’authentification est activée.' },
    YOUPLAYER_UPLOAD_MAX_BYTES: { label: 'Taille maximum d’upload (octets)', kind: 'number',
        help: 'Taille maximum d’un fichier téléversé, en octets.' },
    YOUPLAYER_DOWNLOAD_CONCURRENCY: { label: 'Téléchargements simultanés', kind: 'number',
        help: 'Nombre de récupérations de flux menées en parallèle.' },
    FIRST_TRACK_SPECIAL_STREAM: { label: 'Flux privé du premier titre', kind: 'boolean',
        help: 'Active le flux privé du premier titre. Désactivé, aucun flux de ce type n’est relayé.' },
    FIRST_TRACK_SPECIAL_STREAM_NEXT: { label: 'Enchaîner après le flux privé', kind: 'boolean',
        help: 'Autorise le passage manuel au titre suivant pendant le flux privé du premier titre.' },
    FIRST_TRACK_STREAM_START_TIMEOUT_MS: { label: 'Délai de démarrage du flux (millisecondes)', kind: 'number',
        help: 'Délai d’attente du démarrage du flux privé, en millisecondes.' },
    FIRST_TRACK_STREAM_MAX_DURATION_MS: { label: 'Durée maximale du flux (millisecondes)', kind: 'number',
        help: 'Durée maximale du flux privé, en millisecondes.' },
    YOUPLAYER_SPOTIFY_CLIENT_ID: { label: 'Identifiant client Spotify', kind: 'secret',
        help: 'Identifiant de l’application Spotify utilisé par le diagnostic du serveur. La connexion à un compte personnel passe par le Bridge local.' },
    YOUPLAYER_SPOTIFY_CLIENT_SECRET: { label: 'Secret client Spotify', kind: 'secret',
        help: 'Secret client de l’application Spotify, requis avec l’identifiant client.' },
    YOUPLAYER_SPOTIFY_REDIRECT_URI: { label: 'URI de redirection Spotify', kind: 'secret',
        help: 'URL de retour déclarée pour l’application Spotify. Elle fait partie des réglages vérifiés avant le diagnostic OAuth du serveur.' },
    YOUPLAYER_SOUNDCLOUD_ENABLED: { label: 'API officielle SoundCloud', kind: 'boolean',
        help: 'Active l’API officielle SoundCloud. Les deux identifiants client (ID et secret) sont requis.' },
    YOUPLAYER_SOUNDCLOUD_WEB_SEARCH_ENABLED: { label: 'Recherche web SoundCloud', kind: 'boolean',
        help: 'Active la recherche web SoundCloud, indépendamment de l’API officielle.' },
    YOUPLAYER_SOUNDCLOUD_DOWNLOAD_ENABLED: { label: 'Téléchargement SoundCloud', kind: 'boolean',
        help: 'Avec un compte connecté, autorise le téléchargement et le relais de lecture des flux SoundCloud.' },
    YOUPLAYER_SOUNDCLOUD_CLIENT_ID: { label: 'Identifiant client SoundCloud', kind: 'secret',
        help: 'Identifiant client de l’API SoundCloud, requis avec le secret client.' },
    YOUPLAYER_SOUNDCLOUD_CLIENT_SECRET: { label: 'Secret client SoundCloud', kind: 'secret',
        help: 'Secret client de l’API SoundCloud.' },
    YOUPLAYER_ADMIN_PSEUDO: { label: 'Pseudo admin initial', kind: 'secret',
        help: 'Pseudo du premier compte admin, créé à la première installation seulement. Les comptes existants se modifient dans l’onglet Comptes.' },
    YOUPLAYER_ADMIN_PASSWORD: { label: 'Mot de passe admin initial', kind: 'secret',
        help: 'Mot de passe du premier compte admin, utilisé à la première installation seulement. Les comptes existants se modifient dans l’onglet Comptes.' },
    YOUPLAYER_MUSIQ_DIR: { label: 'Dossier du cache audio', kind: 'secret',
        help: 'Dossier du cache audio sur le serveur. Les fichiers existants sont conservés.' },
    YOUPLAYER_LOCAL_SONG_DIR: { label: 'Dossier des fichiers locaux', kind: 'secret',
        help: 'Dossier des fichiers locaux proposés à la lecture.' }
};

// Preserve the app origin and the shared App receiver for account and logout actions.
export function createAccountView({ apiUrl: API_URL, fetchImpl = (...args) => fetch(...args) }) {
    return {
        bindPlaylistTransfer() {
            const panel = document.getElementById('playlist-transfer-panel');
            if (!panel) return;
            const exportButton = panel.querySelector('#playlist-export');
            const form = panel.querySelector('#playlist-import-form');
            const fileInput = panel.querySelector('#playlist-import-file');
            const message = panel.querySelector('#playlist-transfer-message');
            const run = async action => {
                if (exportButton.disabled) return;
                const user = this.currentUser?.id;
                for (const control of panel.querySelectorAll('button, input')) control.disabled = true;
                message.hidden = false;
                message.textContent = 'Traitement en cours…';
                message.classList.remove('error-msg');
                try {
                    const text = await action(user);
                    if (this.currentUser?.id === user) message.textContent = text;
                } catch (error) {
                    if (this.currentUser?.id === user) {
                        message.textContent = error.message;
                        message.classList.add('error-msg');
                    }
                } finally {
                    for (const control of panel.querySelectorAll('button, input')) control.disabled = false;
                }
            };
            exportButton.onclick = () => run(async user => {
                const archive = await this.apiFetch('/playlist/export');
                if (this.currentUser?.id !== user) return '';
                if (!archive) throw new Error('Export impossible. Réessaie dans un instant.');
				if (window.YouPlayerAndroid?.exportPlaylists) {
					await window.YouPlayerAndroid.exportPlaylists(archive);
					return this.currentUser?.id === user ? `${archive.playlists.length} playlist(s) enregistrée(s).` : '';
				}
                const url = URL.createObjectURL(new Blob([JSON.stringify(archive)], { type: 'application/json' }));
                const link = document.createElement('a');
                link.href = url;
                link.download = 'youplayer-playlists.json';
                document.body.append(link);
                link.click();
                link.remove();
                setTimeout(() => URL.revokeObjectURL(url), 1000);
                return `${archive.playlists.length} playlist(s) exportée(s). ${archive.skippedLocalTracks} titre(s) local(aux) non inclus.`;
            });
            form.onsubmit = event => {
                event.preventDefault();
                const file = fileInput.files?.[0];
                return run(async user => {
                    if (!file || file.size > 5 * 1024 * 1024) throw new Error('Choisis un fichier JSON de 5 Mo maximum.');
                    let archive;
                    try { archive = JSON.parse(await file.text()); }
                    catch { throw new Error('Ce fichier ne contient pas de JSON valide.'); }
                    if (this.currentUser?.id !== user) return '';
                    const result = await this.apiFetch('/playlist/import', 'POST', archive);
                    if (this.currentUser?.id !== user) return '';
                    if (!result) throw new Error('Import refusé. Utilise un export JSON YouPlayer valide (100 playlists et 10 000 titres maximum).');
                    form.reset();
                    await this.fetchAvailablePlaylists();
                    return `${result.imported.length} playlist(s) importée(s). Tes playlists existantes sont conservées.`;
                });
            };
        },

        selectAdminTab(tab, focus = false) {
            const tabs = Array.from(document.querySelectorAll('#view-admin [role="tab"]'));
            if (!tabs.includes(tab)) return;
            for (const item of tabs) {
                const selected = item === tab;
                item.setAttribute('aria-selected', String(selected));
                item.tabIndex = selected ? 0 : -1;
                const panel = document.getElementById(item.getAttribute('aria-controls'));
                if (panel) panel.hidden = !selected;
            }
            if (focus) tab.focus();
            if (tab.id === 'admin-tab-unplayable') void this.fetchUnplayableTracks();
            if (tab.id === 'admin-tab-config') void this.fetchAdminConfig();
        },

        bindAdminTabs() {
            const refresh = document.getElementById('admin-unplayable-refresh');
            const more = document.getElementById('admin-unplayable-more');
            if (refresh) refresh.onclick = () => this.fetchUnplayableTracks();
            if (more) more.onclick = () => this.fetchUnplayableTracks(true);
            const tabs = Array.from(document.querySelectorAll('#view-admin [role="tab"]'));
            tabs.forEach((tab, index) => {
                tab.onclick = () => this.selectAdminTab(tab);
                tab.onkeydown = event => {
                    let next;
                    if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
                    else if (event.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length;
                    else if (event.key === 'Home') next = 0;
                    else if (event.key === 'End') next = tabs.length - 1;
                    else return;
                    event.preventDefault();
                    this.selectAdminTab(tabs[next], true);
                };
            });
            // Bouton d'état du formulaire Configuration : inactif tant
            // qu'aucune saisie, et réévalué après une annulation.
            const configForm = document.getElementById('admin-config-form');
            if (configForm) {
                configForm.addEventListener('input', () => this.refreshConfigSubmitState());
                configForm.addEventListener('change', () => this.refreshConfigSubmitState());
                configForm.addEventListener('reset', () => setTimeout(() => {
                    // Le reset natif réarme aussi les saisies désactivées par
                    // une suppression explicite.
                    for (const field of configForm.querySelectorAll('[data-config-name]')) field.disabled = false;
                    this.refreshConfigSubmitState();
                }, 0));
            }
        },

        renderAuthState() {
            const account = this.currentUser?.id ?? null;
            if (this.renderedAccountId !== account) {
                this.renderedAccountId = account;
                this.accountRevision = (this.accountRevision || 0) + 1;
                // Un nouveau compte repart d'un panneau Configuration vierge :
                // aucune saisie ni état d'un compte précédent ne subsiste.
                this.adminConfigFields?.replaceChildren();
                this.adminConfigLoading = false;
                this.adminConfigSending = false;
                this.adminConfigIncompatible = false;
                if (this.adminConfigStatus) this.adminConfigStatus.textContent = '';
                this.refreshConfigSubmitState();
            }
            window.YouPlayerAndroid?.setAccount?.(this.currentUser?.role === 'admin' ? null : account)?.catch?.(() => {
                this.showNotice?.('Connexion Spotify locale indisponible. Réessaie depuis le bouton Spotify.', true);
            });
            this.loadSponsorBlockPreference?.();
            const managementOnly = this.currentUser?.role === 'admin';
            if (!managementOnly) {
                const failures = document.getElementById('admin-unplayable-list');
                if (failures) failures.textContent = '';
                this.unplayableOffset = 0;
            }
            document.body.classList.toggle('management-only', managementOnly);
            const preferenceUser = this.currentUser?.id ?? 'local';
            if (this.controlledPlaybackUser !== preferenceUser) {
                this.controlledPlaybackUser = preferenceUser;
                this.controlledPlayback = false;
                try {
                    this.controlledPlayback = window.localStorage.getItem(`controlledPlayback:${preferenceUser}`) === 'true';
                } catch { /* Storage may be unavailable. */ }
            }
            if (this.controlledPlaybackToggle) this.controlledPlaybackToggle.checked = this.controlledPlayback;
            const spotifyConnected = this.currentUser?.spotify?.connected === true;
            const authLabels = {
                spotify: 'Spotify',
                local: 'local'
            };
            if (this.sessionUser) {
                const displayName = this.currentUser?.displayName || this.currentUser?.pseudo;
                const authLevel = authLabels[this.currentUser?.authLevel] || this.currentUser?.role;
                this.sessionUser.innerText = this.currentUser
                    ? `${displayName} · ${authLevel}`
                    : 'Session locale';
            }
            if (this.adminNav) {
                this.adminNav.hidden = this.currentUser?.role !== 'admin';
            }
            if (this.spotifyLoginButton) {
                this.spotifyLoginButton.hidden = managementOnly || !this.spotifyOAuthEnabled;
            }
            if (this.spotifySettingsConnect) {
                this.spotifySettingsConnect.hidden = managementOnly || !this.spotifyOAuthEnabled || spotifyConnected;
            }
            if (this.spotifySettingsDisconnect) {
                this.spotifySettingsDisconnect.hidden = managementOnly || !spotifyConnected;
            }
            if (this.spotifySettingsStatus) {
                if (!this.spotifyOAuthEnabled) {
                    this.spotifySettingsStatus.innerText = 'Connexion Spotify non configuree.';
                } else if (spotifyConnected) {
                    const spotifyName = this.currentUser?.spotify?.displayName;
                    this.spotifySettingsStatus.innerText = spotifyName
                        ? `Compte Spotify connecte : ${spotifyName}.`
                        : 'Compte Spotify connecte.';
                } else {
                    this.spotifySettingsStatus.innerText = 'Non connecte.';
                }
            }
            this.renderSpotifyConnectPanel(spotifyConnected);
            if (!managementOnly) this.spotifyExplorer?.refreshAccountState();
            if (this.currentUser?.role !== 'admin' && document.getElementById('view-admin')?.classList.contains('active')) {
                this.loadView('accueil');
            }
        },

        renderSpotifyConnectPanel(spotifyConnected) {
            if (!this.spotifyConnectPanel) return;

            this.spotifyConnectPanel.classList.toggle('is-connected', spotifyConnected);
            this.spotifyConnectPanel.classList.toggle('is-disabled', !this.spotifyOAuthEnabled);

            if (this.spotifyConnectTitle) {
                this.spotifyConnectTitle.innerText = spotifyConnected
                    ? 'Spotify est connecte'
                    : 'Autoriser YouPlayer';
            }
            if (this.spotifyConnectCopy) {
                if (!this.spotifyOAuthEnabled) {
                    this.spotifyConnectCopy.innerText = 'La connexion OAuth Spotify n est pas configuree sur ce serveur.';
                } else if (spotifyConnected) {
                    this.spotifyConnectCopy.innerText = 'Les recherches et les albums utilisent en priorité ce compte. Le mode WebPlayer reste disponible en secours.';
                } else {
                    this.spotifyConnectCopy.innerText = 'Autorise YouPlayer pour que les recherches et les albums passent par ton compte Spotify personnel.';
                }
            }
            if (this.spotifyConnectStatus) {
                this.spotifyConnectStatus.innerText = !this.spotifyOAuthEnabled
                    ? 'Non configure'
                    : spotifyConnected
                        ? 'Connecte'
                        : 'Non connecte';
            }
            if (this.spotifyConnectButton) {
                this.spotifyConnectButton.hidden = !this.spotifyOAuthEnabled || spotifyConnected;
            }
            if (this.spotifyDisconnectButton) {
                this.spotifyDisconnectButton.hidden = !spotifyConnected;
            }
        },

        showAuth(message = '') {
            this.spotifyExplorer?.reset();
            // Aucun retour mobile ne doit rouvrir l'écran de connexion.
            this.viewHistory = [];
            document.getElementById('playlist-import-form')?.reset();
            const transferMessage = document.getElementById('playlist-transfer-message');
            if (transferMessage) transferMessage.hidden = true;
            this.resetLyrics?.();
            this.resetSoundCloudTab?.();
            this.closeSourceDialog?.();
            clearTimeout(this.releasePollTimer);
            this.releaseRequestId = null;
            this.releasePollUntil = null;
            this.playlistLoadRevision++;
            this.playlistTracks = [];
            this.clearTrackPageScrolling(this.playlistContainer);
            this.playlistContainer?.replaceChildren();
            this.likedKeys = new Set();
            this.likesRevision++;
            if (!this.authEnabled) return;
            this.sleepTimer?.cancel();
            this.libraryPreferences = { pinned: [], recent: [] };
            this.availablePlaylists = [];
            this.draftPlaylists = null;
            this.renderLibrary();
            document.body.classList.add('auth-required');
            if (this.authScreen) this.authScreen.hidden = false;
            this.renderAuthState();
            if (this.loginError) {
                this.loginError.innerText = message;
                this.loginError.style.display = message ? 'block' : 'none';
            }
        },

        showApp() {
            document.body.classList.remove('auth-required');
            if (this.authScreen) this.authScreen.hidden = true;
            this.renderAuthState();
            if (this.currentUser?.role !== 'admin') void this.refreshLikes();
            void this.restorePlaybackPosition?.();
        },

        async refreshAuthProviders() {
            try {
                const response = await fetchImpl(`${API_URL}/auth/providers`, { credentials: 'include' });
                if (!response.ok) return;
                const data = await response.json();
                this.spotifyOAuthEnabled = false;
                this.renderAuthState();
            } catch (err) {
                console.error('Erreur providers auth:', err);
            }
        },

        async refreshAuth() {
            try {
                const response = await fetchImpl(`${API_URL}/auth/me`, { credentials: 'include' });
                if (!response.ok) {
                    this.currentUser = null;
                    this.showAuth();
                    return false;
                }
                const data = await response.json();
                this.authEnabled = data.authEnabled !== false;
                this.currentUser = data.user || null;
                this.showApp();
                return true;
            } catch (err) {
                console.error('Erreur session:', err);
                this.showAuth('Session impossible a charger.');
                return false;
            }
        },

        async handleLogin(e) {
            e.preventDefault();
            if (this.loginError) this.loginError.style.display = 'none';

            try {
                const response = await fetchImpl(`${API_URL}/auth/login`, {
                    method: 'POST',
                    credentials: 'include',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        pseudo: this.loginPseudo?.value || '',
                        password: this.loginPassword.value
                    })
                });

                if (!response.ok) {
                    this.showAuth(response.status === 401 ? 'Identifiants invalides.' : publicErrorMessage(response.status));
                    return;
                }

                const data = await response.json();
                this.currentUser = data.user;
                this.loginPassword.value = '';
                this.showApp();
                this.loadView(this.currentUser?.role === 'admin' ? 'admin' : 'accueil');
            } catch {
                this.showAuth('Connexion indisponible. Vérifie ta connexion puis réessaie.');
            }
        },

        connectSpotify() {
            if (this.currentUser?.role === 'admin') return;
            this.loadView('parametres');
            this.showNotice('Connecte Spotify depuis le Bridge local affiché dans les paramètres.');
        },

        async disconnectSpotify() {
            if (this.currentUser?.role === 'admin') return;
            this.loadView('parametres');
            this.showNotice('Déconnecte Spotify depuis son écran intégré ou le popup du Bridge.');
        },

        handleSpotifyRedirectNotice() {
            const params = new URLSearchParams(window.location.search);
            const connected = params.get('spotify_connected');
            const error = params.get('spotify_error');
            const view = params.get('view');
            if (!connected && !error) return view;
            this.showNotice('La connexion Spotify est gérée localement par le Bridge. Utilise les paramètres YouPlayer.');
            params.delete('spotify_connected');
            params.delete('spotify_error');
            params.delete('view');
            const query = params.toString();
            const nextUrl = `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`;
            window.history.replaceState({}, document.title, nextUrl);
            return view === 'add_spotify' ? 'add_spotify' : null;
        },

        async logout() {
            const checkpoint = this.savePlaybackPosition?.(true);
            this.pauseAudioWithDiagnostics(this.lecteur, 'logout');
            await checkpoint;
            this.clearPlaybackPosition?.();
            clearTimeout(this.releasePollTimer);
            this.releaseRequestId = null;
            this.releasePollUntil = null;
            this.playlistLoadRevision++;
            this.playlistTracks = [];
            this.playlistContainer?.replaceChildren();
            this.sleepTimer?.cancel();
            this.libraryPreferences = { pinned: [], recent: [] };
            this.availablePlaylists = [];
            this.draftPlaylists = null;
            this.renderLibrary();
            await this.stopSpecialPlayback('logout');
            await fetchImpl(`${API_URL}/auth/logout`, {
                method: 'POST',
                credentials: 'include'
            }).catch(() => {});
            this.clearPlaybackPosition?.();
            this.currentUser = null;
            this.selectedPlaylists = [];
            this.pendingPrefetchedTransitions = [];
            this.clearNextTrackPrefetch();
            this.renderUpcomingQueue([]);
            this.pauseAudioWithDiagnostics(this.lecteur, 'logout');
            this.lecteur?.removeAttribute('src');
            if (this.playerBar) this.playerBar.classList.remove('visible');
            this.closeNowPlaying();
            this.showAuth();
        },

        async createAdminUser(e) {
            e.preventDefault();
            const form = e.currentTarget;
            const formData = new FormData(form);
            const result = await this.apiFetch('/admin/users', 'POST', {
                pseudo: formData.get('pseudo'),
                password: formData.get('password'),
                role: formData.get('role')
            });
            if (!result) {
                this.showNotice(this.apiErrorMessage("Creation impossible."));
                return;
            }
            form.reset();
            await this.fetchAdminData();
        },

        showPasswordChangeMessage(message, isError = false) {
            if (!this.passwordChangeMessage) return;
            this.passwordChangeMessage.innerText = message;
            this.passwordChangeMessage.classList.toggle('error-msg', isError);
            this.passwordChangeMessage.classList.toggle('success-msg', !isError);
            this.passwordChangeMessage.hidden = false;
        },

        async changeOwnPassword(e) {
            e.preventDefault();
            const form = e.currentTarget;
            const formData = new FormData(form);
            const currentPassword = String(formData.get('currentPassword') || '');
            const newPassword = String(formData.get('newPassword') || '');
            const confirmPassword = String(formData.get('confirmPassword') || '');

            if (newPassword !== confirmPassword) {
                this.showPasswordChangeMessage('Les nouveaux mots de passe ne correspondent pas.', true);
                return;
            }

            const result = await this.apiFetch('/auth/password', 'POST', {
                currentPassword,
                newPassword
            });

            if (!result) {
                this.showPasswordChangeMessage('Mot de passe impossible a modifier.', true);
                return;
            }

            form.reset();
            this.showPasswordChangeMessage('Mot de passe modifie.');
        },

            renderAdminList(container, items, formatter) {
                if (!container) return;
                const safeItems = Array.isArray(items) ? items : [];
            if (safeItems.length === 0) {
                container.innerHTML = '<p class="muted">Aucune donnee.</p>';
                return;
            }
            container.innerHTML = `
                <ul class="admin-list">
                    ${safeItems.map((item) => `<li>${formatter(item)}</li>`).join('')}
                </ul>
                `;
            },

            renderAdminUsers(users) {
                if (!this.adminUsers) return;
                const safeUsers = Array.isArray(users) ? users : [];
                if (safeUsers.length === 0) {
                    this.adminUsers.innerHTML = '<p class="muted">Aucune donnee.</p>';
                    return;
                }

                this.adminUsers.innerHTML = `
                    <ul class="admin-list admin-users-list">
                        ${safeUsers.map((user) => `
                            <li class="admin-user-row">
                                <div class="admin-user-main">
                                    <span>${this.escapeHtml(user.pseudo)}</span>
                                    <strong>${this.escapeHtml(user.role)}</strong>
                                </div>
                                <form class="admin-password-reset" data-user-id="${this.escapeHtml(user.id)}">
                                    <input type="password" name="newPassword" minlength="8" placeholder="nouveau mot de passe" autocomplete="new-password" required>
                                    <button type="submit" class="btn-small">Modifier</button>
                                </form>
                            </li>
                        `).join('')}
                    </ul>
                `;

                this.adminUsers.querySelectorAll('.admin-password-reset').forEach((form) => {
                    form.addEventListener('submit', (event) => this.resetAdminUserPassword(event));
                });
            },

            async resetAdminUserPassword(e) {
                e.preventDefault();
                const form = e.currentTarget;
                const userId = form.dataset.userId;
                const formData = new FormData(form);
                const newPassword = String(formData.get('newPassword') || '');
                const result = await this.apiFetch(`/admin/users/${encodeURIComponent(userId)}/password`, 'POST', {
                    newPassword
                });
                if (!result) {
                    this.showNotice(this.apiErrorMessage("Mot de passe impossible a modifier."));
                    return;
                }
                form.reset();
            },

            async fetchAdminData() {
                if (this.currentUser?.role !== 'admin') return;
            if (this.adminReleaseStatus) await this.fetchReleaseStatus();
            if (this.adminConfigFields) await this.fetchAdminConfig();

            const [users, events, logs, integrations] = await Promise.all([
                this.apiFetch('/admin/users'),
                this.apiFetch('/admin/login_events'),
                this.apiFetch('/admin/audit_logs'),
                this.apiFetch('/admin/integrations')
            ]);

            this.renderIntegrationStatus(integrations);

                this.renderAdminUsers(users);
            this.renderAdminList(this.adminLoginEvents, events, (event) => `
                <span>${this.escapeHtml(event.pseudo)}</span>
                <strong>${event.success ? 'OK' : 'KO'}</strong>
            `);
            this.renderAdminList(this.adminAuditLogs, logs, (log) => `
                <span>${this.escapeHtml(log.action)}</span>
                <strong>${this.escapeHtml(log.resourceType || '')}</strong>
            `);
            },

        async fetchUnplayableTracks(append = false) {
            const list = document.getElementById('admin-unplayable-list');
            const status = document.getElementById('admin-unplayable-status');
            const more = document.getElementById('admin-unplayable-more');
            const refresh = document.getElementById('admin-unplayable-refresh');
            if (this.currentUser?.role !== 'admin' || !list || this.unplayableLoading) return;
            const userId = this.currentUser.id;
            this.unplayableLoading = true;
            refresh.disabled = more.disabled = true;
            status.textContent = 'Chargement…';
            try {
                const offset = append ? this.unplayableOffset || 0 : 0;
                const data = await this.apiFetch(`/admin/unplayable_tracks?offset=${offset}`);
                if (this.currentUser?.id !== userId || this.currentUser?.role !== 'admin') return;
                if (!data) {
                    status.textContent = 'Chargement impossible. Réessaie dans un instant.';
                    return;
                }
                const reasons = { not_ready: 'Chargement échoué ou expiré', play_failed: 'Lecture impossible',
                    media_error: 'Erreur du lecteur audio', stream_error: 'Flux audio en échec',
                    music_premium: 'YouTube Music Premium requis' };
                if (!append) list.innerHTML = '';
                list.insertAdjacentHTML('beforeend', data.items.map(log => {
                    const track = log.details;
                    const youtube = /^youtube:([\w-]{11})$/.exec(log.resourceId);
                    const spotify = /^spotify:track\/([A-Za-z0-9]{22})$/.exec(log.resourceId);
                    const url = youtube ? `https://www.youtube.com/watch?v=${youtube[1]}`
                        : spotify ? `https://open.spotify.com/track/${spotify[1]}` : '';
                    return `<li><div><strong>Titre : ${this.escapeHtml(track.title || 'Titre inconnu')}</strong>
                        <p>Artiste : ${this.escapeHtml(track.artist || 'Artiste inconnu')} · ${this.escapeHtml(track.type)}</p>
                        <p>${this.escapeHtml(reasons[track.reason] || 'Lecture impossible')} · ${this.escapeHtml(new Date(log.createdAt).toLocaleString('fr-FR'))}</p>
                        ${track.playlist ? `<p>${this.escapeHtml(track.playlist)}</p>` : ''}
                        ${url ? `<a href="${url}" target="_blank" rel="noopener noreferrer">Ouvrir la source</a>` : ''}</div></li>`;
                }).join(''));
                this.unplayableOffset = offset + data.items.length;
                more.hidden = !data.hasMore;
                status.textContent = this.unplayableOffset ? `${this.unplayableOffset} échec(s) affiché(s).` : 'Aucune musique injouable signalée.';
            } finally {
                this.unplayableLoading = false;
                refresh.disabled = more.disabled = false;
            }
        },

        async fetchAdminConfig() {
            if (this.currentUser?.role !== 'admin') return;
            if (this.adminConfigLoading) return;
            const userId = this.currentUser?.id;
            const revision = this.accountRevision;
            const isCurrentAdmin = () => this.accountRevision === revision
                && this.currentUser?.id === userId && this.currentUser?.role === 'admin';
            // Un changement de compte vide toute saisie en cours : aucune
            // saisie d'un autre compte n'est réutilisée.
            if (this.adminConfigOwner !== userId) {
                this.adminConfigOwner = userId;
                this.adminConfigFields?.replaceChildren();
                this.adminConfigIncompatible = false;
            }
            this.adminConfigLoading = true;
            this.refreshConfigSubmitState();
            try {
                const response = await fetchImpl(`${API_URL}/admin/config`, { credentials: 'include', signal: AbortSignal.timeout(10000) });
                // Ignore a response from a previous account revision.
                if (!isCurrentAdmin()) return;
                if (response.status === 503) {
                    this.adminConfigIncompatible = true;
                    this.adminConfigForm.querySelector('button[type="submit"]').disabled = true;
                    this.adminConfigStatus.textContent = 'Mettez à jour le service hôte et le Compose depuis l’archive de release pour modifier la configuration.';
                    return;
                }
                if (!response.ok) throw new Error('Configuration unavailable');
                this.adminConfigIncompatible = false;
                const data = await response.json();
                if (!isCurrentAdmin()) return;
                // A draft in the form is never wiped by a reload or a tab switch.
                if (this.hasConfigDraft()) {
                    this.adminConfigStatus.textContent = 'Modifications non enregistrées conservées. Actualisez la page pour recharger les clés.';
                    return;
                }
                this.adminConfigOwner = userId;
                this.adminConfigFields.replaceChildren();
                const keys = Object.entries(data.keys || {}).sort(([a], [b]) => a.localeCompare(b));
                const seen = new Set();
                for (const group of ADMIN_CONFIG_GROUPS) {
                    const groupKeys = keys.filter(([name]) => group.keys.has(name));
                    if (groupKeys.length === 0) continue;
                    this.adminConfigFields.append(this.renderAdminConfigGroup(group.title, groupKeys, group.service));
                    for (const [name] of groupKeys) seen.add(name);
                }
                const otherKeys = keys.filter(([name]) => !seen.has(name));
                if (otherKeys.length > 0) {
                    this.adminConfigFields.append(this.renderAdminConfigGroup('Autres variables', otherKeys));
                }
                this.adminConfigStatus.textContent = 'Configuration chargée. Les valeurs secrètes ne sont pas affichées.';
            } catch { this.adminConfigStatus.textContent = 'Configuration indisponible.'; }
            finally {
                this.adminConfigLoading = false;
                this.refreshConfigSubmitState();
            }
        },

        hasConfigDraft() {
            for (const field of this.adminConfigFields.querySelectorAll('[data-config-name]')) {
                if (field.value) return true;
                const clear = this.adminConfigForm.elements.namedItem(`clear:${field.dataset.configName}`);
                if (clear?.checked) return true;
            }
            return false;
        },

        renderAdminConfigGroup(title, keys, service) {
            const group = document.createElement('fieldset');
            group.className = 'admin-config-group';
            if (service) group.dataset.service = service;
            const legend = document.createElement('legend');
            legend.textContent = title;
            group.append(legend);
            for (const [name, present] of keys) {
                group.append(this.renderAdminConfigRow(name, present === true));
            }
            return group;
        },

        renderAdminConfigRow(name, present) {
            const known = Object.hasOwn(ADMIN_CONFIG_FIELDS, name) ? ADMIN_CONFIG_FIELDS[name] : null;
            const kind = known ? known.kind : 'secret';
            const row = document.createElement('div');
            row.className = 'admin-config-row';
            const labelBlock = document.createElement('div');
            labelBlock.className = 'admin-config-label';
            const label = document.createElement('label');
            label.textContent = known ? known.label : name;
            label.htmlFor = `config-field-${name}`;
            const keyTag = document.createElement('code');
            keyTag.textContent = name;
            const state = document.createElement('span');
            state.className = 'admin-config-state';
            state.textContent = present ? 'Renseignée' : 'Non renseignée';
            labelBlock.append(label, keyTag, state);
            // Aide repliable : texte spécifique pour une clé connue, fallback
            // honnête sinon. Le détail vit dans le formulaire, mais sans
            // champ : l'ouverture n'inscrit rien dans le brouillon.
            const help = document.createElement('details');
            help.className = 'admin-config-help';
            const helpSummary = document.createElement('summary');
            helpSummary.textContent = 'Explication';
            helpSummary.setAttribute('aria-label', `Explication : ${known ? known.label : name}`);
            const helpText = document.createElement('p');
            helpText.textContent = known ? known.help : 'Variable non répertoriée : consultez la documentation du serveur.';
            help.append(helpSummary, helpText);
            labelBlock.append(help);

            const control = document.createElement('div');
            control.className = 'admin-config-control';
            let input;
            if (kind === 'boolean' || kind === 'loglevel') {
                input = document.createElement('select');
                input.name = name; input.id = `config-field-${name}`;
                input.dataset.configName = name;
                input.autocomplete = 'off';
                const options = kind === 'boolean'
                    ? [['', 'Ne pas modifier'], ['true', 'Activé'], ['false', 'Désactivé']]
                    : [['', 'Ne pas modifier'], ['debug', 'debug'], ['info', 'info'], ['warn', 'warn'], ['error', 'error'], ['silent', 'silent']];
                for (const [value, text] of options) {
                    const option = document.createElement('option');
                    option.value = value; option.textContent = text;
                    input.append(option);
                }
            } else if (kind === 'number') {
                input = document.createElement('input');
                input.type = 'number'; input.min = '1'; input.step = '1';
                input.name = name; input.id = `config-field-${name}`;
                input.dataset.configName = name;
                input.placeholder = 'Ne pas modifier';
            } else {
                input = document.createElement('input');
                input.type = 'password'; input.autocomplete = 'new-password';
                input.name = name; input.id = `config-field-${name}`;
                input.dataset.configName = name;
                input.placeholder = 'Ne pas modifier';
            }
            input.addEventListener('input', () => this.refreshConfigSubmitState());
            control.append(input);
            // Contrôle de suppression uniquement pour une clé renseignée :
            // rien à effacer sinon. Il désactive le remplacement pendant la
            // suppression, et le reset natif le réarme via le listener reset.
            if (present) {
                const clear = document.createElement('label');
                clear.className = 'admin-config-clear';
                const checkbox = document.createElement('input');
                checkbox.type = 'checkbox'; checkbox.name = `clear:${name}`;
                checkbox.addEventListener('change', () => {
                    // Une suppression explicite désactive le remplacement.
                    input.disabled = checkbox.checked;
                    if (checkbox.checked) input.value = '';
                    this.refreshConfigSubmitState();
                });
                clear.append(checkbox, ' Effacer la valeur');
                control.append(clear);
            }
            row.append(labelBlock, control);
            return row;
        },

        refreshConfigSubmitState() {
            const form = this.adminConfigForm;
            const button = form?.querySelector('button[type="submit"]');
            if (!button || this.adminConfigIncompatible) return;
            let dirty = false;
            for (const field of this.adminConfigFields.querySelectorAll('[data-config-name]')) {
                const clear = form.elements.namedItem(`clear:${field.dataset.configName}`);
                if (clear?.checked || field.value) { dirty = true; break; }
            }
            button.disabled = !dirty || this.adminConfigLoading || this.adminConfigSending;
        },

        async saveAdminConfig(event) {
            event.preventDefault();
            if (this.currentUser?.role !== 'admin') return;
            if (this.adminConfigLoading || this.adminConfigSending || this.adminConfigIncompatible) return;
            const userId = this.currentUser?.id;
            const revision = this.accountRevision;
            const isCurrentAdmin = () => this.accountRevision === revision
                && this.currentUser?.id === userId && this.currentUser?.role === 'admin';
            const form = this.adminConfigForm;
            // Valeurs explicites seulement, string ou null. « Activé » vaut
            // 'true', « Désactivé » la chaîne 'false' ; les champs non touchés
            // sont omis. Les secrets sont envoyés tels que saisis (pas de trim).
            const entries = [];
            for (const field of this.adminConfigFields.querySelectorAll('[data-config-name]')) {
                const clear = form.elements.namedItem(`clear:${field.dataset.configName}`);
                if (clear?.checked) { entries.push([field.dataset.configName, null]); continue; }
                const value = String(field.value ?? '');
                if (value) entries.push([field.dataset.configName, value]);
            }
            if (!entries.length) { this.adminConfigStatus.textContent = 'Aucune modification à appliquer.'; return; }
            const values = Object.fromEntries(entries);
            const button = form.querySelector('button[type="submit"]');
            button.disabled = true;
            this.adminConfigSending = true;
            this.adminConfigStatus.textContent = 'Enregistrement en cours…';
            try {
                const response = await fetchImpl(`${API_URL}/admin/config`, {
                    method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ values }), signal: AbortSignal.timeout(10000)
                });
                if (!isCurrentAdmin()) return;
                if (!response.ok) throw new Error('Configuration rejected');
                const { requestId } = await response.json();
                form.reset();
                for (const field of this.adminConfigFields.querySelectorAll('[data-config-name]')) field.disabled = false;
                const until = Date.now() + 180000;
                while (Date.now() < until && isCurrentAdmin()) {
                    await new Promise(resolve => setTimeout(resolve, 2000));
                    try {
                        const statusResponse = await fetchImpl(`${API_URL}/admin/config`, { credentials: 'include', signal: AbortSignal.timeout(10000) });
                        if (!isCurrentAdmin()) return;
                        if (statusResponse.status === 401 && Object.hasOwn(values, 'YOUPLAYER_SESSION_SECRET')) {
                            this.adminConfigStatus.textContent = 'La session a expiré après le changement du secret. Reconnectez-vous pour vérifier la configuration.';
                            return;
                        }
                        if (!statusResponse.ok) continue;
                        const state = await statusResponse.json();
                        if (state.requestId !== requestId || state.phase === 'configuring') continue;
                        if (state.phase !== 'configured') throw new Error('Configuration failed');
                        form.reset();
                        for (const field of this.adminConfigFields.querySelectorAll('[data-config-name]')) field.disabled = false;
                        await this.fetchAdminConfig();
                        this.adminConfigStatus.textContent = 'Configuration appliquée.';
                        return;
                    } catch (error) { if (error.message === 'Configuration failed') throw error; }
                }
                if (!isCurrentAdmin()) return;
                this.adminConfigStatus.textContent = 'Opération toujours en cours ; actualisez ce panneau pour vérifier.';
            } catch { this.adminConfigStatus.textContent = 'Configuration non appliquée. Vérifiez l’état du service avant de réessayer.'; }
            finally {
                // Ne jamais déverrouiller la soumission d'un compte nouveau.
                if (isCurrentAdmin()) {
                    this.adminConfigSending = false;
                    this.refreshConfigSubmitState();
                }
            }
        },

        async fetchReleaseStatus(check = false) {
            if (this.currentUser?.role !== 'admin' || !this.adminReleaseStatus || this.releaseChecking) return;
            const userId = this.currentUser.id;
            const isCurrentAdmin = () => this.currentUser?.id === userId && this.currentUser?.role === 'admin';
            clearTimeout(this.releasePollTimer);
            this.releaseChecking = true;
            if (this.adminReleaseInstall) this.adminReleaseInstall.disabled = true;
            this.adminReleaseCheck.disabled = true;
            this.adminReleaseStatus.textContent = check ? 'Vérification en cours…' : 'Chargement…';
            try {
                const response = await fetchImpl(`${API_URL}/admin/releases${check ? '/check' : ''}`, {
                    method: check ? 'POST' : 'GET', credentials: 'include', signal: AbortSignal.timeout(20_000)
                });
                if (!isCurrentAdmin()) return;
                if (response.status === 401) { this.currentUser = null; this.showAuth(); return; }
                if (!response.ok) throw new Error('Release status unavailable');
                const data = await response.json();
                if (!isCurrentAdmin()) return;
                if (response.status === 202) {
                    this.releaseRequestId = data.requestId;
                    this.releasePollUntil = Date.now() + 30 * 60_000;
                    this.adminReleaseStatus.textContent = 'Demande en attente…';
                    this.releasePollTimer = setTimeout(() => this.fetchReleaseStatus(), 1500);
                    return;
                }
                if (data.deployment) {
                    this.renderReleaseDeployment(data.deployment);
                    return;
                }
                this.releaseDeployment = null;
                this.renderReleaseNotes(data.latestRelease?.tag);
                const labels = {
                    not_checked: 'Les nouvelles releases n’ont pas encore été vérifiées.',
                    release_ahead: 'Une nouvelle release est disponible. Cette installation depuis les sources se met à jour manuellement.',
                    up_to_date: 'Le serveur est à jour avec la dernière release.',
                    local_ahead: 'Le serveur est en avance sur la dernière release.',
                    diverged: 'La version locale et la release ont divergé. Vérifiez les changements avant toute mise à jour.',
                    local_unknown: 'Version locale inconnue : impossible de comparer ce serveur à la dernière release.',
                    no_release: 'Aucune release publiée n’a été trouvée.',
                    rate_limited: 'GitHub limite les vérifications. Réessayez dans quelques minutes.',
                    unavailable: 'Vérification indisponible. Réessayez plus tard.'
                };
                const commit = /^[a-f0-9]{40}$/.test(data.localCommit || '') ? data.localCommit : null;
                document.getElementById('admin-release-local').textContent = commit
                    ? `Version installée : commit ${commit.slice(0, 12)}` : 'Version installée : inconnue';
                document.getElementById('admin-release-latest').textContent = typeof data.latestRelease?.tag === 'string'
                    ? `Dernière release : ${data.latestRelease.tag}` : 'Dernière release : non identifiée';
                this.adminReleaseStatus.textContent = Object.hasOwn(labels, data.state) ? labels[data.state] : labels.unavailable;
                const date = data.checkedAt ? new Date(data.checkedAt) : null;
                document.getElementById('admin-release-date').textContent = date && Number.isFinite(date.getTime())
                    ? `Dernière vérification : ${date.toLocaleString('fr-FR')}` : 'Aucune vérification effectuée.';
            } catch {
                if (isCurrentAdmin()) {
                    this.adminReleaseStatus.textContent = this.releasePollUntil ? 'Reconnexion au serveur en cours…' : 'Vérification indisponible. Réessayez plus tard.';
                    if (this.releasePollUntil && Date.now() < this.releasePollUntil) this.releasePollTimer = setTimeout(() => this.fetchReleaseStatus(), 2000);
                }
            } finally {
                this.releaseChecking = false;
                this.adminReleaseCheck.disabled = Boolean(this.releaseRequestId || this.releaseDeployment &&
                    (!this.releaseDeployment.online || this.releaseDeployment.busy || this.releaseDeployment.phase === 'recovery-required'));
            }
        },

        renderReleaseDeployment(data) {
            const busy = ['checking', 'downloading', 'installing', 'verifying', 'rolling-back', 'configuring'].includes(data.phase);
            const pending = Boolean(this.releaseRequestId && this.releaseRequestId !== data.requestId);
            this.releaseDeployment = { ...data, busy };
            this.renderReleaseNotes(data.latestVersion);
            const labels = {
                idle: 'Vérifiez les versions disponibles.', checking: 'Recherche d’une version validée…',
                available: 'Une nouvelle version de YouPlayer est disponible.', 'up-to-date': 'YouPlayer est à jour.',
                downloading: 'Téléchargement de la version…', installing: 'Installation en cours. La lecture est interrompue.',
                verifying: 'Vérification du démarrage…', installed: 'La nouvelle version est installée. Rechargez la page.',
                'rolling-back': 'Rétablissement de la version précédente…',
                'rolled-back': 'La mise à jour a échoué. La version précédente a été rétablie.',
                configuring: 'Application de la configuration…', configured: 'Configuration appliquée.',
                failed: 'La mise à jour n’a pas abouti. Vérifiez à nouveau ou consultez le diagnostic sur le serveur.',
                'recovery-required': 'Le rétablissement a échoué. Une intervention sur le serveur est nécessaire.'
            };
            document.getElementById('admin-release-local').textContent = `Version installée : ${data.installedVersion || 'inconnue'}`;
            document.getElementById('admin-release-latest').textContent = `Dernière release : ${data.latestVersion || 'non vérifiée'}`;
            this.adminReleaseStatus.textContent = !data.online ? 'Le service de mise à jour est arrêté. Le dernier état reste affiché.'
                : pending ? 'Demande en attente…' : labels[data.phase] || labels.failed;
            const date = new Date(data.checkedAt);
            document.getElementById('admin-release-date').textContent = data.checkedAt && Number.isFinite(date.getTime())
                ? `Dernière vérification : ${date.toLocaleString('fr-FR')}` : 'Aucune vérification effectuée.';
            if (this.adminReleaseInstall) {
                this.adminReleaseInstall.disabled = !data.canInstall || pending || busy;
                this.adminReleaseInstall.textContent = data.canInstall ? `Installer ${data.latestVersion}` : 'Installer la version';
            }
            this.adminReleaseCheck.disabled = !data.online || busy || pending || data.phase === 'recovery-required';
            if (!pending && !busy) this.releaseRequestId = null;
            if (pending || busy) {
                this.releasePollUntil ||= Date.now() + 30 * 60_000;
                if (Date.now() < this.releasePollUntil) this.releasePollTimer = setTimeout(() => this.fetchReleaseStatus(), 2000);
                else { this.releaseRequestId = null; this.adminReleaseStatus.textContent = 'Opération toujours en cours. Rouvrez ce panneau pour actualiser.'; }
            } else this.releasePollUntil = null;
        },

        renderReleaseNotes(version) {
            const link = document.getElementById('admin-release-notes');
            if (!link) return;
            link.hidden = typeof version !== 'string' || !version;
            if (!link.hidden) link.href = `https://github.com/RaliteJ/YouPlayer_Server/releases/tag/${encodeURIComponent(version)}`;
        },

        async installRelease() {
            if (this.currentUser?.role !== 'admin' || !this.releaseDeployment?.canInstall || this.releaseStarting) return;
            const data = this.releaseDeployment;
            if (!window.confirm(`Installer YouPlayer ${data.latestVersion} ? La lecture sera interrompue pendant le redémarrage.`)) return;
            const userId = this.currentUser.id;
            this.releaseStarting = true;
            this.adminReleaseInstall.disabled = this.adminReleaseCheck.disabled = true;
            try {
                const response = await fetchImpl(`${API_URL}/admin/releases/install`, {
                    method: 'POST', credentials: 'include', signal: AbortSignal.timeout(5000),
                    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ candidateId: data.candidateId })
                });
                if (!response.ok) throw new Error('Installation rejected');
                const result = await response.json();
                if (this.currentUser?.id !== userId || this.currentUser?.role !== 'admin') return;
                this.releaseRequestId = result.requestId;
                this.releasePollUntil = Date.now() + 30 * 60_000;
            } catch {
                if (this.currentUser?.id === userId) this.showNotice('Installation non confirmée. Vérifiez l’état du serveur avant de réessayer.', true);
            } finally { this.releaseStarting = false; }
            if (this.currentUser?.id === userId && this.currentUser?.role === 'admin') await this.fetchReleaseStatus();
        },

        renderIntegrationStatus(data) {
            const labels = {
                not_configured: 'Non configurée', not_checked: 'Non vérifiée', checking: 'Vérification…',
                connected: 'Accessible', rejected: 'Accès refusé', unavailable: 'Indisponible',
                timeout: 'Délai dépassé', quota_exceeded: 'Quota dépassé', rate_limited: 'Trop de requêtes',
                invalid_response: 'Réponse invalide'
            };
            for (const [name, id] of [['youtube', 'admin-youtube-status'], ['spotifyPublic', 'admin-spotify-status'], ['spotifyOAuth', 'admin-spotify-oauth-status']]) {
                const element = document.getElementById(id);
                if (!element) continue;
                const state = data?.connections?.[name]?.state;
                const knownState = Object.hasOwn(labels, state);
                element.textContent = knownState ? labels[state] : 'État indisponible';
                element.dataset.state = knownState ? state : 'unavailable';
            }
            const lastCheck = document.getElementById('admin-integrations-last-check');
            if (lastCheck) {
                const date = data?.checkedAt ? new Date(data.checkedAt) : null;
                lastCheck.textContent = date && Number.isFinite(date.getTime())
                    ? `Dernière vérification : ${date.toLocaleString('fr-FR')}` : 'Aucune vérification effectuée.';
            }
        },

        async checkIntegrations() {
            if (this.currentUser?.role !== 'admin' || this.integrationsChecking) return;
            const userId = this.currentUser.id;
            this.integrationsChecking = true;
            if (this.adminIntegrationCheck) this.adminIntegrationCheck.disabled = true;
            const lastCheck = document.getElementById('admin-integrations-last-check');
            if (lastCheck) lastCheck.textContent = 'Vérification en cours…';
            try {
                const response = await fetchImpl(`${API_URL}/admin/integrations/check`, {
                    method: 'POST', credentials: 'include', signal: AbortSignal.timeout(12_000)
                });
                if (this.currentUser?.id !== userId || this.currentUser?.role !== 'admin') return;
                if (response.status === 401) { this.currentUser = null; this.showAuth(); return; }
                if (!response.ok) {
                    if (lastCheck) lastCheck.textContent = response.status === 429
                        ? 'Attends quelques instants avant de vérifier à nouveau.' : 'Vérification indisponible. Réessaie plus tard.';
                    return;
                }
                const data = await response.json();
                if (this.currentUser?.id === userId && this.currentUser?.role === 'admin') this.renderIntegrationStatus(data);
            } catch {
                if (this.currentUser?.id === userId && lastCheck) lastCheck.textContent = 'Vérification indisponible. Réessaie plus tard.';
            } finally {
                this.integrationsChecking = false;
                if (this.adminIntegrationCheck) this.adminIntegrationCheck.disabled = false;
            }
        },

    };
}
