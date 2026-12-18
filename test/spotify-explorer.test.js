import test from 'node:test';
import assert from 'node:assert/strict';
import { createSpotifyExplorer, mixTitlesSpotifyFirst, orderMixedByRelevance, collectSoundCloudArtistEntries, collectYoutubeArtistEntries } from '../src/spotify-explorer.js';
import { normalizeMusicText } from '../src/client-utils.js';

test('mixed titles list Spotify first, then alternate YouTube/SoundCloud with Spotify winning duplicates', () => {
	const spotifyNodes = [{ title: 'Duplicata' }, { title: 'Titre Spotify' }];
	const mixed = mixTitlesSpotifyFirst(
		spotifyNodes,
		[
			// YouTube : un doublon du titre Spotify, puis deux titres propres.
			[{ title: 'Duplicata youtube' }, { title: 'Clip YouTube A' }, { title: 'Clip YouTube B' }],
			// SoundCloud : un doublon, puis un titre propre.
			[{ title: 'Duplicata  SoundCloud' }, { title: 'Reprise SoundCloud' }]
		],
		// Clé façon mixedTitleKey : normalisation texte (casse/espaces).
		node => node.title.toLowerCase().replace(/\s+/g, ' ').replace(/(youtube|soundcloud)$/g, '').trim()
	);
	assert.deepEqual(mixed.map(node => node.title), [
		'Duplicata',
		'Titre Spotify',
		'Clip YouTube A',
		'Reprise SoundCloud',
		'Clip YouTube B'
	]);
});

test('relevance ordering surfaces the requested term (title or artist) before approximations, stably', () => {
	// Recherche « 7darzh » : une page entière de résultats Spotify proches
	// sans le mot demandé ne doit plus masquer le match SoundCloud.
	const approximative = Array.from({ length: 12 }, (_, index) => ({
		title: `Proche ${index}`, artist: 'Autre'
	}));
	const soundcloudMatch = { title: 'Sans le mot', artist: '7darzh Officiel' };
	const candidates = [...approximative, soundcloudMatch]; // Spotify d'abord
	const ordered = orderMixedByRelevance(candidates,
		node => normalizeMusicText(`${node.title} ${node.artist}`).includes('7darzh'));
	assert.equal(ordered[0], soundcloudMatch, 'the textual match comes first');
	assert.deepEqual(ordered.slice(1), approximative, 'stable order kept at equal relevance; nothing dropped');
});

test('dedup runs after relevance: an off-topic homonym never masks the real match', () => {
	const spotifyOffTopic = { title: 'Doublon', artist: 'Autre' };
	const soundcloudReal = { title: 'Doublon', artist: '7darzh' };
	const ordered = orderMixedByRelevance([spotifyOffTopic, soundcloudReal],
		node => normalizeMusicText(`${node.title} ${node.artist}`).includes('7darzh'));
	assert.equal(ordered[0], soundcloudReal);
	const seen = new Set();
	const kept = [];
	for (const node of ordered) {
		const key = normalizeMusicText(node.title);
		if (seen.has(key)) continue;
		seen.add(key);
		kept.push(node);
	}
	assert.deepEqual(kept, [soundcloudReal], 'the SoundCloud match wins the dedup');
});

test('at equal relevance, Spotify wins the dedup', () => {
	const spotifyMatch = { title: 'Titre', artist: '7darzh' };
	const soundcloudMatch = { title: 'Titre', artist: '7darzh' };
	const ordered = orderMixedByRelevance([spotifyMatch, soundcloudMatch],
		node => normalizeMusicText(`${node.title} ${node.artist}`).includes('7darzh'));
	const seen = new Set();
	const kept = [];
	for (const node of ordered) {
		const key = normalizeMusicText(node.title);
		if (seen.has(key)) continue;
		seen.add(key);
		kept.push(node);
	}
	assert.deepEqual(kept, [spotifyMatch]);
});

test('real textual matches drop approximations; no real match keeps the full fallback', () => {
	const real = [{ title: '7darzh live' }, { title: 'remix 7darzh' }];
	const approximations = Array.from({ length: 12 }, (_, index) => ({ title: `Proche ${index}` }));
	const tokens = ['7darzh'];
	const matches = node => normalizeMusicText(node.title).includes('7darzh');
	// Même pipeline que mixExternalIntoTitles : tri, filtre réel avec repli,
	// dédup.
	const pipeline = nodes => {
		const ordered = orderMixedByRelevance(nodes, matches);
		const real = tokens.length ? ordered.filter(matches) : ordered;
		const selected = real.length ? real : ordered;
		const seen = new Set();
		const mixed = [];
		for (const node of selected) {
			const key = node.title;
			if (seen.has(key)) continue;
			seen.add(key);
			mixed.push(node);
		}
		return mixed;
	};
	assert.deepEqual(pipeline([...real, ...approximations]).map(node => node.title),
		['7darzh live', 'remix 7darzh'],
		'approximations leave the list once a real match exists');
	assert.equal(pipeline(approximations).length, 12,
		'no real match falls back to the full ordered list');
});

