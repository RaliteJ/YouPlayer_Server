import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { existsSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerSoundCloudRoutes, soundCloudTrackCover, resolveSoundCloudTrackForSpotify, resolveSoundCloudTracksForSpotify } from '../../src/server/soundcloud.js';
import { canonicalSoundCloudTrackUrl, downloadSoundCloudTrack } from '../../src/server/soundcloud-download.js';

function baseConfig(overrides = {}) {
	return {
		soundcloudEnabled: false,
		soundcloudClientId: 'synthetic-client-id',
		soundcloudClientSecret: 'synthetic-client-secret',
		...overrides
	};
}

function harness(configOverrides = {}, fetchImpl = () => { throw new Error('Unexpected network call'); }) {
	let statusHandler, searchHandler, artistHandler;
	const requireAuth = () => {};
	registerSoundCloudRoutes({
		get(path, ...handlers) {
			assert.equal(handlers[0], requireAuth, 'routes keep the listener guard');
			if (path === '/soundcloud/status') {
				assert.equal(handlers.length, 2, 'the status route carries no extra middleware');
				statusHandler = handlers[handlers.length - 1];
				return;
			}
			assert.equal(path, '/soundcloud/artist/:artistSlug');
			assert.equal(typeof handlers[1], 'function', 'the artist route carries its rate limiter');
			artistHandler = handlers[handlers.length - 1];
		},
		post(path, guard, middleware, handler) {
			assert.equal(path, '/soundcloud/search');
			assert.equal(guard, requireAuth, 'search route keeps the listener guard');
			assert.equal(typeof middleware, 'function', 'the search route carries its rate limiter');
			searchHandler = handler;
		}
	}, { config: baseConfig(configOverrides), requireAuth, fetchImpl });

	const respond = () => {
		const headers = new Map();
		return {
			statusCode: 200,
			body: undefined,
			set(name, value) { headers.set(name, value); return this; },
			status(code) { this.statusCode = code; return this; },
			json(payload) { this.body = payload; return this; },
			headers
		};
	};
	const callStatus = async () => {
		const res = respond();
		await statusHandler({}, res);
		return res;
	};
	const callSearch = async (body = {}) => {
		const res = respond();
		await searchHandler({ body }, res);
		return res;
	};
	const callArtist = async (artistSlug) => {
		const res = respond();
		await artistHandler({ params: { artistSlug } }, res);
		return res;
	};
	return { status: callStatus, search: callSearch, artist: callArtist };
}

function playableTrack(overrides = {}) {
	return {
		access: 'playable',
		sharing: 'public',
		streamable: true,
		urn: 'soundcloud:tracks:12345',
		title: 'La miss',
		user: { username: 'JuL' },
		permalink_url: 'https://soundcloud.com/jul/la-miss',
		...overrides
	};
}

test('soundcloud is opt-in: disabled by default even with credentials', async () => {
	let calls = 0;
	const h = harness({ soundcloudEnabled: false }, async () => { calls++; });
	const status = await h.status();
	assert.deepEqual(status.body, { enabled: false });
	assert.equal(status.headers.get('Cache-Control'), 'no-store');
	const search = await h.search({ query: 'Jul' });
	assert.equal(search.statusCode, 503);
	assert.deepEqual(search.body, { error: 'Intégration SoundCloud désactivée' });
	assert.equal(calls, 0, 'a disabled integration makes zero calls');
});

test('whitespace and absent queries are invalid without any call', async () => {
	let calls = 0;
	const h = harness({ soundcloudEnabled: true }, async () => { calls++; });
	for (const body of [{ query: '   ' }, {}]) {
		const res = await h.search(body);
		assert.equal(res.statusCode, 400);
		assert.deepEqual(res.body, { error: 'Recherche SoundCloud invalide' });
	}
	assert.equal(calls, 0, 'invalid queries never touch the network');
});

test('concurrent searches share one token request and use filtered official queries', async () => {
	let tokenPosts = 0;
	const apiRequests = [];
	const fetchImpl = async (url, options = {}) => {
		const target = new URL(url.href || String(url));
		if (target.href === 'https://secure.soundcloud.com/oauth/token') {
			tokenPosts++;
			return {
				ok: true,
				json: async () => ({ access_token: 'synthetic-token', expires_in: 3600 })
			};
		}
		apiRequests.push({ url: target, options });
		return {
			ok: true,
			json: async () => ({ collection: [playableTrack()] })
		};
	};
	const h = harness({ soundcloudEnabled: true }, fetchImpl);
	const [first, second] = await Promise.all([
		h.search({ query: 'Jul' }),
		h.search({ query: 'JuL' })
	]);
	assert.equal(tokenPosts, 1, 'concurrent searches share one token request');
	assert.equal(apiRequests.length, 2);
	assert.deepEqual(apiRequests.map(({ url }) => url.searchParams.get('q')).sort(), ['JuL', 'Jul']);
	for (const { url, options } of apiRequests) {
		assert.equal(url.origin + url.pathname, 'https://api.soundcloud.com/tracks');
		assert.equal(url.searchParams.get('access'), 'playable');
		assert.equal(url.searchParams.get('limit'), '20');
		assert.equal(options.headers.Authorization, 'OAuth synthetic-token');
		assert.equal(options.headers.Accept, 'application/json; charset=utf-8');
		assert.equal(options.redirect, 'error');
	}
	assert.equal(first.statusCode, 200);
	assert.equal(first.headers.get('Cache-Control'), 'no-store');
	assert.deepEqual(first.body.tracks, [{
		urn: 'soundcloud:tracks:12345',
		title: 'La miss',
		artist: 'JuL',
		url: 'https://soundcloud.com/jul/la-miss'
	}]);
	assert.deepEqual(second.body.tracks, first.body.tracks);
});

const oauthTokenResponse = { ok: true, json: async () => ({ access_token: 'synthetic-token', expires_in: 3600 }) };

test('only fully playable public tracks stay, with string urns and clean permalinks', async () => {
	const withCollections = harness({ soundcloudEnabled: true }, async url => {
		if (new URL(url.href || String(url)).href === 'https://secure.soundcloud.com/oauth/token') return oauthTokenResponse;
		return {
			ok: true,
			json: async () => ({
				collection: [
					playableTrack(),
					playableTrack({ access: 'blocked' }),
					playableTrack({ sharing: 'private' }),
					playableTrack({ streamable: false }),
					playableTrack({ urn: 'soundcloud:tracks:abc' }),
					playableTrack({ urn: 12345 }),
					playableTrack({ title: '   ' }),
					playableTrack({ user: { username: '' } }),
					playableTrack({ permalink_url: 'http://soundcloud.com/jul/la-miss' }),
					playableTrack({ permalink_url: 'https://evil.example/jul/la-miss' }),
					playableTrack({ permalink_url: 'https://soundcloud.com:8443/jul/la-miss' }),
					playableTrack({ permalink_url: 'https://soundcloud.com/jul/la-miss?utm=x' }),
					playableTrack({ permalink_url: 'https://soundcloud.com/jul' }),
					{ nope: true }
				]
			})
		};
	});
	const res = await withCollections.search({ query: 'Jul' });
	assert.equal(res.statusCode, 200);
	assert.deepEqual(res.body.tracks, [{
		urn: 'soundcloud:tracks:12345',
		title: 'La miss',
		artist: 'JuL',
		url: 'https://soundcloud.com/jul/la-miss'
	}]);
});

