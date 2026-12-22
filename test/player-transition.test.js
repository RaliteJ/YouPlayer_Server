import { artistView, artistLinksMarkup } from '../src/artist-view.js';
import { lyricsView } from '../src/lyrics-view.js';
import { publicErrorMessage, LIKED_PLAYLIST, trackLikeKey, formatTrackTitle as formatTrackTitleValue, getTrackArtwork as getTrackArtworkValue, playlistEntries as playlistEntriesValue, spotifyTrackIdForSource, youtubeVideoIdForSource } from '../src/client-utils.js';
import { bindQueueSwipe } from '../src/track-gestures.js';
import { installAndroidPlayer } from '../src/android-player.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const sponsorSource = (await readFile(new URL('../src/sponsorblock.js', import.meta.url), 'utf8')).replace(/^import .*;\n/gm, '').replace('export const', 'const');
const source = await readFile(new URL('../src/app.js', import.meta.url), 'utf8');
const controllerSource = (await readFile(new URL('../src/player-controller.js', import.meta.url), 'utf8')).replace(/^import .*;\n/gm, '').replace('export function', 'function');
const discoverySource = (await readFile(new URL('../src/discovery-view.js', import.meta.url), 'utf8')).replace(/^import .*;\n/gm, '').replace('export function', 'function');
const playerViewSource = (await readFile(new URL('../src/player-view.js', import.meta.url), 'utf8')).replace(/^import .*;\n/gm, '').replace('export const', 'const');
const accountSource = (await readFile(new URL('../src/account-view.js', import.meta.url), 'utf8')).replace(/^import .*;\n/m, '').replace('export function', 'function');
const diagnosticSource = (await readFile(new URL('../src/audio-diagnostics.js', import.meta.url), 'utf8')).replace('export const', 'const');

const playlistSource = (await readFile(new URL('../src/playlist-view.js', import.meta.url), 'utf8')).replace(/^import[\s\S]*?;\n/, '').replace(/^import .*;\n/gm, '').replace('export const', 'const');
const librarySource = (await readFile(new URL('../src/library-view.js', import.meta.url), 'utf8')).replace(/^import .*;\n/gm, '').replace('export const', 'const');
const androidSource = (await readFile(new URL('../src/android-player.js', import.meta.url), 'utf8')).replace(/^import .*;\n/gm, '').replace('export function', 'function');
function playerHarness() {
	const requests = [];
	const noticeTimers = [];
	const context = vm.createContext({ artistView, artistLinksMarkup, lyricsView,
        bindQueueSwipe, bindQueueReorder: () => () => {}, publicErrorMessage, LIKED_PLAYLIST, trackLikeKey, formatTrackTitleValue, getTrackArtworkValue, playlistEntriesValue, spotifyTrackIdForSource, youtubeVideoIdForSource,
		URLSearchParams,
		// MediaSession absent mais l'objet doit exister ('mediaSession' in navigator).
		navigator: { mediaSession: {} },
		console: { log() {}, debug() {}, error() {}, warn() {} },
		window: { location: { origin: 'https://player.test', search: '' }, localStorage: { getItem: () => null } },
		document: { hidden: true },
		setTimeout: callback => {
			noticeTimers.push(callback);
			return noticeTimers.length;
		},
		clearTimeout: () => {},
		fetch: (url) => {
			requests.push(url);
			return new Promise(() => {}); // Background network never responds.
		}
	});
	vm.runInContext(sponsorSource + '\n' + controllerSource + '\n' + discoverySource + '\n' + playerViewSource + '\n' + accountSource + '\n' + playlistSource + '\n' + librarySource + '\n' + androidSource + '\n' + diagnosticSource + '\n' + source.slice(source.indexOf('const API_URL'), source.indexOf('export { App }')) + '\nglobalThis.app = App;', context);
	const app = context.app;
	const calls = [];
	// Exposed before the harness stubs below replace the methods on the app.
	const playPrefetchedNextTrack = app.playPrefetchedNextTrack.bind(app);
	const showNotice = app.showNotice.bind(app);
	app.lecteur = app.specialPlayer = {
		currentSrc: 'https://player.test/audio/first', src: 'https://player.test/audio/first',
		pause: () => calls.push('pause'),
		removeAttribute: () => calls.push('remove-src'),
		load: () => calls.push('load')
	};
	app.currentSpecialStream = { id: 'first', nextEnabled: true };
	app.nextTrackPrefetch = { trackId: 1, path: '/play/1' };
	app.playPrefetchedNextTrack = async (track) => {
		app.nextSongLoading = true;
		calls.push(`play:${track.trackId}`);
	};
	app.showNotice = () => {};
	// Le contexte vm est exposé en fin de harness (APRÈS tous les stubs —
	// jamais de retour early) : les tests DOM mockés y posent createElement/
	// createDocumentFragment/setTimeout/getElementById, restaurés par test.
	return { app, context, calls, requests, playPrefetchedNextTrack, showNotice, noticeTimers };
}

test('a SoundCloud click with controlled playback never sends the controlled flag', async () => {
	const { app } = playerHarness();
	const captured = [], nextReasons = [];
	app.currentSpecialStream = null;
	app.controlledPlayback = true;
	app.showNotice = () => {};
	app.apiFetch = async (endpoint, method, body) => {
		captured.push({ endpoint, body });
		return { queue: [{ type: 'soundcloud', title: 'BIRFDAY' }], currentId: 0 };
	};
	app.updatePlaybackUi = () => {};
	app.prefetchUpcomingTrack = () => {};
	app.nextSong = async reason => nextReasons.push(reason);
	await app.enqueueNextSong(
		{ type: 'soundcloud', url: 'https://soundcloud.com/7darzh/birfday', title: 'BIRFDAY', artist: '7darzh' },
		{ playNow: true }
	);
	// Comparaison JSON normalisée : l'objet traverse un contexte vm.
	assert.deepEqual(JSON.parse(JSON.stringify(captured)), [{
		endpoint: '/add_song_ecoute',
		body: { song: { type: 'soundcloud', url: 'https://soundcloud.com/7darzh/birfday', title: 'BIRFDAY', artist: '7darzh' } }
	}], 'metadata-only body');
	assert.equal('controlled' in captured[0].body, false, 'no controlled flag for SoundCloud insertions');
	assert.deepEqual(nextReasons, ['select'], 'playback starts after the queue edit');
});

test('special stream duration comes only from the downloader status, never native or catalog', () => {
	const { app } = playerHarness();
	app.lecteur.currentTime = 10;
	app.lecteur.duration = NaN;
	app.currentSpecialStream = { id: 'stream-1', startPosition: 42, durationSeconds: 300 };
	app.lastPlaybackState = { currentId: 0, current: { type: 'spotify', title: 'T', duration_ms: 999999 } };
	app.syncStateFromAudio(true);
	assert.equal(app.playerState.currentTime, 52, 'elapsed + start offset');
	assert.equal(app.playerState.duration, 300, 'total duration, offset never added');
	// Durée inconnue → 0 (jauge 0, total —) : jamais la métadonnée catalogue.
	app.currentSpecialStream.durationSeconds = null;
	app.syncStateFromAudio(true);
	assert.equal(app.playerState.duration, 0);
	// Fichier classique : durée native conservée (curseur normal).
	app.currentSpecialStream = null;
	app.lecteur.duration = 240;
	app.syncStateFromAudio(true);
	assert.equal(app.playerState.duration, 240);
});

test('the stream duration is fetched once from the status endpoint after audio starts', async () => {
	const { app } = playerHarness();
	const requests = [];
	app.currentSpecialStream = { id: 'stream-1', startPosition: 0 };
	app.lastPlaybackState = { currentId: 3, current: { type: 'soundcloud', title: 'T' } };
	app.currentId = 3;
	app.apiFetch = async endpoint => {
		requests.push(endpoint);
		return { state: 'playing', duration_seconds: 213 };
	};
	app.updatePlayerProgress = () => {};
	app.renderPlayerTransport = () => {};
	app.updateMediaPositionState = () => {};
	app.savePlaybackPosition = () => {};
	await app.fetchStreamDurationOnce();
	assert.deepEqual(requests, ['/audio/stream-1/status']);
	assert.equal(app.currentSpecialStream.durationSeconds, 213);
	await app.fetchStreamDurationOnce();
	assert.equal(requests.length, 1, 'a single request per stream, no loop');
});

test('stream seek keeps the previewed position until the change event commits it', () => {
	const { app } = playerHarness();
	const posted = [];
	app.lecteur.currentTime = 10;   // + offset 42 → position courante 52
	app.lecteur.duration = NaN;
	app.currentSpecialStream = { id: 'stream-1', startPosition: 42, durationSeconds: 300 };
	app.lastPlaybackState = { currentId: 0, current: { type: 'soundcloud', title: 'T' } };
	app.currentId = 0;
	app.showNotice = () => {};
	app.apiFetch = async (endpoint, method, body) => {
		posted.push({ endpoint, body });
		return {};
	};
	app.renderPlayerTransport = () => {};
	app.updateMediaPositionState = () => {};
	app.savePlaybackPosition = () => {};
	// Faux éléments de jauge pour vérifier l'affichage réel.
	app.playerSeek = { value: '', max: '', disabled: false, style: { setProperty() {} } };
	app.playerDuration = { innerText: '' };
	// Input (scrubbing hors range) : aucune requête, cible stockée.
	app.seekPlayer(120);
	assert.equal(posted.length, 0, 'input never posts');
	assert.equal(app.streamSeekPreview.stream, app.currentSpecialStream,
		'the preview is bound to the current stream');
	assert.equal(app.streamSeekPreview.position, 120);
	// Un timeupdate remet l'ancienne position : la jauge garde la cible.
	app.playerState.currentTime = 52;
	app.playerState.duration = 300;   // ce que syncStateFromAudio mettrait
	app.updatePlayerProgress();
	assert.equal(app.playerSeek.value, '120');
	// Change (relâchement) : une seule requête avec la position prévisualisée.
	app.seekPlayer(120, { commit: true });
	assert.equal(posted.length, 1);
	assert.equal(posted[0].endpoint, '/audio/stream-1/seek');
	assert.equal(posted[0].body.position, 120);
});

test('reorderQueueTracks posts the reorder without playing and resyncs on conflict', async () => {
	const { app } = playerHarness();
	const posted = [], updates = [], prefetched = [], refreshes = [], notices = [], statuses = [];
	app.currentSpecialStream = null;
	app.nextSongLoading = false;
	app.streamSeekPending = null;
	app.showNotice = message => notices.push(message);
	app.setQueueReorderStatus = message => statuses.push(message);
	app.syncPrefetchedTransitions = async () => {};
	app.apiFetch = async (endpoint, method, body) => {
		if (endpoint === '/queue/reorder') {
			// Conflit au second appel (file changée côté serveur).
			posted.push(body);
			return posted.length === 1
				? { currentId: 0, current: { title: 'Nouveau premier' },
					queue: [{ title: 'Nouveau premier', __sessionIndex: 3 }, { title: 'B', __sessionIndex: 1 }] }
				: null;
		}
		if (endpoint === '/playback_state') { refreshes.push(endpoint); return { currentId: 0, current: { title: 'Resync' }, queue: [] }; }
		throw new Error('unexpected request');
	};
	// Le vrai updatePlaybackUi mémorise l'état : le stub le stocke aussi.
	app.updatePlaybackUi = state => { updates.push(state); app.lastPlaybackState = state; };
	app.prefetchUpcomingTrack = queue => prefetched.push(queue);
	// File confirmée AVANT le premier POST : identités __sessionIndex uniques.
	app.lastPlaybackState = { currentId: 0, queue: [
		{ title: 'A', __sessionIndex: 1 }, { title: 'B', __sessionIndex: 2 },
		{ title: 'C', __sessionIndex: 3 }, { title: 'D', __sessionIndex: 4 }
	] };
	await app.reorderQueueTracks({ from: 2, to: 0, snapshot: [1, 2, 3, 4] });
	// Corps RECALCULÉ dans l'ordre confirmé (source 3, ancre 1) — snapshot
	// frais complet ; comparaison JSON normalisée (contexte vm).
	assert.deepEqual(JSON.parse(JSON.stringify(posted)), [
		{ from: 2, to: 0, snapshot: [1, 2, 3, 4], currentId: 0 }
	]);
	assert.equal(updates.length, 1, 'the reordered state is adopted');
	assert.equal(statuses.at(-1), 'File mise à jour.', 'success is reported once everything is confirmed');
	assert.deepEqual(prefetched, [[{ title: 'Nouveau premier', __sessionIndex: 3 }, { title: 'B', __sessionIndex: 1 }]],
		'the new first track is prefetched');
	assert.equal(notices.length, 0, 'no playback started');
	// Conflit (réponse null au second POST) : rollback visuel + resync —
	// l'état resynchronisé est adopté (2 updates, titre Resync).
	await app.reorderQueueTracks({ from: 0, to: 1, snapshot: [3, 1] });
	assert.equal(posted.length, 2);
	assert.equal(updates.length, 2, 'the resynced state is adopted too');
	assert.equal(app.lastPlaybackState.current.title, 'Resync');
	assert.equal(refreshes.length, 1);
	// Identifiants introuvables (file vidée extérieurement) : annulation
	// visible SANS POST (jamais de mutation au hasard).
	app.lastPlaybackState = { currentId: 0, queue: [] };
	await app.reorderQueueTracks({ from: 0, to: 1, snapshot: [3, 1] });
	assert.equal(posted.length, 2, 'an empty confirmed queue never posts');
	assert.equal(statuses.at(-1), 'Réordonnancement annulé : la file a changé. Réessaie.');
	assert.equal(refreshes.length, 2, 'the display is resynced after the abort');
});

test('the queue drag gesture computes the destination by geometry without moving the DOM', async () => {
	const { bindQueueReorder: realBind } = await import('../src/track-gestures.js');
	const drops = [];
	const rows = [10, 11, 12].map((id, index) => {
		const element = {
			dataset: { trackId: String(id) },
			isConnected: true,
			tabIndex: -1,
			classes: new Set(),
			classList: {
				add: name => element.classes.add(name),
				remove: name => element.classes.delete(name),
				toggle: (name, on) => on ? element.classes.add(name) : element.classes.delete(name)
			},
			style: {
				properties: new Map(),
				setProperty(name, value) { element.style.properties.set(name, value); },
				removeProperty(name) { element.style.properties.delete(name); }
			},
			addEventListener: (type, handler) => { (element.listeners[type] ||= []).push(handler); },
			listeners: {},
			dispatch(type, event) { for (const listener of this.listeners[type] || []) listener(event); },
			setPointerCapture() { element.captured = true; },
			hasPointerCapture: () => Boolean(element.captured),
			rect: { top: index * 60, height: 50 },
			getBoundingClientRect: () => ({ top: element.rect.top, height: element.rect.height })
		};
		return element;
	});
	const parent = { querySelectorAll: () => rows };
	rows.forEach(row => { row.parentElement = parent; });
	const cancel = realBind(rows[0], {
		snapshotOf: () => [10, 11, 12],
		onDrop: drop => drops.push(drop)
	});
	const pointerEvent = overrides => ({
		pointerType: 'mouse', isPrimary: true, button: 0, pointerId: 1,
		clientX: 100, clientY: 0, target: { closest: () => null }, ...overrides
	});
	// Appui long : pointerdown à y=30 (rangée 1), sans mouvement.
	rows[0].dispatch('pointerdown', pointerEvent({ clientY: 30 }));
	// Un court déplacement AVANT le hold : pas de POST (annulation).
	rows[0].dispatch('pointermove', pointerEvent({ clientY: 75 }));
	assert.equal(drops.length, 0, 'an early move cancels the hold without posting');
	// Appui long réel : down puis immobilité jusqu'au hold.
	rows[0].dispatch('pointerdown', pointerEvent({ clientY: 30 }));
	await new Promise(resolve => setTimeout(resolve, 420));
	assert.equal(rows[0].classes.has('queue-reorder-dragging'), true, 'the long press lifts the row');
	// Drag vers y=130 : la destination géométrique = 2ᵉ rangée (un seul
	// milieu au-dessus du pointeur) — 1ère → 2ᵉ position.
	rows[0].dispatch('pointermove', pointerEvent({ clientY: 130 }));
	rows[0].dispatch('pointerup', pointerEvent({ clientY: 130 }));
	assert.deepEqual(drops, [{ from: 0, to: 1, snapshot: [10, 11, 12] }],
		'the snapshot is intact and the destination is geometry-based');
	// La rangée n'a JAMAIS bougé dans le DOM (ordre inchangé).
	assert.deepEqual(rows.map(row => row.dataset.trackId), ['10', '11', '12']);
	cancel();
});

test('the touch drag follows the finger vertically and leaves native scroll alone before the hold', async () => {
	const { bindQueueReorder: realBind } = await import('../src/track-gestures.js');
	const drops = [], preventCalls = [];
	const rows = [10, 11, 12].map((id, index) => {
		const element = {
			dataset: { trackId: String(id) },
			isConnected: true,
			tabIndex: -1,
			classes: new Set(),
			classList: {
				add: name => element.classes.add(name),
				remove: name => element.classes.delete(name),
				toggle: (name, on) => on ? element.classes.add(name) : element.classes.delete(name)
			},
			style: {
				properties: new Map(),
				setProperty(name, value) { element.style.properties.set(name, value); },
				removeProperty(name) { element.style.properties.delete(name); }
			},
			addEventListener: (type, handler) => { (element.listeners[type] ||= []).push(handler); },
			listeners: {},
			dispatch(type, event) { for (const listener of this.listeners[type] || []) listener(event); },
			setPointerCapture() {},
			rect: { top: index * 60, height: 50 },
			getBoundingClientRect: () => ({ top: element.rect.top, height: element.rect.height })
		};
		return element;
	});
	const parent = { querySelectorAll: () => rows };
	rows.forEach(row => { row.parentElement = parent; });
	const detach = realBind(rows[1], {
		snapshotOf: () => [10, 11, 12],
		onDrop: drop => drops.push(drop)
	});
	// X FIXE (200) ≠ Y ; le doigt ne bouge qu'en Y, départ sur la POIGNÉE.
	const touchEvent = clientY => ({
		touches: [{ identifier: 7, clientX: 200, clientY }],
		changedTouches: [{ identifier: 7, clientX: 200, clientY }],
		target: { closest: selector => selector === '.queue-reorder-handle' ? {} : null },
		cancelable: true,
		preventDefault() { preventCalls.push(clientY); }
	});
	// Hors poignée (texte/pochette) : AUCUN hold, AUCUN preventDefault —
	// le scroll natif vertical reste intégral.
	rows[1].dispatch('touchstart', { ...touchEvent(90), target: { closest: () => null } });
	await new Promise(resolve => setTimeout(resolve, 420));
	assert.equal(rows[1].classes.has('queue-reorder-dragging'), false, 'a touch outside the handle never drags');
	assert.equal(preventCalls.length, 0, 'a touch outside the handle never prevents scrolling');
	rows[1].dispatch('touchstart', touchEvent(90));
	// Avant le hold : petit déplacement (6px) → scroll natif possible, ni
	// preventDefault, ni suivi, aucune annulation.
	rows[1].dispatch('touchmove', touchEvent(96));
	assert.equal(preventCalls.length, 0, 'the pre-hold move is never prevented');
	assert.equal(rows[1].style.properties.get('--reorder-offset'), undefined, 'no follow before the hold');
	// Un déplacement > seuil avant le hold annule (le scroll gagne).
	rows[1].dispatch('touchmove', touchEvent(130));
	assert.equal(rows[1].classes.has('queue-reorder-dragging'), false);
	// Nouvel appui long réel : hold 350ms puis le doigt suit en Y.
	rows[1].dispatch('touchstart', touchEvent(90));
	await new Promise(resolve => setTimeout(resolve, 420));
	assert.equal(rows[1].classes.has('queue-reorder-dragging'), true);
	rows[1].dispatch('touchmove', touchEvent(120));
	assert.equal(preventCalls.length, 1, 'the move after activation is prevented once');
	assert.equal(rows[1].style.properties.get('--reorder-offset'), '30px', 'follows the finger at 120');
	rows[1].dispatch('touchmove', touchEvent(180));
	assert.equal(rows[1].style.properties.get('--reorder-offset'), '90px', 'follows the finger at 180');
	rows[1].dispatch('touchend', touchEvent(180));
	assert.deepEqual(drops, [{ from: 1, to: 2, snapshot: [10, 11, 12] }],
		'the drop posts the final geometry');
	detach();
});

test('an identical queue snapshot never reassigns the list DOM', () => {
	const { app } = playerHarness();
	let assignments = 0;
	const container = { querySelectorAll: () => [] };
	Object.defineProperty(container, 'innerHTML', {
		set() { assignments++; },
		get() { return ''; }
	});
	app.upcomingContainer = container;
	app.upcomingCounts = [];
	// Le vrai player-view lit this.escapeHtml : fixture minimale.
	app.escapeHtml = value => String(value ?? '');
	const queue = [{ title: 'A', __sessionIndex: 1 }, { title: 'B', __sessionIndex: 2 }];
	app.renderUpcomingQueue(queue);
	const firstCount = assignments;
	// Snapshot natif publié chaque seconde : même file → rangées vivantes.
	app.renderUpcomingQueue(queue.slice());
	assert.equal(assignments, firstCount, 'an identical queue never reassigns the DOM');
	assert.deepEqual(app.upcomingCounts, [], 'the counters stay managed separately');
	// Une vraie re-rend (nouvel ordre/titres).
	app.renderUpcomingQueue([{ title: 'C', __sessionIndex: 3 }]);
	assert.equal(assignments, firstCount + 1, 'a real change re-renders');
});

test('the queue cover itself is the accessible drag handle, without grip dots', () => {
	const { app } = playerHarness();
	const rendered = [];
	const container = { querySelectorAll: () => [] };
	Object.defineProperty(container, 'innerHTML', {
		set(value) { rendered.push(value); },
		get() { return ''; }
	});
	app.upcomingContainer = container;
	app.upcomingCounts = [];
	app.escapeHtml = value => String(value ?? '');
	// Avec pochette : le bouton poignée enveloppe l'image non draggable.
	app.renderUpcomingQueue([{ title: 'A', __sessionIndex: 1, albumCoverURL: 'https://img.test/a.jpg' }]);
	let markup = rendered.at(-1);
	assert.equal(markup.includes('queue-reorder-handle queue-reorder-cover'), true,
		'the handle button wraps the cover');
	assert.equal(markup.includes('queue-reorder-handle-grip'), false, 'no grip dots anymore');
	assert.equal(markup.includes('<img class="queue-cover" src="https://img.test/a.jpg"'), true);
	assert.equal(markup.includes('draggable="false"'), true, 'no native image drag');
	assert.equal(markup.includes('aria-label="Déplacer « A » dans la file"'), true);
	// Sans pochette : le PLACEHOLDER est le déclencheur (même poignée).
	app.renderUpcomingQueue([{ title: 'B', __sessionIndex: 2 }]);
	markup = rendered.at(-1);
	assert.equal(markup.includes('queue-cover-placeholder'), true, 'the placeholder is inside the handle');
	assert.equal(markup.includes('queue-reorder-handle queue-reorder-cover'), true);
	assert.equal(markup.includes('<img'), false, 'no image without a cover');
});

