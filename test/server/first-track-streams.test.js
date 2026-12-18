import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createYoutubePremiumProbe } from "../../src/server/youtube-premium/watch-probe.js";
import {
	createFirstTrackStreamManager,
	FIRST_TRACK_STREAM_STATES
} from "../../src/server/first-track-streams.js";

class FakeChild extends EventEmitter {
	constructor({ hasInput = false } = {}) {
		super();
		this.pid = 0;
		this.exitCode = null;
		this.signalCode = null;
		this.stdin = hasInput ? new PassThrough() : null;
		this.stdout = new PassThrough();
		this.stderr = new PassThrough();
		this.signals = [];
	}

	kill(signal) {
		this.signals.push(signal);
		this.signalCode = signal;
		return true;
	}
}

function createHarness(resolveSource = async () => "youtube-id", overrides = {}) {
	const children = [];
	const manager = createFirstTrackStreamManager({
		resolveSource,
		createId: (() => {
			let id = 0;
			return () => `stream-${++id}`;
		})(),
		spawnProcess(command, args, options) {
			const child = new FakeChild({ hasInput: command === "ffmpeg" });
			children.push({ command, args, options, child });
			return child;
		},
		logger: { debug() {}, error() {} },
		startTimeoutMs: 60_000,
		maxDurationMs: 60_000,
		killGraceMs: 5,
		...overrides
	});
	return { manager, children };
}

function closeDownloader(child, code, stderr = "") {
	child.stdout.end();
	child.stderr.end(stderr);
	child.exitCode = code;
	child.emit("close", code, null);
}

const MUSIC_PREMIUM_ERROR = "ERROR: This video is only available to Music Premium members";
const ARTIST_SOURCE = "https://soundcloud.com/artist/title";
const REPOST_SOURCE = "https://soundcloud.com/other/artist-title";

test("a first-track stream is owned by the authenticated user, not only by its id", () => {
	const { manager } = createHarness();
	const stream = manager.createStream({
		owner: { userId: "user-a", sessionId: "session-a" },
		track: { id: "youtube-id" }
	});

	assert.equal(stream.state, FIRST_TRACK_STREAM_STATES.STARTING);
	assert.equal(manager.isOwner(stream, { userId: "user-a", sessionId: "session-a" }), true);
	assert.equal(manager.isOwner(stream, { userId: "user-a", sessionId: "other-session" }), false);
	assert.equal(manager.isOwner(stream, { userId: "user-b", sessionId: "session-a" }), false);
	manager.stopAll("test_cleanup");
});

test("creating a new first stream in the same session invalidates the previous one", () => {
	const { manager } = createHarness();
	const first = manager.createStream({
		owner: { userId: "user-a", sessionId: "session-a" },
		track: { id: "first" }
	});
	const second = manager.createStream({
		owner: { userId: "user-a", sessionId: "session-a" },
		track: { id: "second" }
	});

	assert.equal(first.state, FIRST_TRACK_STREAM_STATES.STOPPED);
	assert.equal(manager.getStream(first.id), null);
	assert.equal(manager.getStream(second.id), second);
	manager.stopAll("test_cleanup");
});

test("opening a stream transitions to playing and natural ffmpeg completion removes it", async () => {
	const { manager, children } = createHarness();
	const stream = manager.createStream({
		owner: { userId: "user-a", sessionId: "session-a" },
		track: { id: "youtube-id" }
	});
	const response = new PassThrough();

	await manager.openStream(stream.id, { userId: "user-a", sessionId: "session-a" }, response);
	assert.equal(stream.source, 'youtube-id');
	assert.deepEqual(children.map(({ command }) => command), ["yt-dlp", "ffmpeg"]);
	assert.deepEqual(children[0].args.slice(-4), ["--output", "-", "--", "youtube-id"]);
	assert.equal(children[0].args[children[0].args.indexOf('--extractor-args') + 1], 'youtube:player_client=visionos');
	assert.equal(children[0].args.includes("--extract-audio"), false);
	assert.deepEqual(children[1].args.slice(-3), ["-f", "mp3", "pipe:1"]);
	children[1].child.stdout.write(Buffer.from("audio"));
	assert.equal(stream.state, FIRST_TRACK_STREAM_STATES.PLAYING);

	children[1].child.exitCode = 0;
	children[1].child.emit("close", 0, null);
	assert.equal(stream.state, FIRST_TRACK_STREAM_STATES.FINISHED);
	assert.equal(manager.getStream(stream.id), null);
	assert.deepEqual(children.map(({ child }) => child.signals), [["SIGTERM"], []]);
});

test("SoundCloud HLS streams through ffmpeg without fragment files", async () => {
	const { manager, children } = createHarness(async () => "https://soundcloud.com/7darzh/birfday");
	const owner = { userId: "user-a", sessionId: "session-a" };
	const stream = manager.createStream({ owner, track: { type: "soundcloud" } });
	try {
		await manager.openStream(stream.id, owner, new PassThrough());
		assert.deepEqual(children[0].args.slice(0, 6), [
			"--ignore-config", "--format", "bestaudio/best", "--downloader", "m3u8:ffmpeg", "--no-playlist"
		]);
		assert.equal(children.length, 2);
	} finally { manager.stopAll("test_cleanup"); }
});

test("stopping a stream terminates both processes and invalidates the id", async () => {
	const { manager, children } = createHarness();
	const stream = manager.createStream({
		owner: { userId: "user-a", sessionId: "session-a" },
		track: { id: "youtube-id" }
	});
	const response = new PassThrough();

	await manager.openStream(stream.id, { userId: "user-a", sessionId: "session-a" }, response);
	assert.equal(manager.stopStream(stream.id, "next"), true);
	assert.equal(stream.state, FIRST_TRACK_STREAM_STATES.STOPPED);
	assert.equal(manager.getStream(stream.id), null);
	assert.deepEqual(children.map(({ child }) => child.signals), [["SIGTERM"], ["SIGTERM"]]);
});