test('a bare eligible array is accepted like a collection', async () => {
	const withArray = harness({ soundcloudEnabled: true }, async url => {
		if (new URL(url.href || String(url)).href === 'https://secure.soundcloud.com/oauth/token') return oauthTokenResponse;
		return { ok: true, json: async () => [playableTrack()] };
	});
	const res = await withArray.search({ query: 'Jul' });
	assert.equal(res.statusCode, 200);
	assert.deepEqual(res.body.tracks, [{
		urn: 'soundcloud:tracks:12345',
		title: 'La miss',
		artist: 'JuL',
		url: 'https://soundcloud.com/jul/la-miss'
	}]);
});

test('an API 401 renews the application token once and the next search reuses it', async () => {
	let posts = 0;
	const headers = [];
	const h = harness({ soundcloudEnabled: true }, async (url, options) => {
		if (String(url) === 'https://secure.soundcloud.com/oauth/token') {
			return Response.json({ access_token: `token-${++posts}`, expires_in: 3600 });
		}
		headers.push(options.headers.Authorization);
		return options.headers.Authorization === 'OAuth token-1'
			? new Response('synthetic rejected token', { status: 401 })
			: Response.json([playableTrack()]);
	});
	assert.equal((await h.search({ query: 'essai' })).statusCode, 200);
	assert.equal((await h.search({ query: 'suivant' })).statusCode, 200);
	assert.equal(posts, 2);
	assert.deepEqual(headers, ['OAuth token-1', 'OAuth token-2', 'OAuth token-2']);
});

test('a second API 401 stops retrying and errors other than 401 do not renew the token', async () => {
	for (const status of [401, 403, 429, 500]) {
		let posts = 0;
		let searches = 0;
		const h = harness({ soundcloudEnabled: true }, async url => {
			if (String(url) === 'https://secure.soundcloud.com/oauth/token') {
				return Response.json({ access_token: `token-${++posts}`, expires_in: 3600 });
			}
			searches++;
			return new Response('synthetic upstream detail', { status });
		});
		const res = await h.search({ query: 'essai' });
		assert.equal(res.statusCode, 502);
		assert.deepEqual(res.body, { error: 'Recherche SoundCloud indisponible' });
		assert.equal(res.headers.get('Cache-Control'), 'no-store');
		const expected = status === 401 ? 2 : 1;
		assert.equal(posts, expected);
		assert.equal(searches, expected);
	}
});

test('a late 401 for the old token does not invalidate a concurrent replacement', async () => {
	let posts = 0;
	const started = Promise.withResolvers();
	const release = Promise.withResolvers();
	const h = harness({ soundcloudEnabled: true }, async (url, options) => {
		if (String(url) === 'https://secure.soundcloud.com/oauth/token') {
			return Response.json({ access_token: `token-${++posts}`, expires_in: 3600 });
		}
		if (options.headers.Authorization === 'OAuth token-1') {
			if (url.searchParams.get('q') === 'lente') {
				started.resolve();
				await release.promise;
			}
			return new Response(null, { status: 401 });
		}
		return Response.json([playableTrack()]);
	});
	const slow = h.search({ query: 'lente' });
	await started.promise;
	const fast = await h.search({ query: 'rapide' });
	release.resolve();
	assert.equal(fast.statusCode, 200);
	assert.equal((await slow).statusCode, 200);
	assert.equal(posts, 2);
});

// --- Official playback resolver: private in-memory dependency, no HTTP route ---

const RESOLVER_URN = 'soundcloud:tracks:104261';

function resolverHarness(configOverrides = {}, fetchImpl = () => { throw new Error('Unexpected network call'); }) {
	return registerSoundCloudRoutes(
		{ get() {}, post() {} },
		{ config: baseConfig(configOverrides), requireAuth: () => {}, fetchImpl }
	);
}

function resolverFetch({ metadata, streams, metadataStatus, streamsStatus } = {}) {
	const calls = [];
	const healthyMetadata = { urn: RESOLVER_URN, access: 'playable', sharing: 'public', streamable: true };
	const metadataPath = `/tracks/${encodeURIComponent(RESOLVER_URN)}`;
	const streamsPath = `${metadataPath}/streams`;
	const fetchImpl = async (url, options = {}) => {
		const target = new URL(url.href || String(url));
		if (target.href === 'https://secure.soundcloud.com/oauth/token') {
			return { ok: true, json: async () => ({ access_token: 'synthetic-token', expires_in: 3600 }) };
		}
		const call = { url: target, options };
		calls.push(call);
		if (target.pathname === metadataPath) {
			if (metadataStatus) return new Response('synthetic upstream detail', { status: metadataStatus });
			return { ok: true, json: async () => (metadata ?? healthyMetadata) };
		}
		if (target.pathname === streamsPath) {
			if (streamsStatus) return new Response('synthetic upstream detail', { status: streamsStatus });
			return { ok: true, json: async () => (streams ?? { hls_aac_160_url: 'https://api.soundcloud.com/tracks/104261/streams/hls?sig=ok' }) };
		}
		call.offTarget = true;
		return new Response('synthetic upstream detail', { status: 500 });
	};
	fetchImpl.calls = calls;
	return fetchImpl;
}

test('resolver hands back only the validated official HLS URL, aac 160 first', async () => {
	const HLS_160 = 'https://api.soundcloud.com/tracks/104261/streams/hls?sig=kept';
	const fetchImpl = resolverFetch({
		streams: {
			hls_aac_160_url: HLS_160,
			hls_aac_96_url: 'https://playback.media-streaming.soundcloud.cloud/hls/104261/96.m3u8?sig=other'
		}
	});
	const { resolveSoundCloudPlayback } = resolverHarness({ soundcloudEnabled: true }, fetchImpl);
	assert.equal(await resolveSoundCloudPlayback(RESOLVER_URN), HLS_160);
	assert.deepEqual(fetchImpl.calls.map(({ url }) => url.pathname), [
		'/tracks/soundcloud%3Atracks%3A104261',
		'/tracks/soundcloud%3Atracks%3A104261/streams'
	]);
	for (const { url, options } of fetchImpl.calls) {
		assert.equal(url.origin, 'https://api.soundcloud.com', 'official host only');
		assert.equal(options.headers.Authorization, 'OAuth synthetic-token');
		assert.equal(options.headers.Accept, 'application/json; charset=utf-8');
		assert.equal(options.redirect, 'error');
	}
});

test('resolver rejects preview and third-party streams and falls back to the aac 96 CDN', async () => {
	const HLS_96 = 'https://playback.media-streaming.soundcloud.cloud/hls/track_104261/96.m3u8?sig=kept';
	const fetchImpl = resolverFetch({
		streams: {
			preview_mp3: 'https://api-pa.soundcloud.com/preview.mp3',
			hls_aac_160_url: 'https://cdn.evil.example/tracks/104261/streams/hls',
			hls_aac_96_url: HLS_96
		}
	});
	const { resolveSoundCloudPlayback } = resolverHarness({ soundcloudEnabled: true }, fetchImpl);
	const url = await resolveSoundCloudPlayback(RESOLVER_URN);
	assert.equal(url, HLS_96);
	assert.equal(new URL(url).searchParams.get('sig'), 'kept', 'the signed query survives');
	assert.ok(fetchImpl.calls.every(({ url }) => url.origin === 'https://api.soundcloud.com'), 'nothing is requested outside the official host');
});

test('resolver turns identity failures into a generic 404 without any stream call', async () => {
	for (const metadata of [
		{ urn: RESOLVER_URN, access: 'blocked', sharing: 'public', streamable: true },
		{ urn: RESOLVER_URN, access: 'playable', sharing: 'private', streamable: true },
		{ urn: RESOLVER_URN, access: 'playable', sharing: 'public', streamable: false },
		{ urn: 'soundcloud:tracks:999', access: 'playable', sharing: 'public', streamable: true },
		'not-a-track'
	]) {
		const fetchImpl = resolverFetch({ metadata });
		const { resolveSoundCloudPlayback } = resolverHarness({ soundcloudEnabled: true }, fetchImpl);
		await assert.rejects(resolveSoundCloudPlayback(RESOLVER_URN), error => error.status === 404);
		assert.ok(fetchImpl.calls.every(({ url }) => url.origin === 'https://api.soundcloud.com'));
		assert.equal(fetchImpl.calls.length, 1, 'only the metadata request happens');
	}
});