test('multi-add: long press on a search track checks it, the menu offers only the group add', async () => {
	const { createSpotifyExplorer } = await import('../src/spotify-explorer.js');
	const modals = [], notices = [];
	// Faux nœud RÉALISTE : classes semées depuis className, tagName, chaîne
	// parent pour closest, sélecteurs simples pour querySelector(All).
	const matchesToken = (node, token) => {
		token = token.trim();
		if (token === 'button' || token === 'input' || token === 'select' || token === 'a') {
			return node.tagName === token.toUpperCase();
		}
		if (token.startsWith('.')) {
			return token.slice(1).split('.').every(name => node.classList.contains(name));
		}
		if (token.startsWith('[') && token.endsWith(']')) {
			const attribute = token.slice(1, -1);
			return Boolean(node.dataset && Object.prototype.hasOwnProperty.call(node.dataset, attribute));
		}
		return false;
	};
	const fakeNode = ({ tag = 'DIV', className, dataset, children = [], parent = null }) => {
		const node = {
			tagName: tag.toUpperCase(), className, dataset, children,
			parentElement: parent, isConnected: true,
			classes: new Set(String(className).split(/\s+/).filter(Boolean)),
			classList: {
				add: name => node.classes.add(name),
				remove: (...names) => names.forEach(name => node.classes.delete(name)),
				toggle: (name, on) => on ? node.classes.add(name) : node.classes.delete(name),
				contains: name => node.classes.has(name)
			},
			listeners: {},
			addEventListener(type, handler, options) { (node.listeners[type] ||= []).push({ handler, options }); },
			dispatch(type, event) { for (const { handler } of node.listeners[type] || []) handler(event); },
			childNodes: children,
			append(child) { children.push(child); child.parentElement = node; },
			prepend(child) { children.unshift(child); child.parentElement = node; },
			setAttribute() {},
			querySelector(selector) {
				if (selector === ':scope > .multi-select-box') {
					return children.find(child => child.classList?.contains('multi-select-box')) ?? null;
				}
				return node.querySelectorAll(selector)[0] ?? null;
			},
			querySelectorAll(selector) {
				// Alternatives + chaînes descendantes réelles
				// ('.a .b, .a .c') : ancêtres vérifiés via parentElement.
				const alternatives = String(selector || '').split(',').map(part => part.trim()).filter(Boolean);
				const found = [];
				const matchesChain = (candidate, tokens) => {
					let current = candidate;
					for (let index = tokens.length - 1; index >= 0; index--) {
						if (!current || !matchesToken(current, tokens[index])) return false;
						current = current.parentElement;
					}
					return true;
				};
				const walk = container => {
					for (const child of container.children) {
						if (alternatives.some(alternative =>
							matchesChain(child, alternative.split(/\s+/).filter(Boolean)))) found.push(child);
						walk(child);
					}
				};
				walk(node);
				return [...new Set(found)];
			},
			closest(selector) {
				let current = node;
				while (current) {
					if (String(selector).split(',').some(token => matchesToken(current, token))) return current;
					current = current.parentElement;
				}
				return null;
			},
			contains: () => false,
			getBoundingClientRect: () => ({ bottom: 10, right: 10 }),
			remove() {}
		};
		// Les enfants passés au constructeur appartiennent déjà au nœud :
		// sans ce lien, closest et les sélecteurs descendants cassent.
		for (const child of children) child.parentElement = node;
		return node;
	};
	// Liste mixte : une rangée Spotify, une carte YouTube, une carte
	// SoundCloud (payloads sur dataset + boutons ⋯ imbriqués), une carte
	// ARTISTE (jamais cochée).
	const createdBoxes = [];
	const documentStub = {
		// L'initialisation de l'explorateur sonde pageRoot.querySelector
		// (panneaux bridge) : les absents restent null, jamais une erreur.
		querySelector: () => null,
		createElement(tag) {
			if (tag === 'input') {
				const box = fakeNode({ tag: 'INPUT', className: 'multi-select-box', dataset: {} });
				box.checked = false;
				createdBoxes.push(box);
				return box;
			}
			return fakeNode({ tag, className: tag, dataset: {} });
		},
		body: { appendChild() {} }
	};
	const spotifyTrack = { name: 'Une Ibiza', artists: [{ name: 'Jul' }], id: 'sp1',
		album: { name: 'Album' }, duration_ms: 200000 };
	const spotifyRow = fakeNode({ tag: 'DIV', className: 'spotify-track-row', dataset: { entityId: 'sp1' } });
	// Payload posé par bindTrackRows en réel (les entités de l'explorateur
	// sont vides ici — apiFetch null) : lecture uniforme des cartes.
	spotifyRow.dataset.youplayerTrack = JSON.stringify({ type: 'spotify', title: 'Une Ibiza', artist: 'Jul', url: 'https://open.spotify.com/track/sp1' });
	spotifyRow.append(fakeNode({ tag: 'BUTTON', className: 'song-like spotify-like', dataset: {} }));
	spotifyRow.append(fakeNode({ tag: 'BUTTON', className: 'btn-small', dataset: { trackMenu: 'sp1' } }));
	const youtubeCard = fakeNode({ tag: 'ARTICLE', className: 'video-card track-card', dataset: { youplayerTrack: JSON.stringify({ type: 'youtube', title: 'Une Ibiza', url: 'https://www.youtube.com/watch?v=youtubexyz01' }) } });
	youtubeCard.append(fakeNode({ tag: 'BUTTON', className: 'youtube-options', dataset: { trackMenu: 'youtubexyz01' } }));
	const soundcloudCard = fakeNode({ tag: 'ARTICLE', className: 'video-card track-card', dataset: { youplayerTrack: JSON.stringify({ type: 'soundcloud', title: 'Autre Ibiza', url: 'https://soundcloud.com/a/b' }) } });
	soundcloudCard.append(fakeNode({ tag: 'BUTTON', className: 'soundcloud-options', dataset: {} }));
	const artistCard = fakeNode({ tag: 'DIV', className: 'spotify-entity-card', dataset: {} });
	const list = fakeNode({ tag: 'DIV', className: 'spotify-track-list', dataset: {}, children: [spotifyRow, youtubeCard, soundcloudCard] });
	const section = fakeNode({ tag: 'SECTION', className: 'spotify-section', dataset: {}, children: [list] });
	const results = fakeNode({ tag: 'DIV', className: 'spotify-results', dataset: {}, children: [section] });
	const root = {
		querySelector: selector => selector === '[data-spotify-results]' ? results : null,
		querySelectorAll: () => [],
		classList: { toggle() {} },
		addEventListener() {},
		// pageRoot = ownerDocument : il est sondé (querySelector) par l'init
		// de l'explorateur — fixture complète.
		ownerDocument: {
			defaultView: {},
			querySelector: () => null,
			querySelectorAll: () => [],
			createElement: documentStub.createElement.bind(documentStub)
		}
	};
	const explorer = createSpotifyExplorer({
		root,
		apiFetch: async () => null,
		openAddModal: modal => modals.push(modal),
		openTrackMenu: () => {},
		playTrack: () => {},
		playCollection: () => {},
		likeButtonMarkup: () => '',
		renderLikeButtons: () => {},
		showNotice: message => notices.push(message),
		getCurrentUser: () => ({ id: 4 }),
		escapeHtml: value => String(value ?? ''),
		playlistEntries: () => []
	});
	explorer.init?.();
	// Le module crée cases/barre via le document GLOBAL : stub installé
	// pour la durée du test, restauré quoi qu'il arrive.
	const previousDocument = globalThis.document;
	globalThis.document = documentStub;
	try {
		// Appui long sur le CORPS de la carte SoundCloud → la sélection
		// s'ouvre : cases sur les TROIS morceaux, jamais sur la carte artiste.
		const pointerEvent = (clientX, clientY, target) => ({
			pointerType: 'mouse', isPrimary: true, clientX, clientY, target
		});
		results.dispatch('pointerdown', pointerEvent(10, 10, soundcloudCard));
		await new Promise(resolve => setTimeout(resolve, 420));
		assert.equal(createdBoxes.length, 3, 'checkboxes on the three visible track cards');
		assert.equal(artistCard.classes.has('multi-select-active'), false, 'non-track cards are never checkboxes');
		assert.equal(soundcloudCard.classes.has('multi-selected'), true, 'the pressed card is checked');
		// Un clic parasite au relâchement du hold ne JOUE PAS la carte (capture).
		const played = [];
		soundcloudCard.onclick = () => played.push('play');
		const clickCapture = results.listeners.click.find(entry => entry.options === true);
		clickCapture.handler({ target: soundcloudCard, preventDefault() {}, stopImmediatePropagation() {} });
		assert.deepEqual(played, [], 'no playback on the long-press release');
		// Cocher les deux autres cartes via leurs cases.
		const spotifyBox = createdBoxes[0], youtubeBox = createdBoxes[1];
		spotifyBox.checked = true; spotifyBox.listeners.change.forEach(entry => entry.handler());
		youtubeBox.checked = true; youtubeBox.listeners.change.forEach(entry => entry.handler());
		// Le ⋯ d'une carte cochée (ancre = le bouton enfant) : le GROUPE
		// coché, dans l'ordre DOM visible avec les payloads réels.
		const group = explorer.groupAddPayloads(youtubeCard.children.find(child => child.classList.contains('youtube-options')));
		assert.equal(Array.isArray(group?.multiAdd), true);
		assert.deepEqual(JSON.parse(JSON.stringify(group.multiAdd.map(payload => `${payload.type}:${payload.title}`))),
			['spotify:Une Ibiza', 'youtube:Une Ibiza', 'soundcloud:Autre Ibiza'],
			'the group follows the visible DOM order with real payloads');
		// Après sortie de sélection (croix/annulation) : plus aucun groupe.
		explorer.clearSearch();
		assert.equal(explorer.groupAddPayloads(youtubeCard), null,
			'after exit nothing is grouped');
	} finally {
		globalThis.document = previousDocument;
	}
});

test('the En cours list projects a stable partition: non-queue, current, contiguous reading order', () => {
	const { app } = playerHarness();
	const track = index => ({ title: `T${index}`, __sessionIndex: index });
	const playlist = [0, 1, 2, 6, 3, 5, 4].map(track);
	const snapshot = JSON.stringify(playlist);
	app.playlistTracks = playlist;
	// EXEMPLE USER : file [2,6,3,4], courant 5 → [0,1,5,2,6,3,4].
	app.currentId = 5;
	app.lastPlaybackState = { currentId: 5, queue: [2, 6, 3, 4].map(track) };
	assert.deepEqual(JSON.parse(JSON.stringify(app.projectedPlaylistTracks().map(item => item.__sessionIndex))),
		[0, 1, 5, 2, 6, 3, 4], 'history/other, current, then the contiguous reading order');
	// playlistTracks / playlist persistée JAMAIS mutés.
	assert.equal(JSON.stringify(app.playlistTracks), snapshot);
	// Variante : même source, file [4,2] → hors-file [0,1,6,3], courant [5],
	// bloc [4,2] → [0,1,6,3,5,4,2].
	app.lastPlaybackState = { currentId: 5, queue: [4, 2].map(track) };
	assert.deepEqual(JSON.parse(JSON.stringify(app.projectedPlaylistTracks().map(item => item.__sessionIndex))),
		[0, 1, 6, 3, 5, 4, 2]);
	// File vide (aucun état) → copie de la source.
	app.lastPlaybackState = { currentId: 5, queue: [] };
	assert.deepEqual(JSON.parse(JSON.stringify(app.projectedPlaylistTracks().map(item => item.__sessionIndex))),
		[0, 1, 2, 6, 3, 5, 4]);
	// Id de file INCONNU de la source : ignoré du bloc (le refresh discret
	// le ramènera) — pas de fallback global, le reste suit la partition.
	app.lastPlaybackState = { currentId: 5, queue: [9, 2].map(track) };
	assert.deepEqual(JSON.parse(JSON.stringify(app.projectedPlaylistTracks().map(item => item.__sessionIndex))),
		[0, 1, 6, 3, 4, 5, 2], 'unknown queue ids are skipped, not fatal');
	// Dédup défensif des doublons de file.
	app.lastPlaybackState = { currentId: 5, queue: [2, 2, 4].map(track) };
	assert.deepEqual(JSON.parse(JSON.stringify(app.projectedPlaylistTracks().map(item => item.__sessionIndex))),
		[0, 1, 6, 3, 5, 2, 4]);
	// Courant absent de la source (99) : PAS de section courant, et 5 —
	// ni courant ni dans la file — reste préservé dans le hors-file.
	app.currentId = 99;
	app.lastPlaybackState = { currentId: 99, queue: [2, 6, 3, 4].map(track) };
	assert.deepEqual(JSON.parse(JSON.stringify(app.projectedPlaylistTracks().map(item => item.__sessionIndex))),
		[0, 1, 5, 2, 6, 3, 4], 'no current section, non-queue tracks keep their slots');
});

test('the current partition moves with the playing track (signature re-render)', () => {
	const { app } = playerHarness();
	const track = index => ({ title: `T${index}`, __sessionIndex: index });
	app.playlistTracks = [0, 1, 2, 6, 3, 5, 4].map(track);
	// Avant : courant 5, file [2,6,3,4] → [0,1,5,2,6,3,4] (exemple user).
	app.currentId = 5;
	app.lastPlaybackState = { currentId: 5, queue: [2, 6, 3, 4].map(track) };
	assert.deepEqual(JSON.parse(JSON.stringify(app.projectedPlaylistTracks().map(item => item.__sessionIndex))),
		[0, 1, 5, 2, 6, 3, 4]);
	// Le courant passe à 0 (5 terminé et re-file) : 5 quitte le hors-file
	// pour le bloc, 0 devient la section courant → [1, 0, 2, 6, 3, 4, 5].
	app.currentId = 0;
	app.lastPlaybackState = { currentId: 0, queue: [2, 6, 3, 4, 5].map(track) };
	assert.deepEqual(JSON.parse(JSON.stringify(app.projectedPlaylistTracks().map(item => item.__sessionIndex))),
		[1, 0, 2, 6, 3, 4, 5], 'the partition follows the current change');
});

test('the En cours projection re-renders on change only, deferred during drags, scroll and pages kept', () => {
	const { app, context } = playerHarness();
	app.escapeHtml = value => String(value ?? '');
	app.likeButtonMarkup = () => '';
	app.richPlaylistDisplay = true;
	const track = index => ({ title: `T${index}`, __sessionIndex: index });
	app.playlistTracks = [1, 2, 3, 4].map(track);
	app.lastPlaybackState = { currentId: 0, queue: [4, 2].map(track) };
	const created = [], appended = [];
	const fakeElement = () => ({
		id: '', className: '', dataset: {}, innerHTML: '', title: '', isConnected: true,
		classList: { add() {}, remove() {}, toggle() {} },
		style: { setProperty() {}, removeProperty() {} },
		listeners: {},
		addEventListener(type, handler) { (this.listeners[type] ||= []).push(handler); },
		dispatch(type, event) { for (const listener of this.listeners[type] || []) listener(event); },
		click() { this.dispatch('click', {}); },
		setPointerCapture() {},
		querySelector: () => ({ addEventListener() {} }),
		querySelectorAll: () => [],
		getBoundingClientRect() { return { top: (Number(this.dataset.trackId) - 1) * 60, height: 50 }; }
	});
	const previousCreateElement = context.document.createElement;
	const previousFragment = context.document.createDocumentFragment;
	context.document.createElement = () => { const element = fakeElement(); created.push(element); return element; };
	context.document.createDocumentFragment = () => ({ appendChild() {} });
	let draggingRow = null;
	let scrollRestored = null;
	app.playlistContainer = {
		innerHTML: '',
		set scrollTop(value) { scrollRestored = value; },
		get scrollTop() { return 240; },
		appendChild: () => appended.push('container'),
		querySelector: selector => selector === '.queue-reorder-dragging' ? draggingRow : null,
		querySelectorAll: selector => selector === 'li[data-track-id]' ? [...created] : []
	};
	try {
		app.renderPlaylistTracks();
		// Rendu initial = PARTITION : playlist [1,2,3,4], file [4,2],
		// courant 0 absent de la source → hors-file [1,3], pas de section
		// courant, bloc de file [4,2] → [1, 3, 4, 2].
		assert.deepEqual(created.map(row => Number(row.dataset.trackId)), [1, 3, 4, 2]);
		// Recherche : filtre APRÈS partition (les absents disparaissent).
		app.playlistSearchInput = { value: 'T2' };
		app.renderPlaylistTracks();
		assert.deepEqual(created.slice(-1).map(row => Number(row.dataset.trackId)), [2]);
		// Retour à la vue complète (le filtre effacé re-rend la partition).
		delete app.playlistSearchInput;
		app.renderPlaylistTracks();
		// Cache : un snapshot périodique INCHANGÉ ne re-rend pas.
		const rendersBefore = created.length;
		app.refreshPlaylistQueueProjection();
		assert.equal(created.length, rendersBefore, 'an unchanged projection never re-renders');
		// Changement (drop file : ordre optimiste) → re-partition, scrollTop
		// restauré, pagination au niveau déjà chargé (1 page → 1 page).
		app.lastPlaybackState = { currentId: 0, queue: [2, 4].map(track) };
		app.refreshPlaylistQueueProjection();
		assert.deepEqual(created.slice(-4).map(row => Number(row.dataset.trackId)), [1, 3, 2, 4],
			'the partition follows the optimistic model');
		assert.equal(scrollRestored, 240, 'the scroll position is restored');
		// Différée pendant un drag actif, flushée ensuite.
		draggingRow = {};
		app.lastPlaybackState = { currentId: 0, queue: [1, 2].map(track) };
		app.refreshPlaylistQueueProjection();
		assert.deepEqual(created.slice(-4).map(row => Number(row.dataset.trackId)), [1, 3, 2, 4],
			'no re-render while a drag is active');
		draggingRow = null;
		app.refreshPlaylistQueueProjection();
		assert.deepEqual(created.slice(-4).map(row => Number(row.dataset.trackId)), [3, 4, 1, 2],
			'the deferred partition flushes after the drop');
		// La signature consommée au flush ne re-rend plus (pas de churn).
		const afterFlush = created.length;
		app.refreshPlaylistQueueProjection();
		assert.equal(created.length, afterFlush, 'the flushed signature is consumed once');
		// Repagination : beaucoup de rangées déjà chargées → la boucle de
		// pages ne casse jamais (le faux conteneur n'a pas de bouton « suite »).
		for (let index = 0; index < 124; index++) created.push(fakeElement());
		app.playlistProjectionSignature = null;
		app.refreshPlaylistQueueProjection();
	} finally {
		context.document.createElement = previousCreateElement;
		context.document.createDocumentFragment = previousFragment;
	}
});

test('a net-zero operation reports no change while genuine moves keep their POSTs', async () => {
	const { app } = playerHarness();
	const posts = [], statuses = [];
	app.currentSpecialStream = null;
	app.nextSongLoading = false;
	app.streamSeekPending = null;
	app.setQueueReorderStatus = message => statuses.push(message);
	app.syncPrefetchedTransitions = async () => {};
	app.prefetchUpcomingTrack = () => {};
	app.updatePlaybackUi = state => { app.lastPlaybackState = state; };
	const track = index => ({ title: `T${index}`, __sessionIndex: index });
	app.lastPlaybackState = { currentId: 0, queue: [1, 2, 3].map(track) };
	app.apiFetch = async (endpoint, method, body) => {
		if (endpoint === '/queue/reorder') {
			posts.push(body);
			const ids = [...body.snapshot];
			const [moved] = ids.splice(body.from, 1);
			ids.splice(body.to, 0, moved);
			return { currentId: 0, current: { title: `T${moved}` }, queue: ids.map(track) };
		}
		throw new Error('unexpected request');
	};
	// Deux VRAIS gestes qui s'annulent : 1→position 1 puis 2→position 1 —
	// deux POST réels, ordre final = baseline.
	const first = app.reorderQueueTracks({ from: 0, to: 1, snapshot: [1, 2, 3] });
	const second = app.reorderQueueTracks({ from: 0, to: 1, snapshot: [2, 1, 3] });
	await Promise.all([first, second]);
	assert.equal(posts.length, 2, 'genuine gestures are never dropped');
	assert.equal(statuses.at(-1), "Aucun changement dans l'ordre de lecture.",
		'the net-zero result is reported honestly');
	// Un mouvement réel isolé → succès normal.
	await app.reorderQueueTracks({ from: 0, to: 1, snapshot: [1, 2, 3] });
	assert.equal(posts.length, 3);
	assert.equal(statuses.at(-1), 'File mise à jour.');
});