test('a rejected fast client falls back once without closing FFmpeg or changing stream ownership', async () => {
	const { manager, children } = createHarness();
	const owner = { userId: 'user-a', sessionId: 'session-a' };
	const stream = manager.createStream({ owner, track: { id: 'youtube-id' }, startPosition: 42 });
	try {
		await manager.openStream(stream.id, owner, new PassThrough());
		const first = children[0].child;
		first.stdout.end();
		first.exitCode = 1;
		first.emit('close', 1, null);
		assert.equal(children.length, 3);
		assert.equal(children[2].command, 'yt-dlp');
		assert.equal(children[2].args.includes('--extractor-args'), false);
		assert.deepEqual(children[2].args.slice(-4), ['--output', '-', '--', 'youtube-id']);
		assert.equal(children[1].child.stdin.writableEnded, false);
		assert.equal(stream.startPosition, 42);
		assert.equal(manager.isOwner(stream, owner), true);
		assert.equal(manager.isOwner(stream, { ...owner, userId: 'user-b' }), false);
		const received = [];
		children[1].child.stdin.on('data', chunk => received.push(chunk));
		children[2].child.stdout.end(Buffer.from('fallback audio'));
		children[2].child.exitCode = 0;
		children[2].child.emit('close', 0, null);
		await new Promise(resolve => setImmediate(resolve));
		assert.equal(Buffer.concat(received).toString(), 'fallback audio');
		assert.equal(children[1].child.stdin.writableEnded, true);
		children[1].child.stdout.write(Buffer.from('mp3'));
		children[1].child.exitCode = 0;
		children[1].child.emit('close', 0, null);
		assert.equal(stream.state, FIRST_TRACK_STREAM_STATES.FINISHED);
	} finally { manager.stopAll('test_cleanup'); }
});

test('downloader failure cannot retry after audio starts or retry the default client twice', async t => {
	for (const audioStarted of [true, false]) {
		await t.test(audioStarted ? 'after audio starts' : 'after fallback fails', async () => {
			const { manager, children } = createHarness();
			const owner = { userId: 'user-a', sessionId: 'session-a' };
			const stream = manager.createStream({ owner, track: { id: 'youtube-id' } });
			await manager.openStream(stream.id, owner, new PassThrough());
			if (audioStarted) children[0].child.stdout.write(Buffer.from('audio'));
			children[0].child.exitCode = 1;
			children[0].child.emit('close', 1, null);
			if (!audioStarted) {
				children[2].child.exitCode = 1;
				children[2].child.emit('close', 1, null);
			}
			assert.equal(children.length, audioStarted ? 2 : 3);
			assert.equal(stream.state, FIRST_TRACK_STREAM_STATES.ERROR);
			assert.equal(stream.reason, 'yt-dlp_error');
			assert.equal(manager.getStream(stream.id), null);
			assert.deepEqual(children[1].child.signals, ['SIGTERM']);
		});
	}
});

test('disconnect during fallback terminates both active processes and prevents late retries', async () => {
	const { manager, children } = createHarness();
	const owner = { userId: 'user-a', sessionId: 'session-a' };
	const stream = manager.createStream({ owner, track: { id: 'youtube-id' } });
	const response = new PassThrough();
	await manager.openStream(stream.id, owner, response);
	children[0].child.exitCode = 1;
	children[0].child.emit('close', 1, null);
	response.destroy();
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(stream.state, FIRST_TRACK_STREAM_STATES.STOPPED);
	assert.deepEqual(children.slice(1).map(({ child }) => child.signals), [['SIGTERM'], ['SIGTERM']]);
	children[2].child.emit('close', 1, null);
	assert.equal(children.length, 3);
});

test('a premium-blocked Spotify track triggers the audit callback and fails the stream', async () => {
	let auditCalls = [];
	const { manager, children } = createHarness(
		async () => 'youtube-id',
		{ onPremiumDetected: (owner, track) => { auditCalls.push({ owner, track }); } }
	);
	const owner = { userId: 'user-a', sessionId: 'session-a' };
	const stream = manager.createStream({ owner, track: { type: 'spotify', title: 'T', artist: 'A' } });
	const response = new PassThrough();
	await manager.openStream(stream.id, owner, response);

	// First client (fast): premium stderr, no audio data.
	children[0].child.stderr.write(Buffer.from('ERROR: This video is only available to Music Premium members'));
	children[0].child.stderr.end();
	children[0].child.exitCode = 1;
	children[0].child.emit('close', 1, null);

	// YouTube retry (normal client): fails with a NON-premium error — the
	// premium evidence from the first client must still trigger the audit.
	children[2].child.stderr.write(Buffer.from('ERROR: Connection reset by peer'));
	children[2].child.stderr.end();
	children[2].child.exitCode = 1;
	children[2].child.emit('close', 1, null);

	await new Promise(resolve => setImmediate(resolve));
	assert.equal(auditCalls.length, 1, 'the premium audit fires exactly once');
	assert.equal(auditCalls[0].owner.userId, 'user-a', 'the audit carries the owner');
	assert.equal(auditCalls[0].track.type, 'spotify', 'the audit carries the track');
	assert.equal(children.length, 3, 'no SoundCloud fallback child is spawned');
	assert.equal(stream.state, FIRST_TRACK_STREAM_STATES.ERROR, 'the stream fails for the client to skip');
	manager.stopAll('test_cleanup');
});