test('resolver keeps 503/400/404/502 statuses and never leaks upstream detail', async () => {
	const withDisabled = resolverHarness({ soundcloudEnabled: false }, resolverFetch());
	await assert.rejects(withDisabled.resolveSoundCloudPlayback(RESOLVER_URN), error => error.status === 503);

	const withEnabled = resolverHarness({ soundcloudEnabled: true }, resolverFetch());
	for (const badUrn of [42, null, '', 'soundcloud:tracks:abc', 'soundcloud:playlists:104261']) {
		await assert.rejects(withEnabled.resolveSoundCloudPlayback(badUrn), error => error.status === 400);
	}

	for (const [fetchOverrides, expectedStatus] of [
		[{ metadataStatus: 404 }, 404],
		[{ metadataStatus: 401 }, 502],
		[{ streamsStatus: 401 }, 502],
		[{ streams: { preview_mp3: 'https://api-pa.soundcloud.com/preview.mp3' } }, 502]
	]) {
		const fetchImpl = resolverFetch(fetchOverrides);
		const { resolveSoundCloudPlayback } = resolverHarness({ soundcloudEnabled: true }, fetchImpl);
		await assert.rejects(resolveSoundCloudPlayback(RESOLVER_URN), error => error.status === expectedStatus);
		assert.ok(fetchImpl.calls.every(({ url }) => url.origin === 'https://api.soundcloud.com'));
	}
});

test('official searches pass only validated track artworks along', async () => {
	const withArtworks = harness({ soundcloudEnabled: true }, async (url) => {
		if (String(url) === 'https://secure.soundcloud.com/oauth/token') return oauthTokenResponse;
		return { ok: true, json: async () => ({
			collection: [
				playableTrack({ artwork_url: 'https://i1.sndcdn.com/artworks-000123456789-t500x500.jpg' }),
				playableTrack({}),
				playableTrack({ artwork_url: 'http://i1.sndcdn.com/artworks-evil.jpg' }),
				playableTrack({ artwork_url: 'https://cdn.evil.example/artwork.jpg' }),
				playableTrack({ artwork_url: 'https://i1.sndcdn.com:8443/artwork.jpg' }),
				playableTrack({ artwork_url: 'https://i1.sndcdn.com/artwork.jpg?policy=x' }),
				playableTrack({ artwork_url: 'https://i1.sndcdn.com/artwork.jpg#frag' }),
				playableTrack({ artwork_url: 'https://user:pass@i1.sndcdn.com/artwork.jpg' }),
				playableTrack({ artwork_url: `https://i1.sndcdn.com/${'a'.repeat(2100)}.jpg` })
			]
		}) };
	});
	const res = await withArtworks.search({ query: 'Jul' });
	assert.equal(res.statusCode, 200);
	assert.deepEqual(res.body.tracks.map(({ artwork }) => artwork ?? null), [
		'https://i1.sndcdn.com/artworks-000123456789-t500x500.jpg',
		null, null, null, null, null, null, null, null
	], 'only official CDN artworks survive, tracks never disappear for a missing one');
	assert.ok(res.body.tracks.every(track => track.avatar === undefined),
		'the search response no longer carries artist avatars: the profile header owns them');
});

test('web searches enrich their results with strictly validated oEmbed covers', async () => {
	const calls = [];
	const listing = `<html><body><noscript><a href="/search/sounds">Tous</a>`
		+ `<li><h2><a href="/cover-oembed-un/premier">Premier</a></h2></li>`
		+ `<li><h2><a href="/cover-oembed-deux/deuxieme">Deuxième</a></h2></li>`
		+ `<li><h2><a href="/cover-oembed-trois/troisieme">Troisième</a></h2></li>`
		+ `</noscript></body></html>`;
	const h = harness({ soundcloudWebSearchEnabled: true }, async (url, options = {}) => {
		const target = new URL(url.href || String(url));
		calls.push({ target, options });
		if (target.pathname === '/search/sounds') {
			return new Response(listing, { headers: { 'content-type': 'text/html; charset=utf-8' } });
		}
		assert.equal(target.origin + target.pathname, 'https://soundcloud.com/oembed', 'a fixed oEmbed endpoint');
		assert.equal(target.searchParams.get('format'), 'json');
		const requested = target.searchParams.get('url');
		assert.ok(/^https:\/\/soundcloud\.com\/cover-oembed-[a-z]+\/[a-z]+$/.test(requested),
			`a canonical permalink only: ${requested}`);
		assert.equal(options.credentials, 'omit', 'no cookies ever leave');
		assert.equal(options.redirect, 'error');
		assert.equal(options.headers.Accept, 'application/json');
		assert.ok(options.signal, 'the oEmbed call stays bounded in time');
		if (requested === 'https://soundcloud.com/cover-oembed-un/premier') {
			return new Response(JSON.stringify({
				title: 'Never trusted',
				author_name: '<script>ignored</script>',
				html: '<iframe id="evil"></iframe>',
				thumbnail_url: 'https://i1-cf.sndcdn.com/artworks-cover-oembed-un.jpg'
			}), { headers: { 'content-type': 'application/json; charset=utf-8' } });
		}
		if (requested === 'https://soundcloud.com/cover-oembed-deux/deuxieme') {
			return new Response(JSON.stringify({
				title: 'Never trusted',
				html: '<iframe id="evil"></iframe>',
				thumbnail_url: 'http://cdn.evil.example/cover.jpg'
			}), { headers: { 'content-type': 'application/json' } });
		}
		return new Response('synthetic upstream detail', { status: 404 });
	});
	const res = await h.search({ query: 'covers' });
	assert.equal(res.statusCode, 200);
	assert.equal(res.body.source, 'web');
	assert.deepEqual(res.body.tracks, [
		{ title: 'Premier', artist: 'cover-oembed-un', url: 'https://soundcloud.com/cover-oembed-un/premier',
			artwork: 'https://i1-cf.sndcdn.com/artworks-cover-oembed-un.jpg' },
		{ title: 'Deuxième', artist: 'cover-oembed-deux', url: 'https://soundcloud.com/cover-oembed-deux/deuxieme' },
		{ title: 'Troisième', artist: 'cover-oembed-trois', url: 'https://soundcloud.com/cover-oembed-trois/troisieme' }
	], 'a valid cover rides along unknowing upstream junk; hostile or missing covers keep the track without artwork');

	// The cache remembers only the successful cover: the next identical search
	// serves it without a second oEmbed call, failed tracks retry.
	calls.length = 0;
	const cachedRes = await h.search({ query: 'covers' });
	assert.equal(cachedRes.statusCode, 200);
	assert.deepEqual(cachedRes.body.tracks, res.body.tracks);
	assert.deepEqual(calls.map(({ target }) => target.pathname), ['/search/sounds', '/oembed', '/oembed'],
		'only the failed covers are asked again');
});

