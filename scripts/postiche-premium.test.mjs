import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const song = {
    type: 'spotify',
    title: 'Postiché',
    artist: 'Jul, PLK',
    duration_ms: 276000,
    url: 'https://open.spotify.com/track/0kRqUc4abZtAdGjIVjTjnp'
};
const cacheId = 'queue-11111111-1111-4111-8111-111111111111';
const sessionId = 'postiche-test';
const repost = 'https://soundcloud.com/rahyan-ghouma/jul-feat-plk-postiche';
const youtubeIds = ['mockVideo01', 'mockVideo02', 'mockVideo03'];

async function checkFallback(t, { match, premium }) {
    const root = await mkdtemp(path.join(os.tmpdir(), 'youplayer-postiche-'));
    t.mock.method(globalThis, 'fetch', async input => {
        const url = new URL(input);
        if (url.pathname === '/oembed') return new Response(null, { status: 404 });
        searches.push(url.href);
        const listing = match
            ? '<li><h2><a href="/rahyan-ghouma/jul-feat-plk-postiche">Jul Feat PLK – Postiché</a></h2></li>'
            : '';
        return new Response(`<noscript><a href="/search/sounds">Tous</a>${listing}</noscript>`, {
            headers: { 'content-type': 'text/html' }
        });
    });
    const previous = process.env.YOUPLAYER_MUSIQ_DIR;
    process.env.YOUPLAYER_MUSIQ_DIR = root;
    t.after(async () => {
        if (previous === undefined) delete process.env.YOUPLAYER_MUSIQ_DIR;
        else process.env.YOUPLAYER_MUSIQ_DIR = previous;
        await rm(root, { recursive: true, force: true });
    });
    const { download_spotify } = await import(`../src/server/download.js?postiche=${encodeURIComponent(root)}`);
    const error = new Error('yt-dlp failed');
    error.stderr = premium ? 'This video is available to Music Premium members only' : 'Connection timed out';
    const attempts = [];
    const searches = [];
    const downloads = [];
    const audits = [];
    const pending = download_spotify([song.url, cacheId], sessionId, song, {
        resolveTrack: async (_song, { excludeIds }) => ({ id: youtubeIds[excludeIds.length] }),
        downloadYoutube: async ([source]) => {
            assert.equal(searches.length, 0);
            attempts.push(source);
            throw error;
        },
        soundcloudFallback: { downloadEnabled: true, webSearchEnabled: true },
        downloadSoundCloud: async download => {
            downloads.push(download);
            return 'soundcloud-test-result';
        },
        onPremiumAudit: track => audits.push(track)
    });
    if (match) assert.equal(await pending, 'soundcloud-test-result');
    else await assert.rejects(pending, caught => caught === error);

    assert.deepEqual(attempts, youtubeIds);
    const search = new URL('https://soundcloud.com/search/sounds');
    search.searchParams.set('q', 'Jul, PLK Postiché');
    const simplified = new URL(search);
    simplified.searchParams.set('q', 'jul Postiché');
    assert.deepEqual(searches, match ? [search.href] : [search.href, simplified.href]);
    assert.deepEqual(downloads, match ? [{ url: repost, sessionId, cacheId }] : []);
    assert.deepEqual(audits, !match && premium ? [song] : []);
}

test('Postiché passe sur SoundCloud après les refus Premium', t =>
    checkFallback(t, { match: true, premium: true }));
test('Postiché conserve le refus Premium si SoundCloud ne trouve rien', t =>
    checkFallback(t, { match: false, premium: true }));
test('Une panne réseau ne déclenche pas l’audit Premium', t =>
    checkFallback(t, { match: false, premium: false }));
