import fs from 'fs';
import { promises as fs_promises } from 'fs';
import { resolveMusicTrack } from './music-resolver.js';
import { execFile } from "child_process";
import path from "path";
import { fileURLToPath } from 'url';
import { dirname } from 'path';
import { downloadQueue } from './download-queue.js';
import { logger } from './logger.js';
import { resolveSoundCloudTracksForSpotify } from './soundcloud.js';
import { downloadSoundCloudTrack } from './soundcloud-download.js';
import { YOUTUBE_CHANNEL_MATCH_FILTER } from './media-utils.js';
import { spotifyArtists, trackLikeKey, spotifyTrackIdForSource, youtubeVideoIdForSource } from '../client-utils.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const ROOT_DIR = dirname(__dirname);
const PLAYLISTS_DIR = path.join(ROOT_DIR, "playlists");
const MUSIQ_DIR = process.env.YOUPLAYER_MUSIQ_DIR || "/var/www/html/musiq";
const pendingDownloads = new Map();
const activeDownloads = new Map();

// YouTube Music Premium refusal detection: only the explicit premium block
// counts, never a transient error, a missing format, or a network timeout.
const PREMIUM_ERROR_PATTERN = /(?:premium\s+members?\s+only|members?-only\s+content|requires\s+a\s+premium\s+subscription|music\s+premium\s+members?)/i;
function isPremiumYoutubeError(error) {
	const text = String(error?.stderr || error?.message || '');
	return PREMIUM_ERROR_PATTERN.test(text);
}

function downloadKey(sessionID, id) {
	return JSON.stringify([String(sessionID), String(id)]);
}

function downloadFailedPath(sessionID, id) {
	return path.join(MUSIQ_DIR, String(sessionID), `${id}.failed`);
}

function downloadInProgressPath(sessionID, id) {
	return path.join(MUSIQ_DIR, String(sessionID), `${id}.downloading`);
}

async function markDownloadFailed(sessionID, id, err) {
	await fs_promises.mkdir(path.join(MUSIQ_DIR, String(sessionID)), { recursive: true });
	await fs_promises.writeFile(downloadFailedPath(sessionID, id), err?.message || String(err), "utf8");
}

async function clearDownloadFailed(sessionID, id) {
	await fs_promises.rm(downloadFailedPath(sessionID, id), { force: true });
}

async function markDownloadInProgress(sessionID, id) {
	await fs_promises.writeFile(downloadInProgressPath(sessionID, id), String(Date.now()));
}

async function clearDownloadInProgress(sessionID, id) {
	await fs_promises.rm(downloadInProgressPath(sessionID, id), { force: true });
}

function playlistPath(playlistName) {
	if (!playlistName || path.basename(playlistName) !== playlistName || !playlistName.endsWith(".json")) {
		throw new Error("Nom de playlist invalide");
	}
	return path.join(PLAYLISTS_DIR, playlistName);
}

function getYoutubeUrlFromSpotifyTrack(trackData) {
	const candidate = trackData?.id || trackData?.youtubeId || trackData?.youtube_id || trackData?.url || trackData?.youtubeUrl;
	if (typeof candidate !== "string" || candidate.trim() === "") {
		return null;
	}
	return candidate.trim();
}

function canonicalYoutubeSource(value) {
	const source = String(value || "").trim();
	if (!source) return null;
	if (/^https?:\/\//i.test(source)) {
		try {
			const hostname = new URL(source).hostname.toLowerCase();
			return hostname === "youtu.be" || hostname === "youtube.com" || hostname.endsWith(".youtube.com")
				? source
				: null;
		} catch {
			return null;
		}
	}
	return /^[A-Za-z0-9_-]{6,}$/.test(source)
		? `https://www.youtube.com/watch?v=${source}`
		: null;
}

function toStoredTrack(trackData, fallbackTitle) {
	const identities = spotifyArtists(trackData?.spotifyArtists);
	return {
		title: trackData?.title || fallbackTitle || "",
		artist: trackData?.artist || "",
		...(identities.length ? { spotifyArtists: identities } : {}),
		album: trackData?.album || "",
		id: getYoutubeUrlFromSpotifyTrack(trackData) || "",
		albumCoverURL: trackData?.albumCoverURL || "",
		trackNumber: trackData?.trackNumber || 0,
		...(Number(trackData?.duration_ms) > 0 ? { duration_ms: trackData.duration_ms } : {}),
		...(trackData?.type === "spotify" ? { type: "spotify", url: trackData.url } : {})
	};
}