test('oEmbed covers keep their size and content-type bounds inside the failure', async () => {
	const listing = `<html><body><noscript><a href="/search/sounds">Tous</a>`
		+ `<li><h2><a href="/cover-oembed-bornes/unique">Unique</a></h2></li>`
		+ `</noscript></body></html>`;
	for (const respond of [
		() => new Response('x'.repeat(65 * 1024), { headers: { 'content-type': 'application/json' } }),
		() => new Response('not json at all', { headers: { 'content-type': 'text/html' } })
	]) {
		const h = harness({ soundcloudWebSearchEnabled: true }, async (url) => {
			const target = new URL(url.href || String(url));
			if (target.pathname === '/search/sounds') {
				return new Response(listing, { headers: { 'content-type': 'text/html; charset=utf-8' } });
			}
			return respond();
		});
		const res = await h.search({ query: 'bornes' });
		assert.equal(res.statusCode, 200, 'a bound breach never fails the search');
		assert.deepEqual(res.body.tracks, [
			{ title: 'Unique', artist: 'cover-oembed-bornes', url: 'https://soundcloud.com/cover-oembed-bornes/unique' }
		], 'the track survives without its cover');
	}
});

test('oEmbed enrichment saturates at its global concurrency cap', async () => {
	const listing = `<html><body><noscript><a href="/search/sounds">Tous</a>`
		+ Array.from({ length: 9 }, (_, index) =>
			`<li><h2><a href="/cover-oembed-pool/piste-${index}">Piste ${index}</a></h2></li>`).join('')
		+ `</noscript></body></html>`;
	let inFlight = 0;
	let maxInFlight = 0;
	const h = harness({ soundcloudWebSearchEnabled: true }, async (url) => {
		const target = new URL(url.href || String(url));
		inFlight += 1;
		maxInFlight = Math.max(maxInFlight, inFlight);
		await new Promise(resolve => setTimeout(resolve, 20));
		inFlight -= 1;
		if (target.pathname === '/search/sounds') {
			return new Response(listing, { headers: { 'content-type': 'text/html; charset=utf-8' } });
		}
		return new Response(JSON.stringify({ thumbnail_url: 'https://i1.sndcdn.com/artworks-cover-oembed-pool.jpg' }),
			{ headers: { 'content-type': 'application/json' } });
	});
	const res = await h.search({ query: 'pool' });
	assert.equal(res.statusCode, 200);
	assert.equal(res.body.tracks.length, 9);
	assert.equal(res.body.tracks.every(({ artwork }) => !!artwork), true, 'every track keeps its cover');
	assert.ok(maxInFlight <= 6, `the oEmbed pool caps the whole module: saw ${maxInFlight} simultaneous calls`);
});

// --- Internal artist profile (GET /soundcloud/artist/:artistSlug) ---

// Realistic upstream shape: the profile noscript carries an MusicGroup header
// with the artist name nested in the h1 link, then MusicRecording items.
function profileHtml({ name = 'Jul', recordings = [] } = {}) {
	const heading = name === null
		? ''
		: `<h1 itemprop="name"><a itemprop="url" href="/jul-sc">${name}</a></h1>`;
	const items = recordings.map(({ slug, label, owner = 'jul-sc' }) =>
		`<li itemscope itemtype="http://schema.org/MusicRecording"><h2 itemprop="name"><a itemprop="url" href="/${owner}/${slug}">${label}</a></h2></li>`).join('');
	return `<html><body><noscript><article itemscope itemtype="http://schema.org/MusicGroup">${heading}</article><ol>${items}</ol></noscript></body></html>`;
}

const profileResponse = (html) => Promise.resolve(new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } }));

test('the artist profile keeps only the exact owner from the public page', async () => {
	let calls = 0;
	const h = harness({ soundcloudWebSearchEnabled: true }, async (url, options) => {
		const target = new URL(url.href || String(url));
		if (target.pathname === '/oembed') {
			return new Response('synthetic upstream detail', { status: 404 });
		}
		calls++;
		assert.equal(target.href, 'https://soundcloud.com/jul-sc/tracks', 'the fixed public profile page, no query');
		assert.equal(options.credentials, 'omit', 'no cookies ever leave');
		assert.equal(options.redirect, 'error');
		assert.equal(options.headers.Accept, 'text/html');
		assert.ok(options.signal, 'the upstream call stays bounded in time');
		return profileResponse(profileHtml({
			recordings: [
				{ slug: 'la-miss', label: 'La miss' },
				{ slug: 'la-miss', label: 'La miss' },
				{ slug: 'jsqelqw', label: 'J.S.Q.E.L.Q.W&#39; &amp;&amp;' },
				{ slug: 'parti-ailleurs', label: 'Autre chose', owner: 'quelquun-autre' },
				{ slug: 'vide', label: '   ' }
			]
		}));
	});
	const res = await h.artist('jul-sc');
	assert.equal(calls, 1, 'exactly one profile page call');
	assert.equal(res.statusCode, 200);
	assert.equal(res.headers.get('Cache-Control'), 'no-store');
	assert.deepEqual(res.body, {
		name: 'Jul',
		tracks: [
			{ title: 'La miss', artist: 'Jul', url: 'https://soundcloud.com/jul-sc/la-miss' },
			{ title: "J.S.Q.E.L.Q.W' &&", artist: 'Jul', url: 'https://soundcloud.com/jul-sc/jsqelqw' }
		]
	});
});

test('API-configured servers use the same fixed public page for profiles', async () => {
	let profileCalls = 0;
	const fetchImpl = async (url) => {
		const target = new URL(url.href || String(url));
		if (target.pathname === '/oembed') {
			return new Response('synthetic upstream detail', { status: 404 });
		}
		profileCalls++;
		return profileResponse(profileHtml({ recordings: [{ slug: 'la-miss', label: 'La miss' }] }));
	};
	const h = harness({ soundcloudEnabled: true }, fetchImpl);
	const res = await h.artist('jul-sc');
	assert.equal(res.statusCode, 200);
	assert.equal(profileCalls, 1, 'no OAuth token, no API host: one public profile page');
	assert.deepEqual(res.body, { name: 'Jul', tracks: [{ title: 'La miss', artist: 'Jul', url: 'https://soundcloud.com/jul-sc/la-miss' }] });
});

test('the artist profile falls back to the slug when no header name is readable', async () => {
	const h = harness({ soundcloudWebSearchEnabled: true },
		async () => profileResponse(profileHtml({ name: null, recordings: [{ slug: 'la-miss', label: 'La miss' }] })));
	const res = await h.artist('jul-sc');
	assert.equal(res.statusCode, 200);
	assert.equal(res.body.name, 'jul-sc');
	assert.equal(res.body.tracks[0].artist, 'jul-sc');
});

test('the profile name comes from the selected noscript, never an outside h1', async () => {
	// Realistic shape: the nested h1 link carries the artist name inside the
	// profile noscript; any h1 elsewhere must stay invisible to the parser.
	const html = '<html><body><main><h1>En-tête global à ignorer</h1></main>'
		+ '<noscript><article itemscope itemtype="http://schema.org/MusicGroup">'
		+ '<h1 itemprop="name"><a itemprop="url" href="/jul-sc">Jul</a></h1>'
		+ '<h2 itemscope itemtype="http://schema.org/MusicRecording"><a itemprop="url" href="/jul-sc/la-miss">La miss</a></h2>'
		+ '</article></noscript></body></html>';
	const h = harness({ soundcloudWebSearchEnabled: true }, async () => profileResponse(html));
	const res = await h.artist('jul-sc');
	assert.equal(res.statusCode, 200);
	assert.equal(res.body.name, 'Jul');
});

test('a valid empty profile returns its name without any track and without failing', async () => {
	// A MusicGroup header without any MusicRecording is still a valid profile.
	const h = harness({ soundcloudWebSearchEnabled: true },
		async () => profileResponse(profileHtml({ name: 'Jul', recordings: [] })));
	const res = await h.artist('jul-sc');
	assert.equal(res.statusCode, 200);
	assert.equal(res.headers.get('Cache-Control'), 'no-store');
	assert.deepEqual(res.body, { name: 'Jul', tracks: [] });
});