test('YouTube artist entries derive from real channels, video fallback is account-only', () => {
	const channel = { id: { kind: 'youtube#channel', channelId: 'UC' + 'a'.repeat(22) },
		snippet: { title: 'DiGiDiX', thumbnails: { medium: { url: 'https://yt3.ggpht.com/avatar.jpg' } } } };
	const videoCard = button => ({
		querySelector: selector => selector === '[data-channel-profile]' ? button : null
	});
	const cards = [
		channel,                                                     // photo réelle, premier gagne
		{ id: { kind: 'youtube#channel', channelId: 'UC' + 'a'.repeat(22) },
			snippet: { title: 'DiGiDiX', thumbnails: {} } },   // même chaîne → dédup
		{ id: { kind: 'youtube#channel', channelId: 'NOTAVALIDCHANNEL' }, snippet: { title: 'Invalide' } }
	].filter(Boolean);
	const entries = collectYoutubeArtistEntries(cards, [
		videoCard({ dataset: { channelProfile: 'UC' + 'b'.repeat(22), channelTitle: 'DiGiDiX' } })
	], ['digidix']);
	assert.deepEqual(entries, [{
		channelId: 'UC' + 'a'.repeat(22), name: 'DiGiDiX', thumbnail: 'https://yt3.ggpht.com/avatar.jpg'
	}], 'validated UC, real channel photo, dedup by UC');
	// Sans résultat chaîne : repli vidéos — compte seul, jamais miniature vidéo.
	const fallback = collectYoutubeArtistEntries([], [
		videoCard({ dataset: { channelProfile: 'UC' + 'b'.repeat(22), channelTitle: 'DiGiDiX' } }),
		videoCard({ dataset: { channelProfile: 'UC' + 'z'.repeat(22), channelTitle: 'Autre' } })
	], ['digidix']);
	assert.deepEqual(fallback, [{ channelId: 'UC' + 'b'.repeat(22), name: 'DiGiDiX', thumbnail: '' }]);
	// Nom hors requête : rien.
	assert.deepEqual(collectYoutubeArtistEntries([channel], [], ['introuvable']), []);
});

test('SoundCloud artist entries derive from name-matching cards only, deduplicated by profile slug', () => {
	const button = (url, label) => ({ dataset: { soundcloudArtistUrl: url }, textContent: label });
	const card = (buttons, artist) => ({
		querySelectorAll: () => buttons,
		querySelector: selector => ({
			'.spotify-track-title, .track-title': { textContent: '7darzh' },
			'.spotify-track-artist, .youtube-channel': { textContent: artist }
		}[selector] || null)
	});
	const cards = [
		card([button('https://soundcloud.com/7darzh/track-a', '7darzh')], '7darzh'),
		card([button('https://soundcloud.com/7darzh/track-b', '7darzh')], '7darzh'),
		card([button('https://soundcloud.com/other/track', 'Autre')], 'Autre'),
		card([button('https://soundcloud.com/bad', '7darzh')], '7darzh')
	];
	const entries = collectSoundCloudArtistEntries(cards, ['7darzh']);
	assert.deepEqual(entries.map(entry => entry.slug), ['7darzh'],
		'name must count, invalid permalinks skipped, deduplicated by profile slug');
	assert.deepEqual(collectSoundCloudArtistEntries(cards, []).map(entry => entry.slug),
		['7darzh', 'other'], 'no query keeps every derived entry');
	assert.deepEqual(collectSoundCloudArtistEntries(cards, ['7darzh'])[0], {
		permalink: 'https://soundcloud.com/7darzh/track-a', slug: '7darzh', label: '7darzh'
	});
});

const tracks = (start, count) => Array.from({ length: count }, (_, index) => ({
	track: { id: `track${start + index}`, name: `Titre ${start + index}`, artists: [] }
}));

