import test, { after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { registerYoutubeRoutes } from '../../src/server/youtube-routes.js';

const globalFetch = mock.method(globalThis, 'fetch', async () => {
	throw new Error('External calls are forbidden in route tests');
});
after(() => {
	const calls = globalFetch.mock.callCount();
	globalFetch.mock.restore();
	assert.equal(calls, 0);
});

function harness({ apiKey = 'synthetic-key', fetchImpl } = {}) {
	let handler;
	const requireAuth = () => {};
	registerYoutubeRoutes({ post(path, guard, callback) {
		assert.equal(path, '/send_search_youtube');
		assert.equal(guard, requireAuth);
		handler = callback;
	} }, {
		requireAuth, youtubeApiKey: apiKey,
		fetchImpl: fetchImpl || (() => { throw new Error('Unexpected network call'); }),
		sendJsonError(res, error, fallback, status) {
			res.status(error.statusCode || status).json({ error: error.message || fallback });
		}
	});
	return async (arg, type) => {
		const res = {
			statusCode: 200,
			status(code) { this.statusCode = code; return this; },
			send(body) { this.body = body; return this; },
			json(body) { this.body = body; return this; }
		};
		const body = type === undefined ? { arg } : { arg, type };
		await handler({ body }, res);
		return res;
	};
}

test('YouTube search without a key serves the guest fallback and still refuses an empty query', async () => {
	// Sans clé et sans fetch exploitable : échec générique borné, pas de 503.
	const unavailable = await harness({ apiKey: '' })('Synthetic');
	assert.equal(unavailable.statusCode, 502);
	const empty = await harness()('   ');
	assert.equal(empty.statusCode, 400);
});

// Session visiteur publique : page de résultats fixe (ytcfg.set + ytInitialData),
// avec les occurrences réalistes qui précèdent la configuration valide.
function resultsPageHtml({ withFilters = true } = {}) {
	const config = { INNERTUBE_API_KEY: 'public-web-key',
		INNERTUBE_CONTEXT: { client: { clientName: 'WEB', clientVersion: '2.20261201.00.00',
			visitorData: 'CgtzaW50aGV0aWMh' } } };
	const filters = [
		{ searchFilterRenderer: { label: 'Videos', navigationEndpoint: { searchEndpoint: { params: 'EgIQAQ%3D%3D' } } } },
		{ searchFilterRenderer: { label: { simpleText: 'Playlists' }, navigationEndpoint: { searchEndpoint: { params: 'EgIQAw%3D%3D' } } } },
		{ searchFilterRenderer: { label: 'Channels', navigationEndpoint: { searchEndpoint: { params: 'EgIQAg%3D%3D' } } } }
	];
	const initialData = { contents: { twoColumnSearchResultsRenderer: { primaryContents: { sectionListRenderer: {
		contents: withFilters ? [{ itemSectionRenderer: { contents: filters } }] : []
	} } } } };
	return '<html><head><script>ytcfg.set(\'EMERGENCY_BASE_URL\', "/");</script>'
		+ '<script>ytcfg.set({"unrelated":true});</script>'
		+ `<script>ytcfg.set(${JSON.stringify(config)});</script></head>`
		+ `<body><script>window.ytInitialData = ${JSON.stringify(initialData)};</script></body></html>`;
}

function guestFixture({ page = resultsPageHtml(), responses = {} } = {}) {
	const pageFetches = [], posts = [];
	const fetchImpl = async (url, init) => {
		const href = typeof url === 'string' ? url : url.href;
		if (href.startsWith('https://www.youtube.com/results')) {
			assert.equal(init?.redirect, 'error', 'GET must not follow redirects');
			assert.equal(init?.credentials, 'omit', 'GET must omit credentials');
			pageFetches.push(href);
			return new Response(page, { status: 200, headers: { 'content-type': 'text/html' } });
		}
		if (href.startsWith('https://www.youtube.com/youtubei/v1/search')) {
			assert.equal(init?.method, 'POST');
			assert.equal(init?.redirect, 'error', 'POST must not follow redirects');
			assert.equal(init?.credentials, 'omit', 'POST must omit credentials');
			const payload = JSON.parse(init.body);
			posts.push(payload);
			const body = payload.params === undefined ? responses.all : responses[payload.params];
			if (body === undefined) throw new Error('unexpected innertube params: ' + payload.params);
			return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
		}
		throw new Error('unexpected external call: ' + href);
	};
	return { request: harness({ apiKey: '', fetchImpl }), pageFetches, posts };
}

function innertubePage(renderers) {
	return { contents: { twoColumnSearchResultsRenderer: { primaryContents: { sectionListRenderer: {
		contents: [{ itemSectionRenderer: { contents: renderers } }]
	} } } } };
}

test('without a key the guest session bootstraps once and answers the four filters in rank order', async () => {
	const videoRenderer = { videoId: 'abcdefghijk', title: { runs: [{ text: 'Daft Punk - One More Time' }] },
		ownerText: { runs: [{ text: 'Daft Punk' }] },
		thumbnail: { thumbnails: [
			{ url: 'http://insecure.example/x.jpg', width: 120 },
			{ url: 'https://i.ytimg.com/vi/abcdefghijk/mqdefault.jpg', width: 320 },
			{ url: 'https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg', width: 640 }
		] } };
	const playlistRenderer = { lockupViewModel: { contentType: 'LOCKUP_CONTENT_TYPE_PLAYLIST', contentId: 'PLsynthetic01',
		metadata: { lockupMetadataViewModel: {
			title: { content: 'Playlist synthétique' },
			metadata: { contentMetadataViewModel: { metadataRows: [{ metadataParts: [{ text: { content: 'Une chaîne' } }] }] } }
		} },
		contentImage: { collectionThumbnailViewModel: { primaryThumbnail: { thumbnailViewModel: { image: {
			sources: [{ url: 'https://i.ytimg.com/vi/abcdefghijk/hq720.jpg', width: 720, height: 404 }]
		} } } } } } };
	const channelRenderer = { channelId: 'UC' + 'a'.repeat(22), title: { simpleText: 'Daft Punk' },
		thumbnail: { thumbnails: [{ url: 'https://yt3.ggpht.com/avatar.jpg', width: 88 }] } };
	// Les renderers vidéo et chaîne sont nus dans les fixtures : les wrappers
	// portent le nom du renderer. playlistRenderer est déjà enveloppée.
	const video = { videoRenderer }, playlist = playlistRenderer,
		channel = { channelRenderer };
	const { request, pageFetches, posts } = guestFixture({ responses: {
		all: innertubePage([video, playlist, channel, { shelfRenderer: { ignored: true } }]),
		'EgIQAQ%3D%3D': innertubePage([video]),
		'EgIQAw%3D%3D': innertubePage([playlist]),
		'EgIQAg%3D%3D': innertubePage([channel])
	} });
	const all = await request('Daft Punk');
	assert.equal(all.statusCode, 200);
	// Rang respecté, type non supporté ignoré, format existant conservé.
	assert.deepEqual(all.body.items.map(item => item.id.kind),
		['youtube#video', 'youtube#playlist', 'youtube#channel']);
	const playlistItem = all.body.items.find(item => item.id.kind === 'youtube#playlist');
	// La source unique 720 px sert de default, medium et high : la valeur
	// default est vérifiée exactement.
	assert.deepEqual(playlistItem.snippet.thumbnails.default,
		{ url: 'https://i.ytimg.com/vi/abcdefghijk/hq720.jpg', width: 720, height: 404 });
	assert.equal(playlistItem.snippet.thumbnails.medium.url, 'https://i.ytimg.com/vi/abcdefghijk/hq720.jpg');
	assert.equal(playlistItem.snippet.thumbnails.high.url, 'https://i.ytimg.com/vi/abcdefghijk/hq720.jpg');
	assert.equal(playlistItem.id.playlistId, 'PLsynthetic01');
	assert.equal(playlistItem.snippet.title, 'Playlist synthétique');
	assert.equal(playlistItem.snippet.channelTitle, 'Une chaîne');
	const videoItem = all.body.items.find(item => item.id.kind === 'youtube#video');
	// Miniature HTTP non YouTube ignorée ; HTTPS hôte YouTube conservé.
	assert.equal(videoItem.snippet.thumbnails.default.url, 'https://i.ytimg.com/vi/abcdefghijk/mqdefault.jpg');
	assert.equal(videoItem.snippet.thumbnails.medium.url, 'https://i.ytimg.com/vi/abcdefghijk/mqdefault.jpg');
	assert.equal(videoItem.snippet.thumbnails.high.url, 'https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg');
	assert.equal(videoItem.snippet.channelTitle, 'Daft Punk');
	const channelItem = all.body.items.find(item => item.id.kind === 'youtube#channel');
	assert.equal(channelItem.id.channelId, 'UC' + 'a'.repeat(22));
	// Filtres ciblés : params publics relevés, filtre absent = all.
	for (const [type, params] of [['video', 'EgIQAQ%3D%3D'], ['playlist', 'EgIQAw%3D%3D'], ['channel', 'EgIQAg%3D%3D']]) {
		const res = await request('Daft Punk', type);
		assert.equal(res.statusCode, 200, type);
		assert.equal(res.body.items.length, 1, type);
	}
	assert.equal(pageFetches.length, 1, 'the guest session bootstraps once and stays cached');
	assert.deepEqual(posts.map(payload => payload.params),
		[undefined, 'EgIQAQ%3D%3D', 'EgIQAw%3D%3D', 'EgIQAg%3D%3D']);
	for (const payload of posts) {
		assert.equal(payload.context.client.clientName, 'WEB');
		assert.equal(payload.context.client.visitorData, 'CgtzaW50aGV0aWMh');
		assert.equal(payload.query, 'Daft Punk');
	}
});

test('the guest search fails with a generic 502 on unusable pages, missing filters or failed responses', async () => {
	const unusablePage = await harness({ apiKey: '', fetchImpl: async () =>
		new Response('<html><body>no innertube config</body></html>', { status: 200 }) })('Synthetic');
	assert.equal(unusablePage.statusCode, 502);
	const failedPost = await harness({ apiKey: '', fetchImpl: async (url, init) =>
		init?.method === 'POST' ? new Response('forbidden', { status: 403 })
			: new Response(resultsPageHtml(), { status: 200 }) })('Synthetic');
	assert.equal(failedPost.statusCode, 502);
	// Filtre ciblé absent de la session publique : 502, pas de succès vide.
	const missingFilter = await harness({ apiKey: '', fetchImpl: async (url, init) =>
		init?.method === 'POST' ? new Response(JSON.stringify({ contents: {} }), { status: 200 })
			: new Response(resultsPageHtml({ withFilters: false }), { status: 200 }) })('Synthetic', 'video');
	assert.equal(missingFilter.statusCode, 502, 'malformed response payload is a failure');
	const empty = await harness({ apiKey: '', fetchImpl: async (url, init) =>
		init?.method === 'POST' ? new Response(JSON.stringify(innertubePage([])), { status: 200 })
			: new Response(resultsPageHtml(), { status: 200 }) })('Synthetic');
	assert.equal(empty.statusCode, 200);
	assert.deepEqual(empty.body.items, []);
});

test('concurrent guest searches share a single bootstrap acquisition', async () => {
	const pageFetches = [];
	let releasePage;
	const request = harness({ apiKey: '', fetchImpl: async (url, init) => {
		const href = typeof url === 'string' ? url : url.href;
		if (href.startsWith('https://www.youtube.com/results')) {
			pageFetches.push(href);
			await new Promise(resolve => { releasePage = resolve; });
			return new Response(resultsPageHtml(), { status: 200 });
		}
		return new Response(JSON.stringify(innertubePage([])), { status: 200 });
	} });
	const first = request('One');
	const second = request('Two');
	releasePage();
	const [resA, resB] = await Promise.all([first, second]);
	assert.equal(resA.statusCode, 200);
	assert.equal(resB.statusCode, 200);
	assert.equal(pageFetches.length, 1, 'duplicated bootstrap requests are deduplicated');
});

test('YouTube search encodes a trimmed query and places playlists before videos', async () => {
	const requests = [];
	const video = { id: { videoId: 'synthetic01' } }, playlist = { id: { playlistId: 'PLsynthetic' } };
	const request = harness({ fetchImpl: async url => {
		requests.push(new URL(url));
		return { ok: true, json: async () => url.searchParams.get('type') === 'video'
			? { items: [video], pageInfo: { totalResults: 1 } } : { items: [playlist] } };
	} });
	const res = await request('  Artiste & titre  ');
	assert.equal(res.statusCode, 200);
	assert.deepEqual(res.body.items, [playlist, video]);
	assert.equal(res.body.pageInfo.totalResults, 1);
	assert.equal(requests.length, 2);
	assert.deepEqual(requests.map(url => url.searchParams.get('type')), ['video', 'playlist']);
	for (const url of requests) {
		assert.equal(url.origin, 'https://www.googleapis.com');
		assert.equal(url.searchParams.get('q'), 'Artiste & titre');
		assert.equal(url.searchParams.get('maxResults'), '8');
		assert.equal(url.searchParams.get('part'), 'snippet');
		assert.equal(url.searchParams.get('key'), 'synthetic-key');
	}
});

test('YouTube search rejects either failed response without returning partial results', async () => {
	for (const failedType of ['video', 'playlist']) {
		let jsonCalls = 0;
		const res = await harness({ fetchImpl: async url => ({
			ok: url.searchParams.get('type') !== failedType,
			json: async () => { jsonCalls++; return { items: [] }; }
		}) })('Synthetic');
		assert.equal(res.statusCode, 502);
		assert.equal(jsonCalls, 0);
		assert.equal(res.body.items, undefined);
	}
});

test('YouTube search handles absent items and malformed JSON through its error response', async () => {
	const empty = await harness({ fetchImpl: async () => ({ ok: true, json: async () => ({}) }) })('Synthetic');
	assert.equal(empty.statusCode, 200);
	assert.deepEqual(empty.body.items, []);
	const invalid = await harness({ fetchImpl: async () => ({ ok: true, json: async () => { throw new Error('Synthetic JSON error'); } }) })('Synthetic');
	assert.equal(invalid.statusCode, 500);
	assert.equal(invalid.body.items, undefined);
});

test('YouTube search filters are strict and rejected before any network call', async () => {
	for (const type of ['album', 'Video', 'videos', null, {}, ['video'], '']) {
		const res = await harness()('Synthetic', type);
		assert.equal(res.statusCode, 400, JSON.stringify(type));
		assert.deepEqual(res.body, { error: 'Type de recherche YouTube invalide' });
	}
});

test('targeted YouTube filters perform a single search with the right type', async () => {
	for (const type of ['video', 'playlist', 'channel']) {
		const requests = [];
		const res = await harness({ fetchImpl: async url => {
			requests.push(new URL(url));
			return { ok: true, json: async () => ({ items: [{ id: { kind: 'youtube#' + type } }] }) };
		} })('Synthetic', type);
		assert.equal(res.statusCode, 200);
		assert.equal(requests.length, 1, type);
		assert.equal(requests[0].searchParams.get('type'), type);
		assert.equal(requests[0].searchParams.get('maxResults'), '8');
		assert.deepEqual(res.body.items, [{ id: { kind: 'youtube#' + type } }]);
	}
});

test('an explicit all filter runs one combined search ranked by relevance', async () => {
	const requests = [];
	const channel = { id: { kind: 'youtube#channel', channelId: 'UC' + 'a'.repeat(22) } };
	const video = { id: { kind: 'youtube#video', videoId: 'synthetic01' } };
	const res = await harness({ fetchImpl: async url => {
		requests.push(new URL(url));
		return { ok: true, json: async () => ({ items: [video, channel] }) };
	} })('Synthetic', 'all');
	assert.equal(res.statusCode, 200);
	assert.equal(requests.length, 1, 'one combined call for the same quota unit');
	assert.equal(requests[0].searchParams.get('type'), 'video,playlist,channel');
	assert.equal(requests[0].searchParams.get('maxResults'), '24');
	assert.equal(requests[0].searchParams.get('q'), 'Synthetic');
	assert.deepEqual(res.body.items, [video, channel]);
});

// SponsorBlock uses public hash buckets; no test contacts the external service.
const { createSponsorBlock, registerSponsorBlockRoutes } = await import('../../src/server/sponsorblock.js');
const { createHash } = await import('node:crypto');
const videoId = 'abcdefghijk';
const marker = (start = 1, end = 4, extra = {}) => ({ category: 'music_offtopic', actionType: 'skip', votes: 1, videoDuration: 10, segment: [start, end], ...extra });

test('SponsorBlock queries a hash prefix, filters unsafe markers and shares cached requests', async () => {
    let calls = 0;
    const lookup = createSponsorBlock({ fetchImpl: async (url, options) => {
        calls++;
        assert.equal(url.origin, 'https://sponsor.ajay.app');
        assert.equal(url.pathname, `/api/skipSegments/${createHash('sha256').update(videoId).digest('hex').slice(0, 4)}`);
        assert.equal(url.href.includes(videoId), false);
        assert.equal(url.searchParams.get('categories'), '["music_offtopic"]');
        assert.equal(options.redirect, 'error');
        assert.ok(options.signal);
        return Response.json([
            { videoID: 'otherVideo1', segments: [marker()] },
            { videoID: videoId, segments: [marker(), marker(-1, 3), marker(8, 2), marker(1, 20),
                marker(2, 4, { category: 'sponsor' }), marker(2, 4, { actionType: 'mute' }),
                marker(2, 4, { votes: -1 }), marker(2, 4, { videoDuration: 0 }), marker('1', 4), null] }
        ]);
    } });
    const [a, b] = await Promise.all([lookup(videoId), lookup(videoId)]);
    assert.deepEqual(a, { available: true, segments: [{ start: 1, end: 4, duration: 10 }] });
    assert.deepEqual(a, b);
    await lookup(videoId);
    assert.equal(calls, 1);
    assert.equal((await lookup('not-an-id')).available, false);
    assert.equal(calls, 1);
});

test('SponsorBlock caches misses and failures, expires entries and rejects oversized responses', async () => {
    for (const [response, available, ttl] of [[() => new Response(null, { status: 404 }), true, 21600000],
        [() => new Response(null, { status: 503 }), false, 60000],
        [() => new Response('x'.repeat(1000001)), false, 60000],
        [() => Response.json({ invalid: true }), false, 60000]]) {
        let time = 0, calls = 0;
        const lookup = createSponsorBlock({ now: () => time, fetchImpl: async () => { calls++; return response(); } });
        assert.deepEqual(await lookup(videoId), { available, segments: [] });
        await lookup(videoId);
        assert.equal(calls, 1);
        time = ttl + 1;
        await lookup(videoId);
        assert.equal(calls, 2);
    }
});

test('SponsorBlock route checks the session track and key before looking up public data', async () => {
    let handler, lookedUp = 0;
    const guard = () => {};
    registerSponsorBlockRoutes({ get(path, middleware, callback) {
        assert.equal(path, '/sponsorblock'); assert.equal(middleware, guard); handler = callback;
    } }, {
        requireAuth: guard,
        validateSessionTrack(req, id) {
            const track = req.session.items[id];
            if (!track) throw Object.assign(new Error('Missing'), { statusCode: 404 });
            return track;
        },
        lookup: async id => { lookedUp++; assert.equal(id, videoId); return { available: true, segments: [] }; },
        sendJsonError(res, error) { res.status(error.statusCode || 400).json({ error: error.message }); }
    });
    const request = async (query, items = [{ type: 'youtube', id: videoId }]) => {
        const res = { statusCode: 200, set() {}, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; } };
        await handler({ query, session: { items } }, res);
        return res;
    };
    assert.equal((await request({ trackId: '../x', key: 'youtube:abcdefghijk' })).statusCode, 400);
    assert.equal((await request({ trackId: '1', key: 'youtube:abcdefghijk' })).statusCode, 404);
    assert.equal((await request({ trackId: '0', key: 'youtube:wrong' })).statusCode, 409);
    assert.equal(lookedUp, 0);
    assert.equal((await request({ trackId: '0', key: 'youtube:abcdefghijk' })).statusCode, 200);
    assert.equal(lookedUp, 1);
    await request({ trackId: '0', key: 'local:test.mp3' }, [{ type: 'local', url: 'test.mp3' }]);
    assert.equal(lookedUp, 1);
});