test('the internal profile enriches its tracks with the same oEmbed covers', async () => {
	let oembedCalls = 0;
	const h = harness({ soundcloudWebSearchEnabled: true }, async (url) => {
		const target = new URL(url.href || String(url));
		if (target.pathname === '/jul-sc/tracks') {
			return profileResponse(profileHtml({ name: 'Jul', recordings: [
				{ slug: 'profile-oembed-un', label: 'La miss' },
				{ slug: 'profile-oembed-deux', label: 'Autre' }
			] }));
		}
		assert.equal(target.origin + target.pathname, 'https://soundcloud.com/oembed');
		oembedCalls += 1;
		if (target.searchParams.get('url') === 'https://soundcloud.com/jul-sc/profile-oembed-deux') {
			return new Response('synthetic upstream detail', { status: 500 });
		}
		return new Response(JSON.stringify({ thumbnail_url: 'https://i1-cf.sndcdn.com/artworks-profile-oembed-un.jpg' }),
			{ headers: { 'content-type': 'application/json' } });
	});
	const res = await h.artist('jul-sc');
	assert.equal(res.statusCode, 200);
	assert.equal(oembedCalls, 2, 'one oEmbed attempt per profile track');
	assert.deepEqual(res.body.tracks, [
		{ title: 'La miss', artist: 'Jul', url: 'https://soundcloud.com/jul-sc/profile-oembed-un',
			artwork: 'https://i1-cf.sndcdn.com/artworks-profile-oembed-un.jpg' },
		{ title: 'Autre', artist: 'Jul', url: 'https://soundcloud.com/jul-sc/profile-oembed-deux' }
	], 'a failed cover keeps its track, the profile answer stays intact');
});

test('the artist profile stays unavailable while the whole integration is off', async () => {
	let calls = 0;
	const h = harness({ soundcloudEnabled: false }, async () => { calls++; });
	const res = await h.artist('jul-sc');
	assert.equal(res.statusCode, 503);
	assert.deepEqual(res.body, { error: 'Intégration SoundCloud désactivée' });
	assert.equal(res.headers.get('Cache-Control'), 'no-store');
	assert.equal(calls, 0, 'a disabled integration makes zero calls');
});

test('the artist profile rejects unsafe and reserved slugs without any upstream call', async () => {
	const h = harness({ soundcloudWebSearchEnabled: true }, async () => { throw new Error('Unexpected network call'); });
	for (const slug of ['search', 'discover', 'pages', 'tracks', 'sets', 'SETS', 'a b', '../jul', 'jul/sc',
		'jul%20sc', 'a'.repeat(101), '', undefined, null]) {
		const res = await h.artist(slug);
		assert.equal(res.statusCode, 400, `must refuse: ${slug}`);
		assert.deepEqual(res.body, { error: 'Artiste SoundCloud invalide' });
	}
});

test('the artist profile caps the listing at twenty distinct recordings', async () => {
	const recordings = Array.from({ length: 26 }, (_, index) => ({
		slug: `track-${String(index).padStart(2, '0')}`,
		label: `Titre ${index}`
	}));
	recordings.push({ slug: 'track-00', label: 'Doublon' }, { slug: 'exterieur', label: 'Extérieur', owner: 'quelquun-autre' });
	const h = harness({ soundcloudWebSearchEnabled: true }, async () => profileResponse(profileHtml({ recordings })));
	const res = await h.artist('jul-sc');
	assert.equal(res.statusCode, 200);
	assert.equal(res.body.tracks.length, 20);
	assert.deepEqual(res.body.tracks[0], { title: 'Titre 0', artist: 'Jul', url: 'https://soundcloud.com/jul-sc/track-00' });
	assert.equal(new Set(res.body.tracks.map(track => track.url)).size, 20, 'duplicates never count');
	assert.ok(res.body.tracks.every(track => track.url.startsWith('https://soundcloud.com/jul-sc/')), 'exact owner only');
});

test('upstream failures and missing listings collapse into one generic profile error', async () => {
	for (const respond of [
		() => new Response('synthetic upstream detail', { status: 500 }),
		() => new Response('synthetic gone', { status: 404 }),
		() => new Response('redirected', { status: 302 }),
		() => new Response('{"json":true}', { headers: { 'content-type': 'application/json' } }),
		() => new Response('<html><body><noscript>Aucun profil ici</noscript></body></html>', { headers: { 'content-type': 'text/html' } }),
		() => new Response('no html at all', { headers: { 'content-type': 'text/html' } })
	]) {
		const h = harness({ soundcloudWebSearchEnabled: true }, async () => respond());
		const res = await h.artist('jul-sc');
		assert.equal(res.statusCode, 502, `must fail generically: ${res.statusCode}`);
		assert.deepEqual(res.body, { error: 'Profil SoundCloud indisponible' }, 'no upstream detail in the response');
	}
});

test('the artist profile refuses public pages above the size cap', async () => {
	const h = harness({ soundcloudWebSearchEnabled: true },
		async () => profileResponse(`<html><body>${'x'.repeat(600 * 1024)}</body></html>`));
	const res = await h.artist('jul-sc');
	assert.equal(res.statusCode, 502);
	assert.deepEqual(res.body, { error: 'Profil SoundCloud indisponible' });
});

test('the artist profile recovers its public avatar from the page it already fetched', async () => {
	let profileCalls = 0;
	const profileWithAvatar = `<html><body><noscript><article itemscope itemtype="http://schema.org/MusicGroup">`
		+ `<h1 itemprop="name"><a itemprop="url" href="/jul-sc">Jul</a></h1>`
		+ `<img itemprop="image" src="//i1-cf.sndcdn.com/avatars-9876543210-t500x500.jpg" alt="">`
		+ `<h2 itemscope itemtype="http://schema.org/MusicRecording"><a itemprop="url" href="/jul-sc/la-miss">La miss</a></h2>`
		+ `</article></noscript></body></html>`;
	const h = harness({ soundcloudWebSearchEnabled: true }, async (url) => {
		const target = new URL(url.href || String(url));
		if (target.pathname === '/oembed') {
			return new Response('synthetic upstream detail', { status: 404 });
		}
		profileCalls++;
		return profileResponse(profileWithAvatar);
	});
	const res = await h.artist('jul-sc');
	assert.equal(res.statusCode, 200);
	assert.equal(profileCalls, 1, 'the avatar rides along: no extra upstream request for it');
	assert.equal(res.body.avatar, 'https://i1-cf.sndcdn.com/avatars-9876543210-t500x500.jpg',
		'protocol-relative sources become https');
	assert.equal(res.body.name, 'Jul');

	// Unofficial avatars, whatever their shape, never reach the client.
	for (const avatarSrc of ['https://cdn.evil.example/avatar.jpg',
		'http://i1.sndcdn.com/avatar.jpg',
		'//i1.sndcdn.com/avatar.jpg?policy=x',
		'data:image/svg+xml;base64,PHN2Zz4=']) {
		const hostile = harness({ soundcloudWebSearchEnabled: true }, async () => profileResponse(
			`<html><body><noscript><article itemscope itemtype="http://schema.org/MusicGroup">`
			+ `<h1 itemprop="name"><a itemprop="url" href="/jul-sc">Jul</a></h1>`
			+ `<img itemprop="image" src="${avatarSrc}" alt="">`
			+ `</article></noscript></body></html>`
		));
		const hostileRes = await hostile.artist('jul-sc');
		assert.equal(hostileRes.statusCode, 200);
		assert.equal(hostileRes.body.avatar, undefined, `must refuse avatar: ${avatarSrc}`);
	}
});