test('seeking a special stream reuses the confirmed source and confirms the duration', async () => {
	let resolutions = 0;
	const { manager, children } = createHarness(async () => {
		resolutions++;
		return 'resolved-source';
	}, {
		youtubePremiumProbe: { hasPositive: () => true, probe: () => {} },
		resolveSoundCloudFallback: () => ['https://soundcloud.com/a/b']
	});
	const owner = { userId: 'user-a', sessionId: 'session-a' };
	const track = { type: 'spotify', title: 'T', artist: 'A',
		url: 'https://open.spotify.com/track/' + 'C'.repeat(22) };
	const stream = manager.createStream({ owner, track });
	try {
		await manager.openStream(stream.id, owner, new PassThrough());
		children[0].child.stderr.write(Buffer.from('YOUPLAYER_DURATION=500.0\n'));
		children[0].child.stdout.write(Buffer.from('source audio'));
		children[1].child.stdout.write(Buffer.from('audio'));
		assert.equal(manager.getStream(stream.id)?.durationSeconds, 500);
		// Source audio CONFIRMÉE = le permalink SC qui a émis l'audio (pas la
		// résolution initiale du titre).
		assert.equal(children[0].args.at(-1), 'https://soundcloud.com/a/b');
		// Seek : même track/owner/nextEnabled, source ÉPINGLÉE (aucune
		// nouvelle résolution), position via FFmpeg, durée pré-seedée.
		const seeked = manager.seekStream(stream.id, owner, 120);
		assert.ok(seeked);
		assert.notEqual(seeked.id, stream.id);
		assert.equal(seeked.startPosition, 120);
		assert.equal(seeked.pinnedSource, 'https://soundcloud.com/a/b');
		assert.equal(seeked.durationSeconds, 500, 'confirmed duration carries over');
		assert.equal(seeked.track, track);
		assert.equal(seeked.nextEnabled, true);
		await manager.openStream(seeked.id, owner, new PassThrough());
		// Branche SC au même format sans preview — pas de résolution, pas de
		// repli différent.
		assert.equal(children[2].args.at(-1), 'https://soundcloud.com/a/b');
		assert.equal(children[2].args.includes('--downloader'), true);
		assert.equal(children[2].args.includes('bestaudio[format_id!*=preview]/best[format_id!*=preview]'), true);
		assert.equal(children[2].args.includes('--extractor-args'), false);
		assert.equal(resolutions, 1, 'the pinned source never re-resolves');
	} finally { manager.stopAll('test_cleanup'); }
});

test('seekStream refuses an unconfirmed STARTING stream, bad ownership and end-of-track jumps', async () => {
	const { manager, children } = createHarness(async () => 'abcdefghijk');
	const owner = { userId: 'user-a', sessionId: 'session-a' };
	const stream = manager.createStream({ owner, track: { id: 'youtube-id' } });
	try {
		await manager.openStream(stream.id, owner, new PassThrough());
		// STARTING sans source confirmée : pas de seek (même avec la durée
		// lue sur stderr, l'audio n'a jamais coulé).
		children[0].child.stderr.write(Buffer.from('YOUPLAYER_DURATION=500\n'));
		assert.equal(manager.seekStream(stream.id, owner, 30), null,
			'a STARTING stream without confirmed audio refuses seeks');
		// Mauvais propriétaire : refus.
		children[1].child.stdout.write(Buffer.from('audio'));
		assert.equal(manager.seekStream(stream.id, { userId: 'user-b', sessionId: 'session-b' }, 30), null);
		assert.equal(manager.seekStream(stream.id, owner, 500), null, 'no jump to the exact end');
		const seeked = manager.seekStream(stream.id, owner, 30);
		assert.ok(seeked, 'valid seek is accepted');
		assert.notEqual(seeked.id, stream.id, 'the old stream is replaced');
		assert.equal(manager.getStream(stream.id), null, 'the replaced stream is stopped');
	} finally { manager.stopAll('test_cleanup'); }
});

test('the finished stream stays seekable through its TTL reference, invalidated on replace', async () => {
	const { manager, children } = createHarness(async () => 'abcdefghijk');
	const owner = { userId: 'user-a', sessionId: 'session-a' };
	const stream = manager.createStream({ owner, track: { id: 'youtube-id' } });
	try {
		await manager.openStream(stream.id, owner, new PassThrough());
		children[0].child.stderr.write(Buffer.from('YOUPLAYER_DURATION=300\n'));
		children[1].child.stdout.write(Buffer.from('audio'));
		children[1].child.exitCode = 0;
		children[1].child.emit('close', 0, null);
		assert.equal(stream.state, FIRST_TRACK_STREAM_STATES.FINISHED);
		// Fin de production mais navigateur lit encore : le seek passe par
		// la référence TTL (même track/source épinglées).
		const seeked = manager.seekStream(stream.id, owner, 30);
		assert.ok(seeked, 'a finished stream remains seekable through the TTL reference');
		assert.equal(seeked.durationSeconds, 300);
		assert.equal(seeked.startPosition, 30);
		// Remplacement (STOPPED) invalide la référence.
		manager.stopForSession('session-a', 'replaced');
		assert.equal(manager.seekStream(seeked.id, owner, 45), null,
			'seek beyond the replacement is refused');
	} finally { manager.stopAll('test_cleanup'); }
});

test("a premium fast client followed by a successful YouTube retry never audits", async () => {
	let auditCalls = 0;
	const { manager, children } = createHarness(
		async () => 'youtube-id',
		{ onPremiumDetected: () => { auditCalls++; } }
	);
	const owner = { userId: 'user-a', sessionId: 'session-a' };
	const stream = manager.createStream({ owner, track: { type: 'spotify', title: 'T', artist: 'A' } });
	await manager.openStream(stream.id, owner, new PassThrough());

	// First client (fast): premium stderr.
	children[0].child.stderr.write(Buffer.from('ERROR: This video is only available to Music Premium members'));
	children[0].child.stderr.end();
	children[0].child.exitCode = 1;
	children[0].child.emit('close', 1, null);

	// YouTube retry (normal client): SUCCEEDS — no audit.
	children[2].child.stdout.end(Buffer.from('audio'));
	children[2].child.exitCode = 0;
	children[2].child.emit('close', 0, null);

	await new Promise(resolve => setImmediate(resolve));
	assert.equal(auditCalls, 0, 'a successful YouTube retry means no premium audit');
	children[1].child.stdout.write(Buffer.from('mp3'));
	children[1].child.exitCode = 0;
	children[1].child.emit('close', 0, null);
	assert.equal(stream.state, FIRST_TRACK_STREAM_STATES.FINISHED);
});

