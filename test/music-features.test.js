import test from 'node:test';
import assert from 'node:assert/strict';
import { artistLinksMarkup } from '../src/artist-view.js';
import { spotifyArtists, matchSpotifyArtist } from '../src/client-utils.js';
import { lyricsCanSync } from '../src/lyrics-view.js';
import { sanitizeTrackInput } from '../src/server/validation.js';
import { spotifyTrackToStoredTrack, spotifyWebApiTrackToStoredTrack, toFinalStoredTrack } from '../src/server/spotify-metadata.js';
import { download_spotify } from '../src/server/download.js';

const artist = { id: 'A'.repeat(22), name: 'Artiste Étoile' };

test('Spotify artist identities survive imports and validation without bearer fields', () => {
    const identities = [artist];
    const web = spotifyWebApiTrackToStoredTrack({ name: 'Titre', artists: [{ ...artist, token: 'private' }], id: 'B'.repeat(22) });
    const pathfinder = spotifyTrackToStoredTrack({ name: 'Titre', uri: `spotify:track:${'B'.repeat(22)}`,
        artists: { items: [{ uri: `spotify:artist:${artist.id}`, profile: { name: artist.name } }] } });
    for (const track of [web, pathfinder]) {
        assert.deepEqual(track.spotifyArtists, identities);
        assert.deepEqual(sanitizeTrackInput(track).spotifyArtists, identities);
        assert.deepEqual(toFinalStoredTrack(track).spotifyArtists, identities);
    }
    assert.deepEqual(spotifyArtists({ items: {} }), []);
    assert.deepEqual(spotifyArtists([{ id: 'javascript:alert(1)', name: 'Bad' }]), []);
});

test('YouTube artist mapping requires the same title and a unique matching artist identity', () => {
    const track = { name: 'Le titre', artists: [artist] };
    assert.deepEqual(matchSpotifyArtist({ name: 'artiste etoile', title: 'Le Titre' }, [track]), artist);
    assert.equal(matchSpotifyArtist({ name: artist.name, title: 'Le titre (Live)' }, [track]), null);
    assert.equal(matchSpotifyArtist({ name: 'Une chaîne de clips', title: 'Le titre' }, [track]), null);
    assert.equal(matchSpotifyArtist({ name: artist.name, title: 'Le titre' }, [track, { ...track, artists: [{ ...artist, id: 'C'.repeat(22) }] }]), null);
    assert.deepEqual(matchSpotifyArtist({ name: artist.name, title: 'Le titre' }, [track, track]), artist);
    assert.deepEqual(matchSpotifyArtist({ name: 'artiste etoile' }, [], [artist]), artist);
    assert.equal(matchSpotifyArtist({ name: artist.name }, [], [artist, { ...artist, id: 'C'.repeat(22) }]), null);
    assert.equal(matchSpotifyArtist({ name: 'Une chaîne de clips' }, [], [artist]), null);
    assert.equal(matchSpotifyArtist({ name: artist.name, title: 'Le titre' }, [track, { ...track, artists: [{ ...artist, id: 'C'.repeat(22) }] }], [artist]), null);
});