test('soundCloudTrackCover only fetches canonical permalinks and collapses failures to null', async () => {
	let calls = 0;
	const fetchImpl = async (url) => {
		calls++;
		const target = new URL(url.href || String(url));
		assert.equal(target.origin + target.pathname, 'https://soundcloud.com/oembed', 'a fixed endpoint only');
		assert.equal(target.searchParams.get('format'), 'json');
		assert.equal(target.searchParams.get('url'), 'https://soundcloud.com/backfill-helper/legacy',
			'the canonical form only, never arbitrary URLs');
		return Response.json({ thumbnail_url: 'https://i1.sndcdn.com/artworks-backfill-helper.jpg' });
	};
	assert.equal(await soundCloudTrackCover('https://soundcloud.com/backfill-helper/legacy?utm_source=x', fetchImpl),
		'https://i1.sndcdn.com/artworks-backfill-helper.jpg');
	assert.equal(await soundCloudTrackCover('https://soundcloud.com/backfill-helper/legacy', async () => {
		calls++;
		throw new Error('must not be reached: the cache serves the first answer');
	}), 'https://i1.sndcdn.com/artworks-backfill-helper.jpg', 'the shared cache keeps the second lookup free');
	assert.equal(await soundCloudTrackCover('https://evil.example/backfill-helper/legacy', fetchImpl), null,
		'another host is never fetched');
	assert.equal(await soundCloudTrackCover('https://soundcloud.com/search/legacy', fetchImpl), null,
		'a reserved artist slug is never fetched');
	assert.equal(await soundCloudTrackCover('https://soundcloud.com/backfill-helper/second', async () => {
		calls++;
		throw new Error('network down');
	}), null, 'an upstream failure collapses to null, never throws');
	assert.equal(calls, 2, 'only the two valid cold permalinks reached the upstream');
});

// --- Spotify premium fallback: identity matching (standalone resolver) ---

test('resolveSoundCloudTrackForSpotify matches only reliable identities, both modes', async () => {
	// A perfect official-API candidate: title, artist, duration all match.
	const officialMatch = await resolveSoundCloudTrackForSpotify(
		{ type: 'spotify', title: 'La miss', artist: 'JuL', duration_ms: 180000 },
		{
			soundcloudEnabled: true,
			soundcloudClientId: 'synthetic-id',
			soundcloudClientSecret: 'synthetic-secret',
			fetchImpl: async (url) => {
				const target = new URL(url.href || String(url));
				if (target.href === 'https://secure.soundcloud.com/oauth/token') {
					return Response.json({ access_token: 'fallback-token', expires_in: 3600 });
				}
				if (target.origin + target.pathname === 'https://api.soundcloud.com/tracks') {
					return Response.json({ collection: [
						{
							access: 'playable', sharing: 'public', streamable: true,
							urn: 'soundcloud:tracks:42', title: 'La miss',
							user: { username: 'JuL' },
							permalink_url: 'https://soundcloud.com/jul/la-miss',
							duration: 178000
						}
					] });
				}
				return Response.json({}, { status: 500 });
			}
		}
	);
	assert.equal(officialMatch, 'https://soundcloud.com/jul/la-miss',
		'the official mode returns the canonical permalink of the identity-matched track');

	// Web mode: a wrong artist is rejected, a good one passes without duration.
	const webMatch = await resolveSoundCloudTrackForSpotify(
		{ type: 'spotify', title: 'La miss', artist: 'JuL', duration_ms: 180000 },
		{
			soundcloudWebSearchEnabled: true,
			fetchImpl: async () => new Response(
				`<html><body><noscript><a href="/search/sounds">Tous</a>`
				+ `<li><h2><a href="/jul/la-miss">La miss</a></h2></li>`
				+ `<li><h2><a href="/wrong/la-miss">La miss</a></h2></li>`
				+ `</noscript></body></html>`,
				{ headers: { 'content-type': 'text/html; charset=utf-8' } }
			)
		}
	);
	assert.equal(webMatch, 'https://soundcloud.com/jul/la-miss',
		'the web mode only keeps the artist-matched candidate');

	// Bad match: variant mismatch (remix vs original).
	const variantRefusal = await resolveSoundCloudTrackForSpotify(
		{ type: 'spotify', title: 'La miss', artist: 'JuL', duration_ms: 180000 },
		{
			soundcloudWebSearchEnabled: true,
			fetchImpl: async () => new Response(
				`<html><body><noscript><a href="/search/sounds">Tous</a>`
				+ `<li><h2><a href="/jul/la-miss-remix">La miss (remix)</a></h2></li>`
				+ `</noscript></body></html>`,
				{ headers: { 'content-type': 'text/html; charset=utf-8' } }
			)
		}
	);
	assert.equal(variantRefusal, null, 'a variant mismatch fails closed');

	// Duration mismatch in official mode: rejected even if title/artist pass.
	const durationRefusal = await resolveSoundCloudTrackForSpotify(
		{ type: 'spotify', title: 'La miss', artist: 'JuL', duration_ms: 180000 },
		{
			soundcloudEnabled: true,
			soundcloudClientId: 'synthetic-id',
			soundcloudClientSecret: 'synthetic-secret',
			fetchImpl: async (url) => {
				const target = new URL(url.href || String(url));
				if (target.href === 'https://secure.soundcloud.com/oauth/token') {
					return Response.json({ access_token: 'fallback-token', expires_in: 3600 });
				}
				return Response.json({ collection: [
					{
						access: 'playable', sharing: 'public', streamable: true,
						urn: 'soundcloud:tracks:43', title: 'La miss',
						user: { username: 'JuL' },
						permalink_url: 'https://soundcloud.com/jul/la-miss',
						duration: 400000
					}
				] });
			}
		}
	);
	assert.equal(durationRefusal, null, 'a duration mismatch fails closed');

	// No SoundCloud mode available: immediate null, zero fetch.
	assert.equal(await resolveSoundCloudTrackForSpotify(
		{ type: 'spotify', title: 'La miss', artist: 'JuL' }, {}
	), null, 'disabled config returns null without any fetch');

	// Missing title/artist: null.
	assert.equal(await resolveSoundCloudTrackForSpotify(
		{ type: 'spotify', title: '', artist: '' }, { soundcloudWebSearchEnabled: true }
	), null, 'a missing identity returns null');
});

test('a repost credited in the label matches when the uploader differs (Jul Feat PLK – Postiché)', async () => {
	const repost = await resolveSoundCloudTrackForSpotify(
		{ type: 'spotify', title: 'Postiché', artist: 'Jul, PLK', duration_ms: 276000 },
		{
			soundcloudWebSearchEnabled: true,
			fetchImpl: async () => new Response(
				'<html><body><noscript><a href="/search/sounds">Tous</a>'
				+ '<li><h2><a href="/rahyan-ghouma/jul-feat-plk-postiche">Jul Feat PLK – Postiché</a></h2></li>'
				+ '</noscript></body></html>',
				{ headers: { 'content-type': 'text/html; charset=utf-8' } }),
		},
	);
	assert.equal(repost, 'https://soundcloud.com/rahyan-ghouma/jul-feat-plk-postiche');
});

test('an uploader match keeps priority over a credited repost', async () => {
	const winner = await resolveSoundCloudTrackForSpotify(
		{ type: 'spotify', title: 'Postiché', artist: 'Jul, PLK', duration_ms: 276000 },
		{
			soundcloudWebEnabled: true,
			soundcloudWebSearchEnabled: true,
			fetchImpl: async () => new Response(
				'<html><body><noscript><a href="/search/sounds">Tous</a>'
				+ '<li><h2><a href="/rahyan-ghouma/jul-feat-plk-postiche">Jul Feat PLK – Postiché</a></h2></li>'
				+ '<li><h2><a href="/jul/postiche">Postiché</a></h2></li>'
				+ '</noscript></body></html>',
				{ headers: { 'content-type': 'text/html; charset=utf-8' } }),
		},
	);
	assert.equal(winner, 'https://soundcloud.com/jul/postiche');
});