test("a premium refusal on the fast YouTube client goes straight to SoundCloud without a second YouTube process", async () => {
	const resolvedTracks = [];
	const { manager, children } = createHarness(undefined, {
		resolveSoundCloudFallback(track) {
			resolvedTracks.push(track);
			return [ARTIST_SOURCE, REPOST_SOURCE];
		},
		onPremiumDetected: () => assert.fail("recovered track must not be audited"),
	});
	const owner = { userId: "user-a", sessionId: "session-a" };
	const track = { type: "youtube", title: "Postiché", artist: "Jul" };
	const stream = manager.createStream({ owner, track });
	try {
		await manager.openStream(stream.id, owner, new PassThrough());
		closeDownloader(children[0].child, 1, MUSIC_PREMIUM_ERROR);
		await new Promise(resolve => setImmediate(resolve));

		assert.deepEqual(resolvedTracks, [track]);
		assert.deepEqual(children.map(({ command }) => command), ["yt-dlp", "ffmpeg", "yt-dlp"]);
		assert.equal(children[2].args.at(-1), ARTIST_SOURCE);
		assert.equal(children[2].args.includes("--extractor-args"), false);
		assert.equal(children[2].args.includes("--break-match-filters"), false);
		assert.equal(children[1].command, "ffmpeg");
		assert.deepEqual(children[1].child.signals, [], "same FFmpeg still alive");
		const received = [];
		children[1].child.stdin.on("data", chunk => received.push(chunk));
		children[2].child.stdout.write("repost audio");
		closeDownloader(children[2].child, 0);
		assert.equal(Buffer.concat(received).toString(), "repost audio");
		assert.equal(children.length, 3);
	} finally {
		manager.stopAll("test_cleanup");
	}
});

test('a non-premium error on both clients never triggers the premium audit', async () => {
	let auditCalls = 0;
	let fallbackCalls = 0;
	const { manager, children } = createHarness(
		async () => 'youtube-id',
		{
			onPremiumDetected: () => { auditCalls++; },
			resolveSoundCloudFallback: () => { fallbackCalls++; },
		}
	);
	const owner = { userId: 'user-a', sessionId: 'session-a' };
	const stream = manager.createStream({ owner, track: { type: 'spotify', title: 'T', artist: 'A' } });
	await manager.openStream(stream.id, owner, new PassThrough());

	// Both clients fail non-premium: no audit.
	children[0].child.stderr.write(Buffer.from('ERROR: unable to download video'));
	children[0].child.stderr.end();
	children[0].child.exitCode = 1;
	children[0].child.emit('close', 1, null);

	children[2].child.stderr.write(Buffer.from('ERROR: Connection reset'));
	children[2].child.stderr.end();
	children[2].child.exitCode = 1;
	children[2].child.emit('close', 1, null);

	await new Promise(resolve => setImmediate(resolve));
	assert.equal(auditCalls, 0, 'no premium audit when neither client saw premium');
	assert.equal(fallbackCalls, 0);
	assert.equal(stream.state, FIRST_TRACK_STREAM_STATES.ERROR);
});

test('a positive watch probe starts the ordered SoundCloud sources before YouTube', async () => {
	let resolutions = 0;
	const { manager, children } = createHarness(async () => "abcdefghijk", {
		youtubePremiumProbe: {
			hasPositive: source => source === "abcdefghijk",
			probe: () => assert.fail("a cached positive needs no new probe"),
		},
		resolveSoundCloudFallback() {
			resolutions++;
			return [ARTIST_SOURCE, REPOST_SOURCE];
		}
	});
	const owner = { sessionId: "session", userId: "listener" };
	const stream = manager.createStream({ owner, track: { type: "youtube" } });
	await manager.openStream(stream.id, owner, new PassThrough());
	assert.equal(children[0].args.at(-1), ARTIST_SOURCE);
	closeDownloader(children[0].child, 1);
	assert.equal(children[2].args.at(-1), REPOST_SOURCE);
	closeDownloader(children[2].child, 1);
	assert.equal(children[3].args.at(-1), "abcdefghijk");
	closeDownloader(children[3].child, 1);
	assert.equal(children[4].args.at(-1), "abcdefghijk");
	closeDownloader(children[4].child, 1);
	assert.equal(resolutions, 1);
	assert.equal(children.filter(child => child.command === "ffmpeg").length, 1);
	manager.stopAll();
});

