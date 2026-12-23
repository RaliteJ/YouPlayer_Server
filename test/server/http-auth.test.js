import test, { after, before, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { trackLikeKey, LIKED_PLAYLIST } from '../../src/client-utils.js';

let app;
let tempRoot;
let downloadQueue;
let clientNumber = 0;
const originalConsole = {
	error: console.error,
	log: console.log
};
const originalFetch = globalThis.fetch;
const originalUploadMaxBytes = process.env.YOUPLAYER_UPLOAD_MAX_BYTES;
let spotifyTokenRequests = 0;
let spotifySearchRequests = 0;

function rememberCookies(response, cookieJar) {
	const rawSetCookie = response.headers.get('set-cookie');
	const setCookies = Array.isArray(rawSetCookie)
		? rawSetCookie
		: [rawSetCookie].filter(Boolean);

	for (const cookie of setCookies) {
		const pair = cookie.split(';', 1)[0];
		const [name, ...valueParts] = pair.split('=');
		if (name) {
			cookieJar.set(name, valueParts.join('='));
		}
	}
}

function bindOwnMethods(target, methodNames) {
	for (const methodName of methodNames) {
		if (typeof target[methodName] === 'function') {
			target[methodName] = target[methodName].bind(target);
		}
	}
}

function createMockRequest({ method, url, headers, body, remoteAddress }) {
	const payload = body ? Buffer.from(body) : null;
	let sent = false;
	const req = new Readable({
		read() {
			if (sent) return;
			sent = true;
			if (payload) this.push(payload);
			this.push(null);
		}
	});

	req.method = method;
	req.url = url;
	req.originalUrl = url;
	req.headers = headers;
	if (String(headers['content-type'] || '').startsWith('multipart/form-data')) req.complete = true;
	req.socket = new Writable({
		write(_chunk, _encoding, callback) {
			callback();
		}
	});
	req.socket.remoteAddress = remoteAddress;
	req.connection = req.socket;

	bindOwnMethods(req, [
		'destroy',
		'_destroy',
		'addListener',
		'emit',
		'on',
		'once',
		'pause',
		'pipe',
		'read',
		'removeListener',
		'resume',
		'setEncoding',
		'unpipe'
	]);

	return req;
}

function createMockResponse(resolve) {
	const chunks = [];
	const headers = new Map();
	let headersSent = false;

	const res = new Writable({
		write(chunk, encoding, callback) {
			chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
			callback();
		}
	});

	res.statusCode = 200;
	res.statusMessage = 'OK';
	res.locals = {};

	Object.defineProperty(res, 'headersSent', {
		get() {
			return headersSent;
		}
	});

	res.setHeader = (name, value) => {
		headers.set(String(name).toLowerCase(), value);
	};
	res.getHeader = (name) => headers.get(String(name).toLowerCase());
	res.getHeaders = () => Object.fromEntries(headers);
	res.hasHeader = (name) => headers.has(String(name).toLowerCase());
	res.removeHeader = (name) => headers.delete(String(name).toLowerCase());
	res.writeHead = (statusCode, statusMessage, headerValues) => {
		res.statusCode = statusCode;
		if (typeof statusMessage === 'string') {
			res.statusMessage = statusMessage;
		} else if (statusMessage && typeof statusMessage === 'object') {
			headerValues = statusMessage;
		}
		if (headerValues) {
			for (const [name, value] of Object.entries(headerValues)) {
				res.setHeader(name, value);
			}
		}
		headersSent = true;
		return res;
	};
	res.write = (chunk, encoding, callback) => {
		if (chunk) {
			chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
		}
		if (typeof callback === 'function') callback();
		return true;
	};
	res.end = (chunk, encoding, callback) => {
		if (chunk) {
			chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
		}
		headersSent = true;
		if (typeof callback === 'function') callback();
		resolve({
			bodyBuffer: Buffer.concat(chunks),
			headers,
			status: res.statusCode,
			statusMessage: res.statusMessage
		});
		return res;
	};

	bindOwnMethods(res, [
		'addListener',
		'cork',
		'emit',
		'on',
		'once',
		'removeListener',
		'uncork'
	]);

	return res;
}

async function dispatchRequest({ method = 'GET', url, headers = {}, body = null, remoteAddress }) {
	return new Promise((resolve, reject) => {
		const req = createMockRequest({ method, url, headers, body, remoteAddress });
		const res = createMockResponse(resolve);
		const timeout = setTimeout(() => {
			reject(new Error(`Request timed out: ${method} ${url}`));
		}, 2000);

		const resolveOnce = (value) => {
			clearTimeout(timeout);
			resolve(value);
		};
		res.end = ((end) => function wrappedEnd(...args) {
			clearTimeout(timeout);
			return end.apply(this, args);
		})(res.end);

		try {
			app.handle(req, res, (err) => {
				if (err) {
					clearTimeout(timeout);
					reject(err);
					return;
				}
				resolveOnce({
					bodyBuffer: Buffer.alloc(0),
					headers: new Map(),
					status: 404,
					statusMessage: 'Not Found'
				});
			});
		} catch (err) {
			clearTimeout(timeout);
			reject(err);
		}
	});
}

function createClient() {
	const cookieJar = new Map();
	const remoteAddress = `127.0.0.${++clientNumber}`;

	return {
		sessionId() {
			return decodeURIComponent(cookieJar.get('connect.sid')).slice(2).split('.')[0];
		},
		async request(urlPath, options = {}) {
			const headers = Object.fromEntries(Object.entries(options.headers || {})
				.map(([name, value]) => [name.toLowerCase(), value]));
			const method = options.method || 'GET';
			if (!headers.host) {
				headers.host = 'localhost';
			}
			let requestBody = options.body || null;
			if (requestBody && typeof requestBody !== 'string') {
				requestBody = JSON.stringify(requestBody);
			}
			if (requestBody && !headers['content-type']) {
				headers['content-type'] = 'application/json';
			}
			if (requestBody && !headers['content-length']) {
				headers['content-length'] = Buffer.byteLength(requestBody);
			}
			if (cookieJar.size > 0) {
				headers.cookie = Array.from(cookieJar, ([name, value]) => `${name}=${value}`).join('; ');
			}
			if (!options.skipOrigin && !['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase()) && !headers.origin) {
				headers.origin = `http://${headers.host}`;
			}

			const response = await dispatchRequest({
				remoteAddress,
				method,
				url: urlPath,
				headers,
				body: requestBody
			});
			rememberCookies(response, cookieJar);

			const text = response.bodyBuffer.toString('utf8');
			let responseBody = text;
			try {
				responseBody = text ? JSON.parse(text) : null;
			} catch {
				// Keep plain text bodies as-is.
			}

			return {
				body: responseBody,
				headers: response.headers,
				status: response.status,
				text
			};
		}
	};
}

async function login(client, pseudo = 'user', password = 'password123') {
	const response = await client.request('/auth/login', {
		method: 'POST',
		body: {
			pseudo,
			password
		}
	});

	assert.equal(response.status, 200);
	return response.body.user;
}

test('reopening retries a failed remote track without changing its private cache key', async () => {
	const client = createClient();
	const store = app.locals.youplayerStore;
	const user = await store.createUser({ pseudo: 'retry-resume', password: 'synthetic-password123' });
	await login(client, 'retry-resume', 'synthetic-password123');
	await store.saveAccountPlayback(user.id, {
		current: { type: 'youtube', id: 'synthetic01', title: 'Synthetic retry', url: 'https://www.youtube.com/watch?v=synthetic01' },
		queue: [], position: 12, playing: false, repeat: false, random: false,
		sessionId: 'former-session', updatedAt: '2026-10-12T00:00:00.000Z'
	}, 'former-session', true);
	const before = new Set(await readdir(path.join(tempRoot, 'musiq')).catch(() => []));
	const restored = await client.request('/account_playback/restore', { method: 'POST', body: {} });
	assert.equal(restored.status, 200);
	const [directory] = (await readdir(path.join(tempRoot, 'musiq'))).filter(name => !before.has(name));
	const failedPath = path.join(tempRoot, 'musiq', directory, `queue-${restored.body.current.__queueId}.failed`);
	await writeFile(failedPath, 'Synthetic unavailable audio');
	assert.equal((await client.request('/play_status/0')).status, 502);
	const downloadsBefore = downloadQueue.enqueue.mock.calls.length;
	const retry = await client.request('/account_playback/restore', { method: 'POST', body: {} });
	assert.equal(retry.body.current.__queueId, restored.body.current.__queueId);
	assert.equal(downloadQueue.enqueue.mock.calls.length, downloadsBefore + 1);
	await assert.rejects(readFile(failedPath), { code: 'ENOENT' });
});

test('queue reorder reorders the displayed list, keeps the current track and rejects stale transitions', async () => {
	const client = createClient();
	const store = app.locals.youplayerStore;
	const user = await store.createUser({ pseudo: 'queue-reorder', password: 'reorder-password123' });
	await login(client, 'queue-reorder', 'reorder-password123');
	const tracks = Array.from({ length: 8 }, (_, index) => ({
		type: 'local', title: `Reorder ${index}`, url: `reorder-${index}.mp3`
	}));
	for (const track of tracks) await writeFile(path.join(tempRoot, 'local_song', track.url), 'synthetic audio');
	await store.appendPlaylistItems(user.id, 'queue-reorder', tracks);
	await client.request('/playlist_used', { method: 'POST', body: { arg: ['queue-reorder.json'], random: false } });
	const first = await client.request('/next_song');
	assert.equal(first.status, 200);
	assert.equal(first.body.current.title, 'Reorder 0');
	assert.deepEqual(first.body.queue.map(track => track.title),
		['Reorder 1', 'Reorder 2', 'Reorder 3', 'Reorder 4', 'Reorder 5', 'Reorder 6', 'Reorder 7']);
	const snapshot = first.body.queue.map(track => track.__sessionIndex);
	assert.deepEqual(snapshot, [1, 2, 3, 4, 5, 6, 7]);

	// Déplacement 3 → 1 (position affichée 2 → 0) : ordre explicite, courant stable.
	const reordered = await client.request('/queue/reorder', { method: 'POST',
		body: { from: 2, to: 0, snapshot, currentId: first.body.currentId } });
	assert.equal(reordered.status, 200);
	assert.deepEqual(reordered.body.queue.map(track => track.title),
		['Reorder 3', 'Reorder 1', 'Reorder 2', 'Reorder 4', 'Reorder 5', 'Reorder 6', 'Reorder 7']);
	assert.equal(reordered.body.currentId, first.body.currentId, 'the current track is untouched');

	// Un ancien prefetched_next (attendait l'ancien premier, Reorder 1) : rejeté.
	const stale = await client.request('/prefetched_next', { method: 'POST', body: {
		transitionId: 'reorder-stale-transition', expectedTrackId: snapshot[0], previousTrackId: first.body.currentId
	} });
	assert.equal(stale.status, 409, 'a prefetched transition expecting the old first track is rejected');

	// Le prochain next réel prend le NOUVEAU premier (Reorder 3).
	const next = await client.request('/next_song');
	assert.equal(next.status, 200);
	assert.equal(next.body.current.title, 'Reorder 3');
	assert.equal(next.body.currentId, reordered.body.queue[0].__sessionIndex);

	// Cohérence stricte : snapshot périmé → 409 ; déplacement nul → 400 (la
	// validation no-op passe AVANT la comparaison de fraîcheur).
	const samePosition = await client.request('/queue/reorder', { method: 'POST',
		body: { from: 0, to: 0, snapshot: [1, 2, 3], currentId: next.body.currentId } });
	assert.equal(samePosition.status, 400, 'a no-op move is validated before the staleness check');
	const staleSnapshot = await client.request('/queue/reorder', { method: 'POST',
		body: { from: 0, to: 1, snapshot: [1, 2, 3], currentId: next.body.currentId } });
	assert.equal(staleSnapshot.status, 409);
	// Cohérence du courant : un autre currentId → 409.
	const wrongCurrent = await client.request('/queue/reorder', { method: 'POST',
		body: { from: 0, to: 1, snapshot: reordered.body.queue.map(t => t.__sessionIndex), currentId: 999 } });
	assert.equal(wrongCurrent.status, 409);
});

test('account playback moves between sessions with the full queue and isolated ownership', async () => {
	const phone = createClient();
	const computer = createClient();
	const stranger = createClient();
	const admin = createClient();
	const anonymous = createClient();
	const store = app.locals.youplayerStore;
	const user = await store.createUser({ pseudo: 'resume-account', password: 'resume-password123' });
	await login(phone, 'resume-account', 'resume-password123');
	await login(computer, 'resume-account', 'resume-password123');
	await login(stranger, 'second');
	await login(admin, 'admin');
	const tracks = Array.from({ length: 25 }, (_, i) => ({ type: 'local', title: `Resume ${i}`, url: `resume-${i}.mp3` }));
	await writeFile(path.join(tempRoot, 'local_song', tracks[0].url), 'synthetic audio');
	await writeFile(path.join(tempRoot, 'local_song', tracks[1].url), 'synthetic next');
	await store.appendPlaylistItems(user.id, 'account-resume', tracks);
	await phone.request('/playlist_used', { method: 'POST', body: { arg: ['account-resume.json'], random: false } });
	const first = await phone.request('/next_song');
	assert.equal(first.status, 200);
	const checkpoint = { trackId: first.body.currentId, trackKey: trackLikeKey(first.body.current),
		position: 42.75, playing: true, repeat: true, claim: true };
	assert.equal((await phone.request('/account_playback', { method: 'POST', body: checkpoint })).status, 204);
	assert.equal((await phone.request('/account_playback', { method: 'POST', body: checkpoint, skipOrigin: true })).status, 403);
	assert.equal((await phone.request('/account_playback', { method: 'POST', body: { ...checkpoint, position: -1 } })).status, 400);
	assert.equal((await phone.request('/account_playback', { method: 'POST', body: { ...checkpoint, trackKey: 'wrong' } })).status, 409);
	assert.equal((await anonymous.request('/account_playback/restore', { method: 'POST', body: {} })).status, 401);
	assert.equal((await admin.request('/account_playback/restore', { method: 'POST', body: {} })).status, 403);
	assert.equal((await stranger.request('/account_playback/restore', { method: 'POST', body: {} })).status, 204);
	assert.equal((await computer.request('/account_playback/restore', { method: 'POST', body: {}, skipOrigin: true })).status, 403);
	const restored = await computer.request('/account_playback/restore', { method: 'POST', body: {} });
	assert.equal(restored.status, 200);
	assert.equal(restored.body.current.title, 'Resume 0');
	assert.deepEqual(restored.body.resume.position, 42.75);
	assert.equal(restored.body.resume.playing, true);
	assert.equal(restored.body.resume.repeat, true);
	const cacheDirectories = await readdir(path.join(tempRoot, 'musiq'));
	for (const directory of cacheDirectories) {
		await writeFile(path.join(tempRoot, 'musiq', directory, 'resume-cache-fixture.mp3'), 'synthetic cache');
	}
	const repeated = await computer.request('/account_playback/restore', { method: 'POST', body: {} });
	assert.equal(repeated.body.current.__queueId, restored.body.current.__queueId, 'reopening keeps the private cache key');
	for (const directory of cacheDirectories) {
		assert.equal(await readFile(path.join(tempRoot, 'musiq', directory, 'resume-cache-fixture.mp3'), 'utf8'), 'synthetic cache');
	}
	assert.equal((await computer.request('/playlist')).body.length, 25, 'account snapshot keeps more than the 20 displayed upcoming tracks');
	assert.equal((await computer.request('/play_status/0')).body.status, 'ready');
	const stale = await phone.request('/account_playback', { method: 'POST', body: { ...checkpoint, claim: false, position: 99 } });
	assert.equal(stale.status, 409);
	assert.equal(stale.body.transferred, true);
	const currentCheckpoint = { ...checkpoint, trackId: restored.body.currentId, trackKey: trackLikeKey(restored.body.current), position: 44, claim: false };
	assert.equal((await computer.request('/account_playback', { method: 'POST', body: currentCheckpoint })).status, 204);
	assert.equal((await computer.request('/account_playback/restore', { method: 'POST', body: {} })).body.resume.position, 44);
	assert.equal((await computer.request('/next_song')).body.current.title, 'Resume 1', 'resume does not consume the next track');
	assert.equal((await computer.request('/auth/me')).text.includes('playbackResume'), false);
	await computer.request('/auth/logout', { method: 'POST' });
	const reopened = createClient();
	await login(reopened, 'resume-account', 'resume-password123');
	assert.equal((await reopened.request('/account_playback/restore', { method: 'POST', body: {} })).body.resume.position, 44);
});

test('listen-next requests queue in arrival order ahead of the pending normal track', async () => {
	const client = createClient();
	const store = app.locals.youplayerStore;
	const user = await store.createUser({ pseudo: 'listen-next-fifo', password: 'listen-password123' });
	await login(client, 'listen-next-fifo', 'listen-password123');
	const tracks = [
		{ type: 'local', title: 'Normal A', url: 'listen-next-a.mp3' },
		{ type: 'local', title: 'Normal D', url: 'listen-next-d.mp3' },
		{ type: 'local', title: 'Next B', url: 'listen-next-b.mp3' },
		{ type: 'local', title: 'Next C', url: 'listen-next-c.mp3' }
	];
	for (const track of tracks) {
		await writeFile(path.join(tempRoot, 'local_song', track.url), 'synthetic audio');
	}
	await store.appendPlaylistItems(user.id, 'listen-next-fifo', tracks);
	await client.request('/playlist_used', { method: 'POST', body: { arg: ['listen-next-fifo.json'], random: false } });
	const playing = await client.request('/next_song');
	assert.equal(playing.status, 200);
	assert.equal(playing.body.current.title, 'Normal A');
	const first = await client.request('/add_song_ecoute', { method: 'POST', body: { arg: 2, enqueue: true } });
	assert.equal(first.status, 200);
	assert.deepEqual(first.body.queue.map(track => track.title), ['Next B', 'Normal D', 'Next B', 'Next C']);
	const second = await client.request('/add_song_ecoute', { method: 'POST', body: { arg: 3, enqueue: true } });
	assert.equal(second.status, 200);
	assert.deepEqual(second.body.queue.map(track => track.title), ['Next B', 'Next C', 'Normal D', 'Next B', 'Next C']);
	const upcoming = [];
	for (let i = 0; i < 3; i++) {
		const response = await client.request('/next_song');
		assert.equal(response.status, 200);
		upcoming.push(response.body.current.title);
	}
	assert.deepEqual(upcoming, ['Next B', 'Next C', 'Normal D']);
	// The natural occurrences of the queued tracks still follow in playlist order.
	const trailing = [];
	for (let i = 0; i < 2; i++) {
		const response = await client.request('/next_song');
		trailing.push(response.body.current.title);
	}
	assert.deepEqual(trailing, ['Next B', 'Next C']);
	assert.equal((await client.request('/add_song_ecoute', { method: 'POST', body: { arg: 1, enqueue: 'x' } })).status, 400);
});

test('manual track sources are per account, strictly validated and never shared', async () => {
	const alice = createClient();
	const stranger = createClient();
	const admin = createClient();
	const store = app.locals.youplayerStore;
	await store.createUser({ pseudo: 'source-alice', password: 'source-password123' });
	await login(alice, 'source-alice', 'source-password123');
	await login(admin, 'admin');
	const spotifyId = 'A'.repeat(22);

	const empty = await alice.request(`/playback/source/${spotifyId}`);
	assert.equal(empty.status, 200);
	assert.equal(empty.body.url, null);
	assert.equal(empty.headers.get('cache-control'), 'no-store');
	assert.equal((await stranger.request(`/playback/source/${spotifyId}`)).status, 401, 'anonymous sessions have no source map');
	assert.equal((await admin.request(`/playback/source/${spotifyId}`)).status, 403, 'admin accounts never manage sources');

	for (const url of [
		'http://www.youtube.com/watch?v=abcdefghijk',
		'https://evil.example/watch?v=abcdefghijk',
		'https://youtube.com/watch?v=short',
		'https://youtube.com/watch?v=twelvechars12',
		'https://youtube.com/embed/abcdefghijk',
		'https://youtu.be/abcdefghij',
		'https://youtu.be/abcdefghijk/extra',
		'https://user:pass@youtube.com/watch?v=abcdefghijk',
		'https://youtube.com:8443/watch?v=abcdefghijk',
		'watch?v=abcdefghijk'
	]) {
		const response = await alice.request(`/playback/source/${spotifyId}`, { method: 'PUT', body: { url } });
		assert.equal(response.status, 400, url);
	}

	for (const payload of [
		{ url: ['https://www.youtube.com/watch?v=abcdefghijk'] },
		{ url: { href: 'https://www.youtube.com/watch?v=abcdefghijk' } },
		{ url: null }
	]) {
		const response = await alice.request(`/playback/source/${spotifyId}`, { method: 'PUT', body: payload });
		assert.equal(response.status, 400, JSON.stringify(payload));
	}

	const saved = await alice.request(`/playback/source/${spotifyId}`, {
		method: 'PUT',
		body: { url: 'https://www.youtube.com/watch?v=abcdefghijk' }
	});
	assert.equal(saved.status, 200);
	assert.equal(saved.body.url, 'https://www.youtube.com/watch?v=abcdefghijk');
	assert.equal(saved.headers.get('cache-control'), 'no-store');
	assert.equal((await alice.request(`/playback/source/${spotifyId}`)).body.url, 'https://www.youtube.com/watch?v=abcdefghijk');

	const bob = createClient();
	await store.createUser({ pseudo: 'source-bob', password: 'source-password123' });
	await login(bob, 'source-bob', 'source-password123');
	assert.equal((await bob.request(`/playback/source/${spotifyId}`)).body.url, null, 'another account never sees the entry');

	const replaced = await alice.request(`/playback/source/${spotifyId}`, {
		method: 'PUT',
		body: { url: 'https://music.youtube.com/watch?v=klmnopqrs12' }
	});
	assert.equal(replaced.body.url, 'https://www.youtube.com/watch?v=klmnopqrs12');

	const cleared = await alice.request(`/playback/source/${spotifyId}`, { method: 'DELETE', body: {} });
	assert.equal(cleared.status, 200);
	assert.deepEqual(cleared.body, { url: null });
	assert.equal((await alice.request(`/playback/source/${spotifyId}`)).body.url, null);

	const noop = await alice.request(`/playback/source/${'C'.repeat(22)}`, { method: 'DELETE', body: {} });
	assert.equal(noop.status, 200);
	assert.deepEqual(noop.body, { url: null });

	for (const badId of ['A'.repeat(21), 'A'.repeat(23), 'uuid-not-allowed']) {
		const response = await alice.request(`/playback/source/${badId}`);
		assert.equal(response.status, 400, badId);
		assert.equal(response.body.error, 'Morceau Spotify invalide');
	}
});

before(async () => {
	process.env.NODE_ENV = 'test';
	console.error = () => {};
	console.log = () => {};
	tempRoot = await mkdtemp(path.join(os.tmpdir(), 'youplayer-auth-'));
	process.env.YOUPLAYER_MUSIQ_DIR = path.join(tempRoot, 'musiq');
	process.env.YOUPLAYER_LOCAL_SONG_DIR = path.join(tempRoot, 'local_song');
	process.env.YOUPLAYER_REQUIRE_ORIGIN = 'true';
	process.env.YOUPLAYER_UPLOAD_MAX_BYTES = '1024';
	process.env.YOUPLAYER_SOUNDCLOUD_DOWNLOAD_ENABLED = 'true';
	delete process.env.YOUPLAYER_YOUTUBE_API_KEY;
	delete process.env.YOUTUBE_API_KEY;
	process.env.YOUPLAYER_SPOTIFY_CLIENT_ID = 'test-client-id';
	process.env.YOUPLAYER_SPOTIFY_CLIENT_SECRET = 'test-client-secret';
	process.env.YOUPLAYER_SPOTIFY_REDIRECT_URI = 'https://localhost/auth/spotify/callback';
	globalThis.fetch = async (url) => {
		const target = String(url);
		if (target === 'https://accounts.spotify.com/api/token') {
			spotifyTokenRequests += 1;
			return {
				ok: true,
				status: 200,
				json: async () => ({
					access_token: `spotify-access-${spotifyTokenRequests}`,
					refresh_token: 'spotify-refresh',
					expires_in: 3600,
					scope: 'user-read-private playlist-read-private playlist-read-collaborative'
				})
			};
		}
		if (target === 'https://api.spotify.com/v1/me') {
			return {
				ok: true,
				status: 200,
				json: async () => ({ account_id: 'spotify-stable-account', display_name: 'Spotify Test' })
			};
		}
		if (target.startsWith('https://api.spotify.com/v1/search?')) {
			spotifySearchRequests += 1;
			return {
				ok: true,
				status: 200,
				json: async () => ({
					tracks: { items: [{ id: 'oauth-track', name: 'OAuth Track', artists: [], album: {} }], total: 1 },
					playlists: { items: [], total: 0 },
					albums: { items: [], total: 0 },
					artists: { items: [], total: 0 }
				})
			};
		}
		if (target.startsWith('https://soundcloud.com/oembed')) {
			return Response.json({ title: 'Ignoré', html: '<iframe>', thumbnail_url: 'https://i1.sndcdn.com/artworks-backfill-oembed.jpg' });
		}
		throw new Error(`Unexpected external request: ${target}`);
	};

	({ app } = await import('../../src/server/server.js'));
	({ downloadQueue } = await import('../../src/server/download-queue.js'));
	// HTTP tests use synthetic cache files; never start real media downloads.
	mock.method(downloadQueue, 'enqueue', async () => {});
});

after(async () => {
	mock.restoreAll();
	console.error = originalConsole.error;
	console.log = originalConsole.log;
	globalThis.fetch = originalFetch;
	await rm(tempRoot, { recursive: true, force: true });
	delete process.env.YOUPLAYER_MUSIQ_DIR;
	delete process.env.YOUPLAYER_LOCAL_SONG_DIR;
	delete process.env.YOUPLAYER_REQUIRE_ORIGIN;
	delete process.env.YOUPLAYER_SOUNDCLOUD_DOWNLOAD_ENABLED;
	if (originalUploadMaxBytes === undefined) delete process.env.YOUPLAYER_UPLOAD_MAX_BYTES;
	else process.env.YOUPLAYER_UPLOAD_MAX_BYTES = originalUploadMaxBytes;
	delete process.env.YOUPLAYER_YOUTUBE_API_KEY;
	delete process.env.YOUTUBE_API_KEY;
	delete process.env.YOUPLAYER_SPOTIFY_CLIENT_ID;
	delete process.env.YOUPLAYER_SPOTIFY_CLIENT_SECRET;
	delete process.env.YOUPLAYER_SPOTIFY_REDIRECT_URI;
});

test('strict origin mode rejects mutating requests without Origin or Referer', async () => {
	const client = createClient();
	const response = await client.request('/auth/login', {
		method: 'POST',
		skipOrigin: true,
		body: {
			pseudo: 'user',
			password: 'password123'
		}
	});

	assert.equal(response.status, 403);
	assert.deepEqual(response.body, { error: 'Origine non autorisee' });
});

test('library preferences require auth, origin and playlist ownership and stay isolated', async () => {
	const anonymous = createClient();
	assert.equal((await anonymous.request('/playlist_preferences')).status, 401);
	assert.equal((await anonymous.request('/playlist_preferences', { method: 'POST', body: { action: 'clear_recent' } })).status, 401);
	const first = createClient();
	const second = createClient();
	const user = await login(first);
	await login(second, 'second');
	await app.locals.youplayerStore.appendPlaylistItems(user.id, 'synthetic-library', [{ title: 'Synthetic' }]);
	const change = { action: 'pin', playlist: 'synthetic-library.json', enabled: true };
	assert.equal((await first.request('/playlist_preferences', { method: 'POST', skipOrigin: true, body: change })).status, 403);
	assert.equal((await second.request('/playlist_preferences', { method: 'POST', body: change })).status, 404);
	assert.equal((await first.request('/playlist_preferences', { method: 'POST', body: { ...change, action: 'unknown' } })).status, 400);
	assert.equal((await first.request('/playlist_preferences', { method: 'POST', body: change })).status, 200);
	assert.equal((await first.request('/playlist_preferences', { method: 'POST', body: { action: 'visit', playlist: change.playlist } })).status, 200);
	const saved = await first.request('/playlist_preferences');
	assert.deepEqual(saved.body, { pinned: [change.playlist], recent: [change.playlist] });
	assert.deepEqual((await second.request('/playlist_preferences')).body, { pinned: [], recent: [] });
	await first.request('/playlist_preferences', { method: 'POST', body: { action: 'clear_recent' } });
	assert.deepEqual((await first.request('/playlist_preferences')).body.recent, []);
	await app.locals.youplayerStore.deletePlaylist(user.id, change.playlist);
	assert.deepEqual((await first.request('/playlist_preferences')).body, { pinned: [], recent: [] });
});

test('playlist rename validates input and isolates accounts while preserving contents and preferences', async () => {
    const store = app.locals.youplayerStore;
    const owner = await store.createUser({ pseudo: 'rename-owner', password: 'password123' });
    const other = await store.createUser({ pseudo: 'rename-other', password: 'password123' });
    const client = createClient(), second = createClient(), anonymous = createClient(), admin = createClient();
    await login(client, 'rename-owner');
    await login(second, 'rename-other');
    await login(admin, 'admin');
    const track = { type: 'local', url: 'rename-fixture.wav', title: 'À conserver' };
    await store.appendPlaylistItems(owner.id, 'mix', [track]);
    await store.appendPlaylistItems(other.id, 'mix', [track]);
    await store.updateLibraryPreferences(owner.id, { action: 'pin', playlist: 'mix.json', enabled: true });
    const body = { playlist: 'mix.json', title: '  Mes voyages  ' };
    assert.equal((await anonymous.request('/playlist/rename', { method: 'POST', body })).status, 401);
    assert.equal((await admin.request('/playlist/rename', { method: 'POST', body })).status, 403);
    assert.equal((await client.request('/playlist/rename', { method: 'POST', body, headers: { Origin: 'https://evil.invalid' } })).status, 403);
    assert.equal((await client.request('/playlist/rename', { method: 'POST', body })).status, 200);
    assert.equal((await client.request('/playlist_summaries')).body.find(p => p.name === 'mix.json').title, 'Mes voyages');
    assert.equal((await second.request('/playlist_summaries')).body.find(p => p.name === 'mix.json').title, 'mix');
    assert.deepEqual(await store.getPlaylistItems(owner.id, 'mix'), [track]);
    assert.deepEqual((await store.getLibraryPreferences(owner.id)).pinned, ['mix.json']);
    assert.ok((await client.request('/playlist/export')).body.playlists.some(p => p.name === 'Mes voyages.json'));
    for (const title of ['', 'x'.repeat(101), '../private', 'bad\\name', 'bad\nname', 42]) {
        assert.equal((await client.request('/playlist/rename', { method: 'POST', body: { ...body, title } })).status, 400);
    }
    assert.equal((await client.request('/playlist/rename', { method: 'POST', body: { ...body, playlist: 'missing' } })).status, 404);
    assert.equal((await client.request('/playlist/rename', { method: 'POST', body: { ...body, playlist: 'liked Youplayer.json' } })).status, 400);
});

test('playlist file transfer preserves order and artists across users, without replacing playlists or exposing local files', async () => {
    const store = app.locals.youplayerStore;
    const owner = await store.createUser({ pseudo: 'archive-owner', password: 'password123' });
    const recipient = await store.createUser({ pseudo: 'archive-recipient', password: 'password123' });
    const first = createClient();
    const second = createClient();
    await login(first, 'archive-owner');
    await login(second, 'archive-recipient');
    const youtube = { type: 'youtube', id: 'abcdefghijk', title: 'Premier', token: 'secret', __playlist: 'private' };
    const spotify = { type: 'spotify', url: 'https://open.spotify.com/track/' + 'A'.repeat(22), title: 'Second',
        spotifyArtists: [{ id: 'B'.repeat(22), name: 'Artiste' }] };
    await store.appendPlaylistItems(owner.id, 'Voyage', [youtube, spotify, { type: 'local', url: 'private.mp3', title: 'Local' }]);
    await store.appendPlaylistItems(owner.id, 'Vide', []);
    await store.appendPlaylistItems(recipient.id, 'Voyage', [{ ...youtube, title: 'À conserver' }]);
    const exported = await first.request('/playlist/export');
    assert.equal(exported.status, 200);
    assert.match(exported.headers.get('cache-control'), /private, no-store/);
    assert.equal(exported.body.skippedLocalTracks, 1);
    assert.doesNotMatch(exported.text, /secret|private\.mp3|__playlist/);
    assert.deepEqual(exported.body.playlists.find(p => p.name === 'Voyage.json').items.map(t => t.title), ['Premier', 'Second']);
    const imported = await second.request('/playlist/import', { method: 'POST', body: exported.body });
    assert.equal(imported.status, 200);
    assert.equal(imported.body.imported.length, 2);
    const name = imported.body.imported.find(p => p.count === 2).name;
    const preview = await second.request('/playlist_preview?playlist=' + encodeURIComponent(name));
    assert.deepEqual(preview.body.map(t => t.title), ['Premier', 'Second']);
    assert.deepEqual(preview.body[1].spotifyArtists, spotify.spotifyArtists);
    assert.deepEqual((await store.getPlaylistItems(recipient.id, 'Voyage')).map(t => t.title), ['À conserver']);
    assert.equal((await store.listPlaylistFiles(owner.id)).length, 2);
    const repeated = await second.request('/playlist/import', { method: 'POST', body: exported.body });
    assert.equal(repeated.status, 200);
    assert.notEqual(repeated.body.imported.find(p => p.count === 2).name, name);
    assert.equal((await store.listPlaylistFiles(recipient.id)).length, 5);
});

test('playlist file import validates the entire archive before writing and protects auth, origin and admin boundaries', async () => {
    const anonymous = createClient();
    assert.equal((await anonymous.request('/playlist/export')).status, 401);
    assert.equal((await anonymous.request('/playlist/import', { method: 'POST', body: {} })).status, 401);
    const admin = createClient();
    await login(admin, 'admin');
    assert.equal((await admin.request('/playlist/export')).status, 403);
    assert.equal((await admin.request('/playlist/import', { method: 'POST', body: {} })).status, 403);
    const user = await app.locals.youplayerStore.createUser({ pseudo: 'archive-validation', password: 'password123' });
    const client = createClient();
    await login(client, 'archive-validation');
    const valid = { name: 'Valide', items: [{ type: 'youtube', id: 'abcdefghijk' }] };
    const archive = { format: 'youplayer-playlists', version: 1, playlists: [valid] };
    assert.equal((await client.request('/playlist/import', { method: 'POST', skipOrigin: true, body: archive })).status, 403);
    for (const body of [
        {}, { ...archive, version: 2 },
        { ...archive, playlists: [valid, { name: '../secret', items: [] }] },
        { ...archive, playlists: [valid, { name: 'Local', items: [{ type: 'local', url: 'private.mp3' }] }] },
        { ...archive, playlists: [valid, { name: 'Mauvais lien', items: [{ type: 'spotify', url: 'https://example.test/track/foo' }] }] },
        { ...archive, playlists: Array.from({ length: 101 }, () => valid) },
        { ...archive, playlists: [{ name: 'Trop de titres', items: Array.from({ length: 10001 }, () => valid.items[0]) }] }
    ]) {
        assert.equal((await client.request('/playlist/import', { method: 'POST', body })).status, 400);
        assert.deepEqual(await app.locals.youplayerStore.listPlaylistFiles(user.id), []);
    }
});

test('playlist file import accepts archives above the default JSON limit and rejects more than 5 MiB', async () => {
    const user = await app.locals.youplayerStore.createUser({ pseudo: 'archive-large', password: 'password123' });
    const client = createClient();
    await login(client, 'archive-large');
    const body = { format: 'youplayer-playlists', version: 1, playlists: [{ name: 'Grand fichier',
        items: Array.from({ length: 300 }, () => ({ type: 'youtube', id: 'abcdefghijk', title: 'a'.repeat(490) })) }] };
    assert.ok(Buffer.byteLength(JSON.stringify(body)) > 100 * 1024);
    assert.equal((await client.request('/playlist/import', { method: 'POST', body })).status, 200);
    await assert.rejects(client.request('/playlist/import', { method: 'POST', body: { ...body, padding: 'x'.repeat(5 * 1024 * 1024) } }), { status: 413 });
    assert.equal((await app.locals.youplayerStore.listPlaylistFiles(user.id)).length, 1);
});

test('POST /auth/login authenticates a user and stores user_id plus role in the session', async () => {
	const client = createClient();
	const loginResponse = await client.request('/auth/login', {
		method: 'POST',
		body: {
			pseudo: 'user',
			password: 'password123'
		}
	});
	const me = await client.request('/auth/me');

	assert.equal(loginResponse.status, 200);
	assert.equal(loginResponse.body.user.pseudo, 'user');
	assert.equal(loginResponse.body.user.role, 'user');
	assert.equal(me.status, 200);
	assert.equal(me.body.user.pseudo, 'user');
});

test('GET /auth/providers disables personal Spotify OAuth even when configured', async () => {
	const client = createClient();
	const response = await client.request('/auth/providers');

	assert.equal(response.status, 200);
	assert.equal(response.body.authEnabled, true);
	assert.equal(response.body.spotify.enabled, false);
	assert.deepEqual(response.body.spotify.scopes, []);
	assert.equal(response.body.spotify.scopes.includes('user-read-email'), false);
});

test('GET /auth/spotify/start requires a logged-in account', async () => {
	const client = createClient();
	const response = await client.request('/auth/spotify/start');

	assert.equal(response.status, 401);
	assert.equal(response.body.error, 'Authentification requise');
});

test('Spotify OAuth refuses every personal entry point without accessing or changing historical tokens', async () => {
 const client = createClient(); const user = await login(client);
 const store = app.locals.youplayerStore;
 const storedUser = await store.findUserById(user.id);
 const before = { accessTokenEncrypted: 'historical-access', refreshTokenEncrypted: 'historical-refresh' };
 storedUser.spotifyConnection = { ...before };
 const tokenRequests = spotifyTokenRequests;
 for (const route of ['/auth/spotify/start', '/auth/spotify/callback?code=synthetic&state=synthetic']) {
  assert.equal((await client.request(route)).status, 410);
 }
 assert.equal((await client.request('/auth/spotify/disconnect', { method: 'POST', body: {} })).status, 410);
 assert.equal((await client.request('/spotify_test', { method: 'POST', body: { action: 'me_playlists' } })).status, 410);
 assert.equal((await client.request('/auth/me')).body.user.spotify.connected, false);
 assert.equal(spotifyTokenRequests, tokenRequests);
 assert.deepEqual(storedUser.spotifyConnection, before);
});

test('POST /auth/logout destroys the current session and clears the session cookie', async () => {
	const client = createClient();
	await login(client);

	const logout = await client.request('/auth/logout', { method: 'POST' });
	const me = await client.request('/auth/me');

	assert.equal(logout.status, 200);
	assert.equal(me.status, 401);
});

test('the first remote track gets a private stream and the next track returns to normal playback', async () => {
	const clientA = createClient();
	const clientASameAccount = createClient();
	const clientB = createClient();
	await login(clientA, 'user');
	await login(clientASameAccount, 'user');
	await login(clientB, 'second');
	const playlist = 'first-special-stream.json';

	await writeFile(path.join(tempRoot, 'local_song', 'third-track.mp3'), 'audio', 'utf8');
	await writeFile(path.join(tempRoot, 'local_song', 'second-track.mp3'), 'audio', 'utf8');
	// Individual additions prepend; insert this playback fixture in reverse order.
	for (const song of [
		{ type: 'local', title: 'Deuxième titre normal', url: 'second-track.mp3' },
		{ type: 'local', title: 'Troisième titre normal', url: 'third-track.mp3' },
		{ type: 'youtube', title: 'Premier titre distant', url: 'https://www.youtube.com/watch?v=first-track-test' }
	]) await clientA.request('/update_playlist', { method: 'POST', body: { arg: { playlist, song } } });

	await clientA.request('/playlist_used', {
		method: 'POST',
		body: { arg: [playlist], random: false }
	});
	const pending = await clientA.request('/playback_state');
	assert.equal(pending.body.first_track_special_pending, true);
	const blockedLegacyPreload = await clientA.request('/play_status/0');
	assert.equal(blockedLegacyPreload.status, 409);
	assert.equal(blockedLegacyPreload.body.status, 'special_stream');

	const downloadsBefore = downloadQueue.enqueue.mock.calls.length;
	const first = await clientA.request('/next_song');
	assert.equal(first.status, 200);
	assert.equal(first.body.mode, 'special_stream');
	assert.match(first.body.stream_id, /^[0-9a-f-]{36}$/);
	assert.equal(first.body.audio_url, `/audio/${first.body.stream_id}`);
	assert.equal(first.body.currentId, 0);
	assert.equal(downloadQueue.enqueue.mock.calls.length, downloadsBefore + 1, 'first private stream also starts its cache download');

	const ownerStatus = await clientA.request(`/audio/${first.body.stream_id}/status`);
	const otherSessionStatus = await clientASameAccount.request(`/audio/${first.body.stream_id}/status`);
	const otherUserStatus = await clientB.request(`/audio/${first.body.stream_id}/status`);
	const otherUserAudio = await clientB.request(`/audio/${first.body.stream_id}`);
	const otherUserStop = await clientB.request(`/audio/${first.body.stream_id}/stop`, {
		method: 'POST',
		body: { reason: 'stop' }
	});
	assert.deepEqual(ownerStatus.body, { state: 'starting' });
	assert.equal(otherSessionStatus.status, 403);
	assert.equal(otherUserStatus.status, 403);
	assert.equal(otherUserAudio.status, 403);
	assert.equal(otherUserStop.status, 403);
	assert.equal(app.locals.firstTrackStreams.getStream(first.body.stream_id)?.state, 'starting');

	const transition = {
		transitionId: 'locked-phone-transition-1',
		previousTrackId: 0,
		expectedTrackId: 1
	};
	const second = await clientA.request('/prefetched_next', {
		method: 'POST',
		body: transition
	});
	assert.equal(second.status, 200, JSON.stringify(second.body));
	assert.equal(second.body.mode, 'normal');
	assert.equal(second.body.currentId, 1);
	const retry = await clientA.request('/prefetched_next', {
		method: 'POST',
		body: transition
	});
	assert.equal(retry.status, 200);
	assert.equal(retry.body.currentId, 1);
	assert.deepEqual(retry.body.queue, second.body.queue);
	const third = await clientA.request('/prefetched_next', {
		method: 'POST',
		body: {
			transitionId: 'locked-phone-transition-2',
			previousTrackId: 1,
			expectedTrackId: 2
		}
	});
	assert.equal(third.status, 200);
	assert.equal(third.body.currentId, 2);
	const delayedFirstRetry = await clientA.request('/prefetched_next', {
		method: 'POST',
		body: transition
	});
	assert.equal(delayedFirstRetry.status, 200);
	assert.equal(delayedFirstRetry.body.currentId, 2);
	const invalidated = await clientA.request(`/audio/${first.body.stream_id}/status`);
	assert.equal(invalidated.status, 404);

	await clientA.request('/playlist_used', {
		method: 'POST',
		body: { arg: [playlist], random: false }
	});
	const replacement = await clientA.request('/next_song');
	assert.equal(replacement.body.mode, 'special_stream');
	await clientA.request('/auth/logout', { method: 'POST' });
	assert.equal(app.locals.firstTrackStreams.getStream(replacement.body.stream_id), null);
});

test('previous history survives prefetched retries and enqueue-next leaves current playback unchanged', async () => {
	const client = createClient();
	await login(client);
	const playlist = 'previous-and-enqueue.json';
	for (let i = 0; i < 3; i++) {
		const url = `previous-${i}.mp3`;
		await writeFile(path.join(tempRoot, 'local_song', url), 'audio');
		assert.equal((await client.request('/update_playlist', {
			method: 'POST', body: { arg: { playlist, song: { type: 'local', title: `Fixture ${i}`, url } } }
		})).status, 200);
	}
	await client.request('/playlist_used', { method: 'POST', body: { arg: [playlist], random: false } });
	const first = await client.request('/next_song');
	assert.equal(first.body.currentId, 0);
	assert.equal((await client.request('/previous_song', { method: 'POST' })).status, 409);
	assert.equal((await client.request('/playback_state')).body.currentId, 0);
	const transition = { transitionId: 'history-prefetch-1', previousTrackId: 0, expectedTrackId: 1 };
	for (let i = 0; i < 2; i++) {
		const response = await client.request('/prefetched_next', { method: 'POST', body: transition });
		assert.equal(response.status, 200);
		assert.equal(response.body.previousId, 0);
	}
	const queued = await client.request('/add_song_ecoute', { method: 'POST', body: { arg: 2 } });
	assert.equal(queued.body.queue[0].__sessionIndex, 2);
	assert.equal((await client.request('/playback_state')).body.currentId, 1);
	const previous = await client.request('/previous_song', { method: 'POST' });
	assert.equal(previous.status, 200);
	assert.equal(previous.body.currentId, 0);
	assert.equal(previous.body.previousId, null, 'prefetch retry must not duplicate history');
	assert.equal(previous.body.queue[0].__sessionIndex, 1, 'return to the song we left next');
	assert.equal((await client.request('/next_song')).body.currentId, 1);
	assert.equal((await client.request('/next_song')).body.currentId, 2);
	assert.equal((await client.request('/previous_song', { method: 'POST' })).body.currentId, 1);
	assert.equal((await client.request('/previous_song', { method: 'POST' })).body.currentId, 0);
	await client.request('/playlist_used', { method: 'POST', body: { arg: [playlist], random: false } });
	assert.equal((await client.request('/playback_state')).body.previousId, null);
	const other = createClient();
	assert.equal((await other.request('/previous_song', { method: 'POST' })).status, 401);
	await login(other, 'second');
	assert.equal((await other.request('/previous_song', { method: 'POST' })).status, 409);
});

test('two successive play-next inserts keep request order ahead of the planned queue', async () => {
	const client = createClient();
	await login(client);
	const playlist = 'queue-order-inserts.json';
	for (let i = 0; i < 4; i++) {
		const url = `order-${i}.mp3`;
		await writeFile(path.join(tempRoot, 'local_song', url), 'audio');
		assert.equal((await client.request('/update_playlist', {
			method: 'POST', body: { arg: { playlist, song: { type: 'local', title: `Track ${i}`, url } } }
		})).status, 200);
	}
	await client.request('/playlist_used', { method: 'POST', body: { arg: [playlist], random: false } });
	assert.equal((await client.request('/next_song')).body.currentId, 0, 'A plays');
	// B (index 1) is already planned next.
	const first = await client.request('/add_song_ecoute', { method: 'POST', body: { arg: 2, enqueue: true } });
	assert.equal(first.status, 200);
	assert.equal(first.body.currentId, 0, 'play-next must keep the current track playing');
	const second = await client.request('/add_song_ecoute', { method: 'POST', body: { arg: 3, enqueue: true } });
	assert.equal(second.status, 200);
	assert.equal(second.body.currentId, 0);
	const state = (await client.request('/playback_state')).body;
	assert.equal(state.currentId, 0);
	assert.deepEqual(state.queue.slice(0, 3).map(item => item.__sessionIndex), [2, 3, 1], 'queue must start A -> C -> D -> B');
	assert.equal((await client.request('/next_song')).body.currentId, 2, 'C plays first');
	assert.equal((await client.request('/next_song')).body.currentId, 3, 'then D');
	assert.equal((await client.request('/next_song')).body.currentId, 1, 'then the planned B');
	await client.request('/auth/logout', { method: 'POST' });
});

test('SoundCloud additions follow the YouTube queue actions: play now, play next and refusals', async () => {
	const client = createClient();
	const stranger = createClient();
	const playlist = 'sc-queue-actions.json';
	await login(client);
	for (let i = 0; i < 2; i++) {
		const url = `sc-actions-${i}.mp3`;
		await writeFile(path.join(tempRoot, 'local_song', url), 'audio');
		assert.equal((await client.request('/update_playlist', {
			method: 'POST', body: { arg: { playlist, song: { type: 'local', title: `Track ${i}`, url } } }
		})).status, 200);
	}
	// Unauthenticated sessions never queue SoundCloud material.
	const song = { type: 'soundcloud', title: 'La miss', artist: 'JuL', url: 'https://soundcloud.com/jul/la-miss' };
	assert.equal((await stranger.request('/add_song_ecoute', { method: 'POST', body: { song, enqueue: true } })).status, 401);
	await client.request('/playlist_used', { method: 'POST', body: { arg: [playlist], random: false } });
	assert.equal((await client.request('/next_song')).body.currentId, 0, 'A plays');

	const enqueued = await client.request('/add_song_ecoute', { method: 'POST', body: { song, enqueue: true } });
	assert.equal(enqueued.status, 200);
	assert.equal(enqueued.body.currentId, 0, 'play-next keeps A playing');
	const state = (await client.request('/playback_state')).body;
	assert.equal(state.queue[0].__sessionIndex, 2, 'the SoundCloud track is queued next');
	assert.equal(state.queue[0].type, 'soundcloud');
	assert.equal(state.queue[0].url, 'https://soundcloud.com/jul/la-miss');
	assert.equal(state.queue[1].__sessionIndex, 1, 'then the planned B');

	// A play-now addition becomes the next track without leaving the listen-next slot behind.
	const played = await client.request('/add_song_ecoute', {
		method: 'POST',
		body: { song: { ...song, title: 'Deuxième', url: 'https://soundcloud.com/jul/deuxieme' } }
	});
	assert.equal(played.status, 200);
	const afterState = (await client.request('/playback_state')).body;
	assert.deepEqual(afterState.queue.map(item => item.__sessionIndex), [3, 2, 1],
		'play-now joins as the next track, listen-next keeps its slot');

	// The SoundCloud contract stays as narrow as before: everything but the
	// song an the optional enqueue flag keeps being refused.
	for (const invalid of [{ song, arg: 2 }, { song, playlist: 'mix.json' }, { song, key: 'x' },
		{ song, enqueue: 'x' }, { song, controlled: true }, { song, collection: [song], collectionIndex: 0 }]) {
		assert.equal((await client.request('/add_song_ecoute', { method: 'POST', body: invalid })).status, 400,
			`must refuse: ${JSON.stringify(Object.keys(invalid))}`);
	}
	await client.request('/auth/logout', { method: 'POST' });
});

test('persisted SoundCloud metadata stays minimal in playlists and likes', async () => {
	const client = createClient();
	const store = app.locals.youplayerStore;
	const user = await store.createUser({ pseudo: 'sc-persist', password: 'synthetic-password123' });
	await login(client, 'sc-persist', 'synthetic-password123');

	const persisted = await client.request('/update_playlist', {
		method: 'POST',
		body: { arg: { playlist: 'sc-persisted', song: {
			type: 'soundcloud',
			title: '  La miss ',
			artist: ' JuL ',
			url: 'https://soundcloud.com/jul/la-miss?utm_source=x',
			album: 'Something',
			albumCoverURL: '/play/soundcloud-artwork/queue-untrusted',
			thumbnail: 'https://example.test/cover.jpg',
			__queueId: 'queue-untrusted'
		} } }
	});
	assert.equal(persisted.status, 200);
	const stored = (await store.getPlaylistItems(user.id, 'sc-persisted.json'))[0];
	assert.equal(stored.type, 'soundcloud');
	assert.equal(stored.title, 'La miss');
	assert.equal(stored.artist, 'JuL');
	assert.equal(stored.url, 'https://soundcloud.com/jul/la-miss', 'playlists keep the canonical link only');
	assert.equal(stored.albumCoverURL, '', 'no internal artwork URL is persisted');
	assert.equal(stored.thumbnail, undefined, 'no upstream thumbnail is persisted');
	assert.equal(stored.__queueId, undefined, 'no session queue id is persisted');
	assert.equal(Object.keys(stored).filter(name => name.startsWith('__')).length, 0, 'no session metadata is persisted');

	// Like from a discovered card: same minimal storage through the game route.
	const liked = await client.request('/liked_tracks', {
		method: 'POST',
		body: {
			song: { type: 'soundcloud', title: 'La miss', artist: 'JuL', url: 'https://soundcloud.com/jul/la-miss' },
			key: trackLikeKey({ type: 'soundcloud', url: 'https://soundcloud.com/jul/la-miss' }),
			liked: true
		}
	});
	assert.equal(liked.status, 200);
	let likedItems = await store.getPlaylistItems(user.id, LIKED_PLAYLIST);
	assert.equal(likedItems.length, 1);
	assert.equal(likedItems[0].albumCoverURL, '', 'no internal session artwork reaches the liked playlist');
	assert.equal(likedItems[0].title, 'La miss');

	// Like of a bare session item goes back through the same sanitization.
	const queued = await client.request('/add_song_ecoute', {
		method: 'POST',
		body: { song: { type: 'soundcloud', title: 'Session track', artist: 'Ju Sessions',
			url: 'https://soundcloud.com/jul-sessions/session-track?x=1' } }
	});
	assert.equal(queued.status, 200);
	const sessionLike = await client.request('/liked_tracks', {
		method: 'POST',
		body: { trackId: queued.body.queue[0].__sessionIndex, key: trackLikeKey(queued.body.queue[0]), liked: true }
	});
	assert.equal(sessionLike.status, 200);
	likedItems = await store.getPlaylistItems(user.id, LIKED_PLAYLIST);
	const storedSession = likedItems.find(item => item.url === 'https://soundcloud.com/jul-sessions/session-track');
	assert.ok(storedSession, 'the liked session track is persisted');
	assert.equal(storedSession.title, 'Session track');
	assert.equal(storedSession.albumCoverURL, '');
	assert.equal(Object.keys(storedSession).filter(name => name.startsWith('__')).length, 0,
		'no session metadata is persisted');
	await client.request('/auth/logout', { method: 'POST' });
});

test('the public SoundCloud cover persists in playlists and likes', async () => {
	const client = createClient();
	const store = app.locals.youplayerStore;
	const user = await store.createUser({ pseudo: 'sc-cover', password: 'synthetic-password123' });
	await login(client, 'sc-cover', 'synthetic-password123');
	const song = { type: 'soundcloud', title: 'La miss', artist: 'JuL',
		url: 'https://soundcloud.com/jul/la-miss',
		albumCoverURL: 'https://i1-cf.sndcdn.com/artworks-persist-cover.jpg' };

	// A hostile thumbnail never becomes the stored cover; the CDN one does.
	const persisted = await client.request('/update_playlist', {
		method: 'POST',
		body: { arg: { playlist: 'sc-cover-playlist', song: { ...song, thumbnail: 'https://example.test/never.jpg' } } }
	});
	assert.equal(persisted.status, 200);
	const stored = (await store.getPlaylistItems(user.id, 'sc-cover-playlist.json'))[0];
	assert.equal(stored.albumCoverURL, 'https://i1-cf.sndcdn.com/artworks-persist-cover.jpg');
	assert.equal(stored.thumbnail, undefined, 'only albumCoverURL feeds the stored cover');

	// The session track shows the public cover until a private one exists,
	// and the internal marker keeps it available for later persistence.
	const added = await client.request('/add_song_ecoute', { method: 'POST', body: { song } });
	assert.equal(added.status, 200);
	const queued = added.body.queue[0];
	assert.equal(queued.albumCoverURL, 'https://i1-cf.sndcdn.com/artworks-persist-cover.jpg',
		'the public cover shows in the queue until a private one exists');
	assert.equal(queued.__publicArtwork, song.albumCoverURL,
		'the internal marker keeps the public cover for persistence');

	// Liking the session item stores the public cover, never the marker.
	const sessionLike = await client.request('/liked_tracks', {
		method: 'POST',
		body: { trackId: queued.__sessionIndex, key: trackLikeKey(queued), liked: true }
	});
	assert.equal(sessionLike.status, 200);
	const liked = await store.getPlaylistItems(user.id, LIKED_PLAYLIST);
	assert.equal(liked.length, 1);
	assert.equal(liked[0].albumCoverURL, song.albumCoverURL, 'the liked track keeps its public cover');
	assert.equal(liked[0].__publicArtwork, undefined, 'the internal marker never persists');

	// A discovered card like stores the same public cover through the same guard.
	const cardLike = await client.request('/liked_tracks', {
		method: 'POST',
		body: { song: { ...song, albumCoverURL: 'https://cdn.evil.example/never.jpg' },
			key: trackLikeKey(song), liked: true }
	});
	assert.equal(cardLike.status, 200);
	const likedAfter = await store.getPlaylistItems(user.id, LIKED_PLAYLIST);
	assert.equal(likedAfter.length, 1, 'a hostile cover never creates a second liked entry');
	assert.equal(likedAfter[0].albumCoverURL, song.albumCoverURL, 'the existing public cover survives');
	await client.request('/auth/logout', { method: 'POST' });
});

test('the SoundCloud cover backfill completes legacy items idempotently and per account', async () => {
	const client = createClient();
	const store = app.locals.youplayerStore;
	const user = await store.createUser({ pseudo: 'sc-backfill', password: 'synthetic-password123' });
	await login(client, 'sc-backfill', 'synthetic-password123');
	const legacy = { type: 'soundcloud', title: 'Legacy', artist: 'JuL',
		url: 'https://soundcloud.com/jul/backfill-legacy', albumCoverURL: '' };
	await store.appendPlaylistItems(user.id, 'sc-backfilled.json', legacy);
	const key = trackLikeKey(legacy);

	assert.equal((await client.request('/soundcloud/artwork/backfill', {
		method: 'POST', body: { items: Array.from({ length: 21 }, () => ({ playlist: 'sc-backfilled.json', index: 0, key })) }
	})).status, 400, 'an oversized batch is refused whole');

	const first = await client.request('/soundcloud/artwork/backfill', {
		method: 'POST', body: { items: [{ playlist: 'sc-backfilled.json', index: 0, key }] }
	});
	assert.equal(first.status, 200);
	assert.equal(first.headers.get('cache-control'), 'no-store');
	assert.deepEqual(first.body.results, [{
		playlist: 'sc-backfilled.json', index: 0,
		artwork: 'https://i1.sndcdn.com/artworks-backfill-oembed.jpg', updated: true
	}], 'only the validated public CDN cover comes back');
	assert.equal((await store.getPlaylistItems(user.id, 'sc-backfilled.json'))[0].albumCoverURL,
		'https://i1.sndcdn.com/artworks-backfill-oembed.jpg', 'the legacy JSON now carries its cover');

	const second = await client.request('/soundcloud/artwork/backfill', {
		method: 'POST', body: { items: [{ playlist: 'sc-backfilled.json', index: 0, key }] }
	});
	assert.equal(second.status, 200);
	assert.deepEqual(second.body.results, [{
		playlist: 'sc-backfilled.json', index: 0, artwork: null, updated: false
	}], 'an already covered item is never rewritten');

	const mismatch = await client.request('/soundcloud/artwork/backfill', {
		method: 'POST', body: { items: [{ playlist: 'sc-backfilled.json', index: 0, key: 'wrong-key' }] }
	});
	assert.equal(mismatch.status, 200);
	assert.deepEqual(mismatch.body.results, [{
		playlist: 'sc-backfilled.json', index: 0, artwork: null, updated: false
	}], 'a key mismatch tolerates into the baseline, never a rewrite');

	const stranger = createClient();
	const other = await store.createUser({ pseudo: 'sc-backfill-other', password: 'synthetic-password123' });
	await store.appendPlaylistItems(other.id, 'sc-backfilled.json', {
		type: 'soundcloud', title: 'Other', artist: 'Other',
		url: 'https://soundcloud.com/other/track', albumCoverURL: ''
	});
	await login(stranger, 'sc-backfill-other', 'synthetic-password123');
	const foreign = await stranger.request('/soundcloud/artwork/backfill', {
		method: 'POST', body: { items: [{ playlist: 'sc-backfilled.json', index: 0, key }] }
	});
	assert.equal(foreign.status, 200, 'the answer never mentions another account playlist');
	assert.deepEqual(foreign.body.results, [{
		playlist: 'sc-backfilled.json', index: 0, artwork: null, updated: false
	}]);
	const itemsAfter = await store.getPlaylistItems(other.id, 'sc-backfilled.json');
	assert.equal(itemsAfter[0].albumCoverURL, '', 'another account item keeps its state');

	// Le Liked suit le même chemin ciblé.
	const likedLegacy = { type: 'soundcloud', title: 'Liked legacy', artist: 'JuL',
		url: 'https://soundcloud.com/jul/liked-legacy', albumCoverURL: '' };
	await store.appendPlaylistItems(user.id, LIKED_PLAYLIST, likedLegacy);
	const likedBackfill = await client.request('/soundcloud/artwork/backfill', {
		method: 'POST', body: { items: [{ playlist: LIKED_PLAYLIST, index: 0, key: trackLikeKey(likedLegacy) }] }
	});
	assert.equal(likedBackfill.body.results[0].updated, true);
	assert.equal((await store.getPlaylistItems(user.id, LIKED_PLAYLIST))[0].albumCoverURL,
		'https://i1.sndcdn.com/artworks-backfill-oembed.jpg');
	await client.request('/auth/logout', { method: 'POST' });
});

test('a persisted SoundCloud playlist track is re-downloaded into the private session cache before playback', async () => {
	const client = createClient();
	await login(client, 'user');
	const playlist = 'sc-redownload.json';
	// New playlist items are prepended, so add SoundCloud before the local track.
	assert.equal((await client.request('/update_playlist', {
		method: 'POST', body: { arg: { playlist, song: { type: 'soundcloud', title: 'La décennie', artist: 'JuL', url: 'https://soundcloud.com/jul/la-decennie' } } }
	})).status, 200);
	await writeFile(path.join(tempRoot, 'local_song', 'sc-redownload-a.mp3'), 'audio');
	assert.equal((await client.request('/update_playlist', {
		method: 'POST', body: { arg: { playlist, song: { type: 'local', title: 'A', url: 'sc-redownload-a.mp3' } } }
	})).status, 200);
	await client.request('/playlist_used', { method: 'POST', body: { arg: [playlist], random: false } });
	assert.equal((await client.request('/next_song')).body.currentId, 0, 'the local track is current');

	// Keep the re-download attempt in flight long enough to observe the
	// pending states deterministically; the harness never downloads media.
	const slowedEnqueue = mock.method(downloadQueue, 'enqueue', async () => {
		await new Promise(resolve => setTimeout(resolve, 100));
	});
	const cacheDir = path.join(tempRoot, 'musiq', client.sessionId());
	const pending = await client.request('/play/1');
	assert.equal(pending.status, 202);
	assert.deepEqual(pending.body, { status: 'pending', path: '/play_status/1' });
	const stillPending = await client.request('/play_status/1');
	assert.equal(stillPending.status, 202, 'the re-download stays pending and never opens an external stream');

	// Once the attempt settles, the generic failure marker covers the gap.
	slowedEnqueue.mock.restore();
	await new Promise(resolve => setTimeout(resolve, 200));
	const failedStatus = await client.request('/play_status/1');
	assert.equal(failedStatus.status, 502);
	assert.deepEqual(failedStatus.body, { status: 'failed', error: 'Téléchargement SoundCloud indisponible' });
	const markers = await readdir(cacheDir);
	assert.ok(markers.includes('1.failed'), 'the failure marker stays inside the session cache');

	// A completed download turns the same private cache into playable audio.
	await rm(path.join(cacheDir, '1.failed'));
	await writeFile(path.join(cacheDir, '1.mp3'), 'synthetic sc audio');
	const ready = await client.request('/play_status/1');
	assert.equal(ready.status, 200);
	assert.deepEqual(ready.body, { status: 'ready', path: '/play/1' },
		'the readiness route sees exactly the private session cache file');
	await client.request('/auth/logout', { method: 'POST' });
});

test('YouTube queue works without a playlist, preserves metadata and isolates sessions', async () => {
	const client = createClient();
	const stranger = createClient();
	const song = { type: 'youtube', title: 'Source title', channelTitle: 'Source channel',
		url: 'https://www.youtube.com/watch?v=queue-test-1', thumbnail: 'https://example.test/cover.jpg',
		__queueId: '../../untrusted', __playlist: 'untrusted.json', __playlistIndex: 0 };
	assert.equal((await stranger.request('/add_song_ecoute', { method: 'POST', body: { song } })).status, 401);
	await login(client);
	const playlists = (await client.request('/different_playlist')).body;
	for (const invalid of [null, [], { type: 'local', url: 'test.mp3' }, { url: 'https://example.test/audio' },
		{ type: 'spotify', url: 'https://open.spotify.com/track/abc' }]) {
		assert.equal((await client.request('/add_song_ecoute', { method: 'POST', body: { song: invalid } })).status, 400);
	}
	const added = await client.request('/add_song_ecoute', { method: 'POST', body: { song } });
	assert.equal(added.status, 200);
	assert.equal(added.body.currentId, null);
	const track = added.body.queue[0];
	assert.equal(track.title, song.title);
	assert.equal(track.artist, song.channelTitle);
	assert.equal(track.thumbnail, song.thumbnail);
	assert.match(track.__queueId, /^[a-f0-9-]{36}$/);
	assert.equal(track.__playlist, undefined);
	assert.equal((await client.request('/playlist')).body.length, 1);
	assert.equal((await client.request('/random', { method: 'POST', body: { enabled: true } })).status, 200);
	assert.equal((await client.request('/playback_state')).body.queue[0].__queueId, track.__queueId);
	const first = await client.request('/next_song?reason=select');
	assert.equal(first.body.mode, 'special_stream');
	assert.equal(first.body.currentId, 0);
	await login(stranger);
	assert.equal((await stranger.request(`/audio/${first.body.stream_id}/status`)).status, 403);
	assert.equal((await stranger.request('/playback_state')).body.currentId, null);
	const secondSong = { ...song, url: 'https://www.youtube.com/watch?v=queue-test-2' };
	const queued = await client.request('/add_song_ecoute', { method: 'POST', body: { song: secondSong } });
	assert.equal(queued.body.currentId, 0, 'enqueue must keep playing the first track');
	assert.equal(queued.body.queue[0].__sessionIndex, 1);
	await writeFile(path.join(tempRoot, 'musiq', client.sessionId(), `queue-${queued.body.queue[0].__queueId}.mp3`), 'second fixture');
	const transition = { transitionId: 'youtube-temporary-next', previousTrackId: 0, expectedTrackId: 1 };
	for (let i = 0; i < 2; i++) {
		assert.equal((await client.request('/prefetched_next', { method: 'POST', body: transition })).body.currentId, 1);
	}
	const previous = await client.request('/previous_song', { method: 'POST' });
	assert.equal(previous.body.currentId, 0);
	assert.equal(previous.body.previousId, null);
	const repeated = await client.request('/add_song_ecoute', { method: 'POST', body: { song } });
	assert.equal(repeated.body.queue[0].__queueId, track.__queueId);
	assert.equal((await client.request('/playlist')).body.length, 2);
	assert.deepEqual((await client.request('/different_playlist')).body, playlists, 'temporary playback must not create a playlist');
	await client.request('/auth/logout', { method: 'POST' });
});

test('temporary YouTube cache follows its track when an active playlist grows or shrinks', async () => {
	const client = createClient();
	await login(client);
	const playlist = 'youtube-cache-remap.json';
	await writeFile(path.join(tempRoot, 'local_song', 'youtube-local.mp3'), 'local fixture');
	const local = { type: 'local', title: 'Local fixture', url: 'youtube-local.mp3' };
	const append = song => client.request('/update_playlist', { method: 'POST', body: { arg: { playlist, song } } });
	await append(local);
	await client.request('/playlist_used', { method: 'POST', body: { arg: [playlist], random: false } });
	assert.equal((await client.request('/next_song')).body.currentId, 0);
	const song = { type: 'youtube', title: 'Temporary fixture', url: 'https://www.youtube.com/watch?v=temp-cache-1' };
	const added = await client.request('/add_song_ecoute', { method: 'POST', body: { song } });
	assert.equal(added.body.currentId, 0);
	assert.equal(added.body.queue[0].__sessionIndex, 1);
	const cacheDir = path.join(tempRoot, 'musiq', client.sessionId());
	const file = `queue-${added.body.queue[0].__queueId}.mp3`;
	await writeFile(path.join(cacheDir, file), 'temporary audio fixture');
	await append(local);
	const refreshed = await client.request('/playlist');
	assert.equal(refreshed.body[2].__queueId, added.body.queue[0].__queueId);
	assert.equal((await client.request('/play_status/2')).body.status, 'ready');
	const selected = await client.request('/next_song?reason=select');
	assert.equal(selected.body.currentId, 2);
	assert.equal(selected.body.mode, 'normal');
	await client.request('/delete_from_playlist', { method: 'POST', body: { playlist, index: 0 } });
	assert.equal((await client.request('/playback_state')).body.currentId, 1);
	assert.equal((await client.request('/play_status/1')).body.status, 'ready');
	assert.ok((await readdir(cacheDir)).includes(file));
});

test('three previous downloaded tracks remain ready while older cache files are evicted', async () => {
	const client = createClient();
	await login(client);
	const playlist = 'recent-cache.json';
	await writeFile(path.join(tempRoot, 'local_song', 'cache-start.mp3'), 'local fixture');
	for (let id = 0; id < 7; id++) {
		const song = id === 0
			? { type: 'local', title: 'Local start', url: 'cache-start.mp3' }
			: { type: 'youtube', title: `Cached ${id}`, url: `https://www.youtube.com/watch?v=cache-fixture-${id}` };
		await client.request('/update_playlist', { method: 'POST', body: { arg: { playlist, song } } });
	}
	await client.request('/playlist_used', { method: 'POST', body: { arg: [playlist], random: false } });
	const cacheDir = path.join(tempRoot, 'musiq', client.sessionId());
	for (let id = 1; id < 7; id++) await writeFile(path.join(cacheDir, `${id}.mp3`), `fixture ${id}`);
	assert.equal((await client.request('/next_song')).body.currentId, 0);
	for (let id = 1; id <= 5; id++) {
		const response = id % 2 === 0
			? await client.request('/prefetched_next', { method: 'POST', body: {
				transitionId: `cache-prefetch-${id}`, previousTrackId: id - 1, expectedTrackId: id
			} })
			: await client.request('/next_song');
		assert.equal(response.status, 200);
		assert.equal(response.body.currentId, id);
	}
	assert.deepEqual((await readdir(cacheDir)).sort(), ['2.mp3', '3.mp3', '4.mp3', '5.mp3', '6.mp3']);
	for (const id of [4, 3, 2]) {
		const response = await client.request('/previous_song', { method: 'POST' });
		assert.equal(response.body.mode, 'normal', 'cached history must not create a new live stream');
		assert.equal(response.body.currentId, id);
		assert.equal((await client.request(`/play_status/${id}`)).body.status, 'ready');
	}
	assert.deepEqual((await readdir(cacheDir)).sort(), ['2.mp3', '3.mp3', '4.mp3', '5.mp3', '6.mp3']);
	await client.request('/playlist_used', { method: 'POST', body: { arg: [playlist], random: false } });
	assert.deepEqual(await readdir(cacheDir), []);
});

test('a later remote track streams while its download continues in the background', async () => {
	const client = createClient();
	await login(client, 'user');
	const playlist = 'later-remote-stream.json';

	await writeFile(path.join(tempRoot, 'local_song', 'local-first.mp3'), 'audio', 'utf8');
	for (const song of [
		{ type: 'youtube', title: 'Titre distant suivant', url: 'https://www.youtube.com/watch?v=later-remote-test' },
		{ type: 'local', title: 'Premier titre local', url: 'local-first.mp3' }
	]) await client.request('/update_playlist', { method: 'POST', body: { arg: { playlist, song } } });

	await client.request('/playlist_used', {
		method: 'POST',
		body: { arg: [playlist], random: false }
	});

	const first = await client.request('/next_song');
	assert.equal(first.status, 200);
	assert.equal(first.body.mode, 'normal');
	assert.equal(first.body.currentId, 0);

	const second = await client.request('/next_song');
	assert.equal(second.status, 200);
	assert.equal(second.body.mode, 'special_stream');
	assert.equal(second.body.currentId, 1);
	assert.equal(second.body.first_track_next_enabled, true);
	assert.match(second.body.audio_url, /^\/audio\/[0-9a-f-]{36}$/);
	assert.equal(app.locals.firstTrackStreams.getStream(second.body.stream_id)?.state, 'starting');
	const previous = await client.request('/previous_song', { method: 'POST' });
	assert.equal(previous.status, 200);
	assert.equal(previous.body.currentId, 0);
	assert.equal(previous.body.mode, 'normal');
	assert.equal(previous.body.queue[0].__sessionIndex, 1);
	assert.equal(app.locals.firstTrackStreams.getStream(second.body.stream_id), null);
});

test('GET /auth/me returns the connected user without exposing password_hash or secrets', async () => {
	const client = createClient();
	await login(client);

	const response = await client.request('/auth/me');

	assert.equal(response.status, 200);
	assert.equal(response.body.user.pseudo, 'user');
	assert.equal(response.body.user.passwordHash, undefined);
	assert.equal(response.body.user.password_hash, undefined);
});

test('POST /auth/password lets a user change their own password', async () => {
	const anonymous = createClient();
	const unauthorized = await anonymous.request('/auth/password', {
		method: 'POST',
		body: {
			currentPassword: 'password123',
			newPassword: 'newpass123'
		}
	});
	assert.equal(unauthorized.status, 401);

	const client = createClient();
	await login(client, 'second');

	const wrongCurrent = await client.request('/auth/password', {
		method: 'POST',
		body: {
			currentPassword: 'wrongpass',
			newPassword: 'newpass123'
		}
	});
	assert.equal(wrongCurrent.status, 400);

	const changed = await client.request('/auth/password', {
		method: 'POST',
		body: {
			currentPassword: 'password123',
			newPassword: 'newpass123'
		}
	});
	assert.equal(changed.status, 200);
	assert.equal(changed.body.user.pseudo, 'second');
	assert.equal(changed.body.user.passwordHash, undefined);

	const oldPasswordClient = createClient();
	const oldPasswordLogin = await oldPasswordClient.request('/auth/login', {
		method: 'POST',
		body: {
			pseudo: 'second',
			password: 'password123'
		}
	});
	assert.equal(oldPasswordLogin.status, 401);

	const newPasswordClient = createClient();
	await login(newPasswordClient, 'second', 'newpass123');

	const restored = await newPasswordClient.request('/auth/password', {
		method: 'POST',
		body: {
			currentPassword: 'newpass123',
			newPassword: 'password123'
		}
	});
	assert.equal(restored.status, 200);
});

test('playlist routes reject unauthenticated requests after auth is enabled', async () => {
	const client = createClient();
	assert.equal((await client.request('/sponsorblock?trackId=0')).status, 401);
	assert.equal((await client.request('/playlist/rename', { method: 'POST', body: {} })).status, 401);
	const list = await client.request('/playlist_summaries');
	const preview = await client.request('/playlist_preview?playlist=anything.json');
	const selection = await client.request('/playlist_used', {
		method: 'POST',
		body: {
			arg: ['anything.json']
		}
	});

	assert.equal(list.status, 401);
	assert.equal(preview.status, 401);
	assert.equal(selection.status, 401);
});

test('users can create playlists with the same name as other users without sharing contents', async () => {
	const clientA = createClient();
	const clientB = createClient();
	await login(clientA, 'user');
	await login(clientB, 'second');

	const seededSummaries = await clientA.request('/playlist_summaries');
	const seededPlaylist = seededSummaries.body.find((playlist) => playlist.count > 0)?.name;
	assert.ok(seededPlaylist);
	await writeFile(path.join(tempRoot, 'local_song', 'a.mp3'), 'audio-a', 'utf8');
	await writeFile(path.join(tempRoot, 'local_song', 'b.mp3'), 'audio-b', 'utf8');

	const forbiddenPreview = await clientB.request(`/playlist_preview?playlist=${encodeURIComponent(seededPlaylist)}`);
	assert.equal(forbiddenPreview.status, 404);

	await clientA.request('/update_playlist', {
		method: 'POST',
		body: {
			arg: {
				playlist: 'shared.json',
				song: {
					type: 'local',
					title: 'Song from A',
					url: 'a.mp3'
				}
			}
		}
	});
	await clientB.request('/update_playlist', {
		method: 'POST',
		body: {
			arg: {
				playlist: 'shared.json',
				song: {
					type: 'local',
					title: 'Song from B',
					url: 'b.mp3'
				}
			}
		}
	});

	await clientA.request('/playlist_used', {
		method: 'POST',
		body: {
			arg: ['shared.json'],
			random: false
		}
	});
	await clientB.request('/playlist_used', {
		method: 'POST',
		body: {
			arg: ['shared.json'],
			random: false
		}
	});

	const playlistA = await clientA.request('/playlist');
	const playlistB = await clientB.request('/playlist');

	assert.equal(playlistA.status, 200);
	assert.equal(playlistB.status, 200);
	assert.deepEqual(playlistA.body.map((song) => song.title), ['Song from A']);
	assert.deepEqual(playlistB.body.map((song) => song.title), ['Song from B']);
});

test('admin-only routes expose users, login events and audit logs only to role=admin', async () => {
	const userClient = createClient();
	const adminClient = createClient();
	await login(userClient);
	await login(adminClient, 'admin');

	const denied = await userClient.request('/admin/users');
	const users = await adminClient.request('/admin/users');
	const events = await adminClient.request('/admin/login_events');
	const logs = await adminClient.request('/admin/audit_logs');

	assert.equal(denied.status, 403);
	assert.equal(users.status, 200);
	assert.ok(users.body.some((user) => user.pseudo === 'admin' && user.role === 'admin'));
	assert.equal(events.status, 200);
	assert.ok(events.body.some((event) => event.pseudo === 'admin' && event.success === true));
	assert.equal(logs.status, 200);
	assert.equal((await userClient.request('/admin/integrations')).status, 403);
	assert.equal((await createClient().request('/admin/integrations')).status, 401);
	const integrations = await adminClient.request('/admin/integrations');
	assert.equal(integrations.status, 200);
	assert.deepEqual(integrations.body.youtube, { configured: false });
	assert.deepEqual(integrations.body.spotify, { publicCatalogAvailable: true, oauthConfigured: true });
	assert.equal(integrations.body.connections.youtube.state, 'not_configured');
	assert.equal(integrations.body.connections.spotifyPublic.state, 'not_checked');
	assert.equal(integrations.body.connections.spotifyOAuth.state, 'not_checked');
	assert.equal(integrations.body.checkedAt, null);
	assert.equal((await userClient.request('/admin/integrations/check', { method: 'POST' })).status, 403);
	assert.equal((await createClient().request('/admin/integrations/check', { method: 'POST' })).status, 401);
	assert.equal((await adminClient.request('/admin/integrations/check', { method: 'POST', skipOrigin: true })).status, 403);
	for (const route of ['/playlist', '/playlist_summaries', '/playback_state', '/sponsorblock?trackId=0', '/auth/spotify/start']) {
		assert.equal((await adminClient.request(route)).status, 403, route);
	}
	for (const route of ['/spotify_test', '/send_search_youtube', '/add_song_ecoute', '/update_playlist', '/upload_to_playlist', '/playlist/rename']) {
		assert.equal((await adminClient.request(route, { method: 'POST', body: {} })).status, 403, route);
	}
	assert.ok(logs.body.some((log) => log.action === 'auth.login'));

});


test('legacy server lyrics endpoint stays removed with Spotify lyrics handled by the browser bridge', async () => {
	const listener = createClient();
	await login(listener);
	assert.equal((await listener.request('/lyrics?trackId=0')).status, 404);
});

test('unplayable reports use session metadata and only admins can read their complete history', async () => {
	const listener = createClient(), stranger = createClient(), admin = createClient(), anonymous = createClient();
	await login(listener);
	await login(stranger, 'second');
	await login(admin, 'admin');
	const song = { type: 'youtube', title: 'Unplayable <fixture>', artist: 'Synthetic artist', url: 'https://www.youtube.com/watch?v=abcdefghijk' };
	await listener.request('/add_song_ecoute', { method: 'POST', body: { song } });
	const state = await listener.request('/next_song');
	const payload = { trackId: state.body.currentId, key: 'youtube:abcdefghijk', reason: 'stream_error', title: 'Forged title', token: 'must-not-persist' };
	assert.equal((await anonymous.request('/playback/unplayable', { method: 'POST', body: payload })).status, 401);
	assert.equal((await admin.request('/playback/unplayable', { method: 'POST', body: payload })).status, 403);
	assert.equal((await listener.request('/playback/unplayable', { method: 'POST', body: payload, skipOrigin: true })).status, 403);
	assert.equal((await stranger.request('/playback/unplayable', { method: 'POST', body: payload })).status, 404);
	for (const invalid of [{ trackId: -1 }, { trackId: '0' }, { key: 'youtube:other' }, { reason: 'arbitrary raw error' }]) {
		assert.ok([400, 409].includes((await listener.request('/playback/unplayable', { method: 'POST', body: { ...payload, ...invalid } })).status));
	}
	assert.equal((await listener.request('/playback/unplayable', { method: 'POST', body: payload })).status, 204);
	assert.equal((await listener.request('/admin/unplayable_tracks')).status, 403);
	assert.equal((await anonymous.request('/admin/unplayable_tracks')).status, 401);
	const reports = await admin.request('/admin/unplayable_tracks');
	assert.equal(reports.status, 200);
	const report = reports.body.items.find(log => log.details.title === song.title);
	assert.ok(report);
	assert.equal(report.details.artist, song.artist);
	assert.equal(report.details.reason, 'stream_error');
	assert.equal(report.resourceId, payload.key);
	assert.equal(JSON.stringify(report).includes('must-not-persist'), false);
	assert.equal(JSON.stringify(report).includes('Forged title'), false);
	const store = app.locals.youplayerStore;
	for (let i = 0; i < 52; i++) {
		await store.recordAuditLog({ action: 'playback.unplayable', details: { title: `Failure ${i}` } });
		await store.recordAuditLog({ action: 'unrelated' });
	}
	const first = await admin.request('/admin/unplayable_tracks');
	const second = await admin.request('/admin/unplayable_tracks?offset=50');
	assert.equal(first.body.items.length, 50);
	assert.equal(first.body.hasMore, true);
	assert.equal(second.body.hasMore, false);
	assert.ok(second.body.items.some(log => log.id === report.id));
	assert.equal(first.body.items.some(log => log.action !== 'playback.unplayable'), false);
	for (const offset of ['-1', '1.2', 'nope', '9007199254740992']) {
		assert.equal((await admin.request(`/admin/unplayable_tracks?offset=${offset}`)).status, 400);
	}
});

test('release checks require admin authentication and a trusted origin', async () => {
  const stranger = createClient(), user = createClient(), admin = createClient();
  await login(user, 'user');
  await login(admin, 'admin');
  for (const [url, options] of [['/admin/releases', {}], ['/admin/releases/check', { method: 'POST', body: {} }], ['/admin/releases/install', { method: 'POST', body: {} }]]) {
    assert.equal((await stranger.request(url, options)).status, 401);
    assert.equal((await user.request(url, options)).status, 403);
  }
  assert.equal((await admin.request('/admin/releases/check', { method: 'POST', skipOrigin: true })).status, 403);
  assert.equal((await admin.request('/admin/releases/check', { method: 'POST', headers: { origin: 'https://untrusted.test' } })).status, 403);
  assert.equal((await admin.request('/admin/releases/install', { method: 'POST', skipOrigin: true })).status, 403);
  assert.equal((await admin.request('/admin/releases/install', { method: 'POST', headers: { origin: 'https://untrusted.test' } })).status, 403);
  assert.equal((await admin.request('/admin/releases/install', { method: 'POST', body: { command: 'ignored' } })).status, 503);
  const status = await admin.request('/admin/releases');
  assert.equal(status.status, 200);
  assert.equal(status.body.checkedAt, null);
});

test('legacy application update endpoints are absent even for an administrator', async () => {
  const adminClient = createClient();
  await login(adminClient, 'admin');
  assert.equal((await adminClient.request('/admin/updates')).status, 404);
  assert.equal((await adminClient.request('/admin/security')).status, 404);
  assert.equal((await adminClient.request('/admin/security/fix', { method: 'POST', body: {} })).status, 404);
  for (const action of ['check', 'install']) {
    assert.equal((await adminClient.request(`/admin/updates/${action}`, { method: 'POST', body: {} })).status, 404);
  }
});

test('admins can reset another user password but regular users cannot', async () => {
	const userClient = createClient();
	const adminClient = createClient();
	await login(userClient);
	await login(adminClient, 'admin');

	const users = await adminClient.request('/admin/users');
	const second = users.body.find((user) => user.pseudo === 'second');
	assert.ok(second);

	const denied = await userClient.request(`/admin/users/${second.id}/password`, {
		method: 'POST',
		body: {
			newPassword: 'adminpass123'
		}
	});
	assert.equal(denied.status, 403);

	const tooShort = await adminClient.request(`/admin/users/${second.id}/password`, {
		method: 'POST',
		body: {
			newPassword: 'short'
		}
	});
	assert.equal(tooShort.status, 400);

	const reset = await adminClient.request(`/admin/users/${second.id}/password`, {
		method: 'POST',
		body: {
			newPassword: 'adminpass123'
		}
	});
	assert.equal(reset.status, 200);
	assert.equal(reset.body.user.pseudo, 'second');

	const oldPasswordClient = createClient();
	const oldPasswordLogin = await oldPasswordClient.request('/auth/login', {
		method: 'POST',
		body: {
			pseudo: 'second',
			password: 'password123'
		}
	});
	assert.equal(oldPasswordLogin.status, 401);

	const newPasswordClient = createClient();
	await login(newPasswordClient, 'second', 'adminpass123');

	const restored = await adminClient.request(`/admin/users/${second.id}/password`, {
		method: 'POST',
		body: {
			newPassword: 'password123'
		}
	});
	assert.equal(restored.status, 200);
});

test('playlist switch preserves current audio, cache IDs and private streams while replacing upcoming tracks', async () => {
    const client = createClient();
    await login(client, 'user');
    for (const [playlist, title] of [['switch-old.json', 'Old'], ['switch-new.json', 'New']]) {
        await client.request('/update_playlist', { method: 'POST', body: {
            arg: { playlist, song: { type: 'youtube', title, url: 'https://www.youtube.com/watch?v=synthetic-switch' } }
        } });
    }
    await client.request('/playlist_used', { method: 'POST', body: { arg: ['switch-old.json'] } });
    const first = await client.request('/next_song');
    const streamId = first.body.stream_id;
    assert.ok(streamId);
    const cacheDir = path.join(tempRoot, 'musiq', client.sessionId());
    await writeFile(path.join(cacheDir, '0.mp3'), 'old synthetic audio');
    const selected = await client.request('/playlist_used', { method: 'POST', body: {
        arg: ['switch-new.json'], preservePlayback: true, random: false
    } });
    assert.equal(selected.status, 200);
    assert.equal(selected.body.preserved, true);
    assert.equal(selected.body.currentId, 0);
    assert.equal(selected.body.current.title, 'Old');
    assert.deepEqual(selected.body.queue.map(track => track.title), ['New']);
    assert.equal(selected.body.queue[0].__sessionIndex, 1);
    assert.ok(app.locals.firstTrackStreams.getStream(streamId), 'current private stream remains owned and active');
    assert.ok((await readdir(cacheDir)).includes('0.mp3'));
    const list = await client.request('/playlist');
    assert.deepEqual(list.body.map(track => [track.title, track.__sessionIndex]), [['New', 1]]);
    assert.equal((await client.request('/playback_state')).body.currentId, 0);
    await writeFile(path.join(cacheDir, '1.mp3'), 'new synthetic audio');
    await client.request(`/audio/${streamId}/stop`, { method: 'POST', body: { reason: 'finished' } });
    const next = await client.request('/next_song');
    assert.equal(next.body.current.title, 'New');
    assert.equal(next.body.currentId, 1);
    assert.equal(next.body.mode, 'normal');
    const back = await client.request('/playlist_used', { method: 'POST', body: {
        arg: ['switch-old.json'], preservePlayback: true, random: false
    } });
    assert.equal(back.body.currentId, 1);
    assert.equal(back.body.queue[0].__sessionIndex, 0);
    assert.equal((await client.request('/play_status/1')).body.status, 'ready');
    const rejected = await client.request('/playlist_used', { method: 'POST', body: {
        arg: ['missing-private-playlist.json'], preservePlayback: true
    } });
    assert.equal(rejected.status, 400);
    assert.equal((await client.request('/playback_state')).body.currentId, 1);
    await client.request('/delete_from_playlist', { method: 'POST', body: { playlist: 'switch-old.json', index: 0 } });
    assert.equal((await client.request('/playback_state')).body.currentId, 1);
    assert.equal((await client.request('/play_status/1')).body.status, 'ready');
});

test('likes build an isolated automatic playlist and unliking does not interrupt its current track', async () => {
    const first = createClient(), second = createClient(), anonymous = createClient();
    await login(first, 'user');
    await login(second, 'second');
    const playlist = 'likes-source.json';
    await first.request('/update_playlist', { method: 'POST', body: { arg: {
        playlist, song: { type: 'youtube', title: 'Like fixture', url: 'https://www.youtube.com/watch?v=liked-fixture' }
    } } });
    await first.request('/playlist_used', { method: 'POST', body: { arg: [playlist] } });
    await first.request('/playlist');
    const change = { trackId: 0, key: 'youtube:liked-fixture', liked: true };
    assert.equal((await anonymous.request('/liked_tracks', { method: 'POST', body: change })).status, 401);
    assert.equal((await second.request('/liked_tracks', { method: 'POST', body: change })).status, 404);
    assert.equal((await first.request('/liked_tracks', { method: 'POST', body: { ...change, key: 'wrong' } })).status, 409);
    for (let attempt = 0; attempt < 2; attempt++) {
        const saved = await first.request('/liked_tracks', { method: 'POST', body: change });
        assert.equal(saved.status, 200);
        assert.equal(saved.body.items.length, 1);
        assert.equal(saved.body.items[0].__playlist, undefined);
    }
    assert.deepEqual((await second.request('/liked_tracks')).body.items, []);
    const name = 'liked Youplayer.json';
    assert.equal((await first.request('/playlist_summaries')).body.find(item => item.name === name).count, 1);
    for (const [route, body] of [
        ['/update_playlist', { arg: { playlist: name, song: { type: 'youtube', title: 'Bypass', url: 'https://www.youtube.com/watch?v=bypass-fixture' } } }],
        ['/delete_playlist', { playlist: name }],
        ['/delete_from_playlist', { playlist: name, index: 0 }]
    ]) assert.equal((await first.request(route, { method: 'POST', body })).status, 400);
    await first.request('/playlist_used', { method: 'POST', body: { arg: [name] } });
    const playing = await first.request('/next_song');
    assert.equal(playing.body.current.title, 'Like fixture');
    const removed = await first.request('/liked_tracks', { method: 'POST', body: { ...change, liked: false } });
    assert.equal(removed.status, 200);
    assert.deepEqual(removed.body.items, []);
    assert.deepEqual((await first.request('/playlist')).body, []);
    const state = await first.request('/playback_state');
    assert.equal(state.body.current.title, 'Like fixture');
    assert.deepEqual(state.body.queue, []);
    assert.ok(app.locals.firstTrackStreams.getStream(playing.body.stream_id));
});

test('discovered YouTube and Spotify tracks can be liked and Spotify can enter the queue', async () => {
    const first = createClient(), second = createClient();
    await login(first);
    await login(second, 'second');
    const youtube = { type: 'youtube', title: 'Video', url: 'https://www.youtube.com/watch?v=liked-video1' };
    const spotify = { type: 'spotify', title: 'Track', url: 'https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC' };
    for (const song of [youtube, spotify]) {
        const key = trackLikeKey(song);
        assert.equal((await first.request('/liked_tracks', { method: 'POST', body: { song, key: 'wrong', liked: true } })).status, 409);
        assert.equal((await first.request('/liked_tracks', { method: 'POST', body: { song, key, liked: true } })).status, 200);
    }
    assert.equal((await first.request('/liked_tracks')).body.items.length, 2);
    assert.deepEqual((await second.request('/liked_tracks')).body.items, []);
    const invalid = { type: 'spotify', url: 'https://example.com/open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC' };
    assert.equal((await first.request('/liked_tracks', { method: 'POST', body: { song: invalid, key: trackLikeKey(invalid), liked: true } })).status, 400);
    assert.equal((await first.request('/liked_tracks', { method: 'POST', body: { song: { type: 'local', url: 'private.mp3' }, key: 'local:private.mp3', liked: true } })).status, 400);
    const queued = await first.request('/add_song_ecoute', { method: 'POST', body: { song: spotify } });
    assert.equal(queued.status, 200);
    assert.equal(queued.body.queue[0].type, 'spotify');
    assert.equal((await second.request('/playback_state')).body.queue.length, 0);
    for (const song of [youtube, spotify]) {
        assert.equal((await first.request('/liked_tracks', { method: 'POST', body: { song, key: trackLikeKey(song), liked: false } })).status, 200);
    }
});

async function orderedPlaybackPlaylist(client, playlist) {
    const songs = Array.from({ length: 12 }, (_, index) => ({ type: 'youtube', title: `Track ${index + 1}`,
        url: `https://www.youtube.com/watch?v=controlled-track-${index + 1}` }));
    for (const song of songs.toReversed()) {
        assert.equal((await client.request('/update_playlist', { method: 'POST', body: { arg: { playlist, song } } })).status, 200);
    }
    return songs;
}

test('controlled playback follows the selected track and wraps without replaying the previous current track', async () => {
    const client = createClient();
    await login(client);
    const playlist = 'controlled-playback.json';
    await orderedPlaybackPlaylist(client, playlist);
    await client.request('/playlist_used', { method: 'POST', body: { arg: [playlist], random: false } });
    const first = await client.request('/next_song');
    assert.equal(first.body.current.title, 'Track 1');
    const reordered = await client.request('/add_song_ecoute', { method: 'POST', body: { arg: 7, controlled: true } });
    assert.equal(reordered.status, 200);
    assert.equal(reordered.body.current.title, 'Track 1', 'editing the queue must preserve the active audio until the selection transition');
    assert.ok(app.locals.firstTrackStreams.getStream(first.body.stream_id));
    const played = await client.request('/next_song?reason=select');
    assert.equal(played.body.current.title, 'Track 8');
    const expected = [9, 10, 11, 12, 2, 3, 4, 5, 6, 7].map(n => `Track ${n}`);
    assert.deepEqual(played.body.queue.map(track => track.title), expected);
    assert.deepEqual((await client.request('/playback_state')).body.queue.map(track => track.title), expected);
    assert.equal((await client.request('/next_song')).body.current.title, 'Track 9');
    assert.equal((await client.request('/previous_song', { method: 'POST' })).body.current.title, 'Track 8');
    const off = createClient();
    await login(off);
    await off.request('/playlist_used', { method: 'POST', body: { arg: [playlist] } });
    await off.request('/next_song');
    const added = await off.request('/add_song_ecoute', { method: 'POST', body: { arg: 7 } });
    assert.deepEqual(added.body.queue.slice(0, 2).map(track => track.title), ['Track 8', 'Track 2']);
});

test('controlled home preview uses the full owned playlist and skips a track previously queued from that preview', async () => {
    const client = createClient(), stranger = createClient();
    await login(client);
    await login(stranger, 'second');
    const playlist = 'controlled-preview.json';
    const songs = await orderedPlaybackPlaylist(client, playlist);
    await client.request('/add_song_ecoute', { method: 'POST', body: { playlist, index: 0, key: trackLikeKey(songs[0]) } });
    await client.request('/next_song');
    const request = { playlist, index: 7, key: trackLikeKey(songs[7]), controlled: true };
    assert.ok((await stranger.request('/add_song_ecoute', { method: 'POST', body: request })).status >= 400);
    assert.equal((await client.request('/add_song_ecoute', { method: 'POST', body: { ...request, key: 'wrong' } })).status, 409);
    assert.equal((await client.request('/add_song_ecoute', { method: 'POST', body: request })).status, 200);
    const played = await client.request('/next_song?reason=select');
    assert.equal(played.body.current.title, 'Track 8');
    const expected = [9, 10, 11, 12, 2, 3, 4, 5, 6, 7].map(n => `Track ${n}`);
    assert.deepEqual(played.body.queue.map(track => track.title), expected);
    assert.deepEqual((await client.request('/playback_state')).body.queue.map(track => track.title), expected);
});

test('Spotify collection playback starts without import, replaces the queue, and applies controlled ordering', async () => {
    const client = createClient(), stranger = createClient();
    const collection = Array.from({ length: 12 }, (_, index) => ({ type: 'spotify', title: `Spotify ${index + 1}`,
        url: `https://open.spotify.com/track/${String(index + 1).padStart(22, '0')}` }));
    assert.equal((await stranger.request('/add_song_ecoute', { method: 'POST', body: { collection, collectionIndex: 0 } })).status, 401);
    await login(client);
    await login(stranger, 'second');
    assert.equal((await client.request('/add_song_ecoute', { method: 'POST', body: { collection, collectionIndex: 0 } })).status, 200);
    assert.equal((await client.request('/next_song?reason=select')).body.current.title, 'Spotify 1');
    const invalid = [...collection, { type: 'local', url: 'private.mp3' }];
    assert.equal((await client.request('/add_song_ecoute', { method: 'POST', body: { collection: invalid, collectionIndex: 7 } })).status, 400);
    assert.equal((await client.request('/add_song_ecoute', { method: 'POST', body: { collection, collectionIndex: 7, controlled: true } })).status, 200);
    const played = await client.request('/next_song?reason=select');
    assert.equal(played.body.current.title, 'Spotify 8');
    const expected = [9, 10, 11, 12, 2, 3, 4, 5, 6, 7].map(n => `Spotify ${n}`);
    assert.deepEqual(played.body.queue.map(track => track.title), expected);
    assert.deepEqual((await client.request('/playback_state')).body.queue.map(track => track.title), expected);
    assert.deepEqual((await stranger.request('/playback_state')).body.queue, []);
    assert.equal((await client.request('/playlist_summaries')).body.some(item => item.title === 'Spotify 1'), false);
});

test('large public playback collections pass the queue-specific JSON limit', async () => {
    const client = createClient();
    await login(client);
    const collection = Array.from({ length: 180 }, (_, index) => ({ type: 'spotify', title: `Large ${index}`,
        albumCoverURL: 'https://example.test/' + 'a'.repeat(700), url: `https://open.spotify.com/track/${String(index + 1).padStart(22, '0')}` }));
    assert.ok(JSON.stringify(collection).length > 100 * 1024);
    const added = await client.request('/add_song_ecoute', { method: 'POST', body: { collection, collectionIndex: 40 } });
    assert.equal(added.status, 200);
    assert.equal(added.body.queue[0].title, 'Large 40');
    assert.equal((await client.request('/playlist')).body.length, 180);
});

test('home preview can like and queue an owned track without selecting its playlist', async () => {
    const first = createClient(), second = createClient();
    await login(first, 'user');
    await login(second, 'second');
    const playlist = 'home-preview-actions.json';
    const song = { type: 'youtube', title: 'Preview fixture', url: 'https://www.youtube.com/watch?v=preview-fixture' };
    assert.equal((await first.request('/update_playlist', { method: 'POST', body: { arg: { playlist, song } } })).status, 200);
    const preview = await first.request(`/playlist_preview?playlist=${encodeURIComponent(playlist)}`);
    assert.equal(preview.status, 200);
    assert.equal(preview.body[0].__playlistIndex, 0);
    const payload = { playlist, index: 0, key: 'youtube:preview-fixture' };
    assert.equal((await second.request('/liked_tracks', { method: 'POST', body: { ...payload, liked: true } })).status, 400);
    assert.equal((await first.request('/liked_tracks', { method: 'POST', body: { ...payload, key: 'wrong', liked: true } })).status, 409);
    const liked = await first.request('/liked_tracks', { method: 'POST', body: { ...payload, liked: true } });
    assert.equal(liked.status, 200);
    assert.equal(liked.body.items.length, 1);
    const queued = await first.request('/add_song_ecoute', { method: 'POST', body: payload });
    assert.equal(queued.status, 200);
    assert.equal(queued.body.queue[0].title, 'Preview fixture');
    assert.equal((await first.request('/playlist_preview?playlist=home-preview-actions.json')).body.length, 1);
    assert.equal((await first.request('/delete_from_playlist', { method: 'POST', body: { playlist, index: 0, key: 'wrong' } })).status, 409);
    assert.equal((await first.request('/delete_from_playlist', { method: 'POST', body: { ...payload } })).status, 200);
    assert.deepEqual((await first.request('/playlist_preview?playlist=home-preview-actions.json')).body, []);
});

test('local upload saves edited title, artist and image in the owners playlist', async () => {
    const first = createClient(), second = createClient();
    await login(first, 'user');
    await login(second, 'second');
    const boundary = 'synthetic-local-upload-boundary';
    const cover = `data:image/png;base64,${Buffer.from('89504e470d0a1a0a00000000', 'hex').toString('base64')}`;
    const fields = [
        ['playlist', 'edited-local.json'], ['title', 'Titre choisi'],
        ['artist', 'Artiste choisi'], ['albumCoverURL', cover]
    ];
    const body = fields.map(([name, value]) =>
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`
    ).join('') + `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="source.mp3"\r\nContent-Type: audio/mpeg\r\n\r\nsynthetic audio\r\n--${boundary}--\r\n`;
    const uploaded = await first.request('/upload_to_playlist', { method: 'POST', headers: {
        'content-type': `multipart/form-data; boundary=${boundary}`
    }, body });
    assert.equal(uploaded.status, 200, JSON.stringify(uploaded.body));
    const preview = await first.request('/playlist_preview?playlist=edited-local.json');
    assert.equal(preview.status, 200);
    assert.deepEqual(preview.body.map(({ title, artist, albumCoverURL, type }) => ({ title, artist, albumCoverURL, type })), [
        { title: 'Titre choisi', artist: 'Artiste choisi', albumCoverURL: cover, type: 'local' }
    ]);
    assert.equal((await second.request('/playlist_preview?playlist=edited-local.json')).status !== 200, true);
});

test('rejected uploads leave neither a playlist nor a temporary audio file', async () => {
    const client = createClient();
    await login(client, 'user');
    const localRoot = path.join(tempRoot, 'local_song');
    const initialFiles = (await readdir(localRoot)).sort();
    for (const fixture of [
        { filename: 'oversized.mp3', mime: 'audio/mpeg', content: 'a'.repeat(1025) },
        { filename: 'document.pdf', mime: 'application/pdf', content: 'synthetic' }
    ]) {
        const boundary = 'rejected-upload-fixture';
        const playlist = `rejected-${fixture.filename}.json`;
        const body = `--${boundary}\r\nContent-Disposition: form-data; name="playlist"\r\n\r\n${playlist}\r\n`
            + `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${fixture.filename}"\r\nContent-Type: ${fixture.mime}\r\n\r\n${fixture.content}\r\n--${boundary}--\r\n`;
        const response = await client.request('/upload_to_playlist', { method: 'POST',
            headers: { 'content-type': `multipart/form-data; boundary=${boundary}` }, body });
        assert.equal(response.status, 400);
        assert.equal((await client.request(`/playlist_preview?playlist=${encodeURIComponent(playlist)}`)).status, 404);
        assert.deepEqual((await readdir(localRoot)).sort(), initialFiles);
    }
});

test('remote account resume streams before download, retaining position, queue and privacy', async () => {
    const client = createClient();
    const stranger = createClient();
    const store = app.locals.youplayerStore;
    const user = await store.createUser({ pseudo: 'stream-resume', password: 'synthetic-password123' });
    await login(client, 'stream-resume', 'synthetic-password123');
    await login(stranger);
    const current = { type: 'youtube', id: 'synthetic01', title: 'Synthetic stream', url: 'https://www.youtube.com/watch?v=synthetic01' };
    await store.saveAccountPlayback(user.id, {
        current, queue: [{ ...current, id: 'synthetic02' }], position: 42.5,
        playing: true, repeat: false, random: false,
        sessionId: 'former-session', updatedAt: '2026-10-14T00:00:00.000Z'
    }, 'former-session', true);
    const before = new Set(await readdir(path.join(tempRoot, 'musiq')).catch(() => []));
    const restored = await client.request('/account_playback/restore', { method: 'POST', body: {} });
    assert.equal(restored.status, 200);
    assert.equal(restored.body.mode, 'special_stream');
    assert.equal(restored.body.start_position, 42.5);
    assert.equal(restored.body.currentId, 0);
    assert.equal(restored.body.queue.length, 1);
    assert.equal(restored.body.first_track_next_enabled, true);
    assert.equal(app.locals.firstTrackStreams.getStream(restored.body.stream_id).startPosition, 42.5);
    assert.equal((await stranger.request(`${restored.body.audio_url}/status`)).status, 403);
    const fallback = await client.request('/resume_playback', { method: 'POST', body: {
        trackId: 0, trackKey: trackLikeKey(current), position: 44, playing: true
    } });
    assert.equal(fallback.body.mode, 'special_stream');
    assert.equal(fallback.body.start_position, 44);
    assert.equal(app.locals.firstTrackStreams.getStream(restored.body.stream_id), null);
    for (const body of [{ position: -1 }, { position: 86401 }, { playing: 'true' }]) {
        assert.equal((await client.request('/resume_playback', { method: 'POST', body: {
            trackId: 0, trackKey: trackLikeKey(current), ...body
        } })).status, 400);
    }
    const paused = await client.request('/resume_playback', { method: 'POST', body: {
        trackId: 0, trackKey: trackLikeKey(current), position: 44, playing: false
    } });
    assert.equal(paused.body.mode, undefined);
    assert.equal(app.locals.firstTrackStreams.getStream(fallback.body.stream_id), null);
    const [directory] = (await readdir(path.join(tempRoot, 'musiq'))).filter(name => !before.has(name));
    await writeFile(path.join(tempRoot, 'musiq', directory, `queue-${restored.body.current.__queueId}.mp3`), 'synthetic cached audio');
    const cached = await client.request('/account_playback/restore', { method: 'POST', body: {} });
    assert.equal(cached.status, 200);
    assert.equal(cached.body.mode, undefined);
    assert.equal(cached.body.resume.position, 42.5);
    assert.equal(cached.body.current.__queueId, restored.body.current.__queueId);
});

test('prepending an individual track keeps both sessions playing their original audio and exposes the new source order', async () => {
    const first = createClient(), second = createClient();
    await login(first);
    await login(second);
    const playlist = 'prepend-active-audio.json';
    for (const file of ['prepend-old.mp3', 'prepend-new.mp3']) await writeFile(path.join(tempRoot, 'local_song', file), 'synthetic audio');
    const add = song => first.request('/update_playlist', { method: 'POST', body: { arg: { playlist, song } } });
    await add({ type: 'local', title: 'Original', url: 'prepend-old.mp3' });
    for (const client of [first, second]) {
        await client.request('/playlist_used', { method: 'POST', body: { arg: [playlist], random: false } });
        assert.equal((await client.request('/next_song')).body.current.title, 'Original');
    }
    await add({ type: 'local', title: 'Nouveau', url: 'prepend-new.mp3' });
    assert.deepEqual((await first.request(`/playlist_preview?playlist=${playlist}`)).body.map(track => track.title), ['Nouveau', 'Original']);
    for (const client of [first, second]) {
        const tracks = await client.request('/playlist');
        assert.equal(tracks.status, 200);
        assert.deepEqual(tracks.body.map(track => track.title), ['Nouveau', 'Original']);
        const state = (await client.request('/playback_state')).body;
        assert.equal(state.currentId, 0);
        assert.equal(state.current.title, 'Original');
        assert.equal(state.current.__playlistIndex, 1);
        assert.equal(state.queue[0].title, 'Nouveau');
        assert.equal((await client.request('/next_song')).body.current.title, 'Nouveau');
    }
});

test('deleting the new first track from a preview does not delete stale active session entries', async () => {
    const first = createClient(), second = createClient();
    await login(first); await login(second);
    const playlist = 'prepend-delete-preview.json';
    for (const file of ['before-delete.mp3', 'new-delete.mp3']) await writeFile(path.join(tempRoot, 'local_song', file), 'synthetic audio');
    await first.request('/update_playlist', { method: 'POST', body: { arg: { playlist,
        song: { type: 'local', url: 'before-delete.mp3', title: 'Original' } } } });
    await second.request('/playlist_used', { method: 'POST', body: { arg: [playlist], random: false } });
    await second.request('/next_song');
    await first.request('/update_playlist', { method: 'POST', body: { arg: { playlist,
        song: { type: 'local', url: 'new-delete.mp3', title: 'Nouveau' } } } });
    // This session has not refreshed its queue since the other session prepended a track.
    const removed = await second.request('/delete_from_playlist', { method: 'POST', body: { playlist, index: 0, key: 'local:new-delete.mp3' } });
    assert.equal(removed.status, 200);
    const state = (await second.request('/playback_state')).body;
    assert.equal(state.current.title, 'Original');
    assert.equal(state.currentId, 0);
    assert.deepEqual(state.queue, []);
});


test('changing and resetting passwords revoke old sessions while the current password change stays connected', async () => {
 const store = app.locals.youplayerStore;
 const account = await store.createUser({ pseudo: 'versioned-sessions', password: 'synthetic-password' });
 const current = createClient(), old = createClient(), admin = createClient();
 await login(current, 'versioned-sessions', 'synthetic-password');
 await login(old, 'versioned-sessions', 'synthetic-password');
 await login(admin, 'admin');
 assert.equal((await current.request('/auth/password', { method: 'POST', body: { currentPassword: 'synthetic-password', newPassword: 'synthetic-password-two' } })).status, 200);
 assert.equal((await current.request('/auth/me')).status, 200);
 assert.equal((await old.request('/different_playlist')).status, 401);
 assert.equal((await admin.request(`/admin/users/${account.id}/password`, { method: 'POST', body: { newPassword: 'synthetic-password-three' } })).status, 200);
 assert.equal((await current.request('/different_playlist')).status, 401);
});

test('anonymous requests never allocate a long inactivity timer', async t => {
 const originalMode = process.env.NODE_ENV;
 const actualTimeout = globalThis.setTimeout;
 const longTimers = [];
 const timer = t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
  if (delay >= 3 * 24 * 60 * 60 * 1000) { longTimers.push(delay); return { unref() {} }; }
  return actualTimeout(callback, delay, ...args);
 });
 try {
  process.env.NODE_ENV = 'production';
  const client = createClient();
  for (let i = 0; i < 3; i++) assert.equal((await client.request('/auth/providers')).status, 200);
  assert.equal(longTimers.length, 0);
 } finally { timer.mock.restore(); process.env.NODE_ENV = originalMode; }
});