test('a remix repost or a mismatched credit stays refused', async () => {
	for (const label of ['Jul Feat PLK – Postiché (remix)', 'Postiché – Jul feat. PLK (Joufflu Remix)', 'Autre – Postiché']) {
		const refused = await resolveSoundCloudTrackForSpotify(
			{ type: 'spotify', title: 'Postiché', artist: 'Jul, PLK', duration_ms: 276000 },
			{
				soundcloudWebSearchEnabled: true,
				fetchImpl: async () => new Response(
					`<html><body><noscript><a href="/search/sounds">Tous</a><li><h2><a href="/rahyan-ghouma/jul-feat-plk-postiche">${label}</a></h2></li></noscript></body></html>`,
					{ headers: { 'content-type': 'text/html; charset=utf-8' } }),
			},
		);
		assert.equal(refused, null, label);
	}
});

test('ordered sources: the artist profile confirmed via oEmbed comes first, then the distinct repost', async () => {
	const song = { type: 'spotify', title: 'Postiché', artist: 'Jul, PLK', duration_ms: 276000 };
	const fetchImpl = async (request) => {
		const target = new URL(request.href || String(request));
		if (target.pathname === '/search/sounds') {
			return new Response(
				'<html><body><noscript><a href="/search/sounds">Tous</a>'
				+ '<li><h2><a href="/jul-sc/jul-postiche-feat-plk">Jul Feat PLK – Postiché</a></h2></li>'
				+ '<li><h2><a href="/rahyan-ghouma/jul-feat-plk-postiche">Jul Feat PLK – Postiché</a></h2></li>'
				+ '</noscript></body></html>',
				{ headers: { 'content-type': 'text/html; charset=utf-8' } });
		}
		if (target.pathname === '/oembed') {
			const trackUrl = target.searchParams.get('url') || '';
			if (trackUrl.startsWith('https://soundcloud.com/jul-sc/')) {
				return Response.json({ author_name: 'Jul', author_url: 'https://soundcloud.com/jul-sc' });
			}
			if (trackUrl.startsWith('https://soundcloud.com/rahyan-ghouma/')) {
				return Response.json({ author_name: 'Rahyan Ghouma', author_url: 'https://soundcloud.com/rahyan-ghouma' });
			}
			return new Response('gone', { status: 404 });
		}
		return new Response('synthetic upstream detail', { status: 500 });
	};
	const ordered = await resolveSoundCloudTracksForSpotify(song, { soundcloudWebSearchEnabled: true, fetchImpl });
	assert.deepEqual(ordered, [
		'https://soundcloud.com/jul-sc/jul-postiche-feat-plk',
		'https://soundcloud.com/rahyan-ghouma/jul-feat-plk-postiche',
	]);
	assert.equal(await resolveSoundCloudTrackForSpotify(song, { soundcloudWebSearchEnabled: true, fetchImpl }), ordered[0]);
});

test('youtube entry with raw metadata composes the query and orders artist source then repost', async () => {
	const song = { type: 'youtube', title: 'Postiché (feat. PLK)', artist: 'Jul - Topic', duration_ms: 276000 };
	let searchQuery = null;
	const fetchImpl = async (request) => {
		const target = new URL(request.href || String(request));
		if (target.pathname === '/search/sounds') {
			searchQuery = target.searchParams.get('q');
			return new Response(
				'<html><body><noscript><a href="/search/sounds">Tous</a>'
				+ '<li><h2><a href="/jul-sc/jul-postiche-feat-plk">Jul Feat PLK – Postiché</a></h2></li>'
				+ '<li><h2><a href="/rahyan-ghouma/jul-feat-plk-postiche">Jul Feat PLK – Postiché</a></h2></li>'
				+ '</noscript></body></html>',
				{ headers: { 'content-type': 'text/html; charset=utf-8' } });
		}
		if (target.pathname === '/oembed') {
			const trackUrl = target.searchParams.get('url') || '';
			if (trackUrl.startsWith('https://soundcloud.com/jul-sc/')) {
				return Response.json({ author_name: 'Jul', author_url: 'https://soundcloud.com/jul-sc' });
			}
			if (trackUrl.startsWith('https://soundcloud.com/rahyan-ghouma/')) {
				return Response.json({ author_name: 'Rahyan Ghouma', author_url: 'https://soundcloud.com/rahyan-ghouma' });
			}
			return new Response('gone', { status: 404 });
		}
		return new Response('synthetic upstream detail', { status: 500 });
	};
	const ordered = await resolveSoundCloudTracksForSpotify(song, { soundcloudWebSearchEnabled: true, fetchImpl });
	assert.equal(searchQuery, 'jul Postiché');
	assert.deepEqual(ordered, [
		'https://soundcloud.com/jul-sc/jul-postiche-feat-plk',
		'https://soundcloud.com/rahyan-ghouma/jul-feat-plk-postiche',
	]);
});

test('a creditless repost with an exact normalized title is retained (live case La Maquina)', async () => {
	const ordered = await resolveSoundCloudTracksForSpotify(
		{ type: 'spotify', title: 'La Maquina', artist: 'Jul', duration_ms: 200000 },
		{
			soundcloudWebSearchEnabled: true,
			fetchImpl: async () => new Response(
				'<html><body><noscript><a href="/search/sounds">Tous</a>'
				+ '<li><h2><a href="/dfyanis34280-ytb/la-maquina">La Maquina</a></h2></li>'
				+ '</noscript></body></html>',
				{ headers: { 'content-type': 'text/html; charset=utf-8' } }),
		},
	);
	assert.deepEqual(ordered, ['https://soundcloud.com/dfyanis34280-ytb/la-maquina']);
});

test('a creditless exact-title repost ranks after a credited one', async () => {
	const ordered = await resolveSoundCloudTracksForSpotify(
		{ type: 'spotify', title: 'Postiché', artist: 'Jul', duration_ms: 276000 },
		{
			soundcloudWebSearchEnabled: true,
			fetchImpl: async () => new Response(
				'<html><body><noscript><a href="/search/sounds">Tous</a>'
				+ '<li><h2><a href="/dfyanis34280-ytb/postiche">Postiché</a></h2></li>'
				+ '<li><h2><a href="/rahyan-ghouma/jul-postiche">Jul – Postiché</a></h2></li>'
				+ '</noscript></body></html>',
				{ headers: { 'content-type': 'text/html; charset=utf-8' } }),
		},
	);
	assert.deepEqual(ordered, [
		'https://soundcloud.com/rahyan-ghouma/jul-postiche',
		'https://soundcloud.com/dfyanis34280-ytb/postiche',
	]);
});

test('Spotify Miné sur Paname: requête normalisée et republication retenue', async () => {
	let searchQuery = null;
	const fetchImpl = async (request) => {
		const target = new URL(request.href || String(request));
		if (target.pathname === '/search/sounds') {
			searchQuery = target.searchParams.get('q');
			return new Response(
				'<html><body><noscript><a href="/search/sounds">Tous</a>'
				+ (searchQuery === 'jul Miné sur Paname'
				? '<li><h2><a href="/dfyanis34280-ytb/mine-sur-paname">Miné sur Paname</a></h2></li>'
				: '')
				+ '</noscript></body></html>',
				{ headers: { 'content-type': 'text/html; charset=utf-8' } });
		}
		return new Response('gone', { status: 404 });
	};
	const ordered = await resolveSoundCloudTracksForSpotify(
		{ type: 'spotify', title: 'Miné sur Paname', artist: 'Jul, Tiakola', duration_ms: 226893 },
		{ soundcloudWebSearchEnabled: true, fetchImpl },
	);
	assert.equal(searchQuery, 'jul Miné sur Paname');
	assert.deepEqual(ordered, ['https://soundcloud.com/dfyanis34280-ytb/mine-sur-paname']);
});