function harness(playlist, pages = [], callbacks = {}) {
	const elements = new Map();
	const requests = [];
	const root = {
		defaultView: callbacks.clientWindow,
		classList: { toggle() {} },
		listeners: {},
		addEventListener(type, handler) { this.listeners[type] = handler; },
		querySelectorAll: () => [],
		querySelector(selector) {
			if (!elements.has(selector)) elements.set(selector, {
				value: 'playlist123456789', innerHTML: '', textContent: '',
				scrollTop: 0, scrollHeight: 5000, clientHeight: 500,
				classList: { toggle() {} }, listeners: {},
				addEventListener(type, handler) { this.listeners[type] = handler; }
			});
			return elements.get(selector);
		}
	};
	const explorer = createSpotifyExplorer({
		...callbacks,
		root, escapeHtml: String, playlistEntries: () => [],
		apiErrorMessage: () => 'Erreur simulee',
		apiFetch: callbacks.apiFetch || (async (url, method, body) => {
			requests.push(body);
			return body.action === 'playlist' ? { data: playlist } : pages.shift();
		})
	});
	explorer.init();
	const results = root.querySelector('[data-spotify-results]');
	return {
		requests, results,
		openTrackArtist: artist => explorer.openTrackArtist(artist),
		connect: () => explorer.refreshConnection(),
		filter: value => { root.querySelector('[data-spotify-search-filter]').value = value; },
		search: query => {
			if (query !== undefined) root.querySelector('[data-spotify-search-input]').value = query;
			return root.querySelector('[data-spotify-search-form]').listeners.submit({ preventDefault() {} });
		},
		me: () => root.querySelector('[data-spotify-me]').listeners.click(),
		refreshAccount: () => explorer.refreshAccountState(),
		reset: () => explorer.reset(),
		browserTitle: root.querySelector('[data-spotify-browser-title]'),
		browserCopy: root.querySelector('[data-spotify-browser-copy]'),
		browserStatus: root.querySelector('[data-spotify-browser-status]'),
		click: (selector, dataset = {}) => results.listeners.click({ target: { closest: value => value === selector ? { dataset } : null } }),
		artist: id => results.listeners.click({ target: { closest: selector => selector === '[data-entity-type][data-entity-id]'
			? { dataset: { entityType: 'artist', entityId: id } } : null } }),
		status: root.querySelector('[data-spotify-status]'),
		count: () => (results.innerHTML.match(/class="spotify-track-row"/g) || []).length,
		open: () => root.querySelector('[data-spotify-playlist-open-form]').listeners.submit({ preventDefault() {} }),
		more: () => {
			results.scrollTop = results.scrollHeight - results.clientHeight;
			return root.listeners.wheel({ deltaY: 100 });
		},
		scroll: top => {
			results.scrollTop = top;
			return root.listeners.scroll({ target: results });
		},
		wheel: deltaY => root.listeners.wheel({ deltaY }),
		touch: (startY, endY) => {
			root.listeners.touchstart({ touches: [{ clientY: startY }] });
			return root.listeners.touchmove({ touches: [{ clientY: endY }] });
		},
		play: () => results.listeners.click({ target: { closest: selector => selector === '[data-play-current]' ? {} : null } })
	};
}

test('bridge artist portraits are completed by matching IDs without replacing bridge results', async () => {
	const images = [{ url: 'https://example.test/portrait.jpg' }];
	const relatedImages = [{ url: 'https://example.test/related.jpg' }];
	const existingImages = [{ url: 'https://example.test/existing.jpg' }];
	const artist = { id: 'artist12345', name: 'Bridge artist' };
	const existing = { id: 'existing12345', name: 'Already pictured', images: existingImages };
	const search = { artists: { items: [artist, existing], total: 2 }, playlists: { items: [{ id: 'playlist12345', name: 'Bridge playlist' }] } };
	const detail = { artist, related_artists: [{ id: 'related12345', name: 'Bridge related' }], albums: [{ id: 'album12345', name: 'Bridge album' }] };
	const h = harness(null, [
		{ data: { artists: { items: [{ ...artist, name: 'Public name', images }, { ...existing, images }], total: 2 } } },
		{ data: { artist: { ...artist, name: 'Public name', images }, related_artists: [{ id: 'related12345', images: relatedImages }] } }
	], { browserBridge: {
		status: async () => ({ installed: true, authenticated: true, tokenCaptured: true }),
		search: async () => search, getArtist: async () => detail
	} });
	await h.connect();
	await h.search();
	assert.match(h.results.innerHTML, /portrait\.jpg/);
	assert.match(h.results.innerHTML, /existing\.jpg/);
	assert.match(h.results.innerHTML, /Bridge playlist/);
	assert.doesNotMatch(h.results.innerHTML, /Public name/);
	await h.artist(artist.id);
	assert.match(h.results.innerHTML, /spotify-hero-cover artist.*portrait\.jpg/);
	assert.match(h.results.innerHTML, /related\.jpg/);
	assert.match(h.results.innerHTML, /Bridge related/);
	assert.match(h.results.innerHTML, /Bridge album/);
	assert.deepEqual(h.requests.map(body => body.action), ['search', 'artist']);
	assert.equal(artist.images, undefined, 'bridge objects are not mutated');
});