async function updatePlaylistTrack(song, trackData) {
	if (!song.__playlist || !Number.isInteger(song.__playlistIndex)) {
		return;
	}

	const filePath = playlistPath(song.__playlist);
	const txt = await fs_promises.readFile(filePath, "utf8");
	const playlist = JSON.parse(txt);
	if (!Array.isArray(playlist.items) || !playlist.items[song.__playlistIndex]) {
		return;
	}
	// An individual addition may have shifted this index during the download.
	if (!trackLikeKey(song) || trackLikeKey(playlist.items[song.__playlistIndex]) !== trackLikeKey(song)) return;

	playlist.items[song.__playlistIndex] = toStoredTrack(trackData, song.title);
	playlist.updatedAt = new Date().toISOString();
	await fs_promises.writeFile(filePath, JSON.stringify(playlist, null, 2), "utf8");
	logger.debug("Playlist mise à jour avec l'ID YouTube:", song.__playlist, song.__playlistIndex);
}

async function getYoutubeTrackFromSearch(song) {
	return resolveMusicTrack(song);
}

export function youtubeDownloadArgs(source, sessionID, id, { nodeBinary = process.execPath } = {}) {
	return [
		'--js-runtimes', `node:${nodeBinary}`,
		'--remote-components', 'ejs:github',
		'--extract-audio', '--audio-format', 'mp3',
		'--check-formats',
		'--no-playlist', '--no-cookies', '--no-cache-dir',
		'--output', path.join(MUSIQ_DIR, String(sessionID), `${String(id)}.%(ext)s`),
		'--break-match-filters', YOUTUBE_CHANNEL_MATCH_FILTER,
		'--', String(source)
	];
}

// Manual source override carried by the transient playback copy. Only a
// valid YouTube video id on a Spotify track is accepted and turned into the
// canonical watch URL.
function forcedYoutubeSource(song) {
	if (song?.type !== 'spotify') return null;
	const videoId = String(song?.__sourceOverride || '');
	return /^[A-Za-z0-9_-]{11}$/.test(videoId) ? videoId : null;
}

function canonicalWatchUrl(videoId) {
	return `https://www.youtube.com/watch?v=${videoId}`;
}

// Debug trace pour correlations Spotify → YouTube, une ligne greppable:
// ID Spotify public validé + URL YouTube canonique validée + transport et
// mode. Jamais de titre, pseudo, identifiant de session, URL amont brute,
// token ou autre donnée personnelle. Silencieux hors YOUPLAYER_LOG_LEVEL
// de niveau debug.
function logSpotifySource(song, source, transport, mode) {
	const spotifyId = spotifyTrackIdForSource(song);
	if (!spotifyId) return;
	const videoId = /^[A-Za-z0-9_-]{11}$/.test(String(source))
		? String(source)
		: youtubeVideoIdForSource(source);
	if (!videoId) return;
	logger.debug(`[spotify-source] spotify=${spotifyId} youtube=${canonicalWatchUrl(videoId)} transport=${transport} mode=${mode}`);
}

export async function resolveYoutubeStreamSource(song = {}, { resolveTrack = resolveMusicTrack } = {}) {
	const forced = forcedYoutubeSource(song);
	if (forced) {
		// A forced source bypasses the automatic resolver and any search.
		logSpotifySource(song, forced, 'flux', 'manuel');
		return canonicalYoutubeSource(canonicalWatchUrl(forced));
	}
	if (song.type === "spotify") {
		const track = await resolveTrack(song);
		logSpotifySource(song, track.id, 'flux', 'auto');
		return canonicalYoutubeSource(track.id);
	}

	const directId = getYoutubeUrlFromSpotifyTrack({
		id: song.id || song.youtubeId || song.youtube_id
	});
	if (directId) {
		return canonicalYoutubeSource(directId);
	}

	if (song.type === "youtube" && typeof song.url === "string" && song.url.trim()) {
		return canonicalYoutubeSource(song.url);
	}

	const searchedTrack = await getYoutubeTrackFromSearch(song);
	return canonicalYoutubeSource(getYoutubeUrlFromSpotifyTrack(searchedTrack));
}