test('an added session id triggers one quiet playlist refresh without any loading wipe', async () => {
	const { app, context } = playerHarness();
	app.escapeHtml = value => String(value ?? '');
	app.likeButtonMarkup = () => '';
	app.richPlaylistDisplay = true;
	const track = index => ({ title: `T${index}`, __sessionIndex: index });
	// La playlist chargée ne connaît que 1 et 2 ; la file contient l'ajout
	// discovery 7 (autre client / Android / enqueueNextSong).
	app.playlistTracks = [1, 2].map(track);
	app.lastPlaybackState = { currentId: 0, queue: [1, 2, 7].map(track) };
	const created = [], gets = [];
	const fakeElement = () => ({
		id: '', className: '', dataset: {}, innerHTML: '', title: '', isConnected: true,
		classList: { add() {}, remove() {}, toggle() {} },
		style: { setProperty() {}, removeProperty() {} },
		listeners: {},
		addEventListener(type, handler) { (this.listeners[type] ||= []).push(handler); },
		dispatch(type, event) { for (const listener of this.listeners[type] || []) listener(event); },
		setPointerCapture() {},
		querySelector: () => ({ addEventListener() {} }),
		querySelectorAll: () => [],
		getBoundingClientRect() { return { top: (Number(this.dataset.trackId) - 1) * 60, height: 50 }; }
	});
	const previousCreateElement = context.document.createElement;
	const previousFragment = context.document.createDocumentFragment;
	const previousGetElementById = context.document.getElementById;
	context.document.createElement = () => { const element = fakeElement(); created.push(element); return element; };
	context.document.createDocumentFragment = () => ({ appendChild() {} });
	// Vue « En cours » active.
	context.document.getElementById = () => ({ classList: { contains: () => true } });
	app.playlistContainer = {
		innerHTML: '', scrollTop: 0, appendChild() {},
		querySelector: () => null,
		querySelectorAll: selector => selector === 'li[data-track-id]' ? [...created] : []
	};
	try {
		app.apiFetch = async endpoint => {
			if (endpoint === '/playlist') { gets.push(endpoint); return [1, 2, 7].map(track); }
			throw new Error('unexpected request');
		};
		await app.checkSessionPlaylistSync();
		// Le GET discret part en tâche de fond : laisser la chaîne finir.
		await new Promise(resolve => setTimeout(resolve, 0));
		assert.deepEqual(gets, ['/playlist'], 'exactly one quiet GET');
		assert.deepEqual(JSON.parse(JSON.stringify(app.playlistTracks.map(item => item.__sessionIndex))),
			[1, 2, 7], 'playlistTracks gained the added id');
		assert.deepEqual(created.map(row => Number(row.dataset.trackId)), [1, 2, 7],
			'the added track joins the projected En cours list');
		assert.equal(String(app.playlistContainer.innerHTML).includes('Chargement'), false,
			'no loading wipe');
		// L'état connu, les snapshots suivants ne redemandent rien.
		await app.checkSessionPlaylistSync();
		assert.equal(gets.length, 1, 'no repeated GET once known');
	} finally {
		context.document.createElement = previousCreateElement;
		context.document.createDocumentFragment = previousFragment;
		context.document.getElementById = previousGetElementById;
	}
});

test('rapid adds chain a single trailing refresh per missing set', async () => {
	const { app, context } = playerHarness();
	app.escapeHtml = value => String(value ?? '');
	app.likeButtonMarkup = () => '';
	const track = index => ({ title: `T${index}`, __sessionIndex: index });
	app.playlistTracks = [1, 2].map(track);
	const gets = [];
	const fakeElement = () => ({
		id: '', className: '', dataset: {}, innerHTML: '', title: '', isConnected: true,
		classList: { add() {}, remove() {}, toggle() {} },
		style: { setProperty() {}, removeProperty() {} },
		addEventListener() {}, setPointerCapture() {},
		querySelector: () => ({ addEventListener() {} }),
		querySelectorAll: () => [],
		getBoundingClientRect() { return { top: 0, height: 50 }; }
	});
	const previousCreateElement = context.document.createElement;
	const previousFragment = context.document.createDocumentFragment;
	const previousGetElementById = context.document.getElementById;
	context.document.createElement = () => fakeElement();
	context.document.createDocumentFragment = () => ({ appendChild() {} });
	context.document.getElementById = () => ({ classList: { contains: () => true } });
	app.playlistContainer = {
		innerHTML: '', scrollTop: 0, appendChild() {},
		querySelector: () => null,
		querySelectorAll: selector => selector === 'li[data-track-id]' ? [] : []
	};
	let resolveFirst;
	const gate = new Promise(resolve => { resolveFirst = resolve; });
	try {
		app.apiFetch = async endpoint => {
			if (endpoint !== '/playlist') throw new Error('unexpected request');
			gets.push(endpoint);
			await gate;
			return gets.length === 1 ? [1, 2, 7].map(track) : [1, 2, 7, 8].map(track);
		};
		// Ajout 1 (7) : le GET part et attend la porte.
		app.checkSessionPlaylistSync();
		// Ajout 2 (8) PENDANT le vol : nouveau jeu → passe finale demandée,
		// pas de second GET tout de suite.
		app.lastPlaybackState = { currentId: 0, queue: [1, 2, 7, 8].map(track) };
		app.checkSessionPlaylistSync();
		assert.equal(gets.length, 1, 'one request in flight');
		resolveFirst();
		await new Promise(resolve => setTimeout(resolve, 0));
		await new Promise(resolve => setTimeout(resolve, 0));
		assert.equal(gets.length, 2, 'the trailing pass fetched once');
		assert.deepEqual(JSON.parse(JSON.stringify(app.playlistTracks.map(item => item.__sessionIndex))),
			[1, 2, 7, 8], 'both adds are known after the chain');
	} finally {
		context.document.createElement = previousCreateElement;
		context.document.createDocumentFragment = previousFragment;
		context.document.getElementById = previousGetElementById;
	}
});

test('the missing-id request is retained without loops and never fires on an inactive view', async () => {
	const { app, context } = playerHarness();
	const gets = [];
	const track = index => ({ title: `T${index}`, __sessionIndex: index });
	app.playlistTracks = [1, 2].map(track);
	app.lastPlaybackState = { currentId: 0, queue: [1, 2, 7].map(track) };
	const previousGetElementById = context.document.getElementById;
	try {
		// Vue INACTIVE : aucun GET (fetchPlaylist rechargera à l'ouverture).
		context.document.getElementById = () => ({ classList: { contains: () => false } });
		await app.checkSessionPlaylistSync();
		assert.equal(gets.length, 0, 'an inactive view never GETs');
		// Vue active, mais /playlist ne renvoie PAS l'id (retenu) : la
		// vérification suivante ne redemande jamais.
		context.document.getElementById = () => ({ classList: { contains: () => true } });
		app.apiFetch = async endpoint => {
			if (endpoint === '/playlist') { gets.push(endpoint); return [1, 2].map(track); }
			throw new Error('unexpected request');
		};
		await app.checkSessionPlaylistSync();
		await new Promise(resolve => setTimeout(resolve, 0));
		assert.equal(gets.length, 1);
		await app.checkSessionPlaylistSync();
		await new Promise(resolve => setTimeout(resolve, 0));
		await app.checkSessionPlaylistSync();
		await new Promise(resolve => setTimeout(resolve, 0));
		assert.equal(gets.length, 1, 'the retained missing set never loops');
	} finally {
		context.document.getElementById = previousGetElementById;
	}
});

test('a quiet refresh ignored after fetchPlaylist or an account change', async () => {
	const { app, context } = playerHarness();
	const track = index => ({ title: `T${index}`, __sessionIndex: index });
	app.playlistTracks = [1, 2].map(track);
	const previousGetElementById = context.document.getElementById;
	context.document.getElementById = () => ({ classList: { contains: () => true } });
	let resolveGet;
	const gate = new Promise(resolve => { resolveGet = resolve; });
	app.apiFetch = async endpoint => {
		if (endpoint !== '/playlist') throw new Error('unexpected request');
		await gate;
		return [1, 2, 7].map(track);
	};
	try {
		// fetchPlaylist complet parti depuis → réponse périmée ignorée.
		const revision = app.playlistLoadRevision = (app.playlistLoadRevision || 0) + 1;
		const first = app.refreshSessionPlaylistQuietly();
		app.playlistLoadRevision = revision + 1;
		resolveGet();
		await first;
		assert.deepEqual(JSON.parse(JSON.stringify(app.playlistTracks.map(item => item.__sessionIndex))),
			[1, 2], 'a response older than a full load is ignored');
		// Changement de compte pendant l'attente → ignoré aussi.
		const second = app.refreshSessionPlaylistQuietly();
		app.currentUser = { id: 9 };
		resolveGet = null;
		await second;
		assert.deepEqual(JSON.parse(JSON.stringify(app.playlistTracks.map(item => item.__sessionIndex))),
			[1, 2], 'another account response is never adopted');
	} finally {
		context.document.getElementById = previousGetElementById;
	}
});

test('the En cours drag maps playlist positions to reading-order positions only', () => {
	const { app } = playerHarness();
	const statuses = [];
	app.setQueueReorderStatus = message => statuses.push(message);
	const track = index => ({ title: `T${index}`, __sessionIndex: index });
	// Ordre playlist ≠ ordre de lecture ; le courant (5) n'est jamais dans
	// la file.
	app.lastPlaybackState = { currentId: 5, queue: [3, 1, 2].map(track) };
	// Candidats rendus dans l'ORDRE PLAYLIST : [1, 2, 3]. Déplacer 2 sur la
	// place de 1 → dans la file [3,1,2] : from = 2, ancre 1 (après retrait
	// de 2 → [3,1]) → to = 1 ; snapshot = le MODÈLE optimiste (frais).
	// Comparaison JSON normalisée : les objets traversent un contexte vm.
	assert.deepEqual(JSON.parse(JSON.stringify(app.mapPlaylistDropToQueue({ from: 1, to: 0, snapshot: [1, 2, 3] }))),
		{ from: 2, to: 1, snapshot: [3, 1, 2] });
	// Le courant / hors file (5) : aucun POST, statut visible.
	assert.equal(app.mapPlaylistDropToQueue({ from: 0, to: 1, snapshot: [5, 1, 3] }), null);
	assert.equal(statuses.at(-1), "Ce titre n'est pas dans les prochains morceaux.");
	// Ancre absente de la file → refus aussi : ancre = snapshot-sans-source[0]
	// = 9 (hors file), la source 1 étant exclue du calcul.
	assert.equal(app.mapPlaylistDropToQueue({ from: 0, to: 0, snapshot: [1, 9, 3] }), null);
	assert.equal(statuses.at(-1), "Ce titre n'est pas dans les prochains morceaux.");
	// Déjà à cette place dans l'ordre de lecture → identité, pas de POST :
	// source 3 (candidat idx 2) posée sur 1 (slot 0 des candidats sans
	// source) — 1 est immédiatement APRÈS 3 dans la file [3,1,2] → le
	// rebasage rend le mouvement identitaire (fromQ 0 = toQ 0).
	assert.equal(app.mapPlaylistDropToQueue({ from: 2, to: 0, snapshot: [1, 2, 3] }), null);
	assert.equal(statuses.at(-1), 'Déplacement insuffisant : aucun changement.');
	// Ancre à la fin du rendu (drop passé la dernière candidatte) → fin de file.
	// Comparaison JSON normalisée (contexte vm).
	assert.deepEqual(JSON.parse(JSON.stringify(app.mapPlaylistDropToQueue({ from: 0, to: 2, snapshot: [1, 2, 3] }))),
		{ from: 1, to: 2, snapshot: [3, 1, 2] });
});

test('an En cours drop after a rapid queue drop maps through the optimistic model', async () => {
	const { app } = playerHarness();
	const posts = [], statuses = [];
	app.currentSpecialStream = null;
	app.nextSongLoading = false;
	app.streamSeekPending = null;
	app.setQueueReorderStatus = message => statuses.push(message);
	app.syncPrefetchedTransitions = async () => {};
	app.updatePlaybackUi = state => { app.lastPlaybackState = state; };
	app.prefetchUpcomingTrack = () => {};
	const track = index => ({ title: `T${index}`, __sessionIndex: index });
	app.lastPlaybackState = { currentId: 0, queue: [1, 2, 3].map(track) };
	app.apiFetch = async (endpoint, method, body) => {
		if (endpoint === '/queue/reorder') {
			posts.push(body);
			return posts.length === 1
				? { currentId: 0, current: { title: 'T1' }, queue: [2, 1, 3].map(track) }
				: { currentId: 0, current: { title: 'T3' }, queue: [2, 3, 1].map(track) };
		}
		throw new Error('unexpected request');
	};
	// Drop 1 (FILE) : 1 → position 1 → modèle optimiste [2,1,3], POST en vol.
	const first = app.reorderQueueTracks({ from: 0, to: 1, snapshot: [1, 2, 3] });
	// Drop 2 (EN COURS) mesuré dans l'ORDRE PLAYLIST des candidats [1,2,3] :
	// déplacer 3 (playlist idx 2) sur la place de 1 (idx 0).
	const mapped = app.mapPlaylistDropToQueue({ from: 2, to: 0, snapshot: [1, 2, 3] });
	// Le mapping passe par le MODÈLE OPTIMISTE [2,1,3] : source 3 → from 2,
	// ancre 2 → après retrait de 3 → [2,1] → to 1 ; snapshot = le modèle.
	assert.deepEqual(JSON.parse(JSON.stringify(mapped)), { from: 2, to: 1, snapshot: [2, 1, 3] },
		'the mapping is computed against the optimistic model, never stale');
	// La validation stricte snapshot↔modèle du contrôleur passe (pas d'abort).
	const second = app.reorderQueueTracks(mapped);
	await Promise.all([first, second]);
	assert.equal(posts.length, 2, 'no stale-snapshot abort for the En cours drop');
	assert.deepEqual(JSON.parse(JSON.stringify(posts[1])), { from: 2, to: 1, snapshot: [2, 1, 3], currentId: 0 });
	assert.equal(app.lastPlaybackState.queue[1].__sessionIndex, 3, 'both moves confirmed');
	assert.equal(app.pendingQueueMoves.length, 0);
});

test('playlist handle eligibility flips with the queue without re-rendering the DOM', () => {
	const { app } = playerHarness();
	let renders = 0;
	const handles = [10, 11, 12].map(id => {
		const handle = {
			id,
			classes: new Set(),
			classList: {
				add: name => handle.classes.add(name),
				remove: name => handle.classes.delete(name),
				toggle: (name, on) => on ? handle.classes.add(name) : handle.classes.delete(name)
			},
			tabIndex: 0,
			attributes: new Map(),
			setAttribute(name, value) { handle.attributes.set(name, value); },
			removeAttribute(name) { handle.attributes.delete(name); },
			closest: selector => selector === 'li[data-track-id]' ? { dataset: { trackId: String(id) } } : null
		};
		return handle;
	});
	app.playlistContainer = {
		querySelectorAll: selector => selector === '.playlist-cover-handle' ? handles : []
	};
	Object.defineProperty(app.playlistContainer, 'innerHTML', {
		set() { renders++; },
		get() { return ''; }
	});
	const track = index => ({ __sessionIndex: index });
	// État 1 : la file de lecture contient 10 et 12 — 11 hors file.
	app.lastPlaybackState = { currentId: 5, queue: [10, 12].map(track) };
	app.refreshPlaylistHandleEligibility();
	assert.deepEqual([...handles[0].classes], ['queue-reorder-eligible']);
	assert.equal(handles[1].classes.has('queue-reorder-eligible'), false);
	assert.equal(handles[1].tabIndex, -1, 'out-of-queue handles are not focusable');
	assert.equal(handles[0].tabIndex, 0);
	assert.equal(handles[1].attributes.get('aria-disabled'), 'true');
	assert.equal(handles[1].attributes.get('title'),
		"Hors des prochains morceaux : l'ordre de lecture ne peut pas être changé depuis ce titre");
	assert.equal(renders, 0, 'no DOM re-render for eligibility');
	// État 2 : la file change (10 joué → courant, 11 devient prochain) —
	// bascule SANS re-render, courant/historique réinitialisés.
	app.lastPlaybackState = { currentId: 10, queue: [11, 12].map(track) };
	app.refreshPlaylistHandleEligibility();
	assert.equal(handles[0].classes.has('queue-reorder-eligible'), false, 'played/current tracks flip back');
	assert.equal(handles[0].tabIndex, -1);
	assert.equal(handles[0].attributes.get('aria-disabled'), 'true');
	assert.equal(handles[1].classes.has('queue-reorder-eligible'), true, 'new candidates become active');
	assert.equal(handles[1].tabIndex, 0);
	assert.equal(handles[1].attributes.has('aria-disabled'), false);
	assert.equal(renders, 0, 'still no DOM re-render');
});

test('renderPlaylistTracks renders and binds rows without relying on a missing App method', () => {
	const { app, context } = playerHarness();
	app.escapeHtml = value => String(value ?? '');
	app.likeButtonMarkup = () => '';
	app.richPlaylistDisplay = true;
	app.previewedPlaylist = 'mix.json';
	app.selectedPlaylists = ['mix.json'];
	app.playlistTracks = [1, 2, 3].map(index => ({ title: `T${index}`, __sessionIndex: index }));
	// Faux DOM minimal : createElement fabrique des rangées/éléments
	// suffisants pour renderTrackPages + bindQueueSwipe (réels du contexte).
	const fakeElement = () => ({
		id: '',
		className: '',
		dataset: {},
		innerHTML: '',
		title: '',
		classList: { add() {}, remove() {}, toggle() {} },
		style: { setProperty() {}, removeProperty() {} },
		addEventListener() {},
		setPointerCapture() {},
		querySelector: () => ({ addEventListener() {} }),
		querySelectorAll: () => []
	});
	const created = [], appended = [];
	const previousCreateElement = context.document.createElement;
	const previousFragment = context.document.createDocumentFragment;
	context.document.createElement = () => { const element = fakeElement(); created.push(element); return element; };
	context.document.createDocumentFragment = () => ({ appendChild(child) { appended.push(child); } });
	app.playlistContainer = {
		innerHTML: '',
		appendChild: () => appended.push('container'),
		querySelector: () => null,
		querySelectorAll: () => []
	};
	try {
		// AVANT le fix, this.bindQueueReorder (méthode App absente) jetait
		// un TypeError au premier renderRow → liste vide. Le rendu doit
		// maintenant se terminer et attacher les 3 rangées.
		app.renderPlaylistTracks();
	} finally {
		context.document.createElement = previousCreateElement;
		context.document.createDocumentFragment = previousFragment;
	}
	assert.equal(appended.filter(item => item === 'container').length, 1,
		'the page fragment is appended once');
	assert.equal(created.length >= 3, true, 'three rows are created and bound');
	// Le markup des rangées porte bien la poignée photo (appel direct).
	assert.equal(created[0].innerHTML.includes('queue-reorder-handle queue-reorder-cover'), true);
	// La liste n'a jamais été laissée vide par une erreur de rendu.
	assert.equal(String(app.playlistContainer.innerHTML).includes('Chargement'), false);
});

test('REPRO one En cours gesture produces exactly one mapped POST (no duplicate bind)', async () => {
	const { app, context } = playerHarness();
	// VRAIE bindQueueReorder injectée dans le contexte vm (le code de
	// playlist-view appelle l'identifiant nu) + vrais timers (le hold du
	// contexte ne s'active jamais — stub) ; restaurés en finally.
	const { bindQueueReorder: realBind } = await import('../src/track-gestures.js');
	const posts = [], statuses = [], mapCalls = [];
	app.escapeHtml = value => String(value ?? '');
	app.likeButtonMarkup = () => '';
	app.richPlaylistDisplay = true;
	app.selectedPlaylists = ['mix.json'];
	app.playlistTracks = [1, 2, 3].map(index => ({ title: `T${index}`, __sessionIndex: index }));
	// File de lecture ≠ ordre playlist : [3, 1, 2].
	app.lastPlaybackState = { currentId: 0, queue: [3, 1, 2].map(index => ({ title: `T${index}`, __sessionIndex: index })) };
	app.setQueueReorderStatus = message => statuses.push(message);
	app.syncPrefetchedTransitions = async () => {};
	app.prefetchUpcomingTrack = () => {};
	app.updatePlaybackUi = state => { app.lastPlaybackState = state; };
	const track = index => ({ title: `T${index}`, __sessionIndex: index });
	// Mock service : APPLIQUE l'ordre du body (sémantique serveur) et compte.
	app.apiFetch = async (endpoint, method, body) => {
		if (endpoint === '/queue/reorder') {
			posts.push(body);
			const ids = [...body.snapshot];
			const [moved] = ids.splice(body.from, 1);
			ids.splice(body.to, 0, moved);
			return { currentId: body.currentId ?? 0, current: { title: `T${moved}` }, queue: ids.map(track) };
		}
		throw new Error('unexpected request');
	};
	// Faux DOM : rangées créées dans l'ORDRE PROJETÉ (visuel) — la file
	// [3,1,2] projette la playlist [1,2,3] en [3,1,2] ; la géométrie suit
	// l'INDEX DE CRÉATION (position DOM réelle), jamais l'id.
	const created = [], appended = [];
	let domIndexCounter = 0;
	const fakeElement = () => {
		const domIndex = domIndexCounter++;
		return {
			id: '',
			className: '',
			dataset: {},
			innerHTML: '',
			title: '',
			isConnected: true,
			classList: { add() {}, remove() {}, toggle() {} },
			style: { setProperty() {}, removeProperty() {} },
			listeners: {},
			addEventListener(type, handler) { (this.listeners[type] ||= []).push(handler); },
			dispatch(type, event) { for (const listener of this.listeners[type] || []) listener(event); },
			setPointerCapture() {},
			querySelector: () => ({ addEventListener() {} }),
			querySelectorAll: () => [],
			getBoundingClientRect() { return { top: domIndex * 60, height: 50 }; }
		};
	};
	const previousCreateElement = context.document.createElement;
	const previousFragment = context.document.createDocumentFragment;
	const previousBind = context.bindQueueReorder;
	const previousSetTimeout = context.setTimeout;
	const previousClearTimeout = context.clearTimeout;
	context.document.createElement = () => { const element = fakeElement(); created.push(element); return element; };
	context.document.createDocumentFragment = () => ({ appendChild() {} });
	context.bindQueueReorder = realBind;
	context.setTimeout = setTimeout;
	context.clearTimeout = clearTimeout;
	app.playlistContainer = {
		innerHTML: '',
		appendChild: () => appended.push('container'),
		querySelector: () => null,
		querySelectorAll: selector => selector === 'li[data-track-id]' ? [...created] : []
	};
	try {
		// Espion onDrop (via le mapping) : compteur de gestes.
		const realMap = app.mapPlaylistDropToQueue.bind(app);
		app.mapPlaylistDropToQueue = drop => { mapCalls.push(drop); return realMap(drop); };
		app.renderPlaylistTracks();
		assert.equal(created.length, 3, 'three rows rendered');
		// La projection VISUELLE de la file [3,1,2] sur la playlist [1,2,3]
		// donne l'ordre DOM [3, 1, 2] — la rangée du HAUT montre le titre 3.
		assert.deepEqual(created.map(row => Number(row.dataset.trackId)), [3, 1, 2],
			'the rendered order is the projected reading order');
		// UN geste souris depuis la pochette de la rangée VISUELLE du haut
		// (track 3) : pointerdown → hold → move vers le bas → pointerup.
		const pointerEvent = (clientY, overrides = {}) => ({
			pointerType: 'mouse', isPrimary: true, button: 0, pointerId: 1,
			clientX: 24, clientY, target: { closest: selector => selector === '.queue-reorder-handle' ? {} : null },
			...overrides
		});
		created[0].dispatch('pointerdown', pointerEvent(30));
		await new Promise(resolve => setTimeout(resolve, 420));
		created[0].dispatch('pointermove', pointerEvent(150));
		created[0].dispatch('pointerup', pointerEvent(150));
		// Le POST part en microtâche (void) : laisser la file se vider.
		await new Promise(resolve => setTimeout(resolve, 0));
		// Résultat attendu : UN onDrop, UN POST, ordre final cohérent avec
		// le morceau DÉPLACÉ (le 3 visuel part à la fin de l'ordre de lecture).
		assert.equal(mapCalls.length, 1, 'one gesture = one onDrop');
		assert.equal(posts.length, 1, 'one gesture = exactly one POST');
		assert.deepEqual(JSON.parse(JSON.stringify(posts[0])),
			{ from: 0, to: 2, snapshot: [3, 1, 2], currentId: 0 },
			'the drop maps the VISUAL first row to the end of the reading order');
		assert.deepEqual(JSON.parse(JSON.stringify(app.lastPlaybackState.queue.map(item => item.__sessionIndex))),
			[1, 2, 3], 'the moved track (3) now reads last');
		assert.equal(statuses.at(-1), 'File mise à jour.');
	} finally {
		context.document.createElement = previousCreateElement;
		context.document.createDocumentFragment = previousFragment;
		context.bindQueueReorder = previousBind;
		context.setTimeout = previousSetTimeout;
		context.clearTimeout = previousClearTimeout;
	}
});

