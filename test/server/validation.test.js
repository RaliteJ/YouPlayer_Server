import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
	requireYoutubeApiKey,
	resolveStoredFile,
	sanitizeTrackInput,
	validateLocalArtwork,
	validateLocalUploadMetadata,
	validateAdminPasswordResetPayload,
	validateCreateUserPayload,
	validatePlaylistMutationPayload,
	validatePlaybackCollection
} from '../../src/server/validation.js';

test('local upload metadata keeps a chosen title, artist and validated image', () => {
	const bytes = Buffer.from('89504e470d0a1a0a00000000', 'hex');
	const cover = `data:image/png;base64,${bytes.toString('base64')}`;
	assert.deepEqual(validateLocalUploadMetadata({ title: '  Mon titre  ', artist: '  Artiste  ', albumCoverURL: cover }, 'original.mp3'), {
		title: 'Mon titre', artist: 'Artiste', albumCoverURL: cover
	});
	assert.equal(sanitizeTrackInput({ type: 'local', url: 'audio.mp3', title: 'Mon titre', albumCoverURL: cover }).albumCoverURL, cover);
	assert.equal(validateLocalUploadMetadata({}, 'original.mp3').title, 'original');
	assert.throws(() => validateLocalArtwork('data:image/svg+xml;base64,PHN2Zz4='), /Image invalide/);
	assert.throws(() => validateLocalArtwork('data:image/png;base64,AAAA'), /Image invalide/);
	assert.throws(() => validateLocalArtwork(`data:image/png;base64,${Buffer.alloc(129 * 1024).toString('base64')}`), /trop volumineuse/);
	assert.throws(() => validateLocalUploadMetadata({ title: ' ' }, 'original.mp3'), /Titre invalide/);
});

test('validateCreateUserPayload normalizes pseudo and role', () => {
	assert.deepEqual(validateCreateUserPayload({
		pseudo: ' Admin ',
		password: 'password123',
		role: 'admin',
		displayName: 'Admin User'
	}), {
		pseudo: 'admin',
		password: 'password123',
		role: 'admin',
		displayName: 'Admin User'
	});

	assert.throws(() => validateCreateUserPayload({
		pseudo: '',
		password: 'password123'
	}), /Pseudo requis/);
});

test('password reset validation requires strong enough password fields', () => {
	assert.deepEqual(validateAdminPasswordResetPayload({ newPassword: 'newpass123' }), {
		newPassword: 'newpass123'
	});
	assert.throws(() => validateAdminPasswordResetPayload({ newPassword: 'short' }), /8 caracteres/);
});

test('sanitizeTrackInput accepts safe local filenames only', () => {
	assert.deepEqual(sanitizeTrackInput({
		type: 'local',
		title: 'Local Track',
		url: 'abc123.mp3'
	}), {
		type: 'local',
		title: 'Local Track',
		artist: '',
		album: '',
		albumCoverURL: '',
		trackNumber: 0,
		url: 'abc123.mp3'
	});

	assert.throws(() => sanitizeTrackInput({
		type: 'local',
		title: 'Bad Local',
		url: '../secret.mp3'
	}), /fichier local invalide/);
});

test('sanitizeTrackInput canonicalizes YouTube links and rejects invalid links', () => {
	assert.deepEqual(sanitizeTrackInput({
		type: 'youtube',
		title: 'Video',
		url: 'https://youtu.be/abc123XYZ00?t=1'
	}), {
		type: 'youtube',
		title: 'Video',
		artist: '',
		album: '',
		albumCoverURL: '',
		trackNumber: 0,
		id: 'abc123XYZ00',
		url: 'https://www.youtube.com/watch?v=abc123XYZ00',
		thumbnail: ''
	});

	assert.throws(() => sanitizeTrackInput({
		type: 'youtube',
		title: 'Nope',
		url: 'https://example.com/video'
	}), /YouTube invalide/);
});