// One-shot public SoundCloud fallback for a confirmed Music Premium refusal
// or exhausted YouTube alternatives. Explicitly gated
// by the SoundCloud download flag and by the search configuration read in
// the resolver itself, and only for the queue-uuid cache slots the
// SoundCloud downloader accepts. A stale failure marker is cleared before
// the fallback download so a recovered track is never masked by an older
// YouTube failure; a failed fallback lets the caller rewrite it with the
// preserved YouTube error. Resolves to the download result or null; the
// caller then rethrows its original YouTube error.
const SOUNDCLOUD_FALLBACK_CACHE_ID = /^queue-[a-f0-9-]{36}$/;

function canTrySoundCloudDownload(id, fallback) {
	return fallback?.downloadEnabled === true && SOUNDCLOUD_FALLBACK_CACHE_ID.test(String(id));
}

// Lien Spotify → SoundCloud mémorisé (ce seul sens) : un permalink public
// déjà validé par un téléchargement antérieur est réessayé tel quel — succès
// → rafraîchi ; échec → invalidé et null renvoyé. Flags et blocage
// queue/preview inchangés en amont.
async function rememberedSoundCloudDownload(song, id, sessionID, fallback, {
	downloadSoundCloud = downloadSoundCloudTrack
} = {}) {
	const spotifyId = spotifyTrackIdForSource(song);
	const cache = fallback?.resolutionCache ?? null;
	if (!spotifyId || !cache) return null;
	const remembered = cache.lookup(spotifyId);
	if (!remembered) return null;
	try {
		await clearDownloadFailed(sessionID, id);
		const result = await downloadSoundCloud(
			{ url: remembered, sessionId: String(sessionID), cacheId: String(id) },
			{ musiqDir: MUSIQ_DIR, fullTrackOnly: true }
		);
		cache.record(spotifyId, remembered);
		logger.info(`Secours SoundCloud mémorisé utilisé pour ${id}`);
		return { url: remembered, result };
	} catch (err) {
		cache.invalidate(spotifyId, remembered);
		logger.warn(`Lien SoundCloud mémorisé indisponible pour ${id}: ${err.message}`);
		return { url: remembered, result: null };
	}
}

async function soundcloudFallbackDownload(song, id, sessionID, fallback, {
	resolveSoundCloud = resolveSoundCloudTracksForSpotify,
	downloadSoundCloud = downloadSoundCloudTrack
} = {}, excludedUrl = null) {
	try {
		if (!canTrySoundCloudDownload(id, fallback)) return null;
		// URL déjà essayée dans cette opération (pré-essai de download_spotify)
		// : pas de nouveau lookup, elle est simplement exclue des candidats.
		const remembered = excludedUrl
			? { url: excludedUrl, result: null }
			: await rememberedSoundCloudDownload(song, id, sessionID, fallback, { downloadSoundCloud });
		if (remembered?.result) return remembered.result;
		const failedUrl = remembered?.url ?? null;
		const resolved = await resolveSoundCloud(song, {
			soundcloudEnabled: fallback.enabled === true,
			soundcloudClientId: String(fallback.clientId || ''),
			soundcloudClientSecret: String(fallback.clientSecret || ''),
			soundcloudWebSearchEnabled: fallback.webSearchEnabled === true
		});
		const permalinks = [...new Set(Array.isArray(resolved) ? resolved : [resolved])]
			.filter(url => typeof url === 'string' && url.startsWith('https://soundcloud.com/'))
			.filter(url => url !== failedUrl)
			.slice(0, 2);
		if (permalinks.length === 0) return null;
		await clearDownloadFailed(sessionID, id);
		let position = 0;
		for (const permalink of permalinks) {
			position += 1;
			try {
				logger.info(`Secours SoundCloud public (${position}/${permalinks.length}) pour ${id}`);
				const result = await downloadSoundCloud(
					{ url: permalink, sessionId: String(sessionID), cacheId: String(id) },
					{ musiqDir: MUSIQ_DIR, fullTrackOnly: true },
				);
				// Mémorisé seulement après un téléchargement réussi.
				fallback?.resolutionCache?.record(spotifyTrackIdForSource(song), permalink);
				return result;
			} catch (err) {
				logger.warn(`Source SoundCloud ${position} indisponible pour ${id}: ${err.message}`);
			}
		}
		return null;
	} catch (err) {
		logger.warn('Secours SoundCloud indisponible:', err.message);
		return null;
	}
}