test('the playlist rich rows wrap their cover in the reading-order handle', () => {
	const { app } = playerHarness();
	app.escapeHtml = value => String(value ?? '');
	app.likeButtonMarkup = () => '';
	app.richPlaylistDisplay = true;
	const markup = app.playlistItemMarkup({ title: 'A', artist: 'X', albumCoverURL: 'https://img.test/a.jpg' });
	// La photo est DANS .song-main (tap = lecture préservé par bulle) et
	// dans le bouton poignée honnête (lecture, pas playlist).
	assert.equal(markup.includes('<div class="song-main">'), true);
	assert.equal(markup.includes('queue-reorder-handle queue-reorder-cover'), true);
	assert.equal(markup.includes("Changer l'ordre de lecture de A"), true);
	assert.equal(markup.includes('draggable="false"'), true, 'no native image drag');
	assert.equal(markup.includes('song-cover-placeholder'), false);
	// Sans pochette riche → placeholder dans la même poignée.
	const plainCover = app.playlistItemMarkup({ title: 'B', artist: 'Y' });
	assert.equal(plainCover.includes('song-cover-placeholder'), true);
	// Mode simple (pas de photo) : AUCUNE fausse poignée.
	app.richPlaylistDisplay = false;
	const noCover = app.playlistItemMarkup({ title: 'C' });
	assert.equal(noCover.includes('queue-reorder-handle'), false, 'no fake drag without a photo');
});

test('the drag gesture honours eligibleRows: non candidates never drag', async () => {
	const { bindQueueReorder: realBind } = await import('../src/track-gestures.js');
	const drops = [], cancels = [];
	const rows = [20, 21, 22].map((id, index) => ({
		dataset: { trackId: String(id) },
		isConnected: true,
		tabIndex: -1,
		parentElement: null,
		classList: { add() {}, remove() {}, toggle() {} },
		style: { setProperty() {}, removeProperty() {} },
		addEventListener: (type, handler) => { (rows[index].listeners[type] ||= []).push(handler); },
		listeners: {},
		dispatch(type, event) { for (const listener of this.listeners[type] || []) listener(event); },
		setPointerCapture() {},
		rect: { top: index * 60, height: 50 },
		getBoundingClientRect: () => ({ top: rows[index].rect.top, height: rows[index].rect.height })
	}));
	const parent = { querySelectorAll: () => rows };
	rows.forEach(row => { row.parentElement = parent; });
	// Candidats dynamiques : 21 n'appartient PAS aux 20 prochains.
	const eligibleRows = () => [rows[0], rows[2]];
	const handleTarget = { closest: selector => selector === '.queue-reorder-handle' ? {} : null };
	const touchEvent = clientY => ({
		touches: [{ identifier: 7, clientX: 200, clientY }],
		changedTouches: [{ identifier: 7, clientX: 200, clientY }],
		target: handleTarget,
		cancelable: true,
		preventDefault() {}
	});
	const detach = realBind(rows[1], {
		eligibleRows,
		snapshotOf: () => eligibleRows().map(candidate => Number(candidate.dataset.trackId)),
		onDrop: drop => drops.push(drop),
		onCancel: reason => cancels.push(reason)
	});
	// Non-candidate : hold complet → RIEN (ni drag, ni drop, ni statut).
	rows[1].dispatch('touchstart', touchEvent(30));
	await new Promise(resolve => setTimeout(resolve, 420));
	assert.equal(drops.length, 0, 'a non candidate never drags');
	assert.deepEqual(cancels, []);
	// Candidate (rows[0]) : le geste fonctionne, snapshot = candidats
	// (ordre playlist rendu), destination géométrique sur candidats.
	const candidateBind = realBind(rows[0], {
		eligibleRows,
		snapshotOf: () => eligibleRows().map(candidate => Number(candidate.dataset.trackId)),
		onDrop: drop => drops.push(drop),
		onCancel: reason => cancels.push(reason)
	});
	rows[0].dispatch('touchstart', touchEvent(30));
	await new Promise(resolve => setTimeout(resolve, 420));
	rows[0].dispatch('touchend', touchEvent(90));
	// Géométrie sur candidats [20, 22] : pointeur 90 → au-dessus du milieu
	// de 22 (centre 145 ? non — 90 < 145) → to 0 = from → no-move attendu.
	assert.deepEqual(drops, []);
	assert.deepEqual(cancels, ['no-move']);
	// Drop plus bas : le milieu de 22 (145) sous le pointeur → to 1.
	rows[0].dispatch('touchstart', touchEvent(30));
	await new Promise(resolve => setTimeout(resolve, 420));
	rows[0].dispatch('touchend', touchEvent(150));
	assert.deepEqual(drops, [{ from: 0, to: 1, snapshot: [20, 22] }],
		'the candidate drop maps playlist order to queue order');
	detach();
	candidateBind();
});

test('android bridge: the reorder mutation posts through the web then refreshes the native state', async () => {
	const { app } = playerHarness();
	const bridgeGets = [], webPosts = [];
	const bridge = {
		postMessage(raw) {
			const envelope = JSON.parse(raw);
			bridgeGets.push(envelope.payload.path);
			const data = envelope.payload.path === '/playback_state'
				? { currentId: 0, current: { title: 'Ordre natif' }, queue: [{ title: 'Ordre natif', __sessionIndex: 3 }] }
				: {};
			queueMicrotask(() => bridge.onmessage({
				data: JSON.stringify({ id: envelope.id, response: { status: 200, data } })
			}));
		},
		onmessage: null
	};
	const host = {
		YouPlayerNative: bridge,
		setTimeout, clearTimeout,
		addEventListener() {},
		top: null
	};
	host.top = host;
	// L'originalApi simulé : la webview porte la mutation elle-même.
	app.apiFetch = async (endpoint, method, body) => {
		webPosts.push({ endpoint, method, body });
		if (endpoint === '/queue/reorder') {
			return { currentId: 0, current: { title: 'Web order' }, queue: [{ title: 'Web order', __sessionIndex: 3 }] };
		}
		throw new Error('unexpected web request');
	};
	assert.equal(installAndroidPlayer(app, host), true);
	const result = await app.apiFetch('/queue/reorder', 'POST', { from: 2, to: 0, snapshot: [1, 2, 3], currentId: 0 });
	assert.deepEqual(webPosts, [{ endpoint: '/queue/reorder', method: 'POST',
		body: { from: 2, to: 0, snapshot: [1, 2, 3], currentId: 0 } }],
		'the mutation goes through the web HTTP (not the Java allowlist)');
	// Le rafraîchissement passe par le pont (serverState natif mis à jour).
	assert.deepEqual(bridgeGets, ['/playback_state']);
	// La réponse fraîche (pont) est adoptée : le publish périodique ne peut
	// plus écraser l'ordre.
	assert.equal(result.current.title, 'Ordre natif');
});

test('the drag gesture reports touchcancel, mismatches and no-op drops through onCancel', async () => {
	const { bindQueueReorder: realBind } = await import('../src/track-gestures.js');
	const drops = [], cancels = [];
	const rows = [10, 11, 12].map((id, index) => {
		const element = {
			dataset: { trackId: String(id) },
			isConnected: true,
			tabIndex: -1,
			classes: new Set(),
			classList: {
				add: name => element.classes.add(name),
				remove: name => element.classes.delete(name),
				toggle: (name, on) => on ? element.classes.add(name) : element.classes.delete(name)
			},
			style: {
				properties: new Map(),
				setProperty(name, value) { element.style.properties.set(name, value); },
				removeProperty(name) { element.style.properties.delete(name); }
			},
			addEventListener: (type, handler) => { (element.listeners[type] ||= []).push(handler); },
			listeners: {},
			dispatch(type, event) { for (const listener of this.listeners[type] || []) listener(event); },
			setPointerCapture() {},
			rect: { top: index * 60, height: 50 },
			getBoundingClientRect: () => ({ top: element.rect.top, height: element.rect.height })
		};
		return element;
	});
	const parent = { querySelectorAll: () => rows };
	rows.forEach(row => { row.parentElement = parent; });
	const detach = realBind(rows[0], {
		snapshotOf: () => [10, 11, 12],
		onDrop: drop => drops.push(drop),
		onCancel: reason => cancels.push(reason)
	});
	const pointerEvent = overrides => ({
		pointerType: 'mouse', isPrimary: true, button: 0, pointerId: 1,
		clientX: 100, clientY: 30, target: { closest: () => null }, ...overrides
	});
	const touchEvent = overrides => ({
		touches: [{ identifier: 7, clientX: 200, clientY: 30, ...overrides?.touch }],
		changedTouches: [{ identifier: 7, clientX: 200, clientY: 30, ...overrides?.changed }],
		// Départ sur la poignée (seul départ tactile éligible).
		target: { closest: selector => selector === '.queue-reorder-handle' ? {} : null },
		cancelable: true,
		preventDefault() {}
	});
	// 1. Pré-hold : un déplacement annule SANS signaler (scroll ordinaire).
	rows[0].dispatch('pointerdown', pointerEvent({}));
	rows[0].dispatch('pointermove', pointerEvent({ clientY: 75 }));
	assert.deepEqual(cancels, [], 'a pre-hold move never signals onCancel');
	// 2. No-op : drop à la position d'origine → 'no-move', pas de POST.
	rows[0].dispatch('pointerdown', pointerEvent({}));
	await new Promise(resolve => setTimeout(resolve, 420));
	rows[0].dispatch('pointerup', pointerEvent({ clientY: 30 }));
	assert.deepEqual(drops, [], 'a same-position drop never posts');
	assert.deepEqual(cancels, ['no-move']);
	// 3. Touchcancel APRÈS activation → signalé (Chrome Android).
	rows[0].dispatch('touchstart', touchEvent());
	await new Promise(resolve => setTimeout(resolve, 420));
	rows[0].dispatch('touchcancel');
	assert.deepEqual(cancels, ['no-move', 'touchcancel'],
		'a browser steal after activation is reported');
	// 4. Touchend sans la touche du drag (identifiant différent) → signalé.
	rows[0].dispatch('touchstart', touchEvent());
	await new Promise(resolve => setTimeout(resolve, 420));
	rows[0].dispatch('touchend', touchEvent({ changed: { identifier: 99 } }));
	assert.deepEqual(cancels, ['no-move', 'touchcancel', 'touchend-mismatch']);
	detach();
});

test('keyboard Alt+Arrow reorders from the focused handle and stays refused on other buttons', async () => {
	const { bindQueueReorder: realBind } = await import('../src/track-gestures.js');
	const drops = [];
	const rows = [10, 11, 12].map((id, index) => ({
		dataset: { trackId: String(id) },
		isConnected: true,
		tabIndex: -1,
		parentElement: null,
		// cancel()/activate() touchent classList et style de CHAQUE rangée
		// (parent.querySelectorAll) : fixtures minimales requises.
		classList: { add() {}, remove() {}, toggle() {} },
		style: { setProperty() {}, removeProperty() {} },
		addEventListener: (type, handler) => { (rows[index].listeners[type] ||= []).push(handler); },
		listeners: {},
		dispatch(type, event) { for (const listener of this.listeners[type] || []) listener(event); },
		rect: { top: index * 60, height: 50 },
		getBoundingClientRect: () => ({ top: rows[index].rect.top, height: rows[index].rect.height })
	}));
	const parent = { querySelectorAll: () => rows };
	rows.forEach(row => { row.parentElement = parent; });
	const detach = realBind(rows[0], {
		snapshotOf: () => [10, 11, 12],
		onDrop: drop => drops.push(drop)
	});
	const keyEvent = matched => ({
		altKey: true, key: 'ArrowDown',
		// Sémantique réelle de closest : liste de sélecteurs ('button, input, a').
		target: { closest: selector => selector.split(',').map(part => part.trim()).includes(matched) ? {} : null },
		preventDefault() {}
	});
	// Alt+↓ depuis la poignée focalisée : réordonnancement demandé.
	rows[0].dispatch('keydown', keyEvent('.queue-reorder-handle'));
	assert.deepEqual(drops, [{ from: 0, to: 1, snapshot: [10, 11, 12] }],
		'Alt+Arrow works from the focused handle');
	// Alt+↓ depuis un autre bouton (like, etc.) : refusé.
	rows[0].dispatch('keydown', keyEvent('button'));
	assert.equal(drops.length, 1, 'Alt+Arrow stays refused on other buttons');
	detach();
});

test('a stuck pending transition blocks the reorder with a visible status and no POST', async () => {
	const { app } = playerHarness();
	const posted = [], statuses = [], renders = [];
	app.currentSpecialStream = null;
	app.nextSongLoading = false;
	app.streamSeekPending = null;
	app.setQueueReorderStatus = message => statuses.push(message);
	app.lastPlaybackState = { currentId: 0, queue: [{ __sessionIndex: 1 }, { __sessionIndex: 2 }] };
	// Transition coincée : /prefetched_next en échec laisse la file non vide.
	app.pendingPrefetchedTransitions = [{ id: 't1', previousTrackId: 0, expectedTrackId: 5 }];
	app.syncPrefetchedTransitions = async () => {};
	app.apiFetch = async (endpoint, method) => {
		posted.push({ endpoint, method });
		return null;
	};
	const realRender = app.renderUpcomingQueue.bind(app);
	app.renderUpcomingQueue = q => { renders.push((q || []).map(item => item?.__sessionIndex ?? null)); realRender(q); };
	await app.reorderQueueTracks({ from: 0, to: 1, snapshot: [1, 2] });
	assert.equal(posted.length, 0, 'no POST while a transition is pending');
	assert.deepEqual(statuses,
		['Réordonnancement annulé : une transition de morceau est en cours. Réessaie dans un instant.'],
		'the block is visible, never silent');
	// La garde purge les mouvements de l'opération et ROLLBACK le rendu
	// spéculatif (l'UI ne reste jamais bloquée sur un état non confirmé).
	assert.equal(app.pendingQueueMoves.length, 0, 'the pending moves are purged');
	assert.deepEqual(renders.at(-1), [1, 2], 'the speculative render is rolled back to the confirmed queue');
	// Garde d'entrée : changement de morceau en cours → statut explicite.
	app.nextSongLoading = true;
	await app.reorderQueueTracks({ from: 0, to: 1, snapshot: [1, 2] });
	assert.equal(posted.length, 0);
	assert.equal(statuses.at(-1),
		'Impossible de réordonner : un changement de morceau est en cours.');
});

test('two drops before the first POST resolves produce recomputed bodies and two optimistic renders', async () => {
	const { app } = playerHarness();
	const posts = [], renders = [], statuses = [];
	app.currentSpecialStream = null;
	app.nextSongLoading = false;
	app.streamSeekPending = null;
	app.setQueueReorderStatus = message => statuses.push(message);
	app.syncPrefetchedTransitions = async () => {};
	app.prefetchUpcomingTrack = () => {};
	// updatePlaybackUi stub (le vrai toucherait le DOM absent du contexte vm).
	app.updatePlaybackUi = state => { app.lastPlaybackState = state; app.renderUpcomingQueue(state.queue || []); };
	const track = index => ({ title: `T${index}`, __sessionIndex: index });
	app.lastPlaybackState = { currentId: 0, queue: [1, 2, 3, 4].map(track) };
	const realRender = app.renderUpcomingQueue.bind(app);
	app.renderUpcomingQueue = q => { renders.push((q || []).map(item => item?.__sessionIndex ?? null)); realRender(q); };
	let resolveFirst;
	const firstGate = new Promise(resolve => { resolveFirst = resolve; });
	app.apiFetch = async (endpoint, method, body) => {
		if (endpoint === '/queue/reorder') {
			posts.push(body);
			if (posts.length === 1) {
				await firstGate;
				return { currentId: 0, current: { title: 'T3' }, queue: [3, 1, 2, 4].map(track) };
			}
			return { currentId: 0, current: { title: 'T1' }, queue: [1, 3, 2, 4].map(track) };
		}
		throw new Error('unexpected request');
	};
	// Drop 1 : rendu optimiste IMMÉDIAT, POST 1 en attente.
	const first = app.reorderQueueTracks({ from: 2, to: 0, snapshot: [1, 2, 3, 4] });
	assert.deepEqual(renders.at(-1), [3, 1, 2, 4], 'the first drop renders optimistically at once');
	// Laisse la tâche démarrer (microtasks) : le POST 1 est parti et attend.
	await new Promise(resolve => setTimeout(resolve, 0));
	assert.equal(posts.length, 1);
	assert.deepEqual(JSON.parse(JSON.stringify(posts[0])),
		{ from: 2, to: 0, snapshot: [1, 2, 3, 4], currentId: 0 });
	// Drop 2 PENDANT le POST 1 : capturé dans l'état optimiste combiné.
	const second = app.reorderQueueTracks({ from: 1, to: 0, snapshot: [3, 1, 2, 4] });
	assert.deepEqual(renders.at(-1), [1, 3, 2, 4], 'the second drop renders the combined optimistic state');
	assert.equal(posts.length, 1, 'the second POST waits for the first edit');
	resolveFirst();
	await Promise.all([first, second]);
	// POST 2 RECALCULÉ dans l'ordre confirmé (source 1, ancre 3) — snapshot
	// frais, jamais le snapshot du geste réutilisé aveuglément.
	assert.equal(posts.length, 2);
	assert.deepEqual(JSON.parse(JSON.stringify(posts[1])),
		{ from: 1, to: 0, snapshot: [3, 1, 2, 4], currentId: 0 });
	assert.equal(app.lastPlaybackState.queue[0].__sessionIndex, 1, 'both moves are confirmed');
	assert.equal(app.pendingQueueMoves.length, 0);
	// Statut succès : une seule fois, à la confirmation du DERNIER mouvement
	// (jamais entre les deux POST ni pendant qu'un mouvement est en vol).
	assert.equal(statuses.filter(message => message === 'File mise à jour.').length, 1);
	assert.equal(statuses.at(-1), 'File mise à jour.');
});

test('an account change during a pending reorder purges the moves without touching the other account', async () => {
	const { app } = playerHarness();
	const posted = [], refreshes = [], statuses = [];
	app.currentSpecialStream = null;
	app.nextSongLoading = false;
	app.streamSeekPending = null;
	app.setQueueReorderStatus = message => statuses.push(message);
	app.syncPrefetchedTransitions = async () => {};
	app.updatePlaybackUi = state => { app.lastPlaybackState = state; };
	app.prefetchUpcomingTrack = () => {};
	const queue = [1, 2, 3].map(index => ({ __sessionIndex: index }));
	app.lastPlaybackState = { currentId: 0, queue };
	app.currentUser = { id: 7 };
	app.accountPlaybackGeneration = 2;
	app.apiFetch = async (endpoint, method, body) => {
		if (endpoint === '/queue/reorder') {
			posted.push(body);
			// Le compte change PENDANT l'attente du POST.
			app.currentUser = { id: 9 };
			app.accountPlaybackGeneration = 3;
			return { currentId: 0, queue };
		}
		if (endpoint === '/playback_state') { refreshes.push(endpoint); return { currentId: 0, queue }; }
		throw new Error('unexpected request');
	};
	await app.reorderQueueTracks({ from: 0, to: 1, snapshot: [1, 2, 3] });
	assert.equal(posted.length, 1, 'no retry for another account');
	assert.equal(refreshes.length, 0, 'no refresh for another account');
	assert.equal(app.lastPlaybackState.current, undefined, 'the other account state is never adopted');
	assert.equal(app.pendingQueueMoves.length, 0, 'the pending moves are purged');
});

test('a confirmed move followed by a refused one reports the combined status and keeps the confirmed order', async () => {
	const { app } = playerHarness();
	const posts = [], statuses = [], renders = [], refreshes = [];
	app.currentSpecialStream = null;
	app.nextSongLoading = false;
	app.streamSeekPending = null;
	app.setQueueReorderStatus = message => statuses.push(message);
	app.syncPrefetchedTransitions = async () => {};
	// Le succès déclenche un préchargement en tâche de fond (void) : stub
	// comme les autres fixtures, sinon rejet non géré après le test.
	app.prefetchUpcomingTrack = () => {};
	app.updatePlaybackUi = state => { app.lastPlaybackState = state; app.renderUpcomingQueue(state.queue || []); };
	const track = index => ({ title: `T${index}`, __sessionIndex: index });
	app.lastPlaybackState = { currentId: 0, queue: [1, 2, 3].map(track) };
	const realRender = app.renderUpcomingQueue.bind(app);
	app.renderUpcomingQueue = q => { renders.push((q || []).map(item => item?.__sessionIndex ?? null)); realRender(q); };
	app.apiFetch = async (endpoint, method, body) => {
		if (endpoint === '/queue/reorder') {
			posts.push(body);
			// POST 1 confirmé (persisté) ; POST 2 refusé (la lecture a
			// fait bouger la file serveur pendant l'attente).
			if (posts.length === 1) return { currentId: 0, current: { title: 'T1' }, queue: [2, 1, 3].map(track) };
			app.lastApiError = { status: 409 };
			return null;
		}
		if (endpoint === '/playback_state') { refreshes.push(endpoint); return { currentId: 0, current: { title: 'Resync' }, queue: [2, 1, 3].map(track) }; }
		throw new Error('unexpected request');
	};
	// Drop 1 : 1 → position 1 (succès) ; drop 2 : 2 → position 1, capturé
	// dans l'optimiste [2,1,3] pendant que le POST 1 est en vol.
	const first = app.reorderQueueTracks({ from: 0, to: 1, snapshot: [1, 2, 3] });
	const second = app.reorderQueueTracks({ from: 0, to: 1, snapshot: [2, 1, 3] });
	await Promise.all([first, second]);
	assert.equal(posts.length, 2);
	// Le mouvement 1 est CONFIRMÉ : l'ordre reste [2,1,3] — jamais un
	// rollback en arrière ni un faux succès global.
	assert.deepEqual(renders.at(-1), [2, 1, 3], 'the confirmed order stays');
	assert.deepEqual(statuses, ['Un déplacement enregistré, le suivant refusé : la file a changé.']);
	assert.equal(refreshes.length, 1, 'the display is resynced');
	assert.equal(app.pendingQueueMoves.length, 0);
});