test('portrait enrichment is optional and skips artists already carrying images', async () => {
	const artist = { id: 'artist12345', name: 'Bridge artist' };
	const search = { artists: { items: [artist], total: 1 } };
	const h = harness(null, [null], { browserBridge: {
		status: async () => ({ installed: true, authenticated: true, tokenCaptured: true }),
		search: async () => search
	} });
	await h.connect();
	await h.search();
	assert.match(h.results.innerHTML, /Bridge artist/);
	assert.equal(h.status.textContent, '');
	assert.equal(h.requests.length, 1);
	search.artists.items = [{ ...artist, images: [{ url: 'https://example.test/portrait.jpg' }] }];
	await h.search();
	assert.equal(h.requests.length, 1, 'no supplementary request when the bridge includes portraits');
});

test('large complete playlists render 50 tracks at a time without fetching again', async () => {
	const h = harness({ id: 'playlist123456789', tracks: { items: tracks(0, 123), total: 123, next: null } });
	await h.open();
	assert.equal(h.count(), 50);
	assert.match(h.results.innerHTML, /data-playlist-scroll-hint/);
	assert.doesNotMatch(h.results.innerHTML, /data-load-more-playlist/);
	await h.more();
	assert.equal(h.count(), 100);
	await h.more();
	assert.equal(h.count(), 123);
	assert.doesNotMatch(h.results.innerHTML, /data-playlist-scroll-hint/);
	assert.equal(h.requests.length, 1);
	await h.open();
	assert.equal(h.count(), 50);
});

test('only downward scrolling near the end reveals more tracks, including touch at the boundary', async () => {
	const h = harness({ id: 'playlist123456789', tracks: { items: tracks(0, 123), total: 123, next: null } });
	await h.open();
	await h.scroll(3000);
	await h.wheel(100);
	assert.equal(h.count(), 50);
	await h.scroll(4450);
	assert.equal(h.count(), 100);
	assert.equal(h.results.scrollTop, 4450);
	await h.scroll(4430);
	await h.wheel(-100);
	await h.touch(100, 150);
	assert.equal(h.count(), 100);
	await h.touch(150, 100);
	assert.equal(h.count(), 123);
	await h.more();
	assert.equal(h.count(), 123);
	assert.equal(h.requests.length, 1);
});

test('repeated scroll gestures during a pending page issue only one request', async () => {
	let resolvePage;
	const page = new Promise(resolve => { resolvePage = resolve; });
	const h = harness({ id: 'playlist123456789', tracks: { items: tracks(0, 50), total: 51, next: 50 } }, [page]);
	await h.open();
	const pending = h.more();
	await h.more();
	await h.touch(150, 100);
	assert.equal(h.requests.length, 2);
	resolvePage({ data: { items: tracks(50, 1), total: 51, next: null } });
	await pending;
	assert.equal(h.count(), 51);
});

test('playing a Spotify playlist fetches every remaining page without importing it', async () => {
	const played = [];
	const firstPage = tracks(0, 50);
	firstPage[0].track.duration_ms = 180000;
	const h = harness({ id: 'playlist123456789', tracks: { items: firstPage, total: 101, next: 50 } }, [
		{ data: { items: tracks(50, 50), total: 101, next: 100 } },
		{ data: { items: tracks(100, 1), total: 101, next: null } }
	], { playCollection: collection => played.push(collection) });
	await h.open();
	await h.play();
	assert.equal(played.length, 1);
	assert.equal(played[0].length, 101);
	assert.equal(played[0][0].duration_ms, 180000);
	assert.equal(played[0][100].title, 'Titre 100');
	assert.deepEqual(h.requests.map(request => request.action), ['playlist', 'playlist_tracks', 'playlist_tracks']);
});