function onceSoundCloudDownload(song, id, sessionID, fallback, dependencies, excludedUrl = null) {
	let attempted = false;
	return async () => {
		if (attempted) return null;
		attempted = true;
		return soundcloudFallbackDownload(song, id, sessionID, fallback, dependencies, excludedUrl);
	};
}

function musicPremiumError() {
	return new Error('Cette vidéo est réservée aux membres YouTube Music Premium');
}

export async function downloadTrackWithSearchFallback(song, id, sessionID, {
	downloadYoutube = download_youtube,
	searchTrack = getYoutubeTrackFromSearch,
	probeYoutubePremium,
	soundcloudFallback = null,
	resolveSoundCloud = resolveSoundCloudTracksForSpotify,
	downloadSoundCloud = downloadSoundCloudTrack
} = {}) {
	const firstId = song.id || song.url;
	const premiumError = musicPremiumError();
	const trySoundCloud = onceSoundCloudDownload(song, id, sessionID, soundcloudFallback,
		{ resolveSoundCloud, downloadSoundCloud });
	async function trySource(source) {
		if (!song.__sourceOverride && song.type === 'youtube' && canTrySoundCloudDownload(id, soundcloudFallback)
			&& probeYoutubePremium && await probeYoutubePremium(source)) {
			const recovered = await trySoundCloud();
			if (recovered) return { result: recovered, usedSoundCloud: true };
			throw premiumError;
		}
		return { result: await downloadYoutube([source, id], sessionID), usedSoundCloud: false };
	}
	try {
		return (await trySource(firstId)).result;
	} catch (err) {
		logger.warn(`Téléchargement initial échoué pour ${id}, fallback recherche YouTube:`, err.message);
		let fallbackTrack = null;
		try {
			fallbackTrack = await searchTrack(song);
		} catch (searchErr) {
			// YouTube search exhausted: the SoundCloud fallback still applies,
			// and this search error stays the one surfaced on its failure.
			const recovered = await trySoundCloud();
			if (recovered) return recovered;
			throw err === premiumError ? err : searchErr;
		}
		if (!fallbackTrack?.id || fallbackTrack.id === firstId) {
			const recovered = await trySoundCloud();
			if (recovered) return recovered;
			throw err;
		}
		let result;
		try {
			const attempt = await trySource(fallbackTrack.id);
			if (attempt.usedSoundCloud) return attempt.result;
			result = attempt.result;
		} catch (secondErr) {
			logger.warn(`Téléchargement fallback YouTube échoué pour ${id}:`, secondErr.message);
			const recovered = await trySoundCloud();
			if (recovered) return recovered;
			throw secondErr;
		}
		try {
			await updatePlaylistTrack(song, fallbackTrack);
		} catch (updateErr) {
			logger.error("Téléchargement fallback OK, mais mise à jour playlist échouée:", updateErr.message);
		}
		return result;
	}
}

