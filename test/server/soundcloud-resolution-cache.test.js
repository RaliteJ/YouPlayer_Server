import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSoundCloudResolutionCache, soundCloudResolutionCachePath } from '../../src/server/soundcloud-resolution-cache.js';

const SPOTIFY_ID = '5Ihque7DDcLN8vm3tc3HtB';
const PERMALINK = 'https://soundcloud.com/artisteslug/titre-slug';

function tempCachePath() {
	return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'yp-sc-cache-')), 'soundcloud-resolution-cache.json');
}

test('the default cache file is a neighbor of YOUPLAYER_DATA_FILE, never store.json', () => {
	assert.equal(soundCloudResolutionCachePath({ YOUPLAYER_DATA_FILE: '/var/lib/youplayer/store.json' }),
		'/var/lib/youplayer/soundcloud-resolution-cache.json');
	assert.equal(soundCloudResolutionCachePath({}), '/var/lib/youplayer/soundcloud-resolution-cache.json');
});

test('record persists a canonical permalink that a fresh instance rereads', async () => {
	const filePath = tempCachePath();
	const cache = createSoundCloudResolutionCache({ filePath });
	assert.equal(cache.record(SPOTIFY_ID, `${PERMALINK}?utm=x`), true, 'query stripped, canonical kept');
	// La relecture repasse par la même validation stricte.
	assert.equal(cache.lookup(SPOTIFY_ID), PERMALINK);

	const reread = createSoundCloudResolutionCache({ filePath });
	assert.equal(reread.lookup(SPOTIFY_ID), PERMALINK);
	// JSON sur disque : identifiants publics seulement.
	const raw = fs.readFileSync(filePath, 'utf8');
	assert.match(raw, new RegExp(SPOTIFY_ID));
	assert.match(raw, /soundcloud\.com\/artisteslug\/titre-slug/);
});

test('lookup refuses strict-invalid Spotify ids and non-canonical links', () => {
	const cache = createSoundCloudResolutionCache({ filePath: tempCachePath() });
	assert.equal(cache.lookup('short-id'), null);
	assert.equal(cache.lookup(null), null);
	assert.equal(cache.record('bad-id', PERMALINK), false);
	assert.equal(cache.record(SPOTIFY_ID, 'https://evil.example/artist/track'), false);
	assert.equal(cache.lookup(SPOTIFY_ID), null);
});

test('a persisted entry that is no longer a valid permalink is forgotten on read', () => {
	const filePath = tempCachePath();
	fs.writeFileSync(filePath, JSON.stringify({
		version: 1,
		entries: [{ id: SPOTIFY_ID, url: 'https://soundcloud.com/only-one-segment', updatedAt: 1 }]
	}));
	const cache = createSoundCloudResolutionCache({ filePath });
	assert.equal(cache.lookup(SPOTIFY_ID), null, 'invalid entry dropped');
	// Et l'oubli est persisté (pas de résurrection au rechargement).
	const reread = createSoundCloudResolutionCache({ filePath });
	assert.equal(reread.lookup(SPOTIFY_ID), null);
});

test('invalidate only removes the exact remembered url', () => {
	const cache = createSoundCloudResolutionCache({ filePath: tempCachePath() });
	cache.record(SPOTIFY_ID, PERMALINK);
	assert.equal(cache.invalidate(SPOTIFY_ID, 'https://soundcloud.com/other/track'), false);
	assert.equal(cache.lookup(SPOTIFY_ID), PERMALINK);
	assert.equal(cache.invalidate(SPOTIFY_ID, PERMALINK), true);
	assert.equal(cache.lookup(SPOTIFY_ID), null);
});

test('the bounded cache evicts the oldest entry and never stores secrets or temp urls', () => {
	const filePath = tempCachePath();
	let clock = 1000;
	const cache = createSoundCloudResolutionCache({
		filePath, maxEntries: 2, now: () => { clock += 1; return clock; }
	});
	cache.record(SPOTIFY_ID, PERMALINK);
	cache.record('AAAAAAAAAAAAAAAAAAAAAA', 'https://soundcloud.com/a/b');
	cache.record('BBBBBBBBBBBBBBBBBBBBBB', 'https://soundcloud.com/c/d');
	assert.equal(cache.lookup(SPOTIFY_ID), null, 'oldest entry evicted');
	assert.equal(cache.lookup('AAAAAAAAAAAAAAAAAAAAAA'), 'https://soundcloud.com/a/b');
	assert.equal(cache.lookup('BBBBBBBBBBBBBBBBBBBBBB'), 'https://soundcloud.com/c/d');
	const raw = fs.readFileSync(filePath, 'utf8');
	assert.doesNotMatch(raw, /token|secret|Authorization/i, 'no secret ever persisted');
});