test('the real downloader duration is parsed from fragmented stderr and published once at audio start', async () => {
	const { manager, children } = createHarness(async () => 'abcdefghijk', {
		youtubePremiumProbe: { hasPositive: () => true, probe: () => {} },
		resolveSoundCloudFallback: () => ['https://soundcloud.com/a/b']
	});
	const owner = { userId: 'user-a', sessionId: 'session-a' };
	const track = { type: 'spotify', title: 'T', artist: 'A',
		url: 'https://open.spotify.com/track/' + 'A'.repeat(22) };
	const stream = manager.createStream({ owner, track });
	const response = new PassThrough();
	try {
		await manager.openStream(stream.id, owner, response);
		// Les demandes yt-dlp portent les drapeaux durée (stdout audio intact).
		assert.equal(children[0].args.includes('--no-simulate'), true);
		assert.deepEqual(
			children[0].args.slice(children[0].args.indexOf('--print'),
				children[0].args.indexOf('--print') + 2),
			['--print', 'before_dl:YOUPLAYER_DURATION=%(duration)s']);
		assert.equal(children[0].args.includes('/dev/stderr'), false,
			'/dev/stderr is never used (pipe socket: ENXIO)');
		assert.equal(manager.getStream(stream.id)?.durationSeconds ?? null, null,
			'nothing published before FFmpeg audio');
		// Le vrai downloader émet d'abord son audio (stdout) — la source
		// audio confirmée peut être enregistrée ; FFmpeg publie ensuite.
		children[0].child.stdout.write(Buffer.from('source audio'));
		// stderr fragmenté : la ligne arrive en deux morceaux (+ bruit).
		children[0].child.stderr.write(Buffer.from('warn line\nYOUPLAYER_DUR'));
		children[0].child.stderr.write(Buffer.from('ATION=213.0\nother\n'));
		assert.equal(manager.getStream(stream.id)?.durationSeconds ?? null, null,
			'parsing alone never publishes');
		// L'audio FFmpeg démarre → durée publiée une fois.
		children[1].child.stdout.write(Buffer.from('audio'));
		assert.equal(manager.getStream(stream.id)?.durationSeconds, 213);
		// Une seconde ligne ne re-publie pas.
		children[0].child.stderr.write(Buffer.from('YOUPLAYER_DURATION=999\n'));
		assert.equal(manager.getStream(stream.id)?.durationSeconds, 213);
	} finally { manager.stopAll('test_cleanup'); }
});

test('the channel fallback path also requests the real duration', async () => {
	const { manager, children } = createHarness(async () => 'abcdefghijk', {
		youtubePremiumProbe: { hasPositive: () => true, probe: () => {} },
		resolveSoundCloudFallback: () => ['https://soundcloud.com/a/b']
	});
	const owner = { userId: 'user-a', sessionId: 'session-a' };
	const track = { type: 'spotify', title: 'T', artist: 'A',
		url: 'https://open.spotify.com/track/' + 'B'.repeat(22) };
	const stream = manager.createStream({ owner, track });
	try {
		await manager.openStream(stream.id, owner, new PassThrough());
		// Durée du SC écarté, écrite avant sa fermeture (enfant courant).
		children[0].child.stderr.write(Buffer.from('YOUPLAYER_DURATION=100.0\n'));
		// Le flux démarre sur le lien SoundCloud (mémorisé/recherche) puis
		// échoue : repli final YouTube (children[2], ffmpeg = children[1]).
		closeDownloader(children[0].child, 1, 'ERROR: unavailable');
		// Repli final YouTube : même extraction de durée.
		assert.equal(children[2].args.includes('--no-simulate'), true);
		assert.deepEqual(
			children[2].args.slice(children[2].args.indexOf('--print'),
				children[2].args.indexOf('--print') + 2),
			['--print', 'before_dl:YOUPLAYER_DURATION=%(duration)s']);
		children[2].child.stderr.write(Buffer.from('YOUPLAYER_DURATION=4215.5\n'));
		// stderr tardif du SC écarté : closeDownloader a terminé son stderr,
		// l'événement est simulé (emit) AVANT l'audio FFmpeg — la garde
		// child !== ytDlp doit rejeter la donnée sans pollution.
		children[0].child.stderr.emit('data', Buffer.from('YOUPLAYER_DURATION=777\n'));
		children[1].child.stdout.write(Buffer.from('audio'));
		assert.equal(manager.getStream(stream.id)?.durationSeconds, 4215.5,
			'only the audio-producing candidate is published');
	} finally { manager.stopAll('test_cleanup'); }
});

test('a remembered Spotify link starts the stream, and its failure triggers the real search without retrying it', async () => {
	const remembered = "https://soundcloud.com/artist/remembered";
	const searched = "https://soundcloud.com/artist/searched";
	const invalidations = [];
	const searches = [];
	const records = [];
	const cache = {
		lookup: () => remembered,
		invalidate: (id, url) => { invalidations.push(url); },
		record: (id, url) => { records.push(url); }
	};
	const { manager, children } = createHarness(async () => "abcdefghijk", {
		soundCloudResolutionCache: cache,
		youtubePremiumProbe: { hasPositive: () => true, probe: () => assert.fail("no probe needed") },
		resolveSoundCloudFallback(track) {
			searches.push(track);
			return [remembered, searched];
		}
	});
	const owner = { sessionId: "session", userId: "listener" };
	const track = {
		type: "spotify", title: "T", artist: "A",
		url: "https://open.spotify.com/track/5Ihque7DDcLN8vm3tc3HtB"
	};
	const stream = manager.createStream({ owner, track });
	try {
		await manager.openStream(stream.id, owner, new PassThrough());
		// Le flux démarre sur le lien mémorisé, sans aucune recherche.
		assert.equal(children[0].args.at(-1), remembered);
		assert.equal(searches.length, 0, "cache-first: no search yet");

		// Échec avant tout audio : entrée invalidée, puis la VRAIE recherche
		// part (pas de YouTube prématuré, pas de failDownload).
		closeDownloader(children[0].child, 1, "ERROR: unavailable");
		await new Promise(resolve => setImmediate(resolve));
		assert.deepEqual(invalidations, [remembered]);
		assert.equal(searches.length, 1, "the real search runs after the remembered failure");
		assert.equal(children[2].args.at(-1), searched, "the failed url is not retried");

		// La recherche échoue à son tour : YouTube rapide seulement ensuite.
		closeDownloader(children[2].child, 1);
		await new Promise(resolve => setImmediate(resolve));
		assert.deepEqual(invalidations, [remembered, searched],
			"each failed SoundCloud url is invalidated before audio");
		assert.equal(children[3].args.at(-1), "abcdefghijk");
		assert.equal(children[3].args.includes("--extractor-args"), true, "fast YouTube client");

		// Mise en cache validée seulement quand FFmpeg émet de l'audio : ici
		// la lecture n'a jamais démarré, aucun enregistrement ne doit exister.
		assert.deepEqual(records, [], "nothing cached without FFmpeg audio");
		assert.equal(stream.state, FIRST_TRACK_STREAM_STATES.STARTING,
			"the stream is still alive while YouTube is being tried");
	} finally { manager.stopAll("test_cleanup"); }
});