export async function download_spotify(arg, sessionID, song = {}, {
	resolveTrack = resolveMusicTrack, downloadYoutube = download_youtube,
	probeYoutubePremium,
	onPremiumAudit = null, soundcloudFallback = null,
	resolveSoundCloud = resolveSoundCloudTracksForSpotify,
	downloadSoundCloud = downloadSoundCloudTrack
} = {}){
	logger.debug("Argument recu: download_spotify", arg[1]);
	const forced = forcedYoutubeSource(song);
	if (forced) {
		// Forced source: no automatic resolution, no playlist rewrite and no
		// silent alternative version; a failure remains a failed download.
		// A premium refusal on a manual source is never audited as such.
		const forcedResult = await downloadYoutube([canonicalWatchUrl(forced), arg[1]], sessionID);
		logSpotifySource(song, forced, 'fichier', 'manuel');
		return forcedResult;
	}
	// Titre Spotify déjà validé par un secours antérieur : le permalink
	// SoundCloud mémorisé est essayé avant toute résolution YouTube (flags
	// et blocage queue/preview identiques ; source manuelle prioritaire
	// ci-dessus). Un échec invalide l'entrée — et l'URL reste exclue du
	// secours de cette opération, sans nouveau lookup.
	let rememberedFailureUrl = null;
	if (canTrySoundCloudDownload(arg[1], soundcloudFallback)) {
		const remembered = await rememberedSoundCloudDownload(song, arg[1], sessionID, soundcloudFallback, { downloadSoundCloud });
		if (remembered?.result) return remembered.result;
		rememberedFailureUrl = remembered?.url ?? null;
	}
	const excludeIds = [];
	const trySoundCloud = onceSoundCloudDownload(song, arg[1], sessionID, soundcloudFallback,
		{ resolveSoundCloud, downloadSoundCloud }, rememberedFailureUrl);
	let sawPremiumError = false;
	let probedPremiumError = null;
	let lastError = null;
	for (let attempt = 0; attempt < 3; attempt++) {
		let track;
		try {
			track = await resolveTrack(song, { excludeIds: [...excludeIds] });
		} catch (err) {
			// Resolver exhausted or failed: the premium flag stays alive for
			// the audit below.
			if (!probedPremiumError || lastError !== probedPremiumError) lastError = err;
			break;
		}
		const source = getYoutubeUrlFromSpotifyTrack(track);
		if (!source || excludeIds.includes(source)) {
			lastError = new Error('Aucune autre correspondance musicale fiable');
			break;
		}
		let result;
		try {
			if (canTrySoundCloudDownload(arg[1], soundcloudFallback) && probeYoutubePremium && await probeYoutubePremium(source)) {
				const recovered = await trySoundCloud();
				if (recovered) return recovered;
				sawPremiumError = true;
				probedPremiumError = musicPremiumError();
				throw probedPremiumError;
			}
			result = await downloadYoutube([source, arg[1]], sessionID);
		} catch (err) {
			if (isPremiumYoutubeError(err)) sawPremiumError = true;
			lastError = err;
			excludeIds.push(source);
			if (attempt === 2) break;
			logger.warn('Source Spotify indisponible, essai d’une autre correspondance YouTube');
			continue;
		}
		logSpotifySource(song, source, 'fichier', 'auto');
		try {
			await updatePlaylistTrack(song, track);
		} catch (err) {
			logger.error("Téléchargement OK, mais mise à jour playlist échouée:", err.message);
		}
		return result;
	}
	// One-shot public SoundCloud fallback once every YouTube alternative is
	// exhausted (premium refusals included; a forced source never reaches
	// this path). A public match serves the same cache slot: no playlist
	// rewrite, and no premium audit since the track is playable again. A
	// skipped or failed fallback preserves the original YouTube error and
	// the audit exactly as before.
	const recovered = await trySoundCloud();
	if (recovered) return recovered;
	// Premium audit: only when at least one YouTube attempt was explicitly
	// premium-blocked AND no YouTube source succeeded. If any attempt
	// succeeded above, this code is never reached. The callback receives
	// only the song metadata — never the stderr, URL amont or sessionId.
	// An audit failure never prevents the skip (the throw below).
	if (sawPremiumError && typeof onPremiumAudit === 'function') {
		try { onPremiumAudit(song); } catch { /* audit is best-effort */ }
	}
	throw lastError || new Error('Aucune correspondance musicale fiable');
}

export function download_youtube(arg, sessionID) {
	const key = downloadKey(sessionID, arg[1]);
	if (activeDownloads.has(key)) return activeDownloads.get(key);
	const operation = performYoutubeDownload(arg, sessionID).finally(() => activeDownloads.delete(key));
	activeDownloads.set(key, operation);
	return operation;
}