test('a playback_state GET started before a confirmed reorder is ignored as stale, one started after is adopted', async () => {
	const { app } = playerHarness();
	const statuses = [], rendered = [], prefetched = [];
	app.currentSpecialStream = null;
	app.nextSongLoading = false;
	app.streamSeekPending = null;
	app.setQueueReorderStatus = message => statuses.push(message);
	app.syncPrefetchedTransitions = async () => {};
	app.updatePlaybackUi = state => { app.lastPlaybackState = state; app.renderUpcomingQueue(state.queue || []); };
	const track = index => ({ title: `T${index}`, __sessionIndex: index });
	const freshQueue = [2, 1, 3].map(track);
	app.lastPlaybackState = { currentId: 0, queue: [1, 2, 3].map(track) };
	let resolveGet;
	const getGate = new Promise(resolve => { resolveGet = resolve; });
	app.apiFetch = async (endpoint, method, body) => {
		if (endpoint === '/playback_state') {
			// GET lancé avant le drop : sa réponse porte l'ANCIEN ordre.
			await getGate;
			return { currentId: 0, current: { title: 'Stale' }, queue: [1, 2, 3].map(track) };
		}
		if (endpoint === '/queue/reorder') return { currentId: 0, current: { title: 'T2' }, queue: freshQueue };
		throw new Error('unexpected request');
	};
	const realRender = app.renderUpcomingQueue.bind(app);
	app.renderUpcomingQueue = q => { rendered.push((q || []).map(item => item?.__sessionIndex ?? null)); realRender(q); };
	app.prefetchUpcomingTrack = queue => prefetched.push(queue);
	// GET démarré AVANT le drop, résolvant APRÈS le succès du POST.
	const staleRefresh = app.refreshPlaybackState();
	await app.reorderQueueTracks({ from: 0, to: 1, snapshot: [1, 2, 3] });
	// Succès : ordre confirmé rendu, préchargement du nouveau premier.
	assert.deepEqual(rendered.at(-1), [2, 1, 3], 'the confirmed order is rendered');
	assert.deepEqual(prefetched, [freshQueue]);
	resolveGet();
	await staleRefresh;
	// La réponse GET périmée (ordre d'avant le POST) est ignorée : l'ordre
	// confirmé reste rendu, l'état courant et le préchargement intacts.
	assert.deepEqual(rendered.at(-1), [2, 1, 3], 'the stale response never re-renders');
	assert.equal(app.lastPlaybackState.current.title, 'T2');
	assert.equal(prefetched.length, 1, 'the prefetch is not replaced');
	// Un GET initié APRÈS la confirmation est adopté normalement.
	await app.refreshPlaybackState();
	assert.equal(app.lastPlaybackState.current.title, 'Stale', 'a post-confirmation refresh is adopted');
	assert.deepEqual(rendered.at(-1), [1, 2, 3]);
});

test('an external refresh that changes the confirmed queue cancels the pending optimism without a blind POST', async () => {
	const { app } = playerHarness();
	const posts = [], statuses = [];
	app.currentSpecialStream = null;
	app.nextSongLoading = false;
	app.streamSeekPending = null;
	app.setQueueReorderStatus = message => statuses.push(message);
	app.syncPrefetchedTransitions = async () => {};
	app.updatePlaybackUi = state => { app.lastPlaybackState = state; };
	app.prefetchUpcomingTrack = () => {};
	const track = index => ({ title: `T${index}`, __sessionIndex: index });
	const refreshes = [];
	app.lastPlaybackState = { currentId: 0, queue: [1, 2, 3, 4].map(track) };
	app.currentUser = { id: 7 };
	let resolveFirst;
	const firstGate = new Promise(resolve => { resolveFirst = resolve; });
	app.apiFetch = async (endpoint, method, body) => {
		if (endpoint === '/queue/reorder') {
			posts.push(body);
			await firstGate;
			return { currentId: 0, current: { title: 'T3' }, queue: [3, 1, 2, 4].map(track) };
		}
		if (endpoint === '/playback_state') { refreshes.push(endpoint); return { currentId: 0, queue: [9, 8].map(track) }; }
		throw new Error('unexpected request');
	};
	const first = app.reorderQueueTracks({ from: 2, to: 0, snapshot: [1, 2, 3, 4] });
	await new Promise(resolve => setTimeout(resolve, 0));
	assert.equal(posts.length, 1);
	// Refresh extérieur (autre appareil) : la file confirmée change et le
	// hook (tel qu'appelé par updatePlaybackUi) annule l'optimisme.
	app.lastPlaybackState = { currentId: 0, queue: [9, 8].map(track) };
	app.renderQueueWithPendingMoves();
	assert.equal(app.pendingQueueMoves.length, 0, 'the pending optimism is cancelled');
	assert.equal(app.pendingQueueBaseIds, null);
	// Même compte : statut visible, sans refresh ajouté (le rendu serveur
	// est déjà pris en charge par updatePlaybackUi).
	assert.equal(statuses.at(-1), 'Réordonnancement annulé : la file a changé. Réessaie.');
	assert.equal(refreshes.length, 0, 'no extra refresh from the hook');
	// Résolution du POST 1 déjà parti : adoption autoritaire du serveur,
	// AUCUN second POST sur la base devenue inconnue.
	resolveFirst();
	await first;
	assert.equal(posts.length, 1, 'no blind POST on a changed server queue');
});

test('a failed POST preserves another account pending moves thanks to the guard before the purge', async () => {
	const { app } = playerHarness();
	const statuses = [], refreshes = [];
	app.currentSpecialStream = null;
	app.nextSongLoading = false;
	app.streamSeekPending = null;
	app.setQueueReorderStatus = message => statuses.push(message);
	app.syncPrefetchedTransitions = async () => {};
	app.updatePlaybackUi = state => { app.lastPlaybackState = state; };
	const track = index => ({ __sessionIndex: index });
	const queue = [1, 2, 3].map(track);
	app.lastPlaybackState = { currentId: 0, queue };
	app.currentUser = { id: 7 };
	app.accountPlaybackGeneration = 2;
	let rejectFirst;
	const firstGate = new Promise((resolve, reject) => { rejectFirst = reject; });
	app.apiFetch = async (endpoint, method, body) => {
		if (endpoint === '/queue/reorder') {
			await firstGate.catch(() => { throw new Error('network down'); });
			return { currentId: 0, queue };
		}
		if (endpoint === '/playback_state') { refreshes.push(endpoint); return { currentId: 0, queue }; }
		throw new Error('unexpected request');
	};
	const pending = app.reorderQueueTracks({ from: 0, to: 1, snapshot: [1, 2, 3] });
	await new Promise(resolve => setTimeout(resolve, 0));
	// PENDANT l'attente : un nouveau compte prend la main et pose SES
	// mouvements ; puis le POST du premier compte échoue (réseau).
	app.currentUser = { id: 9 };
	app.accountPlaybackGeneration = 3;
	const newAccountMoves = [{ trackId: 9, anchorId: 8, ownerId: 9, generation: 3 }];
	app.pendingQueueMoves.push(...newAccountMoves);
	rejectFirst();
	await pending;
	// Le catch est parti APRÈS la garde compte/époque : aucun statut ni
	// refresh pour l'ancien compte, mouvements du NOUVEAU compte préservés.
	assert.equal(statuses.length, 0, 'no status for the old account');
	assert.equal(refreshes.length, 0, 'no refresh for the old account');
	// Comparaison JSON normalisée : les objets traversent un contexte vm.
	assert.deepEqual(JSON.parse(JSON.stringify(app.pendingQueueMoves)),
		JSON.parse(JSON.stringify(newAccountMoves)),
		'the new account pending moves survive the old catch');
});

test('a drop whose DOM snapshot diverges from the model is cancelled without a POST', async () => {
	const { app } = playerHarness();
	const posted = [], statuses = [], refreshes = [];
	app.currentSpecialStream = null;
	app.nextSongLoading = false;
	app.streamSeekPending = null;
	app.setQueueReorderStatus = message => statuses.push(message);
	app.syncPrefetchedTransitions = async () => {};
	app.updatePlaybackUi = state => { app.lastPlaybackState = state; };
	const track = index => ({ __sessionIndex: index });
	const queue = [1, 2, 3].map(track);
	app.lastPlaybackState = { currentId: 0, queue };
	app.apiFetch = async (endpoint, method, body) => {
		if (endpoint === '/queue/reorder') { posted.push(body); return { currentId: 0, queue }; }
		if (endpoint === '/playback_state') { refreshes.push(endpoint); return { currentId: 0, queue }; }
		throw new Error('unexpected request');
	};
	// Le snapshot du geste (DOM) date d'AVANT un refresh extérieur : longueurs
	// égales mais ordre divergent → les positions sont ambiguës.
	await app.reorderQueueTracks({ from: 0, to: 1, snapshot: [9, 8, 7] });
	assert.equal(posted.length, 0, 'a diverged snapshot never posts');
	assert.equal(statuses.at(-1), 'Réordonnancement annulé : la file a changé. Réessaie.');
	assert.equal(refreshes.length, 1, 'the display is resynced');
});

test('a move rebased to a no-op is consumed without a POST and keeps the final status right', async () => {
	const { app } = playerHarness();
	const posts = [], statuses = [], renders = [];
	app.currentSpecialStream = null;
	app.nextSongLoading = false;
	app.streamSeekPending = null;
	app.setQueueReorderStatus = message => statuses.push(message);
	app.syncPrefetchedTransitions = async () => {};
	// Le succès déclenche un préchargement en tâche de fond (void) : stub
	// comme les autres fixtures, sinon rejet non géré après le test.
	app.prefetchUpcomingTrack = () => {};
	app.updatePlaybackUi = state => { app.lastPlaybackState = state; app.renderUpcomingQueue(state.queue || []); };
	const track = index => ({ title: `T${index}`, __sessionIndex: index });
	app.lastPlaybackState = { currentId: 0, queue: [1, 2, 3].map(track) };
	const realRender = app.renderUpcomingQueue.bind(app);
	app.renderUpcomingQueue = q => { renders.push((q || []).map(item => item?.__sessionIndex ?? null)); realRender(q); };
	app.apiFetch = async (endpoint, method, body) => {
		if (endpoint === '/queue/reorder') {
			posts.push(body);
			// Le serveur confirme une file où le second mouvement devient
			// identitaire (rebasage divergent).
			return { currentId: 0, current: { title: 'T1' }, queue: [1, 2, 3].map(track) };
		}
		throw new Error('unexpected request');
	};
	// Drop 1 : 1 → position 1 (ancre 3) — optimiste [2,1,3].
	const first = app.reorderQueueTracks({ from: 0, to: 1, snapshot: [1, 2, 3] });
	// Drop 2 PENDANT le POST : 2 → position 1 (ancre 3) sur l'optimiste.
	const second = app.reorderQueueTracks({ from: 0, to: 1, snapshot: [2, 1, 3] });
	await Promise.all([first, second]);
	// POST 1 seul : le second mouvement, rebasé sur la réponse serveur,
	// donne postFrom === postTo → consommé SANS POST (l'endpoint aurait
	// répondu 400), rendu confirmé + restants, statut final honnête — la
	// baseline (file avant l'opération) = [1,2,3] = l'ordre confirmé final :
	// NET ZÉRO réel (le serveur n'a rien déplacé), pas un succès déguisé.
	assert.equal(posts.length, 1, 'the rebased no-op never posts');
	assert.equal(app.pendingQueueMoves.length, 0);
	assert.deepEqual(renders.at(-1), [1, 2, 3], 'the confirmed state is rendered');
	assert.equal(statuses.at(-1), "Aucun changement dans l'ordre de lecture.",
		'the confirmed order equals the baseline: honestly reported as net zero');
});

test('the hook purges another account moves silently and keeps the same account status', () => {
	const { app } = playerHarness();
	const statuses = [];
	app.setQueueReorderStatus = message => statuses.push(message);
	const track = index => ({ __sessionIndex: index });
	// Mouvements d'un AUTRE compte seulement : purge silencieuse.
	app.currentUser = { id: 7 };
	app.accountPlaybackGeneration = 2;
	app.pendingQueueMoves = [{ trackId: 5, anchorId: null, ownerId: 9, generation: 3 }];
	app.lastPlaybackState = { currentId: 0, queue: [1, 2].map(track) };
	app.renderQueueWithPendingMoves();
	assert.equal(app.pendingQueueMoves.length, 0, 'foreign moves are purged');
	assert.equal(statuses.length, 0, 'no message for another account moves');
	// Même compte + base changée : statut visible.
	app.pendingQueueMoves = [{ trackId: 1, anchorId: 2, ownerId: 7, generation: 2 }];
	app.lastPlaybackState = { currentId: 0, queue: [9, 8].map(track) };
	app.renderQueueWithPendingMoves();
	assert.equal(app.pendingQueueMoves.length, 0, 'the stale optimism is purged');
	assert.equal(statuses.at(-1), 'Réordonnancement annulé : la file a changé. Réessaie.');
});

test('a container with an active drag defers its re-render and catches up after the drop', () => {
	const { app } = playerHarness();
	let assignments = 0;
	let draggingRow = null;
	const container = {
		querySelectorAll: () => [],
		querySelector: selector => selector === '.queue-reorder-dragging' ? draggingRow : null
	};
	Object.defineProperty(container, 'innerHTML', {
		set() { assignments++; },
		get() { return ''; }
	});
	app.upcomingContainer = container;
	app.upcomingCounts = [];
	app.escapeHtml = value => String(value ?? '');
	const queue = [1, 2].map(index => ({ title: `T${index}`, __sessionIndex: index }));
	app.renderUpcomingQueue(queue);
	const firstCount = assignments;
	// Drag actif : le rendu concurrent (snapshot natif, refresh) est différé
	// — la rangée en cours de drag survit.
	draggingRow = {};
	app.renderUpcomingQueue([queue[1], queue[0]]);
	assert.equal(assignments, firstCount, 'an active drag defers the re-render');
	// Drag terminé : le prochain rendu rattrape le markup différé.
	draggingRow = null;
	app.renderUpcomingQueue([queue[1], queue[0]]);
	assert.equal(assignments, firstCount + 1, 'the deferred markup catches up after the drop');
	// Markup différé puis rendu frais DIFFÉRENT : un seul innerHTML — le
	// markup périmé n'est jamais appliqué avant le frais (aucun flicker).
	draggingRow = {};
	app.renderUpcomingQueue(queue);
	assert.equal(assignments, firstCount + 1, 'still deferred while dragging');
	draggingRow = null;
	app.renderUpcomingQueue([{ title: 'T3', __sessionIndex: 3 }]);
	assert.equal(assignments, firstCount + 2, 'only the fresh markup is applied, once');
});

test('a lost drag is reported instead of being silently dropped', async () => {
	const { bindQueueReorder: realBind } = await import('../src/track-gestures.js');
	const drops = [], cancels = [];
	const rows = [10, 11].map((id, index) => ({
		dataset: { trackId: String(id) },
		isConnected: true,
		tabIndex: -1,
		parentElement: null,
		classList: { add() {}, remove() {}, toggle() {} },
		style: { setProperty() {}, removeProperty() {} },
		addEventListener: (type, handler) => { (rows[index].listeners[type] ||= []).push(handler); },
		listeners: {},
		dispatch(type, event) { for (const listener of this.listeners[type] || []) listener(event); },
		setPointerCapture() {},
		rect: { top: index * 60, height: 50 },
		getBoundingClientRect: () => ({ top: rows[index].rect.top, height: rows[index].rect.height })
	}));
	const parent = { querySelectorAll: () => rows };
	rows.forEach(row => { row.parentElement = parent; });
	const detach = realBind(rows[0], {
		snapshotOf: () => [10, 11],
		onDrop: () => {},
		onCancel: reason => cancels.push(reason)
	});
	const pointerEvent = overrides => ({
		pointerType: 'mouse', isPrimary: true, button: 0, pointerId: 1,
		clientX: 100, clientY: 30, target: { closest: () => null }, ...overrides
	});
	// La rangée est remplacée (rendu concurrent) PENDANT le drag : le drop
	// est perdu mais SIGNALÉ (point UX 4).
	rows[0].dispatch('pointerdown', pointerEvent({}));
	await new Promise(resolve => setTimeout(resolve, 420));
	rows[0].isConnected = false;
	rows[0].dispatch('pointerup', pointerEvent({ clientY: 130 }));
	assert.deepEqual(cancels, ['lost-row'], 'a drop on a detached row is reported');
	// pointercancel après activation : signalé aussi.
	rows[0].isConnected = true;
	rows[0].dispatch('pointerdown', pointerEvent({}));
	await new Promise(resolve => setTimeout(resolve, 420));
	rows[0].dispatch('pointercancel');
	assert.deepEqual(cancels, ['lost-row', 'pointercancel']);
	detach();
});

test('the active touch gesture is captured at the document with a clean unregister and a watchdog', async () => {
	const { bindQueueReorder: realBind } = await import('../src/track-gestures.js');
	const drops = [], cancels = [];
	const rows = [10, 11].map((id, index) => ({
		dataset: { trackId: String(id) },
		isConnected: true,
		tabIndex: -1,
		parentElement: null,
		classList: { add() {}, remove() {}, toggle() {} },
		style: { setProperty() {}, removeProperty() {} },
		addEventListener: (type, handler) => { (rows[index].listeners[type] ||= []).push(handler); },
		listeners: {},
		dispatch(type, event) { for (const listener of this.listeners[type] || []) listener(event); },
		setPointerCapture() {},
		rect: { top: index * 60, height: 50 },
		getBoundingClientRect: () => ({ top: rows[index].rect.top, height: rows[index].rect.height })
	}));
	const parent = { querySelectorAll: () => rows };
	rows.forEach(row => { row.parentElement = parent; });
	// Faux document : add/remove/capture enregistrés, restore global garanti.
	const documentStub = {
		listeners: new Map(),
		hidden: false,
		addEventListener(type, handler) {
			const list = this.listeners.get(type) || [];
			list.push(handler);
			this.listeners.set(type, list);
		},
		removeEventListener(type, handler) {
			const next = (this.listeners.get(type) || []).filter(item => item !== handler);
			if (next.length === 0) this.listeners.delete(type);
			else this.listeners.set(type, next);
		},
		capture(type, event) {
			for (const handler of [...(this.listeners.get(type) || [])]) handler(event);
		}
	};
	const previousDocument = globalThis.document;
	globalThis.document = documentStub;
	const touchEvent = overrides => ({
		touches: [{ identifier: 7, clientX: 200, clientY: 30, ...overrides?.touch }],
		changedTouches: [{ identifier: 7, clientX: 200, clientY: 30, ...overrides?.changed }],
		target: { closest: selector => selector === '.queue-reorder-handle' ? {} : null },
		cancelable: true,
		preventDefault() {}
	});
	try {
		const detach = realBind(rows[0], {
			snapshotOf: () => [10, 11],
			onDrop: drop => drops.push(drop),
			onCancel: reason => cancels.push(reason),
			watchdogMs: 250
		});
		// Pré-hold : AUCUNE écoute documentaire (scroll ordinaire intact).
		rows[0].dispatch('touchstart', touchEvent());
		assert.equal(documentStub.listeners.size, 0, 'nothing is captured before the hold');
		await new Promise(resolve => setTimeout(resolve, 420));
		// Après le hold : touchend/touchcancel/visibilitychange en capture.
		assert.equal(documentStub.listeners.get('touchend')?.length, 1);
		assert.equal(documentStub.listeners.get('touchcancel')?.length, 1);
		assert.equal(documentStub.listeners.get('visibilitychange')?.length, 1);
		// Touchend dérouté hors de la rangée, vu par la CAPTURE → drop.
		documentStub.capture('touchend', touchEvent({ changed: { clientY: 90 } }));
		assert.deepEqual(drops, [{ from: 0, to: 1, snapshot: [10, 11] }],
			'a rerouted touchend still drops');
		// Double livraison : la bulle de la rangée voit drag déjà nul.
		rows[0].dispatch('touchend', touchEvent({ changed: { clientY: 90 } }));
		assert.equal(drops.length, 1, 'capture then row bubble never drops twice');
		// Nettoyage : toutes les écoutes documentaires retirées au drop.
		assert.equal(documentStub.listeners.size, 0, 'capture listeners are unregistered in cancel');
		// touchcancel d'un AUTRE doigt : ignoré (le drag du premier reste).
		rows[0].dispatch('touchstart', touchEvent());
		await new Promise(resolve => setTimeout(resolve, 420));
		documentStub.capture('touchcancel', { changedTouches: [{ identifier: 99 }] });
		assert.deepEqual(cancels, [], 'another finger touchcancel is ignored');
		// touchcancel du doigt du drag → annulation signalée.
		documentStub.capture('touchcancel', { changedTouches: [{ identifier: 7 }] });
		assert.deepEqual(cancels, ['touchcancel']);
		assert.equal(documentStub.listeners.size, 0);
		// TouchList RÉEL : itérable mais PAS un Array — un autre doigt reste
		// ignoré, le doigt du drag annule toujours.
		rows[0].dispatch('touchstart', touchEvent());
		await new Promise(resolve => setTimeout(resolve, 420));
		const touchListLike = ids => ({
			length: ids.length,
			*[Symbol.iterator]() { for (const id of ids) yield { identifier: id }; }
		});
		documentStub.capture('touchcancel', { changedTouches: touchListLike([99]) });
		assert.deepEqual(cancels, ['touchcancel'], 'a non-Array TouchList of another finger is ignored');
		documentStub.capture('touchcancel', { changedTouches: touchListLike([7]) });
		assert.deepEqual(cancels, ['touchcancel', 'touchcancel'],
			'a non-Array TouchList of the drag finger still cancels');
		// Watchdog (250ms) : activation puis inactivité → annulation visible,
		// JAMAIS de drop automatique.
		rows[0].dispatch('touchstart', touchEvent());
		await new Promise(resolve => setTimeout(resolve, 420));
		await new Promise(resolve => setTimeout(resolve, 320));
		assert.deepEqual(cancels, ['touchcancel', 'touchcancel', 'watchdog'], 'the watchdog cancels with a status');
		assert.equal(drops.length, 1, 'the watchdog never drops by itself');
		assert.equal(documentStub.listeners.size, 0, 'the watchdog also unregisters cleanly');
		// Réarmement à chaque mouvement : le geste survit puis drop normal.
		rows[0].dispatch('touchstart', touchEvent());
		await new Promise(resolve => setTimeout(resolve, 420));
		rows[0].dispatch('touchmove', touchEvent({ touch: { clientY: 31 }, changed: { clientY: 31 } }));
		await new Promise(resolve => setTimeout(resolve, 30));
		rows[0].dispatch('touchmove', touchEvent({ touch: { clientY: 32 }, changed: { clientY: 32 } }));
		await new Promise(resolve => setTimeout(resolve, 30));
		assert.deepEqual(cancels, ['touchcancel', 'touchcancel', 'watchdog'], 'activity re-arms the watchdog');
		documentStub.capture('touchend', touchEvent({ changed: { clientY: 90 } }));
		assert.equal(drops.length, 2);
		// Séquence WebView EXACTE (trace user) : pointerup TACTILE ignoré →
		// lostpointercapture TACTILE ignoré (la capture est libérée avant le
		// touchend) → touchend fait le drop : un seul drop, aucun onCancel.
		rows[0].dispatch('touchstart', touchEvent());
		await new Promise(resolve => setTimeout(resolve, 420));
		rows[0].dispatch('touchmove', touchEvent({ touch: { clientY: 31 }, changed: { clientY: 31 } }));
		rows[0].dispatch('pointerup', { pointerType: 'touch', isPrimary: true, pointerId: 4,
			clientX: 200, clientY: 31, target: { closest: () => null } });
		documentStub.capture('lostpointercapture', { pointerId: 4 });
		rows[0].dispatch('lostpointercapture', { pointerId: 4 });
		assert.deepEqual(cancels, ['touchcancel', 'touchcancel', 'watchdog'],
			'no lost-capture cancel for a touch drag');
		documentStub.capture('touchend', touchEvent({ changed: { clientY: 90 } }));
		assert.deepEqual(drops.at(-1), { from: 0, to: 1, snapshot: [10, 11] },
			'the webview order still drops once');
		assert.equal(documentStub.listeners.size, 0,
			'watchdog and capture are cleaned after the touchend');
		// Page cachée pendant le geste : annulation visible, tout nettoyé.
		rows[0].dispatch('touchstart', touchEvent());
		await new Promise(resolve => setTimeout(resolve, 420));
		documentStub.hidden = true;
		documentStub.capture('visibilitychange', {});
		assert.deepEqual(cancels, ['touchcancel', 'touchcancel', 'watchdog', 'watchdog']);
		assert.equal(drops.length, 3, 'a hidden page never drops');
		assert.equal(documentStub.listeners.size, 0);
		detach();
	} finally {
		globalThis.document = previousDocument;
	}
});