test('a page failure prevents partial Spotify playlist playback and can be retried', async () => {
	const played = [];
	const h = harness({ id: 'playlist123456789', tracks: { items: tracks(0, 50), total: 51, next: 50 } }, [
		null, { data: { items: tracks(50, 1), total: 51, next: null } }
	], { playCollection: collection => played.push(collection) });
	await h.open();
	await h.play();
	assert.equal(played.length, 0);
	await h.play();
	assert.equal(played[0].length, 51);
	assert.deepEqual(h.requests.slice(1).map(request => request.offset), [50, 50]);
});

test('pagination uses the server cursor even when unavailable tracks were filtered', async () => {
	const h = harness({ id: 'playlist123456789', tracks: { items: tracks(0, 49), total: 101, next: 50 } }, [
		{ data: { items: tracks(50, 50), total: 101, next: 100 } },
		{ data: { items: tracks(100, 1), total: 101, next: null } }
	]);
	await h.open();
	await h.more();
	assert.equal(h.count(), 99);
	assert.equal(h.requests[1].offset, 50);
	assert.equal(h.requests[1].limit, 50);
	await h.more();
	assert.equal(h.requests[2].offset, 100);
	assert.equal(h.count(), 100);
	assert.doesNotMatch(h.results.innerHTML, /data-playlist-scroll-hint/);
});

test('failed page requests preserve tracks and allow retrying the same page', async () => {
	const h = harness({ id: 'playlist123456789', tracks: { items: tracks(0, 50), total: 51, next: 50 } }, [
		null, { data: { items: tracks(50, 1), total: 51, next: null } }
	]);
	await h.open();
	await h.more();
	assert.equal(h.count(), 50);
	await h.more();
	assert.equal(h.count(), 51);
	assert.deepEqual(h.requests.slice(1).map((request) => request.offset), [50, 50]);
});

