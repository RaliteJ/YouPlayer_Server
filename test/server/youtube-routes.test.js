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
	const request = async (arg, type) => {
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
	// Variante corps libre (fiche chaîne : body.channelId).
	request.raw = async body => {
		const res = {
			statusCode: 200,
			status(code) { this.statusCode = code; return this; },
			send(payload) { this.body = payload; return this; },
			json(payload) { this.body = payload; return this; }
		};
		await handler({ body }, res);
		return res;
	};
	return request;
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

test('guest video results expose the validated channel id from either byline source, never an invented one', async () => {
	const valid = { videoRenderer: { videoId: 'abcdefghijk',
		title: { runs: [{ text: 'Daft Punk - One More Time' }] },
		ownerText: { runs: [{ text: 'Daft Punk',
			navigationEndpoint: { browseEndpoint: { browseId: 'UC' + 'a'.repeat(22) } } }] } } };
	const ownerTextWithoutEndpoint = { videoRenderer: { videoId: 'bcdefghijkl',
		title: { runs: [{ text: 'Titre deux' }] },
		ownerText: { runs: [{ text: 'Chaîne sans endpoint' }] },
		longBylineText: { runs: [{ text: 'Chaîne sans endpoint',
			navigationEndpoint: { browseEndpoint: { browseId: 'UC' + 'b'.repeat(22) } } }] } } };
	const invalidId = { videoRenderer: { videoId: 'cdefghijklm',
		title: { runs: [{ text: 'Titre trois' }] },
		ownerText: { runs: [{ text: 'Chaîne invalide',
			navigationEndpoint: { browseEndpoint: { browseId: 'NOTAVALIDCHANNELID' } } }] } } };
	const noMetadata = { videoRenderer: { videoId: 'defghijklmn',
		title: { runs: [{ text: 'Titre quatre' }] } } };
	const { request } = guestFixture({ responses: {
		all: innertubePage([valid, ownerTextWithoutEndpoint, invalidId, noMetadata])
	} });
	const res = await request('Synthetic');
	assert.equal(res.statusCode, 200);
	const items = Object.fromEntries(res.body.items.map(item => [item.id.videoId, item.snippet]));
	assert.equal(items['abcdefghijk'].channelId, 'UC' + 'a'.repeat(22));
	// ownerText porte le texte mais pas l'endpoint : la source suivante est testée.
	assert.equal(items['bcdefghijkl'].channelId, 'UC' + 'b'.repeat(22));
	assert.equal(items['bcdefghijkl'].channelTitle, 'Chaîne sans endpoint');
	assert.equal('channelId' in items['cdefghijklm'], false, 'non-UC browseId never surfaces');
	assert.equal('channelId' in items['defghijklmn'], false, 'no byline, no channel id');
});

test('channel videos: guest page parse (bounded, ordered, deduplicated) and strict channel id', async () => {
	const video = (videoId, title, channel, views) => ({ videoRenderer: {
		videoId, title: { runs: [{ text: title }] },
		...(channel ? { ownerText: { runs: [{ text: channel }] } } : {}),
		...(views ? { viewCountText: { simpleText: views } } : {}),
		thumbnail: { thumbnails: [{ url: 'https://i.ytimg.com/vi/x/mqdefault.jpg' }] }
	} });
	const channelId = 'UC' + 'c'.repeat(22);
	const page = '<html><head><script>ytcfg.set(\'EMERGENCY_BASE_URL\', "/");</script></head>'
		+ '<body><script>window.ytInitialData = ' + JSON.stringify({
			header: { pageHeaderRenderer: {
				pageTitle: 'Vraie chaîne',
				content: { pageHeaderViewModel: {
					image: { decoratedAvatarViewModel: { avatar: { avatarViewModel: { image: { sources: [
						{ url: 'http://insecure.example/x.jpg', width: 88 },
						{ url: 'https://yt3.ggpht.com/modern-avatar.jpg', width: 160 }
					] } } } } },
					metadata: { contentMetadataViewModel: { metadataRows: [
						{ metadataParts: [{ text: { content: 'youtube.com' } }] },
						{ metadataParts: [{ text: { content: '1,23 M subscribers' } }] }
					] } }
				} } } },
			contents: { twoColumnBrowseResultsRenderer: { tabs: [{ tabRenderer: { content: { richGridRenderer: { contents: [
				{ richItemRenderer: { content: video('abcdefghijk', 'Première vidéo', 'Chaîne', '100 views') } },
				{ richItemRenderer: { content: video('lmnopqrstuv', 'Seconde vidéo', null, '5 000 views') } },
				// Doublon et bruit (non-vidéo) : ignorés.
				{ richItemRenderer: { content: video('abcdefghijk', 'Première vidéo', 'Chaîne', '100 views') } },
				{ richItemRenderer: { content: { messageRenderer: { text: 'noise' } } } }
			] } } } }] } } }) + ';</script></body></html>';
	const guest = harness({ apiKey: '', fetchImpl: async (url, init) => {
		const href = typeof url === 'string' ? url : url.href;
		assert.equal(href, `https://www.youtube.com/channel/${channelId}/videos?hl=en`);
		assert.equal(init?.credentials, 'omit', 'page publique sans cookies');
		assert.equal(init?.redirect, 'error');
		return new Response(page, { status: 200, headers: { 'content-type': 'text/html' } });
	} });
	const guestRes = await guest.raw({ channelId });
	assert.equal(guestRes.statusCode, 200);
	assert.deepEqual(guestRes.body.items.map(item => item.id.videoId), ['abcdefghijk', 'lmnopqrstuv'],
		'response order, deduplicated, noise ignored');
	// Vidéo sans byline : nom réel de la chaîne (métadonnées de la page) et
	// identifiant validé de CETTE chaîne propagés.
	const bylineless = guestRes.body.items.find(item => item.id.videoId === 'lmnopqrstuv');
	assert.equal(bylineless.snippet.channelTitle, 'Vraie chaîne');
	assert.equal(bylineless.snippet.channelId, channelId);
	assert.equal(bylineless.snippet.thumbnails.default.url, 'https://i.ytimg.com/vi/x/mqdefault.jpg');
	// Logo réel : forme moderne du header, hôte YouTube validé — jamais une
	// miniature vidéo.
	assert.equal(guestRes.body.channel.avatar, 'https://yt3.ggpht.com/modern-avatar.jpg');
	assert.equal(guestRes.body.channel.name, 'Vraie chaîne');
	assert.equal(guestRes.body.channel.subscribers, '1,23 M subscribers');
	// Top sans clé : seulement quand chaque compte de vues est réel.
	assert.deepEqual(guestRes.body.topItems.map(item => item.id.videoId), ['lmnopqrstuv', 'abcdefghijk'],
		'real view counts reorder the top, items are clean copies');
	assert.equal('0' in guestRes.body.topItems[0], false, 'internal view-count field stripped');
	// Identifiant strict : 400 sans aucun fetch (fetchImpl ci-dessous jetterait).
	const invalid = await harness({ apiKey: '' }).raw({ channelId: 'PLnotachannel' });
	assert.equal(invalid.statusCode, 400);
	const missing = await harness({ apiKey: '' }).raw({});
	assert.equal(missing.statusCode, 400);
});

test('channel guest fallback: no real view counts means no top, legacy avatar only', async () => {
	const video = videoId => ({ videoRenderer: {
		videoId, title: { runs: [{ text: `Vidéo ${videoId}` }] },
		thumbnail: { thumbnails: [{ url: 'https://i.ytimg.com/vi/x/mqdefault.jpg' }] }
	} });
	const channelId = 'UC' + 'e'.repeat(22);
	const page = '<html><head></head><body><script>window.ytInitialData = ' + JSON.stringify({
		header: { c4TabbedHeaderRenderer: {
			avatar: { thumbnails: [{ url: 'https://insecure.example/logo.jpg' }, { url: 'https://yt3.ggpht.com/legacy.jpg' }] }
		} },
		microformat: { microformatDataRenderer: { title: 'Chaîne legacy',
			thumbnail: { thumbnails: [{ url: 'https://yt3.googleusercontent.com/micro.jpg' }] } } },
		contents: { twoColumnBrowseResultsRenderer: { tabs: [{ tabRenderer: { content: { richGridRenderer: { contents: [
			{ richItemRenderer: { content: video('abcdefghijk') } }
		] } } } }] } }
	}) + ';</script></body></html>';
	const guest = harness({ apiKey: '', fetchImpl: async url =>
		new Response(page, { status: 200, headers: { 'content-type': 'text/html' } }) });
	const res = await guest.raw({ channelId });
	assert.equal(res.statusCode, 200);
	// Avatar héritage : l'hôte invalide est rejeté, le suivant valide gagne.
	assert.equal(res.body.channel.avatar, 'https://yt3.ggpht.com/legacy.jpg');
	assert.equal(res.body.channel.subscribers, '', 'no invented subscriber text');
	// Un seul compte de vues réel exploitable → aucun top fabriqué.
	assert.equal('topItems' in res.body, false, 'no top without exploitable view counts');
});

test('channel videos with a key search the channel via the Data API', async () => {
	const requests = [];
	const request = harness({ fetchImpl: async url => {
		requests.push(String(url));
		return new Response(JSON.stringify({ items: [{
			id: { kind: 'youtube#video', videoId: 'vidapi' },
			snippet: { title: 'Vidéo API', channelId: 'UC' + 'd'.repeat(22) }
		}] }), { status: 200 });
	} });
	const res = await request.raw({ channelId: 'UC' + 'd'.repeat(22) });
	assert.equal(res.statusCode, 200);
	assert.equal(res.body.items[0].snippet.title, 'Vidéo API');
	assert.match(requests[0], /search\?.*channelId=UC/);
	assert.match(requests[0], /type=video/);
	assert.match(requests[0], /order=date/);
	assert.match(requests[0], /maxResults=20/);
});

// Repli 429 : une seule fabrique qui sert l'officiel (429 configurable par
// endpoint) ET les pages visiteurs — jamais de clé utilisateur côté visiteur.
function fourHundredTwentyNineFixture({ videoStatus = 429, playlistStatus = 429, channelStatus = 429 } = {}) {
	const officialCalls = [];
	const guestCalls = [];
	const page = resultsPageHtml();
	const videoRenderer = { videoRenderer: { videoId: 'abcdefghijk',
		title: { runs: [{ text: 'Vidéo invitée' }] },
		ownerText: { runs: [{ text: 'Chaîne invitée' }] } } };
	const playlistLockup = { lockupViewModel: { contentType: 'LOCKUP_CONTENT_TYPE_PLAYLIST', contentId: 'PLinvited01',
		metadata: { lockupMetadataViewModel: { title: { content: 'Playlist invitée' },
			metadata: { contentMetadataViewModel: { metadataRows: [] } } } } } };
	const channelPage = '<html><head></head><body><script>window.ytInitialData = ' + JSON.stringify({
		header: { pageHeaderRenderer: { pageTitle: 'Chaîne invitée' } },
		contents: { twoColumnBrowseResultsRenderer: { tabs: [{ tabRenderer: { content: { richGridRenderer: { contents: [
			{ richItemRenderer: { content: { videoRenderer: { videoId: 'lmnopqrstuv',
				title: { runs: [{ text: 'Vidéo chaîne' }] } } } } }
		] } } } }] } } }) + ';</script></body></html>';
	const fetchImpl = async (url, init) => {
		const href = typeof url === 'string' ? url : url.href;
		if (href.startsWith('https://www.googleapis.com/')) {
			officialCalls.push(href);
			const status = href.includes('type=video') && href.includes('order=viewCount') ? channelStatus
				: href.includes('/channels?') ? 200
				: href.includes('type=video') ? videoStatus
				: href.includes('type=playlist') ? playlistStatus
				: channelStatus;
			if (status === 200 && href.includes('/channels?')) {
				return new Response(JSON.stringify({ items: [{ snippet: { title: 'Chaîne officielle',
					thumbnails: { high: { url: 'https://yt3.ggpht.com/official.jpg' } } }, statistics: { subscriberCount: '42' } }] }),
					{ status: 200, headers: { 'content-type': 'application/json' } });
			}
			if (status === 200 && href.includes('type=playlist')) {
				return new Response(JSON.stringify({ items: [{ id: { kind: 'youtube#playlist', playlistId: 'PLofficial01' },
					snippet: { title: 'Playlist officielle' } }] }),
					{ status: 200, headers: { 'content-type': 'application/json' } });
			}
			if (status === 200) {
				return new Response(JSON.stringify({ items: [{ id: { kind: 'youtube#video', videoId: 'official01' },
					snippet: { title: 'Vidéo officielle' } }] }),
					{ status: 200, headers: { 'content-type': 'application/json' } });
			}
			return new Response('quota', { status });
		}
		if (href.startsWith('https://www.youtube.com/results')) {
			guestCalls.push(href);
			return new Response(page, { status: 200, headers: { 'content-type': 'text/html' } });
		}
		if (href.startsWith('https://www.youtube.com/channel/')) {
			guestCalls.push(href);
			return new Response(channelPage, { status: 200, headers: { 'content-type': 'text/html' } });
		}
		if (href.startsWith('https://www.youtube.com/youtubei/v1/search')) {
			guestCalls.push(href);
			const payload = JSON.parse(init.body);
			return new Response(JSON.stringify(
				payload.params === 'EgIQAw%3D%3D' ? innertubePage([playlistLockup]) : innertubePage([videoRenderer])),
				{ status: 200, headers: { 'content-type': 'application/json' } });
		}
		throw new Error('unexpected external call: ' + href);
	};
	return { request: harness({ fetchImpl }), officialCalls, guestCalls };
}

test('an official 429 falls back to the guest mode once, without the user key', async () => {
	// Filtre explicite : 429 → items visiteur ; un seul appel officiel
	// (aucun retry), aucune clé utilisateur dans les URLs visiteurs.
	const { request, officialCalls, guestCalls } = fourHundredTwentyNineFixture();
	const filtered = await request('Daft Punk', 'video');
	assert.equal(filtered.statusCode, 200);
	assert.equal(filtered.body.items[0].snippet.title, 'Vidéo invitée');
	assert.equal(officialCalls.length, 1, 'no official retry after 429');
	assert.equal(officialCalls[0].includes('key=synthetic-key'), true, 'the official call keeps its key');
	assert.ok(guestCalls.every(url => !url.includes('key=synthetic-key')),
		'the guest mode never carries the user key');
	// Legacy mixte (nouvelle fixture : vidéo 429, playlist officielle OK) :
	// repli vidéo par branche, ordre legacy conservé (playlists d'abord).
	const mixed = fourHundredTwentyNineFixture({ playlistStatus: 200 });
	const legacy = await mixed.request('Daft Punk');
	assert.equal(legacy.statusCode, 200);
	assert.deepEqual(legacy.body.items.map(item => item.snippet.title),
		['Playlist officielle', 'Vidéo invitée']);
	assert.equal(mixed.officialCalls.length, 2, 'video + playlist official calls, no retry');
	// Fiche chaîne : vidéos 429 → page publique parsée (avec métadonnées).
	const channel = await request.raw({ channelId: 'UC' + 'c'.repeat(22) });
	assert.equal(channel.statusCode, 200);
	assert.deepEqual(channel.body.items.map(item => item.id.videoId), ['lmnopqrstuv']);
	assert.equal(channel.body.channel.name, 'Chaîne invitée');
});

test('official errors other than 429 stay failures and successes never reach the guest mode', async () => {
	// 403 : pas de repli visiteur, 502.
	const forbidden = await harness({ fetchImpl: async () => new Response('forbidden', { status: 403 }) })('X', 'video');
	assert.equal(forbidden.statusCode, 502);
	// Succès : aucun appel visiteur.
	const officialCalls = [];
	const success = await harness({ fetchImpl: async url => {
		const href = typeof url === 'string' ? url : url.href;
		officialCalls.push(href);
		return new Response(JSON.stringify({ items: [{ id: { kind: 'youtube#video', videoId: 'official01' },
			snippet: { title: 'Vidéo officielle' } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
	} })('X', 'video');
	assert.equal(success.statusCode, 200);
	assert.equal(success.body.items[0].snippet.title, 'Vidéo officielle');
	assert.ok(officialCalls.every(url => url.startsWith('https://www.googleapis.com/')),
		'a successful official search never reaches the guest mode');
});

test('the channel guest fallback uses two bounded searches with exact-id proof when the videos page redirects', async () => {
	const channelId = 'UC' + 'f'.repeat(22);
	const foreignId = 'UC' + '9'.repeat(22);
	const videoRenderer = (videoId, title, browseId) => ({ videoRenderer: {
		videoId, title: { runs: [{ text: title }] },
		ownerText: { runs: [{ text: 'Une chaîne',
			...(browseId ? { navigationEndpoint: { browseEndpoint: { browseId } } } : {}) }] }
	} });
	const channelRenderer = browseId => ({ channelRenderer: { channelId: browseId,
		title: { simpleText: browseId === channelId ? 'DiGiDiX' : 'Autre chaîne' },
		thumbnail: { thumbnails: [{ url: 'https://yt3.ggpht.com/digidix.jpg', width: 160 }] } } });
	// La page /videos renvoie une redirection consent (302) : échec attendu.
	const consentPage = new Response('', { status: 302 });
	let channelSearches = 0, videoSearches = 0, channelPageFetches = 0;
	const page = resultsPageHtml();
	const fetchImpl = async (url, init) => {
		const href = typeof url === 'string' ? url : url.href;
		if (href.startsWith('https://www.youtube.com/channel/')) {
			channelPageFetches++;
			return consentPage;
		}
		if (href.startsWith('https://www.youtube.com/results')) {
			return new Response(page, { status: 200, headers: { 'content-type': 'text/html' } });
		}
		if (href.startsWith('https://www.youtube.com/youtubei/v1/search')) {
			const payload = JSON.parse(init.body);
			const body = payload.params === 'EgIQAg%3D%3D'
				? innertubePage([channelRenderer(channelId), channelRenderer(foreignId)])
				: innertubePage([
					videoRenderer('abcdefghijk', 'Vidéo DiGiDiX un', channelId),
					videoRenderer('lmnopqrstuv', 'Vidéo DiGiDiX deux', channelId),
					videoRenderer('yzabcdefghi', 'Vidéo autre chaîne', foreignId),
					// Vrai doublon : même identifiant que le premier.
					videoRenderer('abcdefghijk', 'Vidéo DiGiDiX un (doublon)', channelId),
					videoRenderer('vwxyzabcde', 'Sans preuve', '')
				]);
			if (payload.params === 'EgIQAg%3D%3D') channelSearches++;
			else videoSearches++;
			return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
		}
		throw new Error('unexpected external call: ' + href);
	};
	const request = harness({ apiKey: '', fetchImpl });
	const res = await request.raw({ channelId });
	assert.equal(res.statusCode, 200);
	assert.equal(channelPageFetches, 1, 'the videos page is tried once');
	assert.equal(channelSearches, 1, 'at most one channel search');
	assert.equal(videoSearches, 1, 'at most one video search');
	// Preuve d'appartenance stricte : seule la chaîne exacte, dédup par vidéo,
	// jamais la vidéo d'une autre chaîne ni celle sans preuve.
	assert.deepEqual(res.body.items.map(item => item.id.videoId), ['abcdefghijk', 'lmnopqrstuv']);
	// Nom et avatar réels venant de l'item chaîne exact normalisé.
	assert.equal(res.body.channel.name, 'DiGiDiX');
	assert.equal(res.body.channel.avatar, 'https://yt3.ggpht.com/digidix.jpg');
	assert.equal(res.body.searchFallback, true, 'the fallback is announced additively');
	// Chaîne inconnue du moteur : 502 honnête.
	const unknown = await harness({ apiKey: '', fetchImpl: async url => {
		const href = typeof url === 'string' ? url : url.href;
		if (href.startsWith('https://www.youtube.com/channel/')) return new Response('', { status: 302 });
		if (href.startsWith('https://www.youtube.com/results')) {
			return new Response(page, { status: 200, headers: { 'content-type': 'text/html' } });
		}
		if (href.startsWith('https://www.youtube.com/youtubei/v1/search')) {
			return new Response(JSON.stringify(innertubePage([channelRenderer(foreignId)])),
				{ status: 200, headers: { 'content-type': 'application/json' } });
		}
		throw new Error('unexpected external call: ' + href);
	} }).raw({ channelId: 'UC' + 'e'.repeat(22) });
	assert.equal(unknown.statusCode, 502);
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