test('a mouse lostpointercapture still cancels and another pointer is ignored', async () => {
	const { bindQueueReorder: realBind } = await import('../src/track-gestures.js');
	const cancels = [];
	const rows = [10, 11].map((id, index) => ({
		dataset: { trackId: String(id) },
		isConnected: true,
		tabIndex: -1,
		parentElement: null,
		classList: { add() {}, remove() {}, toggle() {} },
		style: { setProperty() {}, removeProperty() {} },
		addEventListener: (type, handler) => { (rows[index].listeners[type] ||= []).push(handler); },
		listeners: {},
		dispatch(type, event) { for (const listener of this.listeners[type] || []) listener(event); },
		setPointerCapture() {},
		rect: { top: index * 60, height: 50 },
		getBoundingClientRect: () => ({ top: rows[index].rect.top, height: rows[index].rect.height })
	}));
	const parent = { querySelectorAll: () => rows };
	rows.forEach(row => { row.parentElement = parent; });
	const detach = realBind(rows[0], {
		snapshotOf: () => [10, 11],
		onDrop: () => {},
		onCancel: reason => cancels.push(reason)
	});
	const pointerEvent = overrides => ({
		pointerType: 'mouse', isPrimary: true, button: 0, pointerId: 1,
		clientX: 100, clientY: 30, target: { closest: () => null }, ...overrides
	});
	// Hold souris → activation → lostpointercapture du MÊME pointeur : annule.
	rows[0].dispatch('pointerdown', pointerEvent({}));
	await new Promise(resolve => setTimeout(resolve, 420));
	rows[0].dispatch('lostpointercapture', { pointerId: 1 });
	assert.deepEqual(cancels, ['lost-capture'], 'the mouse lost capture still cancels');
	// Un AUTRE pointeur : ignoré (le drag reste actif) ; puis pointerup normal.
	rows[0].dispatch('pointerdown', pointerEvent({}));
	await new Promise(resolve => setTimeout(resolve, 420));
	rows[0].dispatch('lostpointercapture', { pointerId: 2 });
	assert.deepEqual(cancels, ['lost-capture'], 'another pointer capture loss is ignored');
	rows[0].dispatch('pointerup', pointerEvent({ clientY: 90 }));
	detach();
});

test('a mouse drag never registers document capture or an inactivity watchdog', async () => {
	const { bindQueueReorder: realBind } = await import('../src/track-gestures.js');
	const drops = [], cancels = [];
	const rows = [10, 11].map((id, index) => ({
		dataset: { trackId: String(id) },
		isConnected: true,
		tabIndex: -1,
		parentElement: null,
		classList: { add() {}, remove() {}, toggle() {} },
		style: { setProperty() {}, removeProperty() {} },
		addEventListener: (type, handler) => { (rows[index].listeners[type] ||= []).push(handler); },
		listeners: {},
		dispatch(type, event) { for (const listener of this.listeners[type] || []) listener(event); },
		setPointerCapture() {},
		rect: { top: index * 60, height: 50 },
		getBoundingClientRect: () => ({ top: rows[index].rect.top, height: rows[index].rect.height })
	}));
	const parent = { querySelectorAll: () => rows };
	rows.forEach(row => { row.parentElement = parent; });
	const documentStub = {
		listeners: new Map(),
		hidden: false,
		addEventListener(type, handler) {
			const list = this.listeners.get(type) || [];
			list.push(handler);
			this.listeners.set(type, list);
		},
		removeEventListener(type, handler) {
			const next = (this.listeners.get(type) || []).filter(item => item !== handler);
			if (next.length === 0) this.listeners.delete(type);
			else this.listeners.set(type, next);
		},
		capture(type, event) {
			for (const handler of [...(this.listeners.get(type) || [])]) handler(event);
		}
	};
	const previousDocument = globalThis.document;
	globalThis.document = documentStub;
	const pointerEvent = overrides => ({
		pointerType: 'mouse', isPrimary: true, button: 0, pointerId: 1,
		clientX: 100, clientY: 30, target: { closest: () => null }, ...overrides
	});
	try {
		const detach = realBind(rows[0], {
			snapshotOf: () => [10, 11],
			onDrop: drop => drops.push(drop),
			onCancel: reason => cancels.push(reason),
			watchdogMs: 100
		});
		// Hold souris : activation SANS capture documentaire ni watchdog.
		rows[0].dispatch('pointerdown', pointerEvent({}));
		assert.equal(documentStub.listeners.size, 0, 'a mouse hold captures nothing');
		await new Promise(resolve => setTimeout(resolve, 420));
		assert.equal(documentStub.listeners.size, 0, 'a mouse drag registers no document listeners');
		// Le watchdog souris n'existe pas : après 2×100ms d'inactivité le
		// drag reste actif, aucun cancel.
		await new Promise(resolve => setTimeout(resolve, 200));
		assert.deepEqual(cancels, [], 'no inactivity watchdog for the mouse');
		// Le drag souris fonctionne toujours : drop géométrique.
		rows[0].dispatch('pointermove', pointerEvent({ clientY: 90 }));
		rows[0].dispatch('pointerup', pointerEvent({ clientY: 90 }));
		assert.deepEqual(drops, [{ from: 0, to: 1, snapshot: [10, 11] }],
			'the mouse drag still drops');
		assert.equal(documentStub.listeners.size, 0);
		detach();
	} finally {
		globalThis.document = previousDocument;
	}
});

test('replacing a pending source with a private stream does not retry the old source or report a failure', async () => {
	const { app } = playerHarness();
	const notices = [], prefetched = [], sources = [];
	const audio = app.lecteur;
	app.currentSpecialStream = null;
	app.showNotice = message => notices.push(message);
	app.requestWakeLock = () => {};
	app.prefetchUpcomingTrack = queue => prefetched.push(queue);
	let rejectOld;
	audio.play = () => {
		sources.push(audio.src);
		return sources.length === 1 ? new Promise((resolve, reject) => { rejectOld = reject; }) : Promise.resolve();
	};
	audio.load = () => {
		if (rejectOld) {
			rejectOld(Object.assign(new Error('Media fetching was aborted'), { name: 'AbortError' }));
			rejectOld = null;
		}
	};
	audio.removeAttribute = () => { audio.src = ''; };
	const old = app.loadAndPlayMainSource('/play/0');
	await app.startSpecialPlayback({ stream_id: 'selected', audio_url: '/audio/selected', queue: [] });
	assert.equal(await old, null);
	assert.deepEqual(sources, ['https://player.test/play/0', 'https://player.test/audio/selected']);
	assert.deepEqual(notices, []);
	assert.equal(prefetched.length, 1);
	assert.equal(app.lastPlayRejection, null);
	assert.equal(audio.src, 'https://player.test/audio/selected');
});

test('an intentional pause cancels a pending play without reporting an audio failure', async () => {
	const { app } = playerHarness();
	const notices = [];
	app.showNotice = message => notices.push(message);
	let rejectPlay;
	app.lecteur.play = () => new Promise((resolve, reject) => { rejectPlay = reject; });
	app.lecteur.pause = () => rejectPlay(Object.assign(new Error('Paused'), { name: 'AbortError' }));
	const playing = app.playAudioWithDiagnostics(app.lecteur);
	app.pauseAudioWithDiagnostics(app.lecteur, 'play-pause-control');
	assert.equal(await playing, null);
	assert.deepEqual(notices, []);
});

test('a real failure of the current play attempt still reports the audio error', async () => {
	const { app } = playerHarness();
	const notices = [];
	app.showNotice = message => notices.push(message);
	const error = Object.assign(new Error('Unsupported audio'), { name: 'NotSupportedError' });
	app.lecteur.play = () => Promise.reject(error);
	assert.equal(await app.playAudioWithDiagnostics(app.lecteur), false);
	assert.equal(app.lastPlayRejection, error);
	assert.deepEqual(notices, ['La lecture audio n’a pas pu démarrer.']);
});

for (const outcome of ['resolve', 'reject']) {
	test(`an obsolete play that ${outcome}s cannot overwrite the current attempt's error`, async () => {
		const { app } = playerHarness();
		const notices = [];
		app.showNotice = message => notices.push(message);
		let finishOld;
		app.lecteur.play = () => new Promise((resolve, reject) => {
			finishOld = () => outcome === 'resolve' ? resolve() : reject(Object.assign(new Error('Replaced'), { name: 'AbortError' }));
		});
		const old = app.playAudioWithDiagnostics(app.lecteur);
		const error = Object.assign(new Error('Unsupported audio'), { name: 'NotSupportedError' });
		app.lecteur.play = () => Promise.reject(error);
		assert.equal(await app.playAudioWithDiagnostics(app.lecteur), false);
		finishOld();
		assert.equal(await old, null);
		assert.equal(app.lastPlayRejection, error);
		assert.equal(notices.length, 1);
	});
}

test('a failed playlist selection does not discard the next queued selection', async () => {
	const { app } = playerHarness();
	const selections = [];
	app.applyLibraryPlaylists = async (names) => {
		selections.push(names[0]);
		if (names[0] === 'first') throw new Error('Selection failed');
		return true;
	};
	const first = app.selectLibraryPlaylists(['first']);
	const second = app.selectLibraryPlaylists(['second']);
	const results = await Promise.allSettled([first, second]);
	assert.equal(results[0].status, 'rejected');
	assert.equal(results[1].status, 'fulfilled');
	assert.equal(results[1].value, true);
	assert.deepEqual(selections, ['first', 'second']);
	assert.equal(app.queueEditPromise, null);
});

test('a failed playlist selection does not discard a queued track addition', async () => {
	const { app } = playerHarness();
	app.applyLibraryPlaylists = async () => { throw new Error('Selection failed'); };
	app.syncPrefetchedTransitions = async () => {};
	const requests = [];
	app.apiFetch = async (endpoint, method, body) => {
		requests.push({ endpoint, method, body });
		return null;
	};
	const results = await Promise.allSettled([
		app.selectLibraryPlaylists(['first']), app.enqueueNextSong(7)
	]);
	assert.equal(results[0].status, 'rejected');
	assert.equal(results[1].status, 'fulfilled');
	assert.equal(requests.length, 1);
	assert.equal(requests[0].endpoint, '/add_song_ecoute');
	assert.equal(requests[0].body.arg, 7);
	assert.equal(app.queueEditPromise, null);
});

test('a successful add remembers the destination playlist per account', async () => {
	const { app, context } = playerHarness();
	const storage = new Map();
	context.window.localStorage = {
		getItem: key => storage.has(key) ? storage.get(key) : null,
		setItem: (key, value) => storage.set(key, String(value)),
		removeItem: key => storage.delete(key)
	};
	// fetch du contexte : la closure de discovery l'appelle à chaque POST.
	context.fetch = async (url, options) => ({ ok: true, status: 200 });
	app.showNotice = () => {};
	app.modal = { style: { display: 'flex' } };
	app.currentUser = { id: 12, role: 'user' };

	// Ajout DISTANT réussi → mémorise le nom normalisé (.json).
	app.songPendingAdd = { type: 'spotify', title: 'X', url: 'https://open.spotify.com/track/x' };
	await app.confirmAddSong('mix');
	assert.equal(storage.get('addTargetPlaylist:12'), 'mix.json');
	assert.equal(app.modal.style.display, 'none');

	// ÉCHEC : la mémorisation ne bouge pas.
	context.fetch = async (url, options) => ({ ok: false, status: 500 });
	app.songPendingAdd = { type: 'youtube', title: 'Y' };
	await app.confirmAddSong('autre');
	assert.equal(storage.get('addTargetPlaylist:12'), 'mix.json', 'failures never change it');

	// ISOLATION par compte : l'utilisateur 6 ne voit pas la playlist de 12.
	// (Le fetch est remis à OK : l'échec simulé ne doit pas fausser ce cas.)
	context.fetch = async (url, options) => ({ ok: true, status: 200 });
	app.currentUser = { id: 6, role: 'user' };
	app.songPendingAdd = { type: 'spotify', title: 'Z' };
	await app.confirmAddSong('perso');
	assert.equal(storage.get('addTargetPlaylist:6'), 'perso.json');
	assert.equal(storage.get('addTargetPlaylist:12'), 'mix.json');
});

test('an account change during a delayed add response never leaks the selection', async () => {
	const { app, context } = playerHarness();
	const storage = new Map();
	context.window.localStorage = {
		getItem: key => storage.has(key) ? storage.get(key) : null,
		setItem: (key, value) => storage.set(key, String(value)),
		removeItem: key => storage.delete(key)
	};
	let resolveAdd;
	const gate = new Promise(resolve => { resolveAdd = resolve; });
	context.fetch = async () => gate.then(() => ({ ok: true, status: 200 }));
	app.showNotice = () => {};
	app.modal = { style: { display: 'flex' } };
	app.currentUser = { id: 12, role: 'user' };
	app.songPendingAdd = { type: 'spotify', title: 'X' };
	const pending = app.confirmAddSong('mix');
	// Le compte change PENDANT la requête (réponse tardive).
	app.currentUser = { id: 6, role: 'user' };
	resolveAdd();
	await pending;
	// La sélection de 12 n'est PAS écrite dans le stockage de 6.
	assert.equal(storage.has('addTargetPlaylist:12'), false,
		'the old account selection is not written after the switch');
	assert.equal(storage.has('addTargetPlaylist:6'), false,
		'the new account never inherits the old selection');
});

test('a successful local upload remembers the destination playlist', async () => {
	const { app, context } = playerHarness();
	const storage = new Map();
	context.window.localStorage = {
		getItem: key => storage.has(key) ? storage.get(key) : null,
		setItem: (key, value) => storage.set(key, String(value)),
		removeItem: key => storage.delete(key)
	};
	// FormData absent du contexte vm : fixture minimal.
	context.FormData = class { constructor() { this.fields = []; } append(key, value) { this.fields.push([key, value]); } };
	context.fetch = async () => ({ ok: true, status: 200 });
	app.showNotice = () => {};
	app.modal = { style: { display: 'flex' } };
	app.modalLocalTitle = { value: 'Mon titre' };
	app.modalLocalArtist = { value: '' };
	app.modalLocalArtwork = { files: [] };
	app.fileInput = { value: 'leftover' };
	app.currentUser = { id: 3, role: 'user' };
	app.songPendingAdd = { type: 'local', file: { name: 'a.mp3' } };
	await app.confirmAddSong('import local');
	assert.equal(storage.get('addTargetPlaylist:3'), 'import local.json');
	assert.equal(app.fileInput.value, '');
});

test('the now-playing options menu targets the current track and never offers delete', async () => {
	const { app, context } = playerHarness();
	const menus = [], enqueued = [];
	const menuElement = () => ({
		className: '', innerHTML: '', style: {}, anchor: null,
		addEventListener(type, handler) { (this.handlers[type] ||= []).push(handler); },
		handlers: {},
		dispatch(type, event) { for (const listener of this.handlers[type] || []) listener(event); },
		querySelector: () => ({ focus() {} }),
		getBoundingClientRect: () => ({ bottom: 100, right: 100 }),
		remove() {}
	});
	const anchor = { getBoundingClientRect: () => ({ bottom: 50, right: 50 }) };
	const previousCreateElement = context.document.createElement;
	const previousBody = context.document.body;
	context.document.createElement = () => { const menu = menuElement(); menus.push(menu); return menu; };
	context.document.body = { appendChild() {} };
	try {
		// État du bouton : caché sans morceau courant, visible avec — via le
		// VRAI updatePlaybackUi (le hook direct en fin de méthode).
		app.nowPlayingOptionsButton = { hidden: true };
		app.renderLikeButtons = () => {};
		context.document.getElementById = () => null;
		app.updatePlaybackUi({ currentId: null, queue: [] });
		assert.equal(app.nowPlayingOptionsButton.hidden, true, 'hidden without a current track');
		app.updatePlaybackUi({ currentId: 0, current: { type: 'youtube', id: 'currentclip', title: 'Clip' }, queue: [] });
		assert.equal(app.nowPlayingOptionsButton.hidden, false, 'visible with a current track');
		app.currentId = 0;

		// Menu du morceau courant : play/next ciblent l'identifiant de session.
		app.currentUser = { id: 3, role: 'user' };
		app.currentId = 0;
		app.lastPlaybackState = { current: { type: 'youtube', id: 'currentclip', title: 'Clip' }, queue: [] };
		app.enqueueNextSong = async request => enqueued.push(request);
		app.closeSongActionMenu = () => {};
		app.openSongActionMenu(anchor, {
			...(app.lastPlaybackState.current || {}),
			__sessionIndex: app.currentId
		}, { allowDelete: false });
		const menu = menus.at(-1);
		assert.equal(menu.innerHTML.includes('data-action="play"'), true);
		assert.equal(menu.innerHTML.includes('data-action="next"'), true);
		assert.equal(menu.innerHTML.includes('data-action="add"'), true);
		assert.equal(menu.innerHTML.includes('data-action="delete"'), false,
			'delete is never offered for the CURRENT track');
		// Le request reste l'identifiant de session (pas l'objet morceau).
		menu.dispatch('click', { target: { dataset: { action: 'next' } }, stopPropagation() {} });
		assert.deepEqual(enqueued, [0], 'play/next target the current session id');
	} finally {
		context.document.createElement = previousCreateElement;
		context.document.body = previousBody;
	}
});

test('multi-confirm adds sequentially, halts on the first failure and remembers only full success', async () => {
	const { app, context } = playerHarness();
	const storage = new Map();
	context.window.localStorage = {
		getItem: key => storage.has(key) ? storage.get(key) : null,
		setItem: (key, value) => storage.set(key, String(value)),
		removeItem: key => storage.delete(key)
	};
	const notices = [];
	const posts = [];
	const song = index => ({ title: `T${index}`, artist: 'X', url: `https://ex.test/${index}`, type: 'youtube' });
	let failAt = null;
	context.fetch = async (url, options) => {
		posts.push(JSON.parse(options.body).arg);
		if (posts.length === failAt) return { ok: false, status: 500 };
		return { ok: true, status: 200 };
	};
	app.showNotice = message => notices.push(message);
	app.modal = { style: { display: 'flex' }, querySelector: () => null };
	app.currentUser = { id: 12, role: 'user' };
	app.songPendingAdd = { multiAdd: [song(1), song(2), song(3)] };
	// Double confirmation impossible : le second appel pendant le vol est
	// ignoré (pas de doublon de lot).
	const inFlight = app.confirmAddSong('mix');
	const duplicate = app.confirmAddSong('mix');
	await Promise.all([inFlight, duplicate]);
	assert.deepEqual(posts.map(post => post.playlist), ['mix.json', 'mix.json', 'mix.json'],
		'sequential /update_playlist in visible order');
	assert.deepEqual(posts.map(post => post.song.title), ['T1', 'T2', 'T3']);
	assert.equal(notices.length, 1, 'one final toast, never one per item');
	assert.equal(notices.at(-1), '3 titres ajoutés à mix.');
	assert.equal(storage.get('addTargetPlaylist:12'), 'mix.json', 'full success remembers');

	// ÉCHEC au deuxième : arrêt immédiat, compte exact, AUCUNE mémoire.
	notices.length = 0; posts.length = 0;
	failAt = 2;
	app.songPendingAdd = { multiAdd: [song(1), song(2), song(3)] };
	await app.confirmAddSong('mix');
	assert.equal(posts.length, 2, 'the batch stops at the first failure');
	// Le message d'erreur serveur s'ajoute au compte : préfixe asserté.
	assert.match(notices.at(-1), /^Ajout interrompu : 1\/3\./, 'an accurate partial count');
	assert.equal(storage.get('addTargetPlaylist:12'), 'mix.json', 'a failed batch never remembers');

	// CHANGEMENT de compte pendant le lot → abandon immédiat.
	notices.length = 0; posts.length = 0; failAt = null;
	let resolveFirst;
	const gate = new Promise(resolve => { resolveFirst = resolve; });
	context.fetch = async (url, options) => { posts.push(JSON.parse(options.body).arg); await gate; return { ok: true }; };
	app.songPendingAdd = { multiAdd: [song(1), song(2)] };
	const pending = app.confirmAddSong('mix');
	app.currentUser = { id: 6, role: 'user' };
	resolveFirst();
	await pending;
	assert.equal(posts.length, 1, 'the batch stops on an account change');
	// Le PREMIER ajout avait réussi avant le changement de compte : 1/2.
	assert.equal(notices.at(-1), 'Ajout interrompu : 1/2 (compte changé).');
	assert.equal(storage.get('addTargetPlaylist:6'), undefined, 'no leak into the new account');
});