test('artist navigation opens albums and imports an album in batches', async () => {
	const elements = new Map();
	const requests = [];
	const root = {
		classList: { toggle() {} }, querySelectorAll: () => [],
		querySelector(selector) {
			if (!elements.has(selector)) elements.set(selector, {
				value: '', innerHTML: '', textContent: '', hidden: false, disabled: false,
				classList: { toggle() {} }, listeners: {}, setAttribute() {},
				addEventListener(type, handler) { this.listeners[type] = handler; }
			});
			return elements.get(selector);
		}
	};
	const artist = { artist: { id: 'artist12345', name: 'Artiste test' }, top_tracks: [], related_artists: [],
		albums: [{ id: 'album123456', name: 'Album test', artists: [{ id: 'artist12345', name: 'Artiste test' }] }] };
	const album = { id: 'album123456', external_urls: { spotify: 'https://open.spotify.com/album/album123456' }, tracks: { items:
			Array.from({ length: 51 }, (_, index) => ({ id: `track${100000 + index}`, name: `Titre ${index + 1}`,
				artists: [{ id: 'artist12345', name: 'Artiste test' }] })) } };
	const explorer = createSpotifyExplorer({
		root, escapeHtml: String, playlistEntries: () => [], apiErrorMessage: () => 'Erreur',
		openAddModal() {}, showNotice() {},
		apiFetch: async (url, method, body) => {
			requests.push({ url, method, body });
			if (url === '/spotify_test') return { data: body.action === 'artist' ? artist : album };
			if (url === '/spotify_import_browser_playlist') return { playlist: body.playlist, count: body.items.length };
			if (url === '/playlist_summaries') return {};
			return null;
		}
	});
	explorer.init();
	const results = root.querySelector('[data-spotify-results]');
	const entityTarget = (type, id) => ({ closest(selector) {
		if (selector === '[data-entity-type][data-entity-id]') return { dataset: { entityType: type, entityId: id } };
		return null;
	} });
	await results.listeners.click({ target: entityTarget('artist', 'artist12345') });
	assert.match(results.innerHTML, /Albums et singles/);
	assert.match(results.innerHTML, /data-entity-type="album"/);
	await results.listeners.click({ target: entityTarget('album', 'album123456') });
	assert.match(results.innerHTML, /Importer l'album/);
	assert.match(results.innerHTML, /Album test/);
	assert.equal((results.innerHTML.match(/class="spotify-track-row"/g) || []).length, 51);
	await results.listeners.click({ target: { closest(selector) { return selector === '[data-import-current]' ? {} : null; } } });
	const imported = requests.filter((request) => request.url === '/spotify_import_browser_playlist');
	assert.deepEqual(imported.map((request) => request.body.items.length), [50, 1]);
	assert.deepEqual(imported.map((request) => request.body.playlist), ['Album test', 'Album test']);
	assert.equal(imported[1].body.items[0].title, 'Titre 51');
	assert.deepEqual(requests.filter((request) => request.url === '/spotify_test').map((request) => request.body.action), ['artist', 'album']);
});

test('authenticated browser bridge handles search and album without using the backend', async () => {
	const elements = new Map();
	const backendRequests = [];
	const bridgeCalls = [];
	const root = {
		classList: { toggle() {} }, querySelectorAll: () => [],
		querySelector(selector) {
			if (!elements.has(selector)) elements.set(selector, {
				value: '', innerHTML: '', textContent: '', hidden: false, disabled: false,
				classList: { toggle() {} }, listeners: {}, setAttribute() {},
				addEventListener(type, handler) { this.listeners[type] = handler; }
			});
			return elements.get(selector);
		}
	};
	const albumSummary = {
		id: 'album123456', name: 'Album personnel', artists: [], images: [],
		external_urls: { spotify: 'https://open.spotify.com/album/album123456' }
	};
	const browserBridge = {
		async status() { return { installed: true, tokenCaptured: true, authenticated: true }; },
		async search(query) {
			bridgeCalls.push(['search', query]);
			return {
				tracks: { items: [], total: 0 }, playlists: { items: [], total: 0 },
				albums: { items: [albumSummary], total: 1 }, artists: { items: [], total: 0 }
			};
		},
		async getAlbum(id) {
			bridgeCalls.push(['album', id]);
			return { ...albumSummary, tracks: { items: [{ id: 'track123456', name: 'Titre personnel', artists: [] }] } };
		},
		async getArtist() { throw new Error('unused'); },
		async getPlaylists() { return { items: [] }; },
		async getPlaylist() { throw new Error('unused'); },
		async openSpotify() {}
	};
	const explorer = createSpotifyExplorer({
		root, browserBridge, escapeHtml: String, playlistEntries: () => [], apiErrorMessage: () => 'Erreur',
		apiFetch: async (url, method, body) => {
			backendRequests.push({ url, method, body });
			if (url === '/playlist_summaries') return {};
			throw new Error('backend Spotify request must not run');
		}
	});
	await explorer.activate();
	root.querySelector('[data-spotify-search-input]').value = 'Recherche personnelle';
	await root.querySelector('[data-spotify-search-form]').listeners.submit({ preventDefault() {} });
	const results = root.querySelector('[data-spotify-results]');
	await results.listeners.click({ target: { closest(selector) {
		if (selector === '[data-entity-type][data-entity-id]') {
			return { dataset: { entityType: 'album', entityId: 'album123456' } };
		}
		return null;
	} } });

	assert.deepEqual(bridgeCalls, [
		['search', 'Recherche personnelle'],
		['album', 'album123456']
	]);
	assert.deepEqual(backendRequests.map((request) => request.url), ['/playlist_summaries']);
	assert.match(results.innerHTML, /Titre personnel/);
});


test('Spotify failures hide technical details and result clicks remain retryable', async () => {
	const h = harness(null);
	await h.open();
	assert.match(h.status.textContent, /Réessaie/);
	assert.doesNotMatch(h.status.textContent, /Erreur simulee/);
	const click = () => h.results.listeners.click({
		target: { closest: selector => selector === '[data-entity-type][data-entity-id]'
			? { dataset: { entityType: 'album', entityId: 'synthetic' } } : null }
	});
	await assert.doesNotReject(click);
	assert.match(h.status.textContent, /Réessaie/);
	await assert.doesNotReject(click);
});

test('artist navigation resolves YouTube metadata uniquely through Spotify and asks on ambiguous matches', async () => {
    const artist = { id: 'A'.repeat(22), name: 'Artiste', images: [{ url: 'portrait.jpg' }] };
    const h = harness(null, [
        { data: { tracks: { items: [{ name: 'Titre', artists: [artist] }] } } },
        { data: { artist, top_tracks: [], albums: [], related_artists: [] } }
    ]);
    await h.openTrackArtist({ name: 'Artiste', title: 'Titre' });
    assert.deepEqual(h.requests.map(request => request.action), ['search', 'artist']);
    assert.equal(h.requests[1].id, artist.id);
    assert.match(h.results.innerHTML, /Artiste/);
    const ambiguous = harness(null, [{ data: { tracks: { items: [
        { id: '1', name: 'Titre', artists: [artist] },
        { id: '2', name: 'Titre', artists: [{ ...artist, id: 'B'.repeat(22) }] }
    ] } } }, { data: { artists: { items: [artist, { ...artist, id: 'B'.repeat(22) }] } } }]);
    await ambiguous.openTrackArtist({ name: 'Artiste', title: 'Titre' });
    assert.deepEqual(ambiguous.requests.map(request => request.action), ['search', 'search']);
    assert.match(ambiguous.status.textContent, /incertaine/);
});

test('YouTube artist navigation finds Zamdane by name when the video title differs from Spotify', async () => {
    const artist = { id: 'Z'.repeat(22), name: 'Zamdane' };
    const h = harness(null, [
        { data: { tracks: { items: [{ name: 'Titre studio', artists: [artist] }] } } },
        { data: { artists: { items: [{ id: 'O'.repeat(22), name: 'Autre artiste' }, artist] } } },
        { data: { artist, top_tracks: [], albums: [], related_artists: [] } }
    ]);
    await h.openTrackArtist({ name: 'zamdane', title: 'Titre du clip feat. invité' });
    assert.deepEqual(h.requests.map(request => request.action), ['search', 'search', 'artist']);
    assert.equal(h.requests[1].query, 'zamdane');
    assert.equal(h.requests[2].id, artist.id);
});

test('a late Spotify search cannot replace the newer results', async () => {
    const pending = [];
    const h = harness(null, [], { apiFetch: () => new Promise(resolve => pending.push(resolve)) });
    const old = h.search('old');
    const recent = h.search('recent');
    pending[1]({ data: { tracks: { items: [{ id: 'new123456789', name: 'New result', artists: [] }] } } });
    await recent;
    pending[0]({ data: { tracks: { items: [{ id: 'old123456789', name: 'Old result', artists: [] }] } } });
    await old;
    assert.match(h.results.innerHTML, /New result/);
    assert.doesNotMatch(h.results.innerHTML, /Old result/);
});

test('changing accounts clears personal Spotify data and ignores an in-flight response', async () => {
    let user = { id: 'alice' }, resolve;
    const h = harness(null, [], { getCurrentUser: () => user, browserBridge: {
        status: async () => ({ installed: true, authenticated: true, tokenCaptured: true }),
        getPlaylists: () => new Promise(done => { resolve = done; })
    } });
    const loading = h.me();
    while (!resolve) await Promise.resolve();
    user = null; h.refreshAccount();
    user = { id: 'bob' }; h.refreshAccount();
    resolve({ items: [{ id: 'private123456789', name: 'Private Alice playlist' }] });
    await loading;
    assert.equal(h.results.innerHTML, '');
    assert.doesNotMatch(h.results.innerHTML, /Private Alice/);
});

test('an account reset invalidates requests even when the same user signs in again', async () => {
    let resolve;
    const h = harness(null, [], { getCurrentUser: () => ({ id: 'alice' }),
        apiFetch: () => new Promise(done => { resolve = done; }) });
    const loading = h.search('before logout');
    h.reset();
    resolve({ data: { tracks: { items: [{ id: 'old123456789', name: 'Old account request', artists: [] }] } } });
    await loading;
    assert.equal(h.results.innerHTML, '');
});

test('a batch import stops when the YouPlayer account changes', async () => {
    let user = { id: 'alice' }, resolveBatch;
    const writes = [];
    const h = harness(null, [], { getCurrentUser: () => user, apiFetch: async (url, _method, body) => {
        if (url === '/spotify_test') return { data: { id: 'album123456789', name: 'Album',
            external_urls: { spotify: 'https://open.spotify.com/album/album123456789' },
            tracks: { items: tracks(0, 101).map(item => item.track) } } };
        if (url === '/spotify_import_browser_playlist') {
            writes.push({ user: user.id, count: body.items.length });
            return new Promise(done => { resolveBatch = done; });
        }
        return [];
    } });
    await h.click('[data-entity-type][data-entity-id]', { entityType: 'album', entityId: 'album123456789' });
    const importing = h.click('[data-import-current]');
    assert.equal(writes.length, 1);
    user = { id: 'bob' }; h.refreshAccount();
    resolveBatch({ playlist: 'album.json', count: 50 });
    await importing;
    assert.deepEqual(writes, [{ user: 'alice', count: 50 }]);
    assert.equal(h.results.innerHTML, '');
});

test('a failed status check is unavailable rather than an absent extension', async () => {
    const h = harness(null, [], { browserBridge: { status: async () => { throw new Error('timeout'); } } });
    await h.connect();
    assert.equal(h.browserStatus.textContent, 'Indisponible');
    assert.match(h.browserCopy.textContent, /Réessaie/);
    assert.doesNotMatch(h.browserTitle.textContent, /Installe/);
});

test('the Android client explains its embedded Spotify connection without an extension install', async () => {
    const h = harness(null, [], { clientWindow: { YouPlayerAndroid: {} }, browserBridge: {
        status: async () => ({ installed: true, authenticated: false, tokenCaptured: false })
    } });
    await h.connect();
    assert.match(h.browserCopy.textContent, /écran Spotify intégré/);
    assert.doesNotMatch(h.browserTitle.textContent, /Installe/);
});

const searchTracks = count => Array.from({ length: count }, (_, index) => ({
	id: `searchtrack${index}`,
	name: `Titre ${index + 1}`,
	artists: []
}));

const searchPageFixture = { data: {
	tracks: { items: searchTracks(12), total: 12 },
	artists: { items: [{ id: 'artist11111', name: 'Un artiste' }] },
	playlists: { items: [{ id: 'playlist1111', name: 'Une playlist' }] },
	albums: { items: [{ id: 'album111111', name: 'Un album' }] }
} };

test('search keeps the full rendering by default and falls back to Tout on unknown filters', async () => {
	const h = harness(null, [searchPageFixture, searchPageFixture]);
	await h.search();
	assert.match(h.results.innerHTML, /Meilleurs résultats/);
	assert.match(h.results.innerHTML, /Albums/);
	assert.match(h.results.innerHTML, /Une playlist/);
	assert.deepEqual(h.requests[0], { action: 'search', query: 'playlist123456789', limit: 16 }, 'the request payload stays untouched');
	h.filter('unexpected');
	await h.search();
	assert.match(h.results.innerHTML, /Meilleurs résultats/, 'unknown values fall back to the full rendering');
});

test('search categories render only their section with every fetched result', async () => {
	const h = harness(null, [searchPageFixture, searchPageFixture, searchPageFixture]);
	h.filter('tracks');
	await h.search();
	assert.equal(h.count(), 12, 'a track search shows every fetched track, not the mixed top 10');
	assert.doesNotMatch(h.results.innerHTML, /Meilleurs résultats/);
	assert.doesNotMatch(h.results.innerHTML, /Une playlist/);
	h.filter('artists');
	await h.search();
	assert.match(h.results.innerHTML, /Un artiste/);
	assert.doesNotMatch(h.results.innerHTML, /spotify-track-row/);
	h.filter('playlists');
	await h.search();
	assert.match(h.results.innerHTML, /Une playlist/);
	assert.doesNotMatch(h.results.innerHTML, /Un artiste/);
	assert.equal(h.requests.length, 3);
	for (const request of h.requests) {
		assert.deepEqual(request, { action: 'search', query: 'playlist123456789', limit: 16 });
	}
});

test('empty categories show a clear inline message', async () => {
	const artistsOnly = { data: { artists: { items: [{ id: 'artist11111', name: 'Un artiste' }] } } };
	const h = harness(null, [artistsOnly, artistsOnly]);
	h.filter('tracks');
	await h.search();
	assert.match(h.results.innerHTML, /Aucun titre ne correspond/);
	assert.doesNotMatch(h.results.innerHTML, /spotify-track-row/);
	h.filter('playlists');
	await h.search();
	assert.match(h.results.innerHTML, /Aucune playlist ne correspond/);
});

test('openTrackArtist keeps its own unfiltered fallback rendering', async () => {
    const artist = { id: 'A'.repeat(22), name: 'Artiste', images: [{ url: 'portrait.jpg' }] };
    const ambiguousBoth = [
        { data: { tracks: { items: [
            { id: '1', name: 'Titre', artists: [artist] },
            { id: '2', name: 'Titre', artists: [{ ...artist, id: 'B'.repeat(22) }] }
        ] } } },
        { data: { artists: { items: [artist, { ...artist, id: 'B'.repeat(22) }] } } }
    ];
    const h = harness(null, ambiguousBoth);
    h.filter('tracks');
    await h.openTrackArtist({ name: 'Artiste', title: 'Titre' });
    assert.match(h.results.innerHTML, /Meilleurs résultats/, 'the fallback search ignores the selected filter');
    assert.equal(h.status.textContent.includes('incertaine'), true);
    for (const request of h.requests) {
        assert.equal(request.limit, 20, 'the artist fallback keeps its own payload');
        assert.equal(request.action, 'search');
    }
});
