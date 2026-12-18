import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createDiscoveryView } from '../src/discovery-view.js';

const CHANNEL_ID = 'UC' + 'a'.repeat(22);
let elements = {};
let originalDocument;

before(() => {
	originalDocument = globalThis.document;
	globalThis.document = {
		getElementById: id => elements[id] || null,
		// closeYoutubeChannelProfile nettoie aussi le conteneur unifié
		// (classe + héros) : fixture `.spotify-results` injectable par test.
		querySelector: selector => selector === '.spotify-results'
			? elements['.spotify-results'] || null
			: null,
		// La collecte unifiée rend les cartes vidéo dans un conteneur temporaire.
		createElement: () => ({ innerHTML: '', querySelector: () => null, querySelectorAll: () => [] })
	};
});

after(() => {
	if (originalDocument === undefined) delete globalThis.document;
	else globalThis.document = originalDocument;
});

const escapeHtmlSimple = value => String(value ?? '')
	.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
	.replace(/"/g, '&quot;').replace(/'/g, '&#39;');

function viewFor(items) {
	const captured = [];
	const view = createDiscoveryView({ apiUrl: '/' });
	view.ytResults = { innerHTML: '', querySelectorAll: () => [] };
	view.escapeHtml = escapeHtmlSimple;
	view.apiFetch = async (path, method, body) => {
		captured.push({ path, method, body });
		return { items };
	};
	return { view, captured };
}

test('the search payload always carries an explicit filter type', async () => {
	elements = { 'query_yt': { value: '  Jul Alors la zone  ' } };
	const fallback = viewFor([]);
	await fallback.view.searchYoutube();
	assert.deepEqual(fallback.captured, [{
		path: '/send_search_youtube',
		method: 'POST',
		body: { arg: 'Jul Alors la zone', type: 'all' }
	}], 'a missing filter select falls back to an explicit Tout');

	elements = {
		'query_yt': { value: 'Jul Alors la zone' },
		'youtube-search-filter': { value: 'playlist' }
	};
	const explicit = viewFor([]);
	await explicit.view.searchYoutube();
	assert.deepEqual(explicit.captured.map(request => request.body.type), ['playlist']);
});

test('channel cards expose an internal profile entry and no play action', async () => {
	elements = { 'query_yt': { value: 'Jul' } };
	const channel = {
		id: { kind: 'youtube#channel', channelId: CHANNEL_ID },
		snippet: {
			title: 'JuL', channelTitle: 'JuL',
			thumbnails: { medium: { url: 'https://example.test/portrait.jpg' } }
		}
	};
	const { view } = viewFor([channel]);
	await view.searchYoutube();
	assert.match(view.ytResults.innerHTML, /channel-result-card/);
	assert.match(view.ytResults.innerHTML, /data-channel-profile=/);
	assert.match(view.ytResults.innerHTML, /Voir le profil/);
	assert.doesNotMatch(view.ytResults.innerHTML, /youtube-add|youtube-like|youtube-options|import-youtube-playlist/);
});

test('a new search closes a stale channel profile in the unified results', async () => {
	let heroRemoved = false;
	const hero = { remove: () => { heroRemoved = true; }, querySelector: () => null };
	const unified = {
		classList: { removed: [], remove(name) { this.removed.push(name); } },
		querySelector: selector => selector === '.youtube-channel-hero' ? hero : null
	};
	elements = { 'query_yt': { value: 'Jul' }, '.spotify-results': unified };
	const { view } = viewFor([]);
	view.youtubeChannelProfile = { id: CHANNEL_ID };
	await view.searchYoutube();
	assert.equal(heroRemoved, true, 'the stale hero is removed together with the class');
	assert.deepEqual(unified.classList.removed, ['channel-profile-open']);
	assert.equal(view.youtubeChannelProfile, null, 'the stale profile guard is cleared');
});

test('the YouTube collection distinguishes not-requested from failed requests', async () => {
	const view = createDiscoveryView({ apiUrl: '/' });
	view.currentUser = { id: 'user-1' };
	view.escapeHtml = escapeHtmlSimple;
	const requests = [];
	const channelFixture = {
		id: { kind: 'youtube#channel', channelId: 'UC' + 'a'.repeat(22) },
		snippet: { title: 'DiGiDiX', channelTitle: 'DiGiDiX',
			thumbnails: { medium: { url: 'https://example.test/portrait.jpg' } } }
	};
	let videoResponse = { items: [] }, channelResponse = { items: [] };
	view.apiFetch = async (path, method, body) => {
		requests.push(body?.type);
		if (body?.type === 'video') return videoResponse;
		if (body?.type === 'channel') return channelResponse;
		throw new Error('unexpected request');
	};
	// Titres : vidéo seule — le channel non demandé ne compte ni comme
	// réussite ni comme échec, aucun statut d'indisponibilité.
	let result = await view.collectExternalTracks('Jul', ['youtube'], 'tracks');
	assert.deepEqual(requests, ['video']);
	assert.equal(result.youtube.status, '');
	// Artistes : chaîne seule.
	requests.length = 0;
	result = await view.collectExternalTracks('Jul', ['youtube'], 'artists');
	assert.deepEqual(requests, ['channel']);
	assert.equal(result.youtube.status, '');
	// Tout : deux requêtes parallèles ; échec du channel = réussite partielle
	// (silencieux, cartes vidéo conservées).
	requests.length = 0;
	channelResponse = null;
	result = await view.collectExternalTracks('Jul', ['youtube'], 'all');
	assert.deepEqual(requests, ['video', 'channel']);
	assert.equal(result.youtube.status, '', 'a partial success is not an outage');
	// Partiel inverse : vidéo en échec + channel valide — les chaînes restent
	// servies, statut silencieux.
	videoResponse = null;
	channelResponse = { items: [channelFixture] };
	result = await view.collectExternalTracks('Jul', ['youtube'], 'all');
	assert.equal(result.youtube.status, '');
	assert.deepEqual(result.youtube.channels.map(item => item.id.channelId),
		['UC' + 'a'.repeat(22)], 'the valid channel list survives a video failure');
	// Échec total (Tout) : les deux réponses nulles.
	videoResponse = null;
	channelResponse = null;
	result = await view.collectExternalTracks('Jul', ['youtube'], 'all');
	assert.equal(result.youtube.status, 'YouTube indisponible');
	// Aucune régression SoundCloud : collecte SC seule, YouTube null.
	view.apiFetch = async path => path === '/soundcloud/status' ? { enabled: false } : null;
	const soundcloud = await view.collectExternalTracks('Jul', ['soundcloud'], 'all');
	assert.equal(soundcloud.youtube, null);
	assert.equal(soundcloud.soundcloud.status, 'SoundCloud non activé');
});

test('mixed results keep video and playlist behaviour and malformed entries are skipped', async () => {
	elements = { 'query_yt': { value: 'Jul' } };
	const snippet = (title, channel = 'Une chaîne') => ({
		title, channelTitle: channel,
		thumbnails: { medium: { url: 'https://example.test/thumb.jpg' } }
	});
	const items = [
		null,
		{ id: { kind: 'youtube#video', videoId: 'abcdefghijk' }, snippet: snippet('Titre un') },
		{ id: { kind: 'youtube#playlist', playlistId: 'PLsynthetic123' } , snippet: snippet('Playlist dédiée') },
		{ id: { kind: 'youtube#channel', channelId: 'UCshort' }, snippet: snippet('Chaîne invalide') },
		{ snippet: snippet('Sans identifiant') },
		{ id: { kind: 'youtube#video', videoId: 'nosnippet01' } },
		{ id: { videoId: 'legacy12345' }, snippet: snippet('Vidéo sans kind') }
	];
	const { view } = viewFor(items);
	await view.searchYoutube();
	const html = view.ytResults.innerHTML;
	assert.match(html, /data-kind="video"/);
	assert.match(html, /youtube-options/);
	assert.match(html, /import-youtube-playlist/);
	assert.match(html, /legacy12345/, 'a kind-less videoId still renders a playable video card');
	assert.doesNotMatch(html, /UCshort/, 'an invalid channel id never renders');
	assert.doesNotMatch(html, /Sans identifiant/, 'an item without id is skipped instead of an undefined card');
	assert.doesNotMatch(html, /nosnippet01/, 'an item without snippet is ignored upfront');
	assert.equal((html.match(/channel-result-card/g) || []).length, 0, 'no channel card is emitted from malformed ids');
});