// --- SoundCloud original-file download helper (yt-dlp, mocked exec) ---

test('canonicalSoundCloudTrackUrl keeps only exact public single-track permalinks', () => {
	assert.equal(canonicalSoundCloudTrackUrl('https://soundcloud.com/forss/flickermood?utm_source=x#frag'),
		'https://soundcloud.com/forss/flickermood');
	assert.equal(canonicalSoundCloudTrackUrl('https://soundcloud.com/forss/flickermood/'),
		'https://soundcloud.com/forss/flickermood');
	for (const bad of [
		'http://soundcloud.com/forss/flickermood',
		'https://soundcloud.com.evil.example/forss/flickermood',
		'https://user:pass@soundcloud.com/forss/flickermood',
		'https://soundcloud.com/forss',
		'https://soundcloud.com/forss/flickermood/extra',
		'https://soundcloud.com/search/forss',
		'https://soundcloud.com/discover/sets',
		'https://soundcloud.com/sets/forss',
		'https://soundcloud.com/forss/sets',
		'https://soundcloud.com/forss/private',
		'https://soundcloud.com/forss/friday%20mood',
		'https://soundcloud.com/forss/friday mood',
		`https://soundcloud.com/forss/${'a'.repeat(2100)}`,
		42,
		''
	]) {
		assert.throws(() => canonicalSoundCloudTrackUrl(bad), undefined, `must refuse: ${bad}`);
	}
});

async function workRoot() {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sc-download-'));
	return { root, cleanup: () => fs.rm(root, { recursive: true, force: true }) };
}

test('downloadSoundCloudTrack runs yt-dlp with the download format and installs one mp3 with its artwork', async () => {
	const { root, cleanup } = await workRoot();
	try {
		let tempDirSeen = null;
		const calls = [];
		const execFileImpl = async (file, args, options) => {
			calls.push({ file, args, options });
			tempDirSeen = path.dirname(args[args.indexOf('--output') + 1]);
			await fs.writeFile(path.join(tempDirSeen, 'audio.mp3'), Buffer.from('synthetic-mp3-bytes'));
			await fs.writeFile(
				path.join(tempDirSeen, 'audio.jpg'),
				Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])
			);
		};
		const cacheId = 'queue-1b2f5a3c-0000-4abc-8def-9876543210ab';
		const finalPath = await downloadSoundCloudTrack(
			{ url: 'https://soundcloud.com/forss/flickermood?utm_source=x', sessionId: 'session-Abc_123', cacheId },
			{ musiqDir: root, execFileImpl }
		);
		assert.equal(finalPath, path.join(root, 'session-Abc_123', `${cacheId}.mp3`));
		assert.equal(calls.length, 1, 'exactly one yt-dlp call');
		assert.equal(calls[0].file, 'yt-dlp');
		const { args, options } = calls[0];
		assert.equal(args[args.indexOf('--format') + 1], 'bestaudio/best', 'the best available audio format is requested');
		assert.equal(args[args.indexOf('--max-filesize') + 1], '35M');
		assert.equal(args[args.indexOf('--audio-format') + 1], 'mp3');
		for (const flag of ['--write-thumbnail', '--embed-thumbnail']) {
			assert.ok(args.includes(flag), `thumbnail flag ${flag}`);
		}
		assert.equal(args[args.indexOf('--convert-thumbnails') + 1], 'jpg', 'thumbnails convert to jpg');
		for (const flag of ['--ignore-config', '--no-playlist', '--no-cookies', '--no-cookies-from-browser', '--no-cache-dir', '--quiet', '--extract-audio']) {
			assert.ok(args.includes(flag), `mandatory flag ${flag}`);
		}
		assert.equal(options.timeout, 75_000);
		assert.equal(options.maxBuffer, 64 * 1024);
		assert.equal(options.shell, false, 'never a shell');
		assert.deepEqual(args.slice(-2), ['--', 'https://soundcloud.com/forss/flickermood'], 'canonical permalink without query');
		assert.equal(existsSync(finalPath), true, 'the mp3 is installed in the session folder');
		const sidecarPath = path.join(root, 'session-Abc_123', `${cacheId}.soundcloud.jpg`);
		assert.equal(existsSync(sidecarPath), true, 'the artwork sidecar is installed next to the mp3');
		const sidecarBytes = await fs.readFile(sidecarPath);
		assert.deepEqual([...sidecarBytes.subarray(0, 3)], [0xff, 0xd8, 0xff], 'the sidecar keeps the JPEG magic');
		assert.deepEqual(await fs.readFile(finalPath), Buffer.from('synthetic-mp3-bytes'), 'the mp3 audio is unchanged');
		assert.equal(existsSync(tempDirSeen), false, 'temporary folder is cleaned');
	} finally {
		await cleanup();
	}
});

test('downloadSoundCloudTrack fails safely without exec for invalid ids and cleans up', async () => {
	const { root, cleanup } = await workRoot();
	try {
		// Missing produced file: generic failure, temp cleaned, no final file.
		let firstTemp = null;
		const cacheId = 'queue-1b2f5a3c-0000-4abc-8def-9876543210ab';
		await assert.rejects(downloadSoundCloudTrack(
			{ url: 'https://soundcloud.com/forss/flickermood', sessionId: 'session-one', cacheId },
			{ musiqDir: root, execFileImpl: async (file, args) => {
				firstTemp = path.dirname(args[args.indexOf('--output') + 1]);
			} }
		), error => error.message === 'Téléchargement SoundCloud indisponible');
		assert.equal(existsSync(firstTemp), false, 'temp folder cleaned');
		assert.equal(existsSync(path.join(root, 'session-one', `${cacheId}.mp3`)), false, 'no final file');

		// Oversize output is never installed.
		await assert.rejects(downloadSoundCloudTrack(
			{ url: 'https://soundcloud.com/forss/flickermood', sessionId: 'session-one', cacheId },
			{ musiqDir: root, execFileImpl: async (file, args) => {
				const tempDir = path.dirname(args[args.indexOf('--output') + 1]);
				await fs.writeFile(path.join(tempDir, 'audio.mp3'), Buffer.alloc(51 * 1024 * 1024));
			} }
		), error => error.message === 'Téléchargement SoundCloud indisponible');
		assert.deepEqual(readdirSync(path.join(root, 'session-one')), [], 'session folder left empty');

		// Invalid ids never reach exec and never create directories.
		let execCalls = 0;
		const countedExec = async () => { execCalls += 1; };
		await assert.rejects(downloadSoundCloudTrack(
			{ url: 'https://soundcloud.com/forss/flickermood', sessionId: '../evil', cacheId },
			{ musiqDir: root, execFileImpl: countedExec }
		), error => error.message === 'Téléchargement SoundCloud indisponible');
		await assert.rejects(downloadSoundCloudTrack(
			{ url: 'https://soundcloud.com/forss/flickermood', sessionId: 'session-one', cacheId: 'queue-not-a-uuid' },
			{ musiqDir: root, execFileImpl: countedExec }
		), error => error.message === 'Téléchargement SoundCloud indisponible');
		assert.equal(execCalls, 0, 'no yt-dlp call for invalid ids');
		assert.equal(existsSync(path.join(root, '../evil')), false, 'nothing created outside the session layout');
	} finally {
		await cleanup();
	}
});