test('openAddModal announces a group add in the modal heading', async () => {
	const { app, context } = playerHarness();
	app.escapeHtml = value => String(value ?? '');
	let heading = { textContent: '' };
	app.modal = { style: { display: 'flex' }, querySelector: selector => selector === 'h3' ? heading : null };
	app.modalInputNew = { value: '' };
	app.modalLocalMetadata = { hidden: true };
	app.modalLocalTitle = { value: '' };
	app.modalLocalArtist = { value: '' };
	app.modalLocalArtwork = { value: '' };
	// La liste déroulante est re-rendue à chaque ouverture : fixture requise.
	app.modalSelect = { innerHTML: '', value: '' };
	app.apiFetch = async () => [];
	const song = index => ({ title: `T${index}`, artist: 'X', url: `https://ex.test/${index}`, type: 'youtube' });
	await app.openAddModal({ multiAdd: [song(1), song(2), song(3)] });
	assert.equal(heading.textContent, 'Ajouter 3 titres à une playlist');
	assert.equal(app.modalLocalMetadata.hidden, true, 'no local upload in multi');
	// Retour au titre simple pour un ajout simple.
	await app.openAddModal(song(9));
	assert.equal(heading.textContent, 'Enregistrer la musique');
});

test('an externally updated current id resets the repeat count, an identical snapshot does not', () => {
	const { app, context } = playerHarness();
	app.renderLikeButtons = () => {};
	app.nowPlayingOptionsButton = { hidden: true };
	const previousGetElementById = context.document.getElementById;
	context.document.getElementById = () => null;
	try {
		// L'app joue le morceau 5 avec 2 relectures restantes.
		app.currentId = 5;
		app.setRepeatCount(2);
		// Un état EXTÉRIEUR (autre client/Android) passe au morceau 7 :
		// les relectures de l'ancien morceau ne doivent pas rejouer.
		app.updatePlaybackUi({ currentId: 7, current: { type: 'local', url: 'a' }, queue: [] });
		assert.equal(app.repeatCount, 0, 'an externally changed current resets the repeats');
		// Snapshot IDENTIQUE (périodique) : jamais de remise à zéro.
		app.setRepeatCount(2);
		app.updatePlaybackUi({ currentId: 7, current: { type: 'local', url: 'a' }, queue: [] });
		assert.equal(app.repeatCount, 2, 'a same-track snapshot never resets');
		// État INITIAL (previousId null) : aucune remise à zéro parasite.
		app.currentId = null;
		app.repeatCount = 3;
		app.updatePlaybackUi({ currentId: 7, current: { type: 'local', url: 'a' }, queue: [] });
		assert.equal(app.repeatCount, 3, 'the initial state never resets');
	} finally {
		context.document.getElementById = previousGetElementById;
	}
});

test('openAddModal preselects the last successful playlist only when still available', async () => {
	const { app, context } = playerHarness();
	const storage = new Map();
	context.window.localStorage = {
		getItem: key => storage.has(key) ? storage.get(key) : null,
		setItem: (key, value) => storage.set(key, String(value)),
		removeItem: key => storage.delete(key)
	};
	const track = index => ({ title: `T${index}`, __sessionIndex: index });
	// playlistOptionMarkup lit this.escapeHtml (non lié dans le vm) :
	// fixture pour les titres/noms synthétiques seulement.
	app.escapeHtml = value => String(value ?? '');
	app.showNotice = () => {};
	app.modal = { style: { display: 'flex' } };
	app.modalInputNew = { value: 'old' };
	app.modalLocalMetadata = { hidden: true };
	app.modalLocalTitle = { value: '' };
	app.modalLocalArtist = { value: '' };
	app.modalLocalArtwork = { value: '' };
	app.modalSelect = { innerHTML: '', value: '' };
	app.apiFetch = async endpoint => {
		if (endpoint === '/playlist_summaries') {
			return [track(1), track(2)].map(item => ({ name: `p${item.__sessionIndex}.json`, title: `P${item.__sessionIndex}` }));
		}
		throw new Error('unexpected request');
	};
	app.currentUser = { id: 12, role: 'user' };
	storage.set('addTargetPlaylist:12', 'p2.json');
	await app.openAddModal(track(9));
	assert.equal(app.modalSelect.innerHTML.includes('p1.json'), true);
	assert.equal(app.modalSelect.value, 'p2.json', 'the last successful playlist is preselected');
	// Playlist renommée/supprimée (absente de la liste fraîche) : aucun
	// forçage — le défaut du HTML reste maître.
	storage.set('addTargetPlaylist:12', 'gone.json');
	app.modalSelect.value = '';
	await app.openAddModal(track(9));
	assert.equal(app.modalSelect.value, '', 'a stale name never forces a selection');
	// Sans mémorisation pour ce compte : aucun forçage non plus.
	storage.delete('addTargetPlaylist:12');
	app.modalSelect.value = '';
	await app.openAddModal(track(9));
	assert.equal(app.modalSelect.value, '', 'nothing is forced without a remembered playlist');
});

test('failed Spotify startup waits for the same cached track instead of skipping it', async () => {
	const { app, calls } = playerHarness();
	app.currentId = 7;
	app.lastPlaybackState = { current: { type: 'spotify' } };
	app.waitForTrackReady = async (id, timeout, { isCurrent }) => {
		assert.equal(id, 7);
		assert.equal(isCurrent(), true);
		return '/play/7';
	};
	app.loadAndPlayMainSource = async path => { calls.push(path); return true; };
	await app.handleSpecialStreamError();
	assert.deepEqual(calls, ['/play/7']);
	assert.equal(app.currentId, 7);
	assert.equal(app.spotifyStreamRecovery, null);
});

test('Spotify recovery does not replace a track selected while waiting', async () => {
	const { app, calls } = playerHarness();
	app.currentId = 7;
	app.lastPlaybackState = { current: { type: 'spotify' } };
	app.waitForTrackReady = async () => { app.currentId = 8; return '/play/7'; };
	await app.handleSpecialStreamError();
	assert.deepEqual(calls, []);
});

test('exhausted Spotify recovery advances only after the same-track download fails', async () => {
	const { app, calls } = playerHarness();
	app.currentId = 7;
	app.lastPlaybackState = { current: { type: 'spotify' } };
	app.waitForTrackReady = async () => null;
	await app.handleSpecialStreamError();
	assert.deepEqual(calls, ['play:1']);
});

for (const reason of ['ended', 'manual', 'media-session', 'error']) {
	test(`special-to-normal ${reason} starts without waiting for stop response`, async () => {
		const { app, calls, requests } = playerHarness();
		const transition = reason === 'ended' ? app.handleSpecialStreamEnded()
			: reason === 'error' ? app.handleSpecialStreamError()
			: app.advanceToNextSong(reason);
		await Promise.resolve();
		await Promise.resolve();
		assert.deepEqual(calls, ['play:1'], 'handoff must not clear/pause the persistent media element or wait for HTTP');
		assert.equal(requests.length, 1);
		assert.equal(app.currentSpecialStream, null);
		await transition;
	});
}

test('duplicate advance during transition does not consume another track', async () => {
	const { app, calls } = playerHarness();
	void app.advanceToNextSong('manual');
	void app.advanceToNextSong('ended');
	await Promise.resolve();
	assert.deepEqual(calls, ['play:1']);
});

test('explicit stop still clears the persistent audio element', async () => {
	const { app, calls } = playerHarness();
	await app.stopSpecialPlayback('stop', { notifyBackend: false });
	assert.deepEqual(calls, ['pause', 'remove-src', 'load']);
	assert.equal(app.currentSpecialStream, null);
});

test('disabling manual next does not prevent natural end from advancing', async () => {
	const { app, calls } = playerHarness();
	app.currentSpecialStream.nextEnabled = false;
	await app.advanceToNextSong('manual');
	assert.deepEqual(calls, []);
	await app.handleSpecialStreamEnded();
	assert.deepEqual(calls, ['play:1']);
});

for (const reason of ['ended', 'ended-after-wake']) {
	test(`repeat on ${reason} keeps the current track and prepared queue`, async () => {
		const { app, calls, requests } = playerHarness();
		// Compteur : 1 = UNE relecture supplémentaire (consommée par ce
		// ended naturel) ; pas de boucle native.
		app.setRepeatCount(1);
		app.currentSpecialStream = null;
		app.restartCurrentTrack = () => calls.push('repeat');
		await app.advanceToNextSong(reason);
		assert.deepEqual(calls, ['repeat']);
		assert.equal(app.repeatCount, 0, 'the extra repeat is consumed once');
		assert.equal(app.repeatTrack, false);
		assert.equal(app.nextTrackPrefetch.trackId, 1);
		assert.deepEqual(requests, []);
	});
}

test('repeat count cycles 0-1-2-3-0 and never enables the native loop', () => {
	const { app } = playerHarness();
	const cycle = [];
	for (let index = 0; index < 5; index += 1) {
		app.cycleRepeat();
		cycle.push(app.repeatCount);
		assert.equal(app.lecteur.loop, false, 'the native file loop stays off');
		assert.equal(app.specialPlayer.loop, false, 'the native stream loop stays off');
		assert.equal(app.repeatTrack, app.repeatCount > 0);
	}
	assert.deepEqual(cycle, [1, 2, 3, 0, 1]);
	app.setRepeatCount(0);
	assert.equal(app.repeatTrack, false);
});

test('setMainAudioSource never re-enables the native loop even with repeats pending', async () => {
	const { app, calls, requests } = playerHarness();
	// Deux relectures restantes, puis un vrai changement de source.
	app.setRepeatCount(2);
	app.setMainAudioSource('/play/0');
	assert.equal(app.lecteur.loop, false, 'setMainAudioSource keeps the loop off');
	assert.equal(app.lecteur.src, 'https://player.test/play/0');
	// Le load() du changement de source est un effet volontairement en
	// dehors de la séquence testée : on isole les ended qui suivent.
	calls.length = 0;
	// Le ended décrémente et rejoue (pas de boucle native) : deux ended
	// = deux restarts, un troisième avance ; le compteur suit.
	app.currentSpecialStream = null;
	app.restartCurrentTrack = () => { calls.push('repeat'); app.lecteur.currentTime = 0; };
	await app.advanceToNextSong('ended');
	assert.equal(app.repeatCount, 1);
	await app.advanceToNextSong('ended');
	assert.equal(app.repeatCount, 0);
	// Le ended suivant avance (nextSong) : la boucle native n'a JAMAIS
	// court-circuité le compteur.
	app.nextTrackPrefetch = null;
	app.nextSong = async reason => calls.push(`next:${reason}`);
	await app.advanceToNextSong('ended');
	assert.deepEqual(calls, ['repeat', 'repeat', 'next:ended']);
});

test('the repeat state renders an accessible remaining count', () => {
	const { app, context } = playerHarness();
	const button = {
		attributes: new Map(),
		setAttribute(name, value) { this.attributes.set(name, value); },
		spans: [{}, {}],
		querySelector: selector => selector === 'span:last-child' ? button.spans[1] : null
	};
	const previousGetElementById = context.document.getElementById;
	context.document.getElementById = id => id === 'reloadBtn' ? button : null;
	try {
		app.setRepeatCount(2);
		assert.equal(button.attributes.get('aria-pressed'), 'true');
		assert.match(button.attributes.get('aria-label'), /2 fois/);
		assert.match(button.attributes.get('title'), /2 fois/);
		assert.equal(button.spans[1].textContent, 'Relire ×2');
		app.setRepeatCount(0);
		assert.equal(button.attributes.get('aria-pressed'), 'false');
		assert.equal(button.spans[1].textContent, 'Relire');
	} finally {
		context.document.getElementById = previousGetElementById;
	}
});

test('manual next still advances when repeat is enabled and keeps the count', async () => {
	const { app, calls } = playerHarness();
	app.setRepeatCount(2);
	await app.advanceToNextSong('manual');
	assert.deepEqual(calls, ['play:1']);
	assert.equal(app.repeatCount, 2, 'manual next bypasses and never consumes repeats');
});

test('repeat converts a finished private stream to the same downloaded track without advancing', async () => {
	const { app, calls } = playerHarness();
	app.setRepeatCount(1);
	app.currentId = 0;
	app.stopSpecialPlayback = async () => { app.currentSpecialStream = null; };
	app.waitForTrackReady = async id => `/play/${id}`;
	app.loadAndPlayMainSource = async path => calls.push(path);
	await app.advanceToNextSong('ended');
	assert.deepEqual(calls, ['/play/0']);
	assert.equal(app.currentId, 0);
	assert.equal(app.repeatCount, 0, 'the repeat is consumed');
	assert.equal(app.nextTrackPrefetch.trackId, 1);
	assert.equal(app.nextSongLoading, false);
});

test('an exhausted repeat lets the next natural end advance the queue', async () => {
	const { app, calls } = playerHarness();
	app.setRepeatCount(1);
	app.currentSpecialStream = null;
	app.restartCurrentTrack = () => calls.push('repeat');
	await app.advanceToNextSong('ended');
	assert.deepEqual(calls, ['repeat']);
	// Compteur épuisé + aucun prefetch : le prochain ended avance (nextSong).
	app.nextTrackPrefetch = null;
	app.nextSong = async reason => calls.push(`next:${reason}`);
	await app.advanceToNextSong('ended');
	assert.deepEqual(calls, ['repeat', 'next:ended']);
});

for (const time of [0, 3.99, 4, 12]) {
	test(`previous at ${time}s uses the strict four-second threshold`, async () => {
		const { app, calls } = playerHarness();
		app.lecteur.currentTime = time;
		app.restartCurrentTrack = () => calls.push('restart');
		app.syncPrefetchedTransitions = async () => {};
		app.apiFetch = async () => ({ previousId: 0 });
		app.nextSong = async reason => calls.push(reason);
		await app.previousTrack();
		assert.deepEqual(calls, [time < 4 ? 'previous' : 'restart']);
	});
}

test('previous restarts the first song when there is no listening history', async () => {
	const { app, calls } = playerHarness();
	app.lecteur.currentTime = 1;
	app.restartCurrentTrack = () => calls.push('restart');
	app.syncPrefetchedTransitions = async () => {};
	app.apiFetch = async () => ({ previousId: null });
	await app.previousTrack();
	assert.deepEqual(calls, ['restart']);
});

test('enqueue next preserves current playback and invalidates the old prefetch', async () => {
	const { app, calls } = playerHarness();
	app.currentId = 3;
	app.lastPlaybackState = { currentId: 3, current: { title: 'Current' }, random: false };
	app.syncPrefetchedTransitions = async () => {};
	app.apiFetch = async (path, method, body) => {
		calls.push([path, method, body.arg]);
		return { queue: [{ __sessionIndex: 7 }], random: false };
	};
	app.updatePlaybackUi = state => { app.lastPlaybackState = state; };
	app.prefetchUpcomingTrack = queue => calls.push(`prefetch:${queue[0].__sessionIndex}`);
	await app.enqueueNextSong(7);
	assert.deepEqual(calls, [['/add_song_ecoute', 'POST', 7], 'prefetch:7']);
	assert.equal(app.lastPlaybackState.currentId, 3);
	assert.equal(app.nextTrackPrefetch, null);
	assert.equal(app.queueEditPromise, null);
});

test('controlled playback applies only to immediate selection and serializes playlist clicks', async () => {
	const { app, calls } = playerHarness();
	app.controlledPlayback = true;
	app.syncPrefetchedTransitions = async () => {};
	app.updatePlaybackUi = () => {};
	app.prefetchUpcomingTrack = () => {};
	const bodies = [];
	app.apiFetch = async (_path, _method, body) => {
		bodies.push(body);
		return { currentId: 0, queue: [{ __sessionIndex: 7 }] };
	};
	app.nextSong = async reason => {
		assert.equal(app.queueEditPromise, null);
		assert.equal(app.nextTrackPrefetch, null);
		calls.push(reason);
	};
	await app.enqueueNextSong(7);
	assert.equal(bodies[0].controlled, undefined);
	await app.add_song_playlist(7);
	assert.equal(bodies[1].controlled, true);
	assert.deepEqual(calls, ['select']);
	const collection = [{ type: 'spotify', url: 'https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC' }];
	app.controlledPlayback = false;
	await app.enqueueNextSong(collection[0], { playNow: true, collection });
	assert.equal(bodies[2].controlled, undefined);
	assert.equal(bodies[2].collection, collection);
	assert.equal(bodies[2].collectionIndex, 0);
});

test('YouTube click selects immediately even when the private stream disables manual next', async () => {
	const { app, calls } = playerHarness();
	app.currentSpecialStream.nextEnabled = false;
	app.syncPrefetchedTransitions = async () => {};
	app.updatePlaybackUi = () => {};
	app.showPlayer = () => {};
	app.startSpecialPlayback = async () => calls.push('start-selected-stream');
	const song = { title: 'YouTube fixture', url: 'https://www.youtube.com/watch?v=test-video1', type: 'youtube' };
	app.apiFetch = async (path, method, body) => {
		calls.push(path);
		if (path === '/add_song_ecoute') {
			assert.equal(body.song, song);
			return { currentId: 0, queue: [{ ...song, __sessionIndex: 1 }] };
		}
		assert.equal(path, '/next_song?reason=select');
		assert.equal(app.queueEditPromise, null, 'selection must run outside the queue edit to avoid a deadlock');
		return { mode: 'special_stream', currentId: 1, stream_id: 'selected', current: song, queue: [] };
	};
	await app.enqueueNextSong(song, { playNow: true });
	assert.deepEqual(calls, ['/add_song_ecoute', '/next_song?reason=select', 'start-selected-stream']);
	assert.equal(app.currentId, 1);
	assert.equal(app.nextTrackPrefetch, null);
});

test('only listen-next requests mark the queue insertion as pending priority', async () => {
	const { app } = playerHarness();
	app.syncPrefetchedTransitions = async () => {};
	app.updatePlaybackUi = () => {};
	app.showNotice = () => {};
	app.prefetchUpcomingTrack = () => {};
	app.nextSong = async () => {};
	const bodies = [];
	app.apiFetch = async (_path, _method, body) => {
		bodies.push({ ...body });
		return { currentId: 3, queue: [{ __sessionIndex: 7 }] };
	};
	await app.enqueueNextSong(7);
	await app.enqueueNextSong(7, { playNow: true });
	app.controlledPlayback = true;
	await app.enqueueNextSong(7, { playNow: true });
	assert.deepEqual(bodies, [
		{ arg: 7, enqueue: true },
		{ arg: 7 },
		{ arg: 7, controlled: true }
	]);
});

test('playlist selection leaves current audio and stream intact and replaces the prefetch', async () => {
    const { app, calls } = playerHarness();
    const stream = app.currentSpecialStream;
    const audio = app.lecteur;
    app.syncPrefetchedTransitions = async () => {};
    app.clearNextTrackPrefetch = () => calls.push('clear-prefetch');
    app.updatePlaybackUi = state => calls.push(`current:${state.currentId}`);
    app.prefetchUpcomingTrack = queue => calls.push(`prefetch:${queue[0].__sessionIndex}`);
    app.changeLibraryPreference = async () => {};
    app.apiFetch = async (path, method, body) => {
        assert.equal(path, '/playlist_used');
        assert.equal(body.preservePlayback, true);
        return { preserved: true, currentId: 0, queue: [{ __sessionIndex: 5 }] };
    };
    // DOM and timeout are supplied separately by this minimal VM harness.
    const contextSource = source.slice(source.indexOf('const API_URL'), source.indexOf('export { App }'));
    const context = vm.createContext({ artistView, artistLinksMarkup, lyricsView,
        bindQueueSwipe, publicErrorMessage, LIKED_PLAYLIST, trackLikeKey, formatTrackTitleValue, getTrackArtworkValue, playlistEntriesValue,
        URLSearchParams, window: { location: { origin: 'https://player.test' } },
        document: { getElementById: () => ({ checked: false, style: {} }) },
        setTimeout: () => 0
    });
    vm.runInContext(sponsorSource + '\n' + controllerSource + '\n' + discoverySource + '\n' + playerViewSource + '\n' + accountSource + '\n' + playlistSource + '\n' + librarySource + '\n' + diagnosticSource + '\n' + contextSource + '\nglobalThis.methods = App;', context);
    app.applyLibraryPlaylists = context.methods.applyLibraryPlaylists;
    assert.equal(await app.selectLibraryPlaylists(['new.json']), true);
    assert.equal(app.lecteur, audio);
    assert.equal(app.currentSpecialStream, stream);
    assert.equal(app.queueEditPromise, null);
    assert.deepEqual(calls, ['clear-prefetch', 'current:0', 'prefetch:5']);
});