async function performYoutubeDownload(arg, sessionID) {
	logger.debug("Argument reçu download_youtube:", arg[1]);
	if (typeof arg[0] !== "string" || arg[0].trim() === "" || arg[0] === "undefined") {
		throw new Error(`URL YouTube invalide: ${arg[0]}`);
	}
		fs.mkdirSync(path.join(MUSIQ_DIR, String(sessionID)), { recursive: true });
	await clearDownloadFailed(sessionID, arg[1]);
	await markDownloadInProgress(sessionID, arg[1]);

	try {
		const result = await new Promise((resolve, reject) => {
			execFile('yt-dlp', youtubeDownloadArgs(arg[0], sessionID, arg[1]), (error, stdout, stderr) => {
				if (stdout) logger.debug(stdout);
				if (stderr) logger.debug(stderr);
				if (error) {
					logger.warn(isPremiumYoutubeError(error)
						? "yt-dlp: source refusée (Music Premium)"
						: "yt-dlp: erreur extracteur");
					reject(error);
					return;
				}
				resolve(stdout);
			});
		});
		return result;
	} finally {
		await clearDownloadInProgress(sessionID, arg[1]);
	}
};

function cacheSourcePath(id, sessionID, musiqDir) {
	const root = path.resolve(musiqDir);
	const sessionRoot = path.resolve(root, String(sessionID));
	if (path.basename(String(sessionID)) !== String(sessionID) || path.dirname(sessionRoot) !== root
		|| path.basename(String(id)) !== String(id) || ['.', '..'].includes(String(id))) throw new Error('Chemin de cache audio invalide');
	return path.join(sessionRoot, `${id}.source.json`);
}

export async function deleteDownloadedTrack(id, sessionID, { musiqDir = MUSIQ_DIR } = {}) {
	const root = path.resolve(musiqDir);
	const sessionRoot = path.resolve(root, String(sessionID));
	const target = path.resolve(sessionRoot, `${String(id)}.mp3`);
	if (path.basename(String(sessionID)) !== String(sessionID)
		|| path.basename(String(id)) !== String(id)
		|| path.dirname(sessionRoot) !== root || path.dirname(target) !== sessionRoot) {
		throw new Error('Chemin de cache audio invalide');
	}
	await fs_promises.rm(target, { force: true });
	await fs_promises.rm(path.join(sessionRoot, `${String(id)}.soundcloud.jpg`), { force: true });
	await fs_promises.rm(cacheSourcePath(id, sessionID, musiqDir), { force: true });
}


export function check_downloaded(id, sessionID) {
	if (
		pendingDownloads.has(downloadKey(sessionID, id))
		|| activeDownloads.has(downloadKey(sessionID, id))
		|| fs.existsSync(path.join(MUSIQ_DIR, String(sessionID), `${id}.mp3`))
	) {
		return true
	}
	else {
		return false
	}
}

export function chargement_video(song, id, sessionID, onPremiumAudit = null, soundcloudFallback = null, probeYoutubePremium) {
	const key = downloadKey(sessionID, id);
	if (pendingDownloads.has(key)) return pendingDownloads.get(key);
	const enqueueDownload = (task) => {
		const pending = downloadQueue.enqueue(task).catch(async (err) => {
			logger.error(`Téléchargement échoué pour ${id}:`, err.message);
			await markDownloadFailed(sessionID, id, err).catch((writeErr) => logger.error(writeErr));
		}).finally(() => pendingDownloads.delete(key));
		pendingDownloads.set(key, pending);
		return pending;
	};

	if (song.type === "spotify") {
		logger.debug("Téléchargement Spotify:", id);
		return enqueueDownload(() => download_spotify([song.url, id], sessionID, song, {
			...(typeof onPremiumAudit === 'function' ? { onPremiumAudit } : {}), probeYoutubePremium,
			soundcloudFallback
		}));
	}
	else if (song.id) {
		logger.debug("Téléchargement depuis l'ID YouTube enregistré");
		return enqueueDownload(() => downloadTrackWithSearchFallback(song, id, sessionID, { soundcloudFallback, probeYoutubePremium }));
	}
	else if (song.type == "youtube") {
		logger.debug("Téléchargement YouTube");
		return enqueueDownload(() => downloadTrackWithSearchFallback(song, id, sessionID, { soundcloudFallback, probeYoutubePremium }));

	}
}