test("a cold watch probe does not delay a stream or replace its source after audio starts", async () => {
	const id = "abcdefghijk";
	const watch = Promise.withResolvers();
	let probes = 0;
	let resolutions = 0;
	const youtubePremiumProbe = createYoutubePremiumProbe({
		fetchImpl: () => {
			probes++;
			return watch.promise;
		}
	});
	const { manager, children } = createHarness(async () => id, {
		youtubePremiumProbe,
		resolveSoundCloudFallback() {
			resolutions++;
			return [ARTIST_SOURCE];
		}
	});
	const owner = { sessionId: "session", userId: "listener" };
	const first = manager.createStream({ owner, track: { type: "youtube" } });
	try {
		const open = manager.openStream(first.id, owner, new PassThrough());
		assert.equal(await Promise.race([
			open,
			new Promise(resolve => setImmediate(() => resolve("probe still pending"))),
		]), first);
		assert.equal(children[0].args.at(-1), id);
		assert.equal(probes, 1);
		children[0].child.stdout.write(Buffer.from("audio"));
		children[1].child.stdout.write(Buffer.from("encoded audio"));
		assert.equal(first.state, FIRST_TRACK_STREAM_STATES.PLAYING);

		const probeFromFile = youtubePremiumProbe.probe(id);
		watch.resolve(new Response(
			'<script>var ytInitialPlayerResponse = {"playabilityStatus":{"status":"UNPLAYABLE","reason":"Music Premium members only"}};</script>'
		));
		assert.equal(await probeFromFile, true);
		assert.equal(probes, 1, "file and stream share the same watch request");
		assert.equal(resolutions, 0, "late confirmation does not switch the active stream");
		assert.equal(children.length, 2);

		const next = manager.createStream({ owner, track: { type: "youtube" } });
		await manager.openStream(next.id, owner, new PassThrough());
		assert.equal(resolutions, 1);
		assert.equal(children[2].args.at(-1), ARTIST_SOURCE);
		assert.equal(probes, 1);
	} finally {
		manager.stopAll();
	}
});

test('a manual source override never triggers the premium audit even on premium', async () => {
	let auditCalls = 0;
	let fallbackCalls = 0;
	const { manager, children } = createHarness(
		async () => 'youtube-id',
		{
			onPremiumDetected: () => { auditCalls++; },
			youtubePremiumProbe: { hasPositive: () => assert.fail("manual sources must not be probed") },
			resolveSoundCloudFallback: () => { fallbackCalls++; },
		}
	);
	const owner = { userId: 'user-a', sessionId: 'session-a' };
	const stream = manager.createStream({ owner,
		track: { type: 'spotify', title: 'T', artist: 'A', __sourceOverride: 'abcdefghijk' } });
	await manager.openStream(stream.id, owner, new PassThrough());

	// Both clients fail with premium stderr.
	children[0].child.stderr.write(Buffer.from('ERROR: This video is only available to Music Premium members'));
	children[0].child.stderr.end();
	children[0].child.exitCode = 1;
	children[0].child.emit('close', 1, null);

	children[2].child.stderr.write(Buffer.from('ERROR: This video is only available to Music Premium members'));
	children[2].child.stderr.end();
	children[2].child.exitCode = 1;
	children[2].child.emit('close', 1, null);

	await new Promise(resolve => setImmediate(resolve));
	assert.equal(auditCalls, 0, 'a manual source override never enters the premium audit');
	assert.equal(fallbackCalls, 0);
	assert.equal(stream.state, FIRST_TRACK_STREAM_STATES.ERROR);
});

test('the premium audit is skipped if audio already reached the client', async () => {
	let auditCalls = 0;
	const { manager, children } = createHarness(
		async () => 'youtube-id',
		{ onPremiumDetected: () => { auditCalls++; } }
	);
	const owner = { userId: 'user-a', sessionId: 'session-a' };
	const stream = manager.createStream({ owner, track: { type: 'spotify', title: 'T', artist: 'A' } });
	await manager.openStream(stream.id, owner, new PassThrough());

	// Audio data was produced before the premium failure.
	children[0].child.stdout.write(Buffer.from('partial-audio'));
	children[0].child.stderr.write(Buffer.from('ERROR: This video is only available to Music Premium members'));
	children[0].child.stderr.end();
	children[0].child.exitCode = 1;
	children[0].child.emit('close', 1, null);

	await new Promise(resolve => setImmediate(resolve));
	assert.equal(auditCalls, 0, 'no audit after audio started');
	assert.equal(stream.state, FIRST_TRACK_STREAM_STATES.ERROR);
});

