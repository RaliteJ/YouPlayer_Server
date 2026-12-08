import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { logger } from './logger.js';

// Generates one temporary SoundCloud track per session cache slot.
// Node stdlib only: no network of our own, no shell, no persistence outside
// the session folder, and upstream details never leave this module.
const execFileImplDefault = promisify(execFile);

const SOUNDCLOUD_HOST = 'https://soundcloud.com';
const MAX_PERMALINK_LENGTH = 2048;
const SLUG_PATTERN = /^[A-Za-z0-9_-]+$/;
const RESERVED_ARTIST_SLUGS = /^(?:sets|search|discover|pages)$/i;
const FORBIDDEN_TITLE_SLUGS = /^(?:sets|private)$/i;
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const CACHE_ID_PATTERN = /^queue-[a-f0-9-]{36}$/;
const MAX_FINAL_BYTES = 50 * 1024 * 1024;
const EXEC_TIMEOUT_MS = 75_000;
const EXEC_MAX_BUFFER = 64 * 1024;
const GENERIC_ERROR = 'Téléchargement SoundCloud indisponible';

// Accepts one HTTPS permalink, single public track, ASCII slugs only, and
// returns the canonical form without query or hash.
export function canonicalSoundCloudTrackUrl(value) {
	if (typeof value !== 'string' || !value || value.length > MAX_PERMALINK_LENGTH) {
		throw new Error(GENERIC_ERROR);
	}
	let url;
	try {
		url = new URL(value);
	} catch {
		throw new Error(GENERIC_ERROR);
	}
	if (url.protocol !== 'https:' || url.origin !== SOUNDCLOUD_HOST || url.username || url.password) {
		throw new Error(GENERIC_ERROR);
	}
	const segments = url.pathname.split('/').filter(Boolean);
	if (segments.length !== 2) throw new Error(GENERIC_ERROR);
	const [artist, title] = segments;
	if (!SLUG_PATTERN.test(artist) || !SLUG_PATTERN.test(title)) throw new Error(GENERIC_ERROR);
	if (RESERVED_ARTIST_SLUGS.test(artist) || FORBIDDEN_TITLE_SLUGS.test(title)) throw new Error(GENERIC_ERROR);
	return `${SOUNDCLOUD_HOST}/${artist}/${title}`;
}

export async function downloadSoundCloudTrack({ url, sessionId, cacheId }, {
	musiqDir,
	fullTrackOnly = false,
	execFileImpl = execFileImplDefault
} = {}) {
	const permalink = canonicalSoundCloudTrackUrl(url);
	if (typeof sessionId !== 'string' || !SESSION_ID_PATTERN.test(sessionId)) throw new Error(GENERIC_ERROR);
	if (typeof cacheId !== 'string' || !CACHE_ID_PATTERN.test(cacheId)) throw new Error(GENERIC_ERROR);
	if (typeof musiqDir !== 'string' || !musiqDir) throw new Error(GENERIC_ERROR);

	const root = path.resolve(musiqDir);
	const sessionDir = path.resolve(root, sessionId);
	if (sessionDir !== path.join(root, sessionId)) throw new Error(GENERIC_ERROR);

	let tempDir = null;
	try {
		await fs.mkdir(sessionDir, { recursive: true, mode: 0o700 });
		tempDir = await fs.mkdtemp(path.join(sessionDir, 'download-'));
		const output = path.join(tempDir, 'audio.%(ext)s');
		await execFileImpl('yt-dlp', [
			'--ignore-config',
			'--no-playlist',
			'--no-cookies',
			'--no-cookies-from-browser',
			'--no-cache-dir',
			'--quiet',
			'--format', fullTrackOnly === true ? 'bestaudio[format_id!*=preview]/best[format_id!*=preview]' : 'bestaudio/best',
			'--max-filesize', '35M',
			'--extract-audio',
			'--audio-format', 'mp3',
			'--write-thumbnail',
			'--convert-thumbnails', 'jpg',
			'--embed-thumbnail',
			'--output', output,
			'--', permalink
		], { timeout: EXEC_TIMEOUT_MS, maxBuffer: EXEC_MAX_BUFFER, shell: false });
		const produced = path.join(tempDir, 'audio.mp3');
		const stat = await fs.stat(produced).catch(() => null);
		if (!stat?.isFile() || stat.size === 0 || stat.size > MAX_FINAL_BYTES) {
			throw new Error(GENERIC_ERROR);
		}
		const finalPath = path.join(sessionDir, `${cacheId}.mp3`);
		await fs.rename(produced, finalPath);
		// Optional artwork sidecar: a missing or malformed thumbnail never
		// blocks the installed mp3. Estate stays inside the session folder;
		// only a regular JPEG over three bytes and under 2 MiB is kept.
		try {
			const sidecar = path.join(tempDir, 'audio.jpg');
			const sidecarStat = await fs.lstat(sidecar).catch(() => null);
			if (sidecarStat?.isFile() && sidecarStat.size > 3 && sidecarStat.size <= 2 * 1024 * 1024) {
				const head = Buffer.alloc(3);
				const handle = await fs.open(sidecar, 'r');
				try {
					const { bytesRead } = await handle.read(head, 0, 3, 0);
					if (bytesRead === 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
						await fs.rename(sidecar, path.join(sessionDir, `${cacheId}.soundcloud.jpg`));
					}
				} finally {
					await handle.close();
				}
			}
		} catch {
			// Sidecar failure never invalidates the installed mp3.
		}
		return finalPath;
	} catch (error) {
		const stderr = String(error?.stderr || '');
		if (stderr.includes('Requested format is not available')) {
			logger.warn('SoundCloud: format demandé indisponible (extrait ou politique)');
		} else if (stderr.includes('429') || stderr.includes('Too Many Requests')) {
			logger.warn('SoundCloud: limite de requêtes (429)');
		} else {
			logger.warn('SoundCloud: échec extracteur');
		}
		// stdout, stderr, exit codes and URL signatures stay here: one safe,
		// generic message covers timeout, missing format and upstream errors.
		throw new Error(GENERIC_ERROR);
	} finally {
		if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
	}
}