test('artist links escape names and preserve separate collaborators', () => {
    const markup = artistLinksMarkup({ type: 'spotify', title: '<Titre>', spotifyArtists: [artist, { id: 'C'.repeat(22), name: '<Autre>' }] });
    assert.equal((markup.match(/data-track-artist=/g) || []).length, 2);
    assert.match(markup, /&lt;Autre&gt;/);
    assert.match(markup, /data-artist-track="&lt;Titre&gt;"/);
    const spotifyOnly = artistLinksMarkup({ type: 'spotify', artist: 'Artiste', title: 'Titre' });
    assert.match(spotifyOnly, /data-track-artist="Artiste"/);
    assert.equal(artistLinksMarkup(null), '');
    const youtube = artistLinksMarkup({ type: 'youtube', title: 'Artiste - Titre (Official Music Video)', channelTitle: 'Une chaîne de clips' });
    assert.match(youtube, /data-track-artist="Artiste"/);
    assert.match(youtube, /data-artist-track="Titre"/);
    const soundcloud = artistLinksMarkup({ type: 'soundcloud', title: 'Titre', artist: '<Nom>' });
    assert.equal(soundcloud, '&lt;Nom&gt;');
    const local = artistLinksMarkup({ type: 'local', title: 'Titre', artist: 'Artiste local' });
    assert.equal(local, 'Artiste local');
    const untyped = artistLinksMarkup({ artist: 'Artiste - Topic', title: 'Titre' });
    assert.equal(untyped, 'Artiste');
    for (const text of [soundcloud, local, untyped]) {
        assert.doesNotMatch(text, /track-artist-link/);
        assert.doesNotMatch(text, /data-track-artist=/);
    }
    // Canonical track URLs carry an internal SoundCloud profile button.
    const scProfile = artistLinksMarkup({ type: 'soundcloud', title: 'La miss', artist: 'JuL', url: 'https://soundcloud.com/jul-sc/la-miss' });
    assert.match(scProfile, /class="track-artist-link"/);
    assert.match(scProfile, /data-soundcloud-artist-url="https:\/\/soundcloud.com\/jul-sc\/la-miss"/);
    assert.match(scProfile, />JuL<\/button>/);
    assert.doesNotMatch(scProfile, /data-track-artist=/, 'never a Spotify navigation');
    assert.doesNotMatch(scProfile, /data-artist-id=/, 'never a Spotify identity');
    const scEscaped = artistLinksMarkup({ type: 'soundcloud', title: 'Titre', artist: '<Nom>', url: 'https://soundcloud.com/jul-sc/la-miss' });
    assert.match(scEscaped, /&lt;Nom&gt;<\/button>/);
    // Spotify identities never label a SoundCloud profile button.
    const carried = artistLinksMarkup({ type: 'soundcloud', title: 'Titre', artist: 'JuL', spotifyArtists: [artist], url: 'https://soundcloud.com/jul-sc/la-miss' });
    assert.match(carried, />JuL<\/button>/);
    assert.doesNotMatch(carried, /Artiste Étoile/);
    const carriedText = artistLinksMarkup({ type: 'soundcloud', title: 'Titre', artist: 'Nom affiché', spotifyArtists: [artist] });
    assert.equal(carriedText, 'Nom affiché');
    // Non-canonical track URLs fall back to the escaped plain name.
    for (const badUrl of ['http://soundcloud.com/jul/la-miss', 'https://soundcloud.com/jul/la-miss?x=1',
        'https://soundcloud.com/jul/la-miss/extra', 'https://evil.example/jul/la-miss', 'https://soundcloud.com/jul', '', undefined]) {
        const refusal = artistLinksMarkup({ type: 'soundcloud', title: 'La miss', artist: 'JuL', url: badUrl });
        assert.equal(refusal, 'JuL', `must stay plain for: ${badUrl}`);
        assert.doesNotMatch(refusal, /data-soundcloud-artist-url=/, `no profile link for: ${badUrl}`);
    }
    // Reserved artist slugs mirror the server refusals: no button may lead to
    // a profile request that would answer 400.
    for (const reserved of ['sets', 'search', 'discover', 'pages', 'tracks', 'SEARCH', 'Sets']) {
        const refusal = artistLinksMarkup({ type: 'soundcloud', title: 'La miss', artist: 'JuL',
            url: `https://soundcloud.com/${reserved}/la-miss` });
        assert.equal(refusal, 'JuL', `must stay plain for slug: ${reserved}`);
        assert.doesNotMatch(refusal, /data-soundcloud-artist-url=/, `no profile link for slug: ${reserved}`);
    }
});

test('Spotify lyrics synchronize only with a compatible known duration', () => {
    assert.equal(lyricsCanSync({ duration: 180 }, 181.9), true);
    for (const duration of [0, NaN, Infinity, 183, 160]) assert.equal(lyricsCanSync({ duration: 180 }, duration), false);
    assert.equal(lyricsCanSync({ duration: null }, 180), false);
});