test("YouTube Premium evidence from the default client starts the artist's SoundCloud source", async () => {
	const resolvedTracks = [];
	const { manager, children } = createHarness(undefined, {
		resolveSoundCloudFallback(track) {
			resolvedTracks.push(track);
			return [ARTIST_SOURCE, REPOST_SOURCE];
		},
		onPremiumDetected: () => assert.fail("YouTube should not be audited"),
	});
	const owner = { userId: "user-a", sessionId: "session-a" };
	const track = { type: "youtube", title: "Title", artist: "Artist" };
	const stream = manager.createStream({ owner, track });
	try {
		await manager.openStream(stream.id, owner, new PassThrough());
		closeDownloader(children[0].child, 1, "ERROR: Connection reset");
		assert.equal(resolvedTracks.length, 0);
		children[2].child.stderr.write("x".repeat(9000));
		children[2].child.stderr.write("ERROR: This video is only available to Music Pre");
		closeDownloader(children[2].child, 1, "mium members");
		await new Promise(resolve => setImmediate(resolve));

		assert.deepEqual(resolvedTracks, [track]);
		assert.deepEqual(children.map(({ command }) => command), ["yt-dlp", "ffmpeg", "yt-dlp", "yt-dlp"]);
		assert.deepEqual(children[3].args, [
			"--ignore-config",
			"--format", "bestaudio[format_id!*=preview]/best[format_id!*=preview]",
			"--downloader", "m3u8:ffmpeg",
			"--no-playlist",
			"--no-cookies",
			"--no-cache-dir",
			"--no-progress",
			"--no-simulate",
			"--print", "before_dl:YOUPLAYER_DURATION=%(duration)s",
			"--output", "-",
			"--",
			ARTIST_SOURCE,
		]);
		const ffmpeg = children[1].child;
		const received = [];
		ffmpeg.stdin.on("data", chunk => received.push(chunk));
		children[3].child.stdout.write("artist audio");
		closeDownloader(children[3].child, 0);
		assert.equal(Buffer.concat(received).toString(), "artist audio");
		assert.equal(ffmpeg.stdin.writableEnded, true);
		assert.equal(children.length, 4);
	} finally {
		manager.stopAll("test_cleanup");
	}
});

test("Spotify SoundCloud fallback only tries the repost after the artist source fails", async t => {
	for (const result of ["success", "failure", "partial audio"]) {
		await t.test(result, async () => {
			const auditCalls = [];
			const { manager, children } = createHarness(undefined, {
				resolveSoundCloudFallback: async () => [
					ARTIST_SOURCE,
					REPOST_SOURCE,
					"https://soundcloud.com/extra/third",
				],
				onPremiumDetected: (owner, track) => auditCalls.push({ owner, track }),
			});
			const owner = { userId: "user-a", sessionId: "session-a" };
			const track = { type: "spotify", title: "Title", artist: "Artist" };
			const stream = manager.createStream({ owner, track });
			try {
				await manager.openStream(stream.id, owner, new PassThrough());
				closeDownloader(children[0].child, 1, MUSIC_PREMIUM_ERROR);
				closeDownloader(children[2].child, 1, "ERROR: Connection reset");
				await new Promise(resolve => setImmediate(resolve));
				const ffmpeg = children[1].child;
				assert.equal(children[3].args.at(-1), ARTIST_SOURCE);
				assert.deepEqual(auditCalls, []);
				if (result === "partial audio") {
					children[3].child.stdout.write("partial audio");
					closeDownloader(children[3].child, 1);
					assert.equal(children.length, 4);
					assert.deepEqual(auditCalls, []);
					assert.equal(stream.state, FIRST_TRACK_STREAM_STATES.ERROR);
					return;
				}
				closeDownloader(children[3].child, result === "success" ? 0 : 1);
				assert.equal(ffmpeg.stdin.writableEnded, false);
				assert.equal(children[4].args.at(-1), REPOST_SOURCE);
				assert.deepEqual(auditCalls, []);
				if (result === "success") {
					children[4].child.stdout.write("repost audio");
					closeDownloader(children[4].child, 0);
					assert.equal(ffmpeg.stdin.writableEnded, true);
					ffmpeg.stdout.write("mp3");
					ffmpeg.exitCode = 0;
					ffmpeg.emit("close", 0);
					assert.equal(stream.state, FIRST_TRACK_STREAM_STATES.FINISHED);
					assert.deepEqual(auditCalls, []);
				} else {
					closeDownloader(children[4].child, 1);
					assert.equal(stream.state, FIRST_TRACK_STREAM_STATES.ERROR);
					assert.deepEqual(auditCalls, [{ owner, track }]);
				}
				assert.equal(children.length, 5);
			} finally {
				manager.stopAll("test_cleanup");
			}
		});
	}
});

test("disconnect during SoundCloud resolution suppresses the late downloader and audit", async () => {
	let resolve;
	const pending = new Promise(done => { resolve = done; });
	let auditCalls = 0;
	const { manager, children } = createHarness(undefined, {
		resolveSoundCloudFallback: () => pending,
		onPremiumDetected: () => { auditCalls++; },
	});
	const owner = { userId: "user-a", sessionId: "session-a" };
	const stream = manager.createStream({ owner, track: { type: "spotify" } });
	const response = new PassThrough();
	await manager.openStream(stream.id, owner, response);
	closeDownloader(children[0].child, 1, MUSIC_PREMIUM_ERROR);
	closeDownloader(children[2].child, 1);
	response.destroy();
	resolve([ARTIST_SOURCE, REPOST_SOURCE]);
	await new Promise(done => setImmediate(done));
	assert.equal(stream.reason, "client_disconnected");
	assert.equal(children.length, 3);
	assert.equal(auditCalls, 0);
});

test("a rejected SoundCloud resolver exhausts the sources and audits the Spotify premium failure", async () => {
	let auditCalls = 0;
	const { manager, children } = createHarness(undefined, {
		resolveSoundCloudFallback: async () => { throw new Error("resolver unavailable"); },
		onPremiumDetected: () => { auditCalls++; },
	});
	const owner = { userId: "user-a", sessionId: "session-a" };
	const stream = manager.createStream({ owner, track: { type: "spotify" } });
	await manager.openStream(stream.id, owner, new PassThrough());
	closeDownloader(children[0].child, 1, MUSIC_PREMIUM_ERROR);
	closeDownloader(children[2].child, 1);
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(children.length, 3);
	assert.equal(stream.state, FIRST_TRACK_STREAM_STATES.ERROR);
	assert.equal(auditCalls, 1);
});

