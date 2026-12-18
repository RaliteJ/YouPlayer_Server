import { escapeHtml, spotifyArtists, musicTrackIdentity } from './client-utils.js';

// Internal artist profiles derive exclusively from a canonical public track
// URL — never from a display name. Exactly two segments, HTTPS, no port,
// credentials, query or hash. The artist slug also avoids the server's
// reserved words, so the button never leads to a refused profile request.
const RESERVED_ARTIST_SLUGS = /^(?:search|discover|pages|tracks|sets)$/i;

export function soundcloudTrackPermalink(value) {
    let url;
    try { url = new URL(String(value || '')); } catch { return null; }
    if (url.protocol !== 'https:' || url.hostname !== 'soundcloud.com' || url.port
        || url.username || url.password || url.search || url.hash) return null;
    const segments = url.pathname.split('/').filter(Boolean);
    if (segments.length !== 2
        || !segments.every(segment => /^[A-Za-z0-9_-]+$/.test(segment))
        || RESERVED_ARTIST_SLUGS.test(segments[0])) return null;
    return `https://soundcloud.com/${segments[0]}/${segments[1]}`;
}

export function artistLinksMarkup(track = {}) {
    track ||= {};
    if (track.type === 'soundcloud') {
        // Internal SoundCloud profile button: the label comes from the
        // display artist name only, Spotify identities never apply here.
        const permalink = soundcloudTrackPermalink(track.url);
        const label = String(track.artist || '').trim().slice(0, 250);
        return permalink && label
            ? `<button type="button" class="track-artist-link" data-soundcloud-artist-url="${escapeHtml(permalink)}" aria-label="Voir les morceaux de ${escapeHtml(label)} dans YouPlayer">${escapeHtml(label)}</button>`
            : escapeHtml(label);
    }
    const identities = spotifyArtists(track.spotifyArtists);
    const { title, artist: name } = musicTrackIdentity(track);
    const artists = identities.length ? identities : [{ name }];
    // The Spotify navigation belongs to Spotify and YouTube sources only;
    // SoundCloud, local and unknown sources keep a plain escaped name.
    const spotifySource = track.type === 'spotify' || track.type === 'youtube';
    return artists.filter(artist => artist.name).map(artist =>
        spotifySource
            ? `<button type="button" class="track-artist-link" data-track-artist="${escapeHtml(artist.name)}" data-artist-id="${escapeHtml(artist.id || '')}" data-artist-track="${escapeHtml(title)}" aria-label="Voir ${escapeHtml(artist.name)} sur Spotify">${escapeHtml(artist.name)}</button>`
            : escapeHtml(artist.name)
    ).join(', ');
}

export const artistView = {
    initArtistLinks() {
        // Capture before row/mini-player handlers so navigation never starts playback.
        document.addEventListener('click', event => {
            // Internal SoundCloud artist profile, captured before the Spotify
            // links: the same click never navigates to Spotify. No admin
            // guard here: the profile is as public as the SoundCloud tab.
            const soundcloudButton = event.target.closest('[data-soundcloud-artist-url]');
            if (soundcloudButton) {
                event.preventDefault();
                event.stopImmediatePropagation();
                this.closeNowPlaying();
                this.closeQueueDrawer();
                // Provenance : la recherche générale (add_spotify) active
                // AVANT toute navigation fait revenir aux résultats unifiés ;
                // depuis le profil lui-même, la provenance est héritée (jamais
                // « dédiée » par accident).
                const fromUnified = document.getElementById('view-add_spotify')?.classList.contains('active')
                    || this.soundcloudProfileProvenance === 'unified';
                if (!document.getElementById('view-add_soundcloud')?.classList.contains('active')) {
                    this.loadView('add_soundcloud');
                }
                void this.openSoundCloudArtistProfile(soundcloudButton.dataset.soundcloudArtistUrl || '', { fromUnified });
                return;
            }
            const button = event.target.closest('[data-track-artist]');
            if (!button) return;
            event.preventDefault();
            event.stopImmediatePropagation();
            if (this.currentUser?.role === 'admin') return;
            const user = this.currentUser?.id;
            this.closeNowPlaying();
            this.closeQueueDrawer();
            this.loadView('add_spotify', { activateSpotify: false });
            void this.spotifyExplorer?.openTrackArtist({
                name: button.dataset.trackArtist,
                id: button.dataset.artistId,
                title: button.dataset.artistTrack
            }).catch(() => {
                if (this.currentUser?.id === user) this.showNotice('Artiste Spotify indisponible. Réessaie dans un instant.', true);
            });
        }, true);
    }
};