test('the mini shuffle button mirrors the pressed state and shares the request guard', async () => {
    const elements = new Map();
    const elementFor = id => {
        if (!elements.has(id)) {
            elements.set(id, {
                checked: false,
                disabled: false,
                attributes: {},
                setAttribute(name, value) { this.attributes[name] = value; }
            });
        }
        return elements.get(id);
    };
    // DOM and timeout are supplied separately by this minimal VM harness.
    const contextSource = source.slice(source.indexOf('const API_URL'), source.indexOf('export { App }'));
    const context = vm.createContext({ artistView, artistLinksMarkup, lyricsView,
        bindQueueSwipe, publicErrorMessage, LIKED_PLAYLIST, trackLikeKey, formatTrackTitleValue, getTrackArtworkValue, playlistEntriesValue,
        URLSearchParams, window: { location: { origin: 'https://player.test' } },
        document: { getElementById: elementFor },
        setTimeout: () => 0
    });
    vm.runInContext(sponsorSource + '\n' + controllerSource + '\n' + discoverySource + '\n' + playerViewSource + '\n' + accountSource + '\n' + playlistSource + '\n' + librarySource + '\n' + diagnosticSource + '\n' + contextSource + '\nglobalThis.methods = App;', context);
    const app = context.methods;
    app.updatePlaybackUi = () => {};
    app.clearNextTrackPrefetch = () => {};
    app.prefetchUpcomingTrack = () => {};
    app.selectedPlaylists = ['mix.json'];
    const disabledDuringRequest = {};
    app.apiFetch = async (path, method, body) => {
        assert.equal(path, '/random');
        disabledDuringRequest.shuffle = elementFor('miniShuffle').disabled;
        disabledDuringRequest.overlay = elementFor('overlayShuffle').disabled;
        return { currentId: 0, queue: [], random: body.enabled };
    };
    app.updateShuffleUi(true);
    assert.equal(elementFor('miniShuffle').attributes['aria-pressed'], 'true');
    assert.equal(elementFor('overlayShuffle').attributes['aria-pressed'], 'true');
    assert.equal(elementFor('miniShuffle').attributes['title'], 'Désactiver la lecture aléatoire');
    await app.setShuffleMode(false);
    assert.equal(elementFor('miniShuffle').disabled, false, 'the mini button is usable again after the request');
    assert.equal(elementFor('overlayShuffle').disabled, false);
    assert.deepEqual(disabledDuringRequest, { shuffle: true, overlay: true }, 'all controls share the busy guard');
    assert.equal(elementFor('miniShuffle').attributes['aria-pressed'], 'false', 'the server state wins');
});

test('media and private-stream failures report the failed track without waiting for telemetry', async () => {
	for (const special of [false, true]) {
		const { app, calls } = playerHarness();
		const reports = [];
		app.currentId = '0';
		app.lastPlaybackState = { current: { type: 'youtube', url: 'https://www.youtube.com/watch?v=abcdefghijk' } };
		// Seule la télémétrie reste pendante ; le chemin YouTube attend un
		// arrêt backend puis sonde : simuler l'arrêt et une récupération épuisée.
		app.apiFetch = (endpoint, method, body) => {
			reports.push({ endpoint, method, body });
			return endpoint === '/playback/unplayable' ? new Promise(() => {}) : {};
		};
		app.stopSpecialPlayback = async () => { app.currentSpecialStream = null; };
		app.waitForTrackReady = async () => null;
		if (!special) app.currentSpecialStream = null;
		await (special ? app.handleSpecialStreamError() : app.handleMainAudioError());
		assert.equal(reports.length, 1);
		assert.equal(reports[0].endpoint, '/playback/unplayable');
		assert.equal(reports[0].body.key, 'youtube:abcdefghijk');
		assert.equal(reports[0].body.trackId, 0);
		assert.equal(reports[0].body.reason, special ? 'stream_error' : 'media_error');
		assert.deepEqual(calls, ['play:1']);
	}
});

test('failed readiness and play attempts report each skipped track but autoplay blocks do not', async () => {
	for (const failure of ['not_ready', 'play_failed', 'autoplay']) {
		const { app } = playerHarness();
		const reports = [];
		let index = 0;
		app.currentSpecialStream = null;
		app.nextTrackPrefetch = null;
		app.showPlayer = () => {};
		app.updatePlaybackUi = data => { app.lastPlaybackState = data; };
		app.waitForTrackReady = async () => failure === 'not_ready' ? null : '/play/fixture';
		app.loadAndPlayMainSource = async () => {
			app.lastPlayRejection = { name: failure === 'autoplay' ? 'NotAllowedError' : 'NotSupportedError' };
			return false;
		};
		app.apiFetch = async (endpoint, method, body) => {
			if (endpoint === '/playback/unplayable') { reports.push(body); return {}; }
			assert.equal(endpoint, '/next_song');
			return { currentId: index++, current: { type: 'youtube', id: 'abcdefghijk' }, queue: [], path: '/play/fixture' };
		};
		await app.nextSong();
		assert.equal(reports.length, failure === 'autoplay' ? 0 : 3);
		assert.deepEqual(reports.map(report => report.trackId), failure === 'autoplay' ? [] : [0, 1, 2]);
		assert.equal(reports.every(report => report.reason === failure), true);
	}
});

test('successful Spotify fallback and manual skips do not report an unplayable track', async () => {
	const { app } = playerHarness();
	const reports = [];
	app.currentId = 0;
	app.lastPlaybackState = { current: { type: 'spotify', url: 'https://open.spotify.com/track/' + 'A'.repeat(22) } };
	app.apiFetch = async (...args) => { reports.push(args); return {}; };
	app.waitForTrackReady = async () => '/play/0';
	app.loadAndPlayMainSource = async () => true;
	await app.handleSpecialStreamError();
	assert.deepEqual(reports, []);
	await app.advanceToNextSong('manual');
	assert.deepEqual(reports, []);
});

test('a prefetched track that fails to play reports once after its transition is accepted', async () => {
	const { app, playPrefetchedNextTrack } = playerHarness();
	const reports = [];
	app.currentSpecialStream = null;
	app.currentId = 0;
	app.lastPlaybackState = { currentId: 0, current: { type: 'youtube', id: 'currentclip' }, queue: [] };
	app.updatePlaybackUi = () => {};
	app.showNotice = () => {};
	app.showPlayer = () => {};
	app.advanceToNextSong = async () => {};
	app.loadAndPlayMainSource = async () => {
		app.lastPlayRejection = { name: 'NotSupportedError', message: 'unsupported' };
		return false;
	};
	app.syncPrefetchedTransitions = async () => { app.pendingPrefetchedTransitions.shift(); };
	app.apiFetch = async (endpoint, method, body) => {
		if (endpoint === '/playback/unplayable') { reports.push({ ...body }); return {}; }
		return {};
	};
	const prefetched = { trackId: 3, path: '/play/3', track: { type: 'youtube', id: 'nextclip', __sessionIndex: 3 } };
	await playPrefetchedNextTrack(prefetched, 'ended');
	assert.equal(reports.length, 1);
	assert.equal(reports[0].reason, 'play_failed');
	assert.equal(reports[0].trackId, 3);
	assert.equal(reports[0].key, 'youtube:nextclip');
	assert.equal(app.nextSongLoading, false);
});

test('a rejected transition sync, an autoplay block or an abort never report a prefetched failure', async () => {
	for (const rejectionName of ['NotAllowedError', 'NotSupportedError', 'AbortError']) {
		const { app, playPrefetchedNextTrack } = playerHarness();
		const reports = [];
		app.currentSpecialStream = null;
		app.currentId = 0;
		app.lastPlaybackState = { currentId: 0, current: { type: 'youtube', id: 'currentclip' }, queue: [] };
		app.updatePlaybackUi = () => {};
		app.showNotice = () => {};
		app.showPlayer = () => {};
		app.advanceToNextSong = async () => {};
		app.loadAndPlayMainSource = async () => {
			app.lastPlayRejection = { name: rejectionName };
			return false;
		};
		// The sync leaves the transition pending: the server rejected it.
		app.syncPrefetchedTransitions = async () => {};
		app.apiFetch = async (endpoint, method, body) => {
			if (endpoint === '/playback/unplayable') { reports.push({ ...body }); return {}; }
			return {};
		};
		// An abort still runs the existing sync and advance control; it only
		// must not create a failure report.
		await playPrefetchedNextTrack({ trackId: 3, path: '/play/3', track: { type: 'youtube', id: 'nextclip' } }, 'ended');
		assert.equal(reports.length, 0, rejectionName);
		assert.equal(app.pendingPrefetchedTransitions.length, 1, rejectionName);
	}
});

test('a definitive manual play failure reports once and the media error path keeps its handling', async () => {
	const { app, calls } = playerHarness();
	const reports = [];
	app.currentSpecialStream = null;
	app.currentId = 2;
	app.lastPlaybackState = { currentId: 2, current: { type: 'youtube', id: 'brokensource' }, queue: [] };
	app.updatePlaybackUi = () => {};
	app.showNotice = () => {};
	app.advanceToNextSong = async reason => { calls.push(`advance:${reason}`); };
	app.apiFetch = async (endpoint, method, body) => {
		if (endpoint === '/playback/unplayable') { reports.push({ ...body }); return {}; }
		return {};
	};
	const audio = app.lecteur;
	audio.paused = true;
	audio.play = () => Promise.reject(Object.assign(new Error('no'), { name: 'NotSupportedError' }));
	await app.restartCurrentTrack();
	assert.equal(reports.length, 1);
	assert.equal(reports[0].reason, 'play_failed');
	assert.equal(reports[0].trackId, 2);
	assert.equal(reports[0].key, 'youtube:brokensource');
	assert.equal(app.playFailureReportedKey, `2:${audio.currentSrc}`);
	// A later media error on the same source adds no duplicate report and
	// keeps its own error handling, including the advance.
	audio.error = { code: 4 };
	await app.handleMainAudioError();
	assert.equal(reports.length, 1);
	assert.deepEqual(calls, ['advance:error']);
	assert.equal(app.consecutivePlaybackErrors, 1);
});

test('blocked autoplay and aborted manual plays never report a failure', async () => {
	for (const name of ['NotAllowedError', 'AbortError']) {
		const { app } = playerHarness();
		const reports = [];
		app.currentSpecialStream = null;
		app.currentId = 2;
		app.lastPlaybackState = { currentId: 2, current: { type: 'youtube', id: 'brokensource' }, queue: [] };
		app.updatePlaybackUi = () => {};
		app.showNotice = () => {};
		app.apiFetch = async (endpoint, method, body) => {
			if (endpoint === '/playback/unplayable') { reports.push({ ...body }); return {}; }
			return {};
		};
		const audio = app.lecteur;
		audio.paused = true;
		audio.play = () => Promise.reject(Object.assign(new Error('x'), { name }));
		await app.restartCurrentTrack();
		assert.equal(reports.length, 0, name);
		assert.equal(app.playFailureReportedKey ?? null, null, name);
	}
});

test('the play/pause toggle reports a definitive failure through the shared helper', async () => {
	const { app } = playerHarness();
	const reports = [];
	app.currentSpecialStream = null;
	app.currentId = 5;
	app.lastPlaybackState = { currentId: 5, current: { type: 'youtube', id: 'toggleclip' }, queue: [] };
	app.updatePlaybackUi = () => {};
	app.showNotice = () => {};
	app.apiFetch = async (endpoint, method, body) => {
		if (endpoint === '/playback/unplayable') { reports.push({ ...body }); return {}; }
		return {};
	};
	const audio = app.lecteur;
	audio.paused = true;
	audio.play = () => Promise.reject(Object.assign(new Error('x'), { name: 'NotSupportedError' }));
	app.togglePlayback();
	for (let i = 0; i < 10; i += 1) await Promise.resolve();
	assert.equal(reports.length, 1);
	assert.equal(reports[0].reason, 'play_failed');
	assert.equal(reports[0].trackId, 5);
	assert.equal(reports[0].key, 'youtube:toggleclip');
});

test('a terminal toggle rejection on the current special stream follows the stream failure routine', async () => {
	const { app, calls } = playerHarness();
	const reports = [];
	app.currentId = 1;
	app.lastPlaybackState = { currentId: 1, current: { type: 'youtube', id: 'streamclip' }, queue: [] };
	app.updatePlaybackUi = () => {};
	app.showNotice = () => {};
	app.advanceToNextSong = async reason => { calls.push(`advance:${reason}`); };
	app.apiFetch = async (endpoint, method, body) => {
		if (endpoint === '/playback/unplayable') { reports.push({ ...body }); return {}; }
		return {};
	};
	// Le chemin YouTube attend l'arrêt backend : simuler l'arrêt et une
	// récupération épuisée ; les assertions de télémétrie restent inchangées.
	app.stopSpecialPlayback = async () => { app.currentSpecialStream = null; };
	app.waitForTrackReady = async () => null;
	const stream = { id: 'live', nextEnabled: true };
	app.currentSpecialStream = stream;
	const audio = app.specialPlayer;
	audio.paused = true;
	audio.play = () => Promise.reject(Object.assign(new Error('x'), { name: 'NotSupportedError' }));
	app.togglePlayback();
	for (let i = 0; i < 10; i += 1) await Promise.resolve();
	assert.equal(reports.length, 1);
	assert.equal(reports[0].reason, 'stream_error');
	assert.equal(reports[0].trackId, 1);
	assert.equal(reports[0].key, 'youtube:streamclip');
	assert.deepEqual(calls, ['advance:error']);
	// The per-stream guard keeps a later error event from repeating it.
	assert.equal(stream.failureHandled, true);
	await app.handleSpecialStreamError();
	assert.equal(reports.length, 1);
	assert.deepEqual(calls, ['advance:error']);
});

test('a media-session play without an audio player returns false without reporting', async () => {
	const { app } = playerHarness();
	const reports = [];
	app.currentSpecialStream = null;
	app.currentId = 1;
	app.lastPlaybackState = { currentId: 1, current: { type: 'youtube', id: 'nullclip' }, queue: [] };
	app.showNotice = () => {};
	app.apiFetch = async (endpoint, method, body) => {
		if (endpoint === '/playback/unplayable') { reports.push({ ...body }); return {}; }
		return {};
	};
	assert.equal(await app.playCurrentTrackWithReporting(null, { trigger: 'media-session-play' }), false);
	assert.equal(reports.length, 0);
});

test('manual source helpers refuse implicit values and derive the key from the Spotify url only', () => {
	assert.equal(spotifyTrackIdForSource({
		type: 'spotify', id: 'yt123456789',
		url: 'https://open.spotify.com/track/' + 'B'.repeat(22)
	}), 'B'.repeat(22), 'a resolved YouTube id never affects the derived key');
	assert.equal(spotifyTrackIdForSource({ type: 'spotify', url: 'http://open.spotify.com/track/' + 'B'.repeat(22) }), null);
	assert.equal(spotifyTrackIdForSource({ type: 'youtube', url: 'https://open.spotify.com/track/' + 'B'.repeat(22) }), null);
	assert.equal(youtubeVideoIdForSource(['https://www.youtube.com/watch?v=abcdefghijk']), null, 'arrays are never coerced');
	assert.equal(youtubeVideoIdForSource({ href: 'https://www.youtube.com/watch?v=abcdefghijk' }), null, 'objects are never coerced');
	assert.equal(youtubeVideoIdForSource('https://youtu.be/abcdefghijk'), 'abcdefghijk');
	assert.equal(youtubeVideoIdForSource('https://music.youtube.com/watch?v=abcdefghijk'), 'abcdefghijk');
});

test('the manual source menu entry appears only for eligible spotify tracks of user accounts', () => {
	const created = [];
	const elementFactory = () => ({
		innerHTML: '', className: '', style: {}, dataset: {},
		addEventListener(type, handler) { this.listeners ||= {}; this.listeners[type] = handler; },
		querySelector: () => null,
		getBoundingClientRect: () => ({ bottom: 10, right: 10, width: 0, height: 0 }),
		focus() {}, remove() {}, contains: () => false
	});
	const context = vm.createContext({ artistView, artistLinksMarkup, lyricsView,
		bindQueueSwipe, publicErrorMessage, LIKED_PLAYLIST, trackLikeKey, formatTrackTitleValue, getTrackArtworkValue, playlistEntriesValue,
		spotifyTrackIdForSource, youtubeVideoIdForSource,
		URLSearchParams, window: { location: { origin: 'https://player.test' }, open: () => {}, innerWidth: 400, innerHeight: 800 },
		document: {
			getElementById: () => null,
			createElement: () => { const element = elementFactory(); created.push(element); return element; },
			body: { appendChild: () => {} }
		},
		fetch: () => new Promise(() => {})
	});
	const contextSource = source.slice(source.indexOf('const API_URL'), source.indexOf('export { App }'));
	vm.runInContext(sponsorSource + '\n' + controllerSource + '\n' + discoverySource + '\n' + playerViewSource + '\n' + accountSource + '\n' + playlistSource + '\n' + librarySource + '\n' + diagnosticSource + '\n' + contextSource + '\nglobalThis.methods = App;', context);
	const app = context.methods;
	const spotifyTrack = {
		type: 'spotify', title: 'Dans la vibe',
		url: 'https://open.spotify.com/track/' + 'A'.repeat(22)
	};
	const anchor = elementFactory();

	app.currentUser = { id: 'u1', role: 'user' };
	app.openSongActionMenu(anchor, spotifyTrack, { discovered: true });
	assert.match(created.at(-1).innerHTML, /data-action="source"/, 'a user with a valid Spotify track sees the entry');

	app.currentUser = { id: 'u2', role: 'admin' };
	app.openSongActionMenu(anchor, spotifyTrack, { discovered: true });
	assert.doesNotMatch(created.at(-1).innerHTML, /data-action="source"/, 'admin accounts never manage sources');

	app.currentUser = null;
	app.openSongActionMenu(anchor, spotifyTrack, { discovered: true });
	assert.doesNotMatch(created.at(-1).innerHTML, /data-action="source"/, 'anonymous sessions never manage sources');

	app.currentUser = { id: 'u3', role: 'user' };
	app.openSongActionMenu(anchor, { type: 'youtube', title: 'Clip', url: 'https://www.youtube.com/watch?v=yt123456789' }, { discovered: true });
	assert.doesNotMatch(created.at(-1).innerHTML, /data-action="source"/, 'non-spotify tracks never show the entry');
});

test('floating error notices never show while confirmations still appear', async () => {
	const { app, showNotice, noticeTimers } = playerHarness();
	const toggles = [];
	const banner = {
		hidden: true,
		innerText: '',
		classList: { toggle: (name, value) => toggles.push([name, value]) }
	};
	app.appNotice = banner;
	showNotice('Connexion perdue', true);
	assert.equal(banner.hidden, true, 'an error notice must not reveal the banner');
	assert.deepEqual(toggles, [], 'the error class is never applied anymore');
	showNotice('Musique ajoutée aux prochains titres.');
	assert.equal(banner.hidden, false);
	assert.equal(banner.innerText, 'Musique ajoutée aux prochains titres.');
	assert.equal(noticeTimers.length, 1, 'only the confirmation schedules an auto-hide');
	noticeTimers[0]();
	assert.equal(banner.hidden, true);
});

test('the floating notice never blocks clicks and keeps a single style', async () => {
	const css = await readFile(new URL('../src/style.css', import.meta.url), 'utf8');
	assert.equal(css.includes('.app-notice.is-error'), false, 'the dead error rule is gone');
	const rule = css.slice(css.indexOf('.app-notice {'), css.indexOf('.file-input'));
	assert.match(rule, /pointer-events:\s*none/, 'the remaining notice can never intercept clicks');
});

test('a lone terminal rejection of a special stream start reports once and a later error event is deduped', async () => {
	const { app, calls } = playerHarness();
	const reports = [];
	app.currentSpecialStream = null;
	app.currentId = 1;
	app.lastPlaybackState = { currentId: 1, current: { type: 'youtube', id: 'firstclip' }, queue: [] };
	app.updatePlaybackUi = () => {};
	app.showNotice = () => {};
	app.requestWakeLock = () => {};
	app.prefetchUpcomingTrack = () => {};
	app.advanceToNextSong = async reason => { calls.push(`advance:${reason}`); };
	app.apiFetch = async (endpoint, method, body) => {
		if (endpoint === '/playback/unplayable') { reports.push({ ...body }); return {}; }
		return {};
	};
	// Le rejet terminal attend l'arrêt backend du flux : simuler la réponse
	// d'arrêt (le parcours preserveAudio ne met plus l'élément en pause).
	app.stopSpecialPlayback = async () => { app.currentSpecialStream = null; };
	app.waitForTrackReady = async () => null;
	app.specialPlayer.play = () => Promise.reject(Object.assign(new Error('x'), { name: 'NotSupportedError' }));
	await app.startSpecialPlayback({ stream_id: 'stream-one', audio_url: '/audio/stream-one', first_track_next_enabled: true, queue: [] });
	assert.equal(reports.length, 1);
	assert.equal(reports[0].reason, 'stream_error');
	assert.equal(reports[0].trackId, 1);
	assert.equal(reports[0].key, 'youtube:firstclip');
	assert.deepEqual(calls, ['pause', 'remove-src', 'load', 'advance:error']);
	// The per-stream guard stops a late error event from repeating the routine.
	await app.handleSpecialStreamError();
	assert.equal(reports.length, 1);
	assert.deepEqual(calls, ['pause', 'remove-src', 'load', 'advance:error']);
});

test('a lone rejection of a spotify stream recovers and never reports a failure', async () => {
	const { app } = playerHarness();
	const reports = [];
	app.currentSpecialStream = null;
	app.currentId = 1;
	app.lastPlaybackState = { currentId: 1, current: { type: 'spotify', id: 'spotify-track' }, queue: [] };
	app.updatePlaybackUi = () => {};
	app.showNotice = () => {};
	app.requestWakeLock = () => {};
	app.prefetchUpcomingTrack = () => {};
	app.waitForTrackReady = async () => '/play/recovered';
	app.loadAndPlayMainSource = async () => true;
	app.apiFetch = async (endpoint, method, body) => {
		if (endpoint === '/playback/unplayable') { reports.push({ ...body }); return {}; }
		return {};
	};
	app.specialPlayer.play = () => Promise.reject(Object.assign(new Error('x'), { name: 'NotSupportedError' }));
	await app.startSpecialPlayback({ stream_id: 'stream-two', audio_url: '/audio/stream-two', first_track_next_enabled: true, queue: [] });
	assert.equal(reports.length, 0);
	assert.equal(app.spotifyStreamRecovery, null);
	// A late error event must not add a report once the recovery completed.
	app.currentSpecialStream = { id: 'stream-two', failureHandled: true, nextEnabled: true };
	await app.handleSpecialStreamError();
	assert.equal(reports.length, 0);
});

test('a failing special-stream repeat reports the unavailable track', async () => {
	const { app } = playerHarness();
	const reports = [];
	app.currentSpecialStream = { id: 'first', nextEnabled: true };
	app.currentId = 1;
	app.lastPlaybackState = { currentId: 1, current: { type: 'spotify', id: 'spotify-repeat' }, queue: [] };
	app.updatePlaybackUi = () => {};
	app.showNotice = () => {};
	app.stopSpecialPlayback = async () => {};
	app.waitForTrackReady = async () => null;
	app.apiFetch = async (endpoint, method, body) => {
		if (endpoint === '/playback/unplayable') { reports.push({ ...body }); return {}; }
		return {};
	};
	await app.repeatCurrentTrack();
	assert.equal(reports.length, 1);
	assert.equal(reports[0].reason, 'not_ready');
	assert.equal(reports[0].trackId, 1);
	assert.equal(reports[0].key, 'spotify:spotify-repeat');
	assert.equal(app.nextSongLoading, false);
});