test("a source resolution error cleans the starting stream", async () => {
	const { manager } = createHarness(async () => {
		throw new Error("resolution failed");
	});
	const stream = manager.createStream({
		owner: { userId: "user-a", sessionId: "session-a" },
		track: { id: "youtube-id" }
	});

	await assert.rejects(
		manager.openStream(stream.id, { userId: "user-a", sessionId: "session-a" }, new PassThrough()),
		/Source audio YouTube introuvable/
	);
	assert.equal(stream.state, FIRST_TRACK_STREAM_STATES.ERROR);
	assert.equal(manager.getStream(stream.id), null);
});

test("a browser disconnect stops the stream and both child processes", async () => {
	const { manager, children } = createHarness();
	const stream = manager.createStream({
		owner: { userId: "user-a", sessionId: "session-a" },
		track: { id: "youtube-id" }
	});
	const response = new PassThrough();

	await manager.openStream(stream.id, { userId: "user-a", sessionId: "session-a" }, response);
	response.destroy();
	await new Promise((resolve) => setImmediate(resolve));

	assert.equal(stream.state, FIRST_TRACK_STREAM_STATES.STOPPED);
	assert.equal(stream.reason, "client_disconnected");
	assert.equal(manager.getStream(stream.id), null);
	assert.deepEqual(children.map(({ child }) => child.signals), [["SIGTERM"], ["SIGTERM"]]);
});

test("yt-dlp and ffmpeg process errors invalidate the stream", async (t) => {
	for (const component of ["yt-dlp", "ffmpeg"]) {
		await t.test(component, async () => {
			const { manager, children } = createHarness();
			const stream = manager.createStream({
				owner: { userId: "user-a", sessionId: `session-${component}` },
				track: { id: "youtube-id" }
			});
			const response = new PassThrough();

			await manager.openStream(
				stream.id,
				{ userId: "user-a", sessionId: `session-${component}` },
				response
			);
			const child = children.find((entry) => entry.command === component).child;
			child.emit("error", new Error("process failed"));

			assert.equal(stream.state, FIRST_TRACK_STREAM_STATES.ERROR);
			assert.equal(stream.reason, `${component}_error`);
			assert.equal(manager.getStream(stream.id), null);
			assert.deepEqual(children.map((entry) => entry.child.signals), [["SIGTERM"], ["SIGTERM"]]);
		});
	}
});

test('concurrent opens reserve the stream before source resolution', async () => {
    let resolve;
    const source = new Promise(done => { resolve = done; });
    const { manager, children } = createHarness(() => source);
    const owner = { userId: 'user-a', sessionId: 'concurrent' };
    const stream = manager.createStream({ owner, track: { id: 'fixture' } });
    try {
        const opening = manager.openStream(stream.id, owner, new PassThrough());
        await assert.rejects(manager.openStream(stream.id, owner, new PassThrough()), { statusCode: 409 });
        resolve('youtube-id');
        await opening;
        assert.equal(children.length, 2);
    } finally { manager.stopAll(); }
});

test('startup deadline protects opened streams until the first audio byte', async () => {
    for (const produceAudio of [false, true]) {
        const { manager, children } = createHarness(async () => 'youtube-id', { startTimeoutMs: 30 });
        const owner = { userId: 'user-a', sessionId: 'silent' };
        const stream = manager.createStream({ owner, track: { id: 'fixture' } });
        try {
            await manager.openStream(stream.id, owner, new PassThrough());
            if (produceAudio) children[1].child.stdout.write('audio');
            await new Promise(resolve => setTimeout(resolve, 50));
            assert.equal(Boolean(manager.getStream(stream.id)), produceAudio);
            assert.equal(stream.state, produceAudio ? 'playing' : 'stopped');
        } finally { manager.stopAll(); }
    }
});

test("an unopened stream expires and shutdown stops every active stream", async () => {
	const timeoutHarness = createHarness(async () => "youtube-id", { startTimeoutMs: 5 });
	const expiring = timeoutHarness.manager.createStream({
		owner: { userId: "user-a", sessionId: "session-timeout" },
		track: { id: "youtube-id" }
	});
	await new Promise((resolve) => setTimeout(resolve, 15));
	assert.equal(expiring.state, FIRST_TRACK_STREAM_STATES.STOPPED);
	assert.equal(expiring.reason, "start_timeout");
	assert.equal(timeoutHarness.manager.getStream(expiring.id), null);

	const { manager } = createHarness();
	const first = manager.createStream({
		owner: { userId: "user-a", sessionId: "session-a" },
		track: { id: "first" }
	});
	const second = manager.createStream({
		owner: { userId: "user-b", sessionId: "session-b" },
		track: { id: "second" }
	});
	manager.stopAll("shutdown");
	assert.equal(first.state, FIRST_TRACK_STREAM_STATES.STOPPED);
	assert.equal(second.state, FIRST_TRACK_STREAM_STATES.STOPPED);
	assert.equal(manager.getStream(first.id), null);
	assert.equal(manager.getStream(second.id), null);
});

test('resumed streams trim audio at the saved position without changing process ownership', async () => {
    const { manager, children } = createHarness();
    const owner = { userId: 'user-a', sessionId: 'session-a' };
    const stream = manager.createStream({ owner, track: { id: 'youtube-id' }, startPosition: 42.5 });
    try {
        await manager.openStream(stream.id, owner, new PassThrough());
        const args = children[1].args;
        assert.deepEqual(args.slice(args.indexOf('-ss'), args.indexOf('-ss') + 2), ['-ss', '42.5']);
        assert.ok(args.indexOf('-ss') > args.indexOf('-i'));
        for (const startPosition of [-1, Infinity, NaN, '12', 86401]) {
            assert.throws(() => manager.createStream({ owner, track: {}, startPosition }), /Position/);
            assert.equal(manager.getStream(stream.id), stream);
        }
    } finally {
        manager.stopAll('test_cleanup');
    }
});