test('sanitizeTrackInput keeps SoundCloud metadata minimal and its cover strictly CDN-only', () => {
	// The public cover is the only persistable image; it survives sanitization.
	const stored = sanitizeTrackInput({
		type: 'soundcloud',
		title: '  La miss  ',
		artist: ' JuL ',
		url: 'https://soundcloud.com/jul/la-miss?utm_source=x#frag',
		album: 'Something',
		albumCoverURL: 'https://i1-cf.sndcdn.com/artworks-000123456789-t500x500.jpg',
		thumbnail: 'https://example.test/cover.jpg',
		avatar: 'https://i1.sndcdn.com/avatars-incoming-t500x500.jpg',
		artwork: 'https://i1.sndcdn.com/artworks-incoming-t500x500.jpg',
		artwork_url: 'https://i1.sndcdn.com/artworks-incoming-original.jpg',
		__queueId: 'queue-untrusted',
		spotifyArtists: [{ id: 'A'.repeat(22), name: 'Not persisted' }]
	});
	assert.deepEqual(stored, {
		type: 'soundcloud',
		url: 'https://soundcloud.com/jul/la-miss',
		title: 'La miss',
		artist: 'JuL',
		album: '',
		albumCoverURL: 'https://i1-cf.sndcdn.com/artworks-000123456789-t500x500.jpg',
		trackNumber: 0
	});

	// The other image fields never become the stored cover.
	assert.equal(sanitizeTrackInput({
		type: 'soundcloud', title: 'T', url: 'https://soundcloud.com/jul/la-miss',
		artwork: 'https://i1.sndcdn.com/artworks-x.jpg',
		artwork_url: 'https://i1.sndcdn.com/artworks-y.jpg'
	}).albumCoverURL, '', 'only albumCoverURL feeds the stored cover');

	// Refuse silently: the cover is lost, never the track.
	for (const [bad, label] of [
		['https://cdn.evil.example/cover.jpg', 'another host'],
		['/play/soundcloud-artwork/deadbeef-dead-beef-dead-beefdeadbeef', 'the private session route'],
		['http://i1.sndcdn.com/cover.jpg', 'plain http'],
		['https://i1.sndcdn.com:8443/cover.jpg', 'a port'],
		['https://user:pass@i1.sndcdn.com/cover.jpg', 'credentials'],
		['https://i1.sndcdn.com/cover.jpg?policy=x', 'a query string'],
		['https://i1.sndcdn.com/cover.jpg#frag', 'a fragment'],
		[`https://i1.sndcdn.com/${'a'.repeat(2100)}.jpg`, 'an oversized url']
	]) {
		const refused = sanitizeTrackInput({ type: 'soundcloud', title: 'T', artist: 'A',
			url: 'https://soundcloud.com/jul/la-miss', albumCoverURL: bad });
		assert.equal(refused.albumCoverURL, '', `must refuse ${label}`);
		assert.equal(refused.title, 'T', `the track survives without its cover (${label})`);
	}

	// A session track whose private route took the albumCoverURL slot keeps
	// its public cover through the internal marker — which never persists.
	const withPrivate = sanitizeTrackInput({
		type: 'soundcloud', title: 'T', artist: 'A',
		url: 'https://soundcloud.com/jul/la-miss',
		albumCoverURL: '/play/soundcloud-artwork/deadbeef-dead-beef-dead-beefdeadbeef',
		__publicArtwork: 'https://i1.sndcdn.com/artworks-public-t500x500.jpg'
	});
	assert.equal(withPrivate.albumCoverURL, 'https://i1.sndcdn.com/artworks-public-t500x500.jpg',
		'the internal marker restores the only persistable cover');
	assert.equal(withPrivate.__publicArtwork, undefined, 'the internal marker never persists');
	const hostileMarker = sanitizeTrackInput({
		type: 'soundcloud', title: 'T', artist: 'A', url: 'https://soundcloud.com/jul/la-miss',
		albumCoverURL: '/play/soundcloud-artwork/deadbeef-dead-beef-dead-beefdeadbeef',
		__publicArtwork: '/play/soundcloud-artwork/deadbeef-dead-beef-dead-beefdeadbeef'
	});
	assert.equal(hostileMarker.albumCoverURL, '', 'the internal marker passes the same CDN guard');

	assert.equal(sanitizeTrackInput({
		type: 'soundcloud',
		title: 'Sans artiste',
		url: 'https://soundcloud.com/jul/la-miss'
	}).artist, '');

	assert.equal(validatePlaybackCollection(
		[{ type: 'soundcloud', title: 'Track', url: 'https://soundcloud.com/jul/la-miss', albumCoverURL: '/play/soundcloud-artwork/queue-x' }], 0
	)[0].albumCoverURL, '', 'collections persist the same minimal shape');

	for (const bad of [null, 'https://example.test/jul/la-miss', 'https://soundcloud.com/jul/la-miss/extra',
		'https://soundcloud.com/jul', 'https://soundcloud.com/search/la-miss', 'https://soundcloud.com/jul/sets',
		'http://soundcloud.com/jul/la-miss']) {
		assert.throws(() => sanitizeTrackInput({ type: 'soundcloud', title: 'Titre', url: bad }),
			/Lien SoundCloud invalide/, `must refuse: ${bad}`);
	}
});

test('playback collections validate every public track and reject local or oversized input', () => {
	const song = { type: 'spotify', title: 'Track', url: 'https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC', __queueId: 'untrusted' };
	assert.equal(validatePlaybackCollection([song], 0)[0].__queueId, undefined);
	for (const [items, index] of [[[], 0], [[song], -1], [[song], 1], [[song], '0'], [Array(5001).fill(song), 0]]) {
		assert.throws(() => validatePlaybackCollection(items, index), /Collection/);
	}
	assert.throws(() => validatePlaybackCollection([song, { type: 'local', url: 'private.mp3' }], 0), /local direct/);
});

test('validatePlaylistMutationPayload validates playlist and song together', () => {
	assert.deepEqual(validatePlaylistMutationPayload({
		arg: {
			playlist: 'mix',
			song: {
				type: 'spotify',
				title: 'Track',
				url: 'https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC'
			}
		}
	}).playlist, 'mix.json');

	assert.throws(() => validatePlaylistMutationPayload({
		arg: {
			playlist: '../mix.json',
			song: {
				type: 'local',
				url: 'abc123.mp3'
			}
		}
	}), /playlist invalide/);
});

test('resolveStoredFile keeps local files under the configured directory', () => {
	const root = '/tmp/youplayer-local';
	assert.equal(resolveStoredFile(root, 'abc123.mp3'), path.join(root, 'abc123.mp3'));
	assert.throws(() => resolveStoredFile(root, '../outside.mp3'), /fichier local invalide/);
});

test('requireYoutubeApiKey reports a service configuration error', () => {
	assert.equal(requireYoutubeApiKey('abc'), 'abc');
	assert.throws(() => requireYoutubeApiKey(''), (err) => {
		assert.equal(err.statusCode, 503);
		return /YouTube/.test(err.message);
	});
});