// --- Spotify premium audit (download_spotify, file transport) ---

const PREMIUM_STDERR = 'ERROR: [youtube] xyz: This video is only available to Music Premium members';

function premiumError() {
    const error = new Error('This video is only available to Music Premium members');
    error.stderr = PREMIUM_STDERR;
    return error;
}

test('download_spotify: premium after all YouTube attempts triggers the audit callback once', async () => {
    let auditCalls = [];
    let resolverCall = 0;
    const resolveTrack = async () => ({ id: `yt-video-${++resolverCall}` });
    const downloadYoutube = async () => { throw premiumError(); };
    const song = { type: 'spotify', title: 'T', artist: 'A' };
    await assert.rejects(
        download_spotify(['url', 'cache-id'], 'session', song,
            { resolveTrack, downloadYoutube, onPremiumAudit: (sc) => { auditCalls.push(sc); } }),
        error => error.message.includes('Premium') || error.message.includes('premium'),
        'three premium failures call the audit then propagate the error');
    assert.equal(auditCalls.length, 1, 'the audit fires exactly once');
    assert.equal(auditCalls[0].type, 'spotify', 'the audit receives the song');
});

test('download_spotify: premium fast then successful YouTube retry means no audit', async () => {
    let auditCalls = 0;
    let attempt = 0;
    const resolveTrack = async () => ({ id: `yt-video-${attempt}` });
    const downloadYoutube = async () => {
        attempt++;
        if (attempt === 1) throw premiumError();
        return 'success';
    };
    const result = await download_spotify(['url', 'cache-id'], 'session',
        { type: 'spotify', title: 'T', artist: 'A' },
        { resolveTrack, downloadYoutube, onPremiumAudit: () => { auditCalls++; } });
    assert.equal(result, 'success', 'the retry succeeded');
    assert.equal(auditCalls, 0, 'no audit when a later YouTube attempt succeeds');
});

test('download_spotify: premium then resolver exhausted still audits', async () => {
    let auditCalls = 0;
    let calls = 0;
    const resolveTrack = async () => {
        calls++;
        if (calls === 1) return { id: 'yt-video-1' };
        throw new Error('Aucune correspondance musicale fiable');
    };
    const downloadYoutube = async () => { throw premiumError(); };
    await assert.rejects(
        download_spotify(['url', 'cache-id'], 'session', { type: 'spotify', title: 'T', artist: 'A' },
            { resolveTrack, downloadYoutube, onPremiumAudit: () => { auditCalls++; } }),
        error => error.message.includes('Aucune') || error.message.includes('Premium'),
        'a resolver exhaustion after a premium error still audits before failing');
    assert.equal(auditCalls, 1, 'the premium flag survived the resolver exhaustion');
});

test('download_spotify: non-premium errors never trigger the audit', async () => {
    let auditCalls = 0;
    let resolverCall = 0;
    const networkError = new Error('Connection reset by peer');
    networkError.stderr = 'ERROR: unable to download video';
    const resolveTrack = async () => ({ id: `yt-video-${++resolverCall}` });
    const downloadYoutube = async () => { throw networkError; };
    await assert.rejects(
        download_spotify(['url', 'cache-id'], 'session', { type: 'spotify', title: 'T', artist: 'A' },
            { resolveTrack, downloadYoutube, onPremiumAudit: () => { auditCalls++; } }),
        error => error === networkError,
        'three non-premium failures propagate the original error');
    assert.equal(auditCalls, 0, 'no audit for non-premium errors');
});

test('download_spotify: without a callback the premium error still propagates', async () => {
    let resolverCall = 0;
    const resolveTrack = async () => ({ id: `yt-video-${++resolverCall}` });
    const downloadYoutube = async () => { throw premiumError(); };
    await assert.rejects(
        download_spotify(['url', 'cache-id'], 'session', { type: 'spotify', title: 'T', artist: 'A' },
            { resolveTrack, downloadYoutube }),
        error => error.message.includes('Premium') || error.message.includes('premium'),
        'premium failures without a callback still throw cleanly');
});
