import fs, { promises as fs_promises } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { LIKED_PLAYLIST, trackLikeKey, spotifyTrackIdForSource, youtubeVideoIdForSource } from '../client-utils.js';
import { readNativeTransition, saveNextResponse } from './native-transitions.js';
import { check_downloaded, chargement_video, deleteDownloadedTrack } from './download.js';
import { normalizePlaylistName } from './stores/store-utils.js';
import { logger } from './logger.js';
import { createRateLimit } from './rate-limit.js';
import { RequestValidationError, validatePlaybackCollection, resolveStoredFile, sanitizeTrackInput, validatePlaylistSelectionPayload } from './validation.js';
import { canonicalSoundCloudTrackUrl, downloadSoundCloudTrack } from './soundcloud-download.js';
import { validSoundCloudMediaUrl } from './soundcloud.js';
import { downloadQueue } from './download-queue.js';
import {
	getUpcomingQueue,
	buildControlledQueue,
	getPlaybackCacheEvictions,
	gestion_ecoute as dequeueNextTrack,
	insertListenNextTrack,
	listen_after as listenAfterQueue,
	order_playlist,
	playbackState,
	popPlaybackQueueTrack,
	preserveListenNextOrder,
	rememberCurrentTrack,
	reorderQueueOrder,
	takePreviousTrack,
	preloadUpcomingSongs as preloadQueueSongs,
	removeSongFromSessionQueue as removeTrackFromSessionQueue,
	syncSessionQueue,
	stablePlaylistTracks
} from './queue.js';

export function registerPlaybackRoutes(app, {
	config, store, firstTrackStreams, playlistAccess, requireAuth, recordAction, sendJsonError,
	recordPremiumAudit = () => {},
	probeYoutubePremium,
	soundCloudResolutionCache = null,
	downloadSoundCloud = downloadSoundCloudTrack
}) {
	const MUSIQ_DIR = config.musiqDir;
	const LOCAL_SONG_DIR = config.localSongDir;
	const AUTH_ENABLED = config.authEnabled;

	// Public SoundCloud fallback for exhausted YouTube downloads: gated here
	// by the explicit download flag, and by the search configuration inside
	// the resolver itself (official credentials or web search). The resolution
	// cache rides along (Spotify → SoundCloud, permalinks publics validés).
	const soundcloudFallback = {
		downloadEnabled: config.soundcloudDownloadEnabled === true,
		enabled: config.soundcloudEnabled === true,
		clientId: config.soundcloudClientId || '',
		clientSecret: config.soundcloudClientSecret || '',
		webSearchEnabled: config.soundcloudWebSearchEnabled === true,
		resolutionCache: soundCloudResolutionCache
	};

	app.post('/playback/unplayable', requireAuth, createRateLimit({ windowMs: 60_000, max: 60 }), async (req, res) => {
		try {
			const { trackId, key, reason } = req.body || {};
			if (!Number.isSafeInteger(trackId) || trackId < 0
				|| !['not_ready', 'play_failed', 'media_error', 'stream_error'].includes(reason)) {
				throw new RequestValidationError('Signalement de lecture invalide');
			}
			const track = validateSessionTrack(req, trackId);
			if (!key || trackLikeKey(track) !== key) throw new RequestValidationError('Ce morceau a changé', 409);
			if (track.type === 'soundcloud') return res.status(204).end(); // téléchargement privé, jamais audité comme YouTube
			await recordAction(req, 'playback.unplayable', 'track', key, {
				title: String(track.title || track.name || 'Titre inconnu').slice(0, 500),
				artist: String(track.artist || '').slice(0, 250),
				type: ['youtube', 'spotify', 'local'].includes(track.type) ? track.type : 'youtube',
				playlist: String(track.__playlist || '').slice(0, 250),
				reason
			});
			res.status(204).end();
		} catch (error) { sendJsonError(res, error, 'Signalement impossible', 500); }
	});

	// Manual track sources are per account and per Spotify track. No stored
	// URL ever reaches a download: only a validated video id does, through the
	// canonical YouTube watch URL rebuilt below.
	const spotifySourceIdPattern = /^[A-Za-z0-9]{22}$/;
	const sourceMutationLimit = createRateLimit({ windowMs: 60_000, max: 30 });
	const canonicalSourceUrl = videoId => `https://www.youtube.com/watch?v=${videoId}`;

	function requireSourceAccount(req) {
		const userId = req.session?.userId ?? null;
		if (userId === null) throw new RequestValidationError('Compte requis', 401);
		return userId;
	}

	function requireSourceTrackId(req) {
		const trackId = String(req.params?.trackId || '');
		if (!spotifySourceIdPattern.test(trackId)) throw new RequestValidationError('Morceau Spotify invalide');
		return trackId;
	}

	app.get('/playback/source/:trackId', requireAuth, async (req, res) => {
		try {
			const userId = requireSourceAccount(req);
			const trackId = requireSourceTrackId(req);
			const sources = await store.getUserSpotifySources(userId);
			const entry = sources[trackId];
			res.set('Cache-Control', 'no-store');
			res.json({ url: entry?.videoId ? canonicalSourceUrl(entry.videoId) : null });
		} catch (error) { sendJsonError(res, error, 'Source du morceau indisponible', 500); }
	});

	// Saving or clearing a source never starts a download or playback.
	app.put('/playback/source/:trackId', requireAuth, sourceMutationLimit, async (req, res) => {
		try {
			const userId = requireSourceAccount(req);
			const trackId = requireSourceTrackId(req);
			const videoId = youtubeVideoIdForSource(req.body?.url);
			if (!videoId) throw new RequestValidationError('Lien YouTube ou YouTube Music invalide');
			const revision = randomUUID();
			await store.setUserSpotifySource(userId, trackId, { videoId, revision });
			res.set('Cache-Control', 'no-store');
			res.json({ url: canonicalSourceUrl(videoId) });
		} catch (error) { sendJsonError(res, error, 'Source du morceau indisponible', 500); }
	});

	app.delete('/playback/source/:trackId', requireAuth, sourceMutationLimit, async (req, res) => {
		try {
			const userId = requireSourceAccount(req);
			const trackId = requireSourceTrackId(req);
			const sources = await store.getUserSpotifySources(userId);
			if (sources[trackId]) {
				// Tombstone: the automatic search resumes with a fresh cache
				// generation, never reusing a forced source's old files.
				await store.setUserSpotifySource(userId, trackId, { videoId: null, revision: randomUUID() });
			}
			res.set('Cache-Control', 'no-store');
			res.json({ url: null });
		} catch (error) { sendJsonError(res, error, 'Source du morceau indisponible', 500); }
	});
	const { playlistItemsForRequest, playlistTracksForRequest, deletePlaylistForRequest } = playlistAccess;

	function streamPrincipal(req) {
		return {
			userId: AUTH_ENABLED ? req.session?.userId : null,
			sessionId: req.sessionID
		};
	}

	function specialStreamResponse(req, record) {
		return {
			mode: "special_stream",
			stream_id: record.id,
			audio_url: `/audio/${record.id}`,
			start_position: record.startPosition,
			status: record.state,
			first_track_next_enabled: record.nextEnabled !== false,
			// Durée totale confirmée du downloader : la barre reste stable
			// dès le remplacement (seek).
			...(Number.isFinite(record.durationSeconds) && record.durationSeconds > 0
				? { duration_seconds: record.durationSeconds } : {}),
			...playbackState(req)
		};
	}

	function delete_youtube(id, sessionId) {
		deleteDownloadedTrack(id, sessionId).catch((error) => {
			logger.error("Erreur suppression musique:", error);
		});
	}

	async function prunePlaybackCache(req) {
		await Promise.all(getPlaybackCacheEvictions(req).map(async id => {
			id = trackCacheId(req, id);
			const filePath = path.join(MUSIQ_DIR, req.sessionID, `${id}.mp3`);
			// Keep unfinished conversions intact; a later transition can prune them.
			if (!fs.existsSync(filePath)
				|| fs.existsSync(path.join(MUSIQ_DIR, req.sessionID, `${id}.downloading`))
				|| fs.existsSync(path.join(MUSIQ_DIR, req.sessionID, `${id}.webm`))) return;
			await fs_promises.rm(filePath, { force: true }).catch(error => {
				logger.warn("Nettoyage du cache audio impossible", { code: error.code });
			});
			await fs_promises.rm(path.join(MUSIQ_DIR, req.sessionID, `${id}.soundcloud.jpg`), { force: true }).catch(error => {
				logger.warn("Nettoyage de la jaquette impossible", { code: error.code });
			});
		}));
	}

	function isDownloadPendingOrDone(id, sessionId) {
		return check_downloaded(id, sessionId)
			|| fs.existsSync(path.join(MUSIQ_DIR, sessionId, `${id}.failed`));
	}

	function preloadUpcomingSongs(req, count = 1) {
		preloadQueueSongs(req, count,
			id => req.session.items?.[id]?.type !== 'soundcloud'
				&& isDownloadPendingOrDone(trackCacheId(req, id), req.sessionID),
			(song, id) => {
				if (req.session.items?.[id]?.type === 'soundcloud') return null;
				// Capture the owner's identity BEFORE the async download task:
				// the mutable session must not be read after the await.
				const premiumOwnerId = req.session?.userId ?? null;
				const premiumTrack = req.session.items?.[id] || null;
				const onPremium = premiumTrack?.type === 'spotify'
					? (scTrack) => recordPremiumAudit(premiumOwnerId, scTrack)
					: null;
				return chargement_video(trackForPlayback(req, id) ?? song, trackCacheId(req, id), req.sessionID, onPremium, soundcloudFallback, probeYoutubePremium);
			});
	}

	// Manual sources are a per-request snapshot of the account attached to
	// this request; nothing is stored on the queue items and a change made
	// from another session is visible on the next request.
	async function ensurePlaybackSources(req) {
		if (req.playbackSources !== undefined) return;
		const userId = req.session?.userId ?? null;
		req.playbackSources = userId === null ? null : await store.getUserSpotifySources(userId);
	}

	// Persisted SoundCloud tracks keep no audio: the session must fetch the
	// audio again into its own private cache before playback. One in-flight
	// attempt per session and cache slot, marked like the other downloads so
	// an interrupted or failed attempt never replays blindly. The scratch
	// cache id is always a fresh UUID, valid for the downloader; the files
	// then take the session cache name the player reads.
	const pendingSoundCloudRebuilds = new Map();

	function ensureSoundCloudDownload(req, trackId) {
		const item = req.session.items?.[trackId];
		if (item?.type !== 'soundcloud' || typeof item.url !== 'string') return false;
		if (config.soundcloudDownloadEnabled !== true
			|| !AUTH_ENABLED || req.session?.userId == null) return false;
		const cacheId = trackCacheId(req, trackId);
		const sessionRoot = path.join(MUSIQ_DIR, req.sessionID);
		if (fs.existsSync(path.join(sessionRoot, `${cacheId}.mp3`))
			|| fs.existsSync(path.join(sessionRoot, `${cacheId}.downloading`))
			|| fs.existsSync(path.join(sessionRoot, `${cacheId}.failed`))) return false;
		const key = `${req.sessionID}:${cacheId}`;
		if (pendingSoundCloudRebuilds.has(key)) return true;
		const attempt = (async () => {
			const downloading = path.join(sessionRoot, `${cacheId}.downloading`);
			await fs_promises.mkdir(sessionRoot, { recursive: true }).catch(() => {});
			await fs_promises.writeFile(downloading, String(Date.now())).catch(() => {});
			try {
				const scratchId = `queue-${randomUUID()}`;
				await downloadQueue.enqueue(() => downloadSoundCloud(
					{ url: canonicalSoundCloudTrackUrl(item.url), sessionId: req.sessionID, cacheId: scratchId },
					{ musiqDir: MUSIQ_DIR }
				));
				const produced = path.join(sessionRoot, `${scratchId}.mp3`);
				if (!fs.existsSync(produced)) throw new Error('SoundCloud audio missing');
				await fs_promises.rename(produced, path.join(sessionRoot, `${cacheId}.mp3`));
				const scratchArtwork = path.join(sessionRoot, `${scratchId}.soundcloud.jpg`);
				if (fs.existsSync(scratchArtwork)) {
					await fs_promises.rename(scratchArtwork, path.join(sessionRoot, `${cacheId}.soundcloud.jpg`)).catch(() => {});
				}
			} catch (error) {
				// One generic marker: upstream details, scratch names and
				// signatures stay in the logs, never in the session folder.
				await fs_promises.writeFile(path.join(sessionRoot, `${cacheId}.failed`),
					'Téléchargement SoundCloud indisponible', 'utf8').catch(() => {});
			} finally {
				await fs_promises.rm(path.join(sessionRoot, `${cacheId}.downloading`), { force: true }).catch(() => {});
				pendingSoundCloudRebuilds.delete(key);
			}
		})();
		pendingSoundCloudRebuilds.set(key, attempt);
		return true;
	}

	// Relais direct SoundCloud: la piste joue par le flux privé premier titre,
	// sans téléchargement anticipé. Les conditions sont cumulatives: piste SC
	// réelle, intégration explicitement active, session authentifiée, et
	// aucun fichier privé déjà prêt (le cache prêt reste prioritaire pour la
	// lecture normale /play). Le flux YouTube dédié au premier titre n'est pas
	// concerné: hasPendingSpecialTrack garde son comportement inchangé.
	function isSoundCloudRelayEligible(req, trackId) {
		const track = req.session.items?.[trackId];
		if (track?.type !== 'soundcloud' || config.soundcloudDownloadEnabled !== true
			|| !AUTH_ENABLED || req.session?.userId == null) return false;
		return !fs.existsSync(path.join(MUSIQ_DIR, req.sessionID, `${trackCacheId(req, trackId)}.mp3`));
	}

	function soundCloudRelayStream(req, trackId, startPosition = 0) {
		if (!Number.isInteger(trackId) || !isSoundCloudRelayEligible(req, trackId)) return null;
		return firstTrackStreams.createStream({
			owner: streamPrincipal(req),
			track: trackForPlayback(req, trackId),
			startPosition,
			nextEnabled: true
		});
	}

	// Temporary tracks can move when a playlist is edited. Their downloads must
	// keep the same filename, including while a conversion is still in flight.
	// A saved manual source adds the entry's revision suffix so an older
	// generation of .mp3/.failed is never reused, tombstone included. Only a
	// server-generated UUID revision ever becomes part of a cache path.
	function trackCacheId(req, id) {
		const queueId = req.session.items?.[id]?.__queueId;
		const base = queueId ? `queue-${queueId}` : id;
		const sources = req.playbackSources;
		if (!sources) return base;
		const revision = sources[spotifyTrackIdForSource(req.session.items?.[id] || null)]?.revision;
		return typeof revision === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(revision)
			? `${base}-${revision}`
			: base;
	}

	// Transient copy built only at the download and private-stream boundaries:
	// the override comes exclusively from this request's authenticated source
	// snapshot. Any raw override field on the stored item is stripped from the
	// copy, so only the valid store lookup can provide the source.
	function trackForPlayback(req, id) {
		const track = req.session.items?.[id];
		if (!track) return track;
		const sources = req.playbackSources;
		const videoId = sources ? sources[spotifyTrackIdForSource(track)]?.videoId : null;
		const copy = { ...track };
		delete copy.__sourceOverride;
		if (videoId && /^[A-Za-z0-9_-]{11}$/.test(videoId)) copy.__sourceOverride = videoId;
		return copy;
	}

	function hasPendingSpecialTrack(req) {
		if (!config.firstTrackSpecialStream || req.session.first_track_special_pending !== true) {
			return false;
		}
		const listOrder = req.session.list_order;
		const items = req.session.items;
		const nextId = Array.isArray(listOrder) ? listOrder.at(-1) : null;
		return Number.isInteger(nextId)
			&& Array.isArray(items)
			&& Boolean(items[nextId])
			&& items[nextId].type !== "local"
			&& items[nextId].type !== "soundcloud";
	}

	function isSpecialTrackRequest(req, trackId) {
		const nextId = Array.isArray(req.session.list_order) ? req.session.list_order.at(-1) : null;
		if (hasPendingSpecialTrack(req) && nextId === trackId) {
			return true;
		}
		return Boolean(firstTrackStreams.findForSession(req.sessionID))
			&& req.session.ecoute_actuelle === trackId;
	}

	function removeSongFromSessionQueue(req, playlist, playlistIndex) {
		removeTrackFromSessionQueue(req, playlist, playlistIndex, delete_youtube);
	}

	async function loadSelectedPlaylistTracks(req) {
		const playlists = req.session.playlists || [];
		const queueTracks = (req.session.items || []).filter(track => track.__queueId && !track.__retained && track.__playlist !== LIKED_PLAYLIST);
		if (playlists.length === 0 && queueTracks.length === 0) {
			throw new Error("Aucune playlist sélectionnée.");
		}

		const tracks = [];
		for (const playlist of playlists) {
			tracks.push(...await playlistTracksForRequest(req, playlist));
		}
		const selected = [...tracks, ...queueTracks];
		if (!req.session.stable_playlist_indices) {
			const previous = new Map((req.session.items || []).filter(item => !item.__removed)
				.map(item => [`${item.__playlist}:${item.__playlistIndex}`, trackLikeKey(item)]));
			// A prepend must not move playback IDs onto another cached audio file.
			req.session.stable_playlist_indices = selected.some(item => {
				const key = `${item.__playlist}:${item.__playlistIndex}`;
				return previous.has(key) && previous.get(key) !== trackLikeKey(item);
			});
		}
		return req.session.stable_playlist_indices
			? stablePlaylistTracks(req.session.items || [], selected)
			: selected;
	}

	async function refreshSessionTracks(req) {
		const tracks = await loadSelectedPlaylistTracks(req);
		syncSessionQueue(req, tracks);
		return tracks;
	}

	async function initializeSession(req, { preserveCache = false } = {}) {
		const randomEnabled = req.session.random === true;
		const sessionId = req.sessionID;
		logger.debug("Nouvelle session créée pour un utilisateur");
		firstTrackStreams.stopForSession(sessionId, "playlist_replaced");
		const sessionMusicDir = path.join(MUSIQ_DIR, sessionId);
		if (!preserveCache) await fs_promises.rm(sessionMusicDir, { recursive: true, force: true });
		await fs_promises.mkdir(sessionMusicDir, { recursive: true });
		req.session.stable_playlist_indices = false;
		req.session.list_order = [];
		req.session.listen_next_range = null;
		req.session.items = [];
		req.session.ecoute_actuelle = null;
		req.session.playback_history = [];
		req.session.playlists = []
		req.session.random = randomEnabled
		req.session.queue_initialized = false;
		delete req.session.playback_collection;
		req.session.first_track_special_pending = config.firstTrackSpecialStream;
		req.session.last_prefetched_transition_id = null;
		req.session.prefetched_transition_ids = [];
	}

	app.post("/playlist_used", requireAuth, async (req, res) => {
		try {
			const { playlists, random } = validatePlaylistSelectionPayload(req.body || {});
			const preservePlayback = req.body.preservePlayback === true
				&& Number.isInteger(req.session.ecoute_actuelle)
				&& Boolean(req.session.items?.[req.session.ecoute_actuelle]);
			if (preservePlayback) {
				// Read and authorize every playlist before changing the active queue.
				const tracks = [];
				for (const playlist of playlists) tracks.push(...await playlistTracksForRequest(req, playlist));
				req.session.items = stablePlaylistTracks(req.session.items, tracks);
				req.session.stable_playlist_indices = true;
				const selectedIds = tracks.map(track => req.session.items.findIndex(item =>
					!item.__retained && item.__playlist === track.__playlist && item.__playlistIndex === track.__playlistIndex));
				req.session.list_order = (typeof random === "boolean" ? random : req.session.random)
					? order_playlist(selectedIds) : selectedIds.reverse();
				req.session.queue_initialized = true;
				req.session.listen_next_range = null;
				req.session.first_track_special_pending = false;
			} else {
				await initializeSession(req);
			}

			logger.debug("Playlist de la session:", playlists);
			req.session.playlists = playlists
			delete req.session.playback_collection;
			if (playlists.includes(LIKED_PLAYLIST)) req.session.stable_playlist_indices = true;
			if (typeof random === "boolean") {
				req.session.random = random
			}
			await recordAction(req, "playlist.selection", "playlist", req.session.playlists.join(","), {
				random: req.session.random === true
			});

			req.session.save(error => {
	            if (error) return res.status(503).json({ error: "Selection non sauvegardée" });
	            res.status(200).json({ preserved: preservePlayback, ...playbackState(req) });
	        });
		} catch (err) {
			sendJsonError(res, err, "Selection de playlist impossible", 400);
		}
	});

	app.post("/delete_playlist", requireAuth, async (req, res) => {
		try {
			const { playlist } = req.body;
			const normalizedPlaylist = normalizePlaylistName(playlist);
			const deletedActivePlaylist = Array.isArray(req.session.playlists)
				&& req.session.playlists.includes(normalizedPlaylist);
			await deletePlaylistForRequest(req, normalizedPlaylist);
			if (deletedActivePlaylist) {
				firstTrackStreams.stopForSession(req.sessionID, "playlist_deleted");
			}
			await recordAction(req, "playlist.delete", "playlist", normalizedPlaylist);

			if (Array.isArray(req.session.playlists)) {
				req.session.playlists = req.session.playlists.filter((item) => item !== normalizedPlaylist);
			}

			if (deletedActivePlaylist) {
				req.session.items = [];
				req.session.list_order = [];
				req.session.listen_next_range = null;
				req.session.ecoute_actuelle = null;
				req.session.queue_initialized = false;
			}

			req.session.save(() => {
				res.json({ message: "Playlist supprimée" });
			});
		} catch (err) {
			logger.error("Erreur delete_playlist:", err);
			res.status(400).json({ error: err.message });
		}
	});

	async function updateRandomMode(req, enabled) {
		if (!req.session.playlists?.length && !req.session.items?.some(track => track.__queueId)) {
			throw new RequestValidationError("Aucune playlist sélectionnée.");
		}
		await refreshSessionTracks(req);
		await ensurePlaybackSources(req);
		if (typeof enabled === "boolean") {
			req.session.random = enabled;
		}
		else {
			req.session.random = !req.session.random;
		}
		if (req.session.random === true){
			preserveListenNextOrder(req, rest => order_playlist(rest));
		}
		else{
			preserveListenNextOrder(req, rest => rest.toSorted((a, b) => req.session.stable_playlist_indices
				? req.session.items[b].__selectionIndex - req.session.items[a].__selectionIndex : b - a));
		}
		if (!hasPendingSpecialTrack(req)) {
			preloadUpcomingSongs(req, 1);
		}
		logger.debug("Ordre de lecture:", req.session.list_order);
		return playbackState(req);
	}

	app.post("/random", requireAuth, async (req, res) => {
		try {
			const enabled = typeof req.body?.enabled === "boolean" ? req.body.enabled : undefined;
			const state = await updateRandomMode(req, enabled);
			req.session.save(() => {
				res.json(state);
			});
		} catch (err) {
			sendJsonError(res, err, "Mode aleatoire impossible a modifier", 400);
		}
	});

	app.get("/random", requireAuth, (_req, res) => {
		res.status(405).json({
			error: "Route modifiee: utilisez POST /random"
		});
	});


	app.get("/play/:trackId", requireAuth, async (req, res) => {
	    const trackId = Number(req.params.trackId);
		if (!Number.isInteger(trackId) || trackId < 0) {
			return res.status(400).send("TrackID invalide");
		}
		const audioHttpDebug = req.query.audio_debug === "1";
		const audioRequestId = audioHttpDebug
			? `play-${trackId}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
			: null;
		const startedAt = Date.now();
		const logAudioHttp = (event, extra = {}) => {
			if (!audioHttpDebug) return;
			logger.info("[AUDIO_HTTP_DIAG]", {
				event,
				timestamp: new Date().toISOString(),
				requestId: audioRequestId,
				trackId,
				elapsedMs: Date.now() - startedAt,
				...extra
			});
		};
		logAudioHttp("REQUEST_START", {
			range: req.get("range") || null,
			userAgent: req.get("user-agent") || null
		});
		res.once("finish", () => logAudioHttp("RESPONSE_FINISH", {
			status: res.statusCode,
			contentType: res.getHeader("content-type") || null,
			contentLength: res.getHeader("content-length") || null
		}));
		res.once("close", () => {
			if (!res.writableFinished) {
				logAudioHttp("CLIENT_CONNECTION_CLOSED", { status: res.statusCode });
			}
		});

		try{
			await ensurePlaybackSources(req);
			const readiness = await getTrackPlaybackReadiness(req, trackId);
			logAudioHttp("READINESS", { status: readiness.status });
			if (readiness.status === "special_stream") {
				return res.status(409).json({
					status: "special_stream",
					error: "Ce titre utilise le flux privé du premier morceau"
				});
			}
			if (readiness.status === "pending") {
				return res.status(202).json({
					status: "pending",
					path: `/play_status/${trackId}`
				});
			}
			if (readiness.status === "failed") {
				return res.status(502).send(readiness.reason);
			}
			res.sendFile(readiness.filePath, (err) => {
				if (err) {
					logAudioHttp("SEND_FILE_ERROR", {
						code: err.code || null,
						message: err.message || String(err),
						headersSent: res.headersSent
					});
					if (res.headersSent) {
						logger.error("Transfer interrupted (EPIPE), headers already sent.");
                        return;
					}

					logger.error("Erreur lors de l'envoi du fichier:", err);
					res.status(500).send("Erreur de lecture");
					return;
				}
				logAudioHttp("SEND_FILE_COMPLETE", { status: res.statusCode });
			});
		}
		    catch (err) {
				logAudioHttp("REQUEST_ERROR", {
					name: err?.name || "Error",
					message: err?.message || String(err)
				});
		        logger.error("Erreur TrackID does not exist:", err);
				if (err instanceof RequestValidationError) {
					return res.status(err.statusCode).send(err.message);
				}
		        res.status(500).send("Erreur TrackID does not exist");
		    }
		});

	// Session-private SoundCloud artwork sidecars. Nginx already proxies
	// ^~ /play/ to this app; the queue id only ever selects a sidecar this
	// session queue still owns, and files are resolved inside the session
	// folder only.
	const soundcloudArtworkIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

	app.get('/play/soundcloud-artwork/:queueId', requireAuth, (req, res) => {
		try {
			const userId = req.session?.userId ?? null;
			if (!AUTH_ENABLED || userId === null) return res.status(401).json({ error: 'Compte requis' });
			const queueId = String(req.params?.queueId || '');
			const owned = Boolean(req.session.items)
				&& req.session.items.some(track => track?.type === 'soundcloud'
					&& track.__queueId === queueId && !track.__removed);
			if (!soundcloudArtworkIdPattern.test(queueId) || !owned) return res.status(404).end();
			const artworkPath = path.join(MUSIQ_DIR, req.sessionID, `queue-${queueId}.soundcloud.jpg`);
			if (!fs.existsSync(artworkPath)) return res.status(404).end();
			res.set('Cache-Control', 'private, no-store');
			res.sendFile(artworkPath, (error) => {
				if (error && !res.headersSent) res.status(404).end();
			});
		} catch {
			// 404 only: the sidecar is private, no storage detail ever leaves.
			res.status(404).end();
		}
	});

	app.get("/playlist", requireAuth, async (req, res) => {
	    try {
			const tracks = await refreshSessionTracks(req);
	        req.session.save(() => {
				res.json(req.session.stable_playlist_indices
					? tracks.flatMap((track, index) => track.__retained ? [] : [{ ...track, __sessionIndex: index }])
						.sort((a, b) => a.__selectionIndex - b.__selectionIndex)
					: tracks)
	        });

	    } catch (err) {
	        logger.error("Erreur playlist:", err);
			if (err.message === "Aucune playlist sélectionnée.") {
				return res.status(400).send(err.message);
			}
	        res.status(500).send("Erreur lors du chargement de la playlist.");
	    }
	});

	app.get("/playback_state", requireAuth, async (req, res) => {
		try {
			if (Array.isArray(req.session.playlists) && req.session.playlists.length > 0) {
				await refreshSessionTracks(req);
			}
			const state = playbackState(req);
			if (req.get("X-YouPlayer-Native") === "1") state.nativePlaybackVersion = 1;
			if (hasPendingSpecialTrack(req)) {
				state.first_track_special_pending = true;
			}
			req.session.save(() => {
				res.json(state);
			});
		} catch (err) {
			logger.error("Erreur playback_state:", err);
			res.status(500).json({ error: "Impossible de charger l'état de lecture." });
		}
	});

	app.post('/account_playback', requireAuth, async (req, res) => {
		try {
			if (!AUTH_ENABLED) return res.status(204).end();
			const { trackId, trackKey, position, playing, repeat, claim = false } = req.body || {};
			if (!Number.isInteger(trackId) || trackId < 0 || typeof trackKey !== 'string'
				|| !Number.isFinite(position) || position < 0 || position > 86400
				|| typeof playing !== 'boolean' || typeof repeat !== 'boolean' || typeof claim !== 'boolean') {
				throw new RequestValidationError('Position de lecture invalide');
			}
			const state = playbackState(req);
			if (state.currentId !== trackId || trackLikeKey(state.current) !== trackKey) {
				return res.status(409).json({ error: 'Le morceau en cours a changé' });
			}
			if (state.current?.type === 'soundcloud') return res.status(204).end(); // téléchargement privé, jamais synchronisé comme YouTube
			const snapshot = {
				position, playing, repeat, random: state.random, sessionId: req.sessionID,
				current: sanitizeTrackInput(state.current),
				queue: getUpcomingQueue(req, 5000).filter(track => track?.type !== 'soundcloud').map(track => sanitizeTrackInput(track)),
				updatedAt: new Date().toISOString()
			};
			const saved = await store.saveAccountPlayback(req.session.userId, snapshot, req.sessionID, claim);
			if (!saved) return res.status(409).json({ error: 'La lecture a été reprise sur un autre appareil', transferred: true });
			res.status(204).end();
		} catch (error) {
			sendJsonError(res, error, 'Sauvegarde de lecture impossible', 400);
		}
	});

	app.post('/account_playback/restore', requireAuth, async (req, res) => {
		try {
			if (!AUTH_ENABLED) return res.status(204).end();
			await ensurePlaybackSources(req);
			const snapshot = await store.claimAccountPlayback(req.session.userId, req.sessionID);
			if (!snapshot) return res.status(204).end();
			const sameTrack = trackLikeKey(playbackState(req).current) === trackLikeKey(snapshot.current);
			const alreadyRestored = req.session.account_playback_restored_at === snapshot.updatedAt && sameTrack;
			if (!alreadyRestored && (snapshot.sessionId !== req.sessionID || !sameTrack)) {
				// Reopening must not delete files that are still downloading in
				// this session or change their cache ids on every page reload.
				await initializeSession(req, { preserveCache: true });
				req.session.items = [snapshot.current, ...snapshot.queue].map(track => ({
					...sanitizeTrackInput(track), __queueId: randomUUID()
				}));
				req.session.ecoute_actuelle = 0;
				req.session.list_order = req.session.items.map((_, index) => index).slice(1).reverse();
				req.session.queue_initialized = true;
				req.session.listen_next_range = null;
				req.session.stable_playlist_indices = true;
				req.session.first_track_special_pending = false;
				req.session.random = snapshot.random === true;
			}
			req.session.account_playback_restored_at = snapshot.updatedAt;
			req.session.first_track_special_pending = false;
			const playback = await prepareResumedPlayback(req, snapshot.position, snapshot.playing);
			req.session.save(error => {
				if (error) return res.status(503).json({ error: 'Reprise non sauvegardée' });
				res.json({ ...playback, resume: {
					position: snapshot.position, playing: snapshot.playing, repeat: snapshot.repeat,
					updatedAt: snapshot.updatedAt
				} });
			});
		} catch (error) {
			sendJsonError(res, error, 'Reprise du compte impossible', 400);
		}
	});

	app.post('/resume_playback', requireAuth, async (req, res) => {
		try {
			await ensurePlaybackSources(req);
			const { trackId, trackKey, position = 0, playing = false } = req.body || {};
			if (!Number.isInteger(trackId) || trackId < 0 || typeof trackKey !== 'string'
				|| !Number.isFinite(position) || position < 0 || position > 86400 || typeof playing !== 'boolean') {
				throw new RequestValidationError('Reprise invalide');
			}
			const state = playbackState(req);
			if (state.currentId !== trackId || trackLikeKey(state.current) !== trackKey) {
				return res.status(409).json({ error: 'Le morceau en cours a changé' });
			}
			res.json(await prepareResumedPlayback(req, position, playing));
		} catch (error) {
			sendJsonError(res, error, 'Reprise impossible', 400);
		}
	});

	async function changeSong(req, res, previous = false) {
	    try {
	        await ensurePlaybackSources(req);
	        const transition = readNativeTransition(req);
	        if (transition?.receipt) return res.json(transition.receipt.data);
	        if (transition && transition.previous !== String(req.session.ecoute_actuelle ?? null)) {
	            return res.status(409).json({ error: "La file a changé", ...playbackState(req) });
	        }
			if (previous) {
				if (req.session.playlists?.length) await refreshSessionTracks(req);
				if (playbackState(req).previousId === null) {
					return res.status(409).json({ error: "Aucune musique précédente", ...playbackState(req) });
				}
			}
			const activeSpecialStream = firstTrackStreams.findForSession(req.sessionID);
			if (!previous && activeSpecialStream && activeSpecialStream.nextEnabled === false && transition?.reason !== "ended" && req.query.reason !== "select") {
	            return saveNextResponse(req, res, specialStreamResponse(req, activeSpecialStream), transition);
	        }
			if (activeSpecialStream) {
				if (transition?.reason === "ended") firstTrackStreams.finishStream(activeSpecialStream.id, "client_finished");
	            else firstTrackStreams.stopStream(activeSpecialStream.id, "next");
			}
			// Un titre suivant change de morceau : la référence TTL de l'ancien
			// flux n'est plus seekable, même sans flux actif.
			firstTrackStreams.invalidateReference?.(req.sessionID);
			if (Array.isArray(req.session.playlists) && req.session.playlists.length > 0) {
				await refreshSessionTracks(req);
			}
	        const items = req.session.items;
			logger.debug("Items session:", items);
			const list_order = req.session.list_order;
			if (!Array.isArray(items) || !Array.isArray(list_order) || (!previous && list_order.length === 0)) {
				return res.status(400).send("Aucune chanson dans la file d'attente.");
			}
			const previousId = previous ? takePreviousTrack(req) : null;
			if (previous && previousId === null) {
				return res.status(409).json({ error: "Aucune musique précédente", ...playbackState(req) });
			}
			const isFirstTrack = req.session.first_track_special_pending === true;
			const firstTrackId = isFirstTrack ? list_order.at(-1) : null;
			const firstTrack = Number.isInteger(firstTrackId) ? items[firstTrackId] : null;
			const useSpecialStream = Boolean(hasPendingSpecialTrack(req)
				&& isFirstTrack
				&& firstTrack);
			req.session.first_track_special_pending = false;
			const id = previous ? previousId : useSpecialStream
				? popPlaybackQueueTrack(req)
				: gestion_ecoute(req);
			if (!previous) rememberCurrentTrack(req);
			if (useSpecialStream) {
				preloadUpcomingSongs(req, 1);
			}
			logger.debug("Item lu:", items[id]);
	        req.session.ecoute_actuelle = id;
			await prunePlaybackCache(req);
			// The first private stream does not otherwise create a reusable audio file.
			if (useSpecialStream) listen_after(req, id);
			const specialStream = useSpecialStream
				? firstTrackStreams.createStream({
					owner: streamPrincipal(req),
					track: trackForPlayback(req, id),
					nextEnabled: config.firstTrackSpecialNext
				})
				: null;
			// Relais direct SoundCloud: choisi avant toute évaluation de fichier,
			// il ne déclenche ni getTrackPlaybackReadiness ni listen_after.
			const scRelay = specialStream ? null : soundCloudRelayStream(req, id);
			const readiness = specialStream || scRelay ? null : await getTrackPlaybackReadiness(req, id);
			// SoundCloud never enters the private first-track stream: its audio
			// lives in the session cache once re-downloaded, the client polls.
			const pendingPlaybackStream = !specialStream && !scRelay && readiness.status === "pending"
				&& req.session.items?.[id]?.type !== 'soundcloud'
				? firstTrackStreams.createStream({
					owner: streamPrincipal(req),
					track: trackForPlayback(req, id),
					nextEnabled: true
				})
				: null;

	        const response = specialStream || scRelay || pendingPlaybackStream
	            ? specialStreamResponse(req, specialStream || scRelay || pendingPlaybackStream)
	            : {
	                mode: "normal", "0": id, "1": `/play/${id}`, path: `/play/${id}`,
	                ...playbackState(req)
	            };
	        saveNextResponse(req, res, response, transition);

	    } catch (err) {
	        logger.error("Erreur next_song:", err);
	        res.status(err.statusCode || 500).send("Erreur de lecture next_song");
	    }
	}

	app.get("/next_song", requireAuth, (req, res) => changeSong(req, res));
	app.post("/previous_song", requireAuth, (req, res) => changeSong(req, res, true));

	app.post("/prefetched_next", requireAuth, async (req, res) => {
		try {
			await ensurePlaybackSources(req);
			const transitionId = String(req.body?.transitionId || "");
			const expectedTrackId = Number(req.body?.expectedTrackId);
			const previousTrackId = req.body?.previousTrackId === null
				? null
				: Number(req.body?.previousTrackId);
			if (!/^[a-zA-Z0-9-]{8,100}$/.test(transitionId)
				|| !Number.isInteger(expectedTrackId)
				|| (previousTrackId !== null && !Number.isInteger(previousTrackId))) {
				throw new RequestValidationError("Transition de lecture invalide");
			}

			if (Array.isArray(req.session.playlists) && req.session.playlists.length > 0) {
				await refreshSessionTracks(req);
			}
			if (!Array.isArray(req.session.items) || !Array.isArray(req.session.list_order)) {
				throw new RequestValidationError("Aucune playlist sélectionnée.");
			}

			const completedTransitionIds = Array.isArray(req.session.prefetched_transition_ids)
				? req.session.prefetched_transition_ids
				: [];
			if (!completedTransitionIds.includes(transitionId)
				&& req.session.last_prefetched_transition_id !== transitionId) {
				const currentTrackId = Number.isInteger(req.session.ecoute_actuelle)
					? req.session.ecoute_actuelle
					: null;
				const nextTrackId = req.session.list_order.at(-1);
				if (currentTrackId !== previousTrackId || nextTrackId !== expectedTrackId) {
					return res.status(409).json({
						error: "La file de lecture a changé",
						...playbackState(req)
					});
				}

				const activeSpecialStream = firstTrackStreams.findForSession(req.sessionID);
				if (activeSpecialStream) {
					firstTrackStreams.stopStream(activeSpecialStream.id, "prefetched_next");
				}
				// Transition préchargée : la référence TTL de l'ancien flux part.
				firstTrackStreams.invalidateReference?.(req.sessionID);

				const advancedTrackId = gestion_ecoute(req);
				if (advancedTrackId !== expectedTrackId) {
					throw new Error("Transition préchargée incohérente");
				}
				rememberCurrentTrack(req);
				req.session.ecoute_actuelle = advancedTrackId;
				await prunePlaybackCache(req);
				req.session.last_prefetched_transition_id = transitionId;
				req.session.prefetched_transition_ids = [
					...completedTransitionIds,
					transitionId
				].slice(-20);
			}

			req.session.save(() => {
				res.json({ mode: "normal", ...playbackState(req) });
			});
		} catch (err) {
			sendJsonError(res, err, "Transition de lecture impossible", 400);
		}
	});

	// Réordonnancement manuel de la file (issue #48) : positions 0-based de
	// la file AFFICHÉE (20 premiers), snapshot des ids affichés + currentId
	// pour la cohérence (409 si la file a changé) ; le courant n'est jamais
	// déplacé ; un vrai déplacement efface le range « Lire ensuite » (ordre
	// explicite) ; l'ordre précédent est restauré si la sauvegarde échoue.
	app.post('/queue/reorder', requireAuth, async (req, res) => {
		try {
			const { from, to, currentId } = req.body || {};
			const snapshot = Array.isArray(req.body?.snapshot) ? req.body.snapshot : null;
			// Validation 400 AVANT toute comparaison de fraîcheur : bornes,
			// snapshot et déplacement non nul ; currentId null accepté (file
			// sans courant).
			if (!Number.isInteger(from) || from < 0 || !Number.isInteger(to) || to < 0
				|| from === to
				|| (currentId !== null && (!Number.isInteger(currentId) || currentId < 0))
				|| !snapshot || snapshot.length === 0 || snapshot.length > 20
				|| !snapshot.every(id => Number.isInteger(id) && id >= 0)
				|| from >= snapshot.length || to >= snapshot.length) {
				throw new RequestValidationError('Réordonnancement invalide');
			}
			if (Array.isArray(req.session.playlists) && req.session.playlists.length > 0) {
				await refreshSessionTracks(req);
			}
			if (!Array.isArray(req.session.items) || !Array.isArray(req.session.list_order)) {
				throw new RequestValidationError('Aucune playlist sélectionnée.');
			}
			const state = playbackState(req);
			// Cohérence affichée : la file affichée du serveur doit correspondre
			// EXACTEMENT au snapshot (20 par défaut, pas de troncature à la
			// longueur demandée) — mapping par positions valides du list_order
			// (jamais une recherche par id, les doublons existent) ; le courant
			// ne bouge jamais.
			const displayed = getUpcomingQueue(req).map(track => track.__sessionIndex);
			if (state.currentId !== currentId
				|| displayed.length !== snapshot.length
				|| displayed.some((id, index) => id !== snapshot[index])) {
				return res.status(409).json({ error: 'La file de lecture a changé', ...state });
			}
			const order = reorderQueueOrder(req.session.list_order, from, to,
				id => Number.isInteger(id) && req.session.items[id], snapshot.length);
			if (!order) throw new RequestValidationError('Réordonnancement invalide');
			const previousOrder = req.session.list_order;
			const previousRange = req.session.listen_next_range;
			req.session.list_order = order;
			req.session.listen_next_range = null;
			req.session.save(error => {
				if (error) {
					req.session.list_order = previousOrder;
					req.session.listen_next_range = previousRange;
					return res.status(503).json({ error: 'Réordonnancement non sauvegardé' });
				}
				res.json({ first_track_special_pending: hasPendingSpecialTrack(req), ...playbackState(req) });
			});
		} catch (err) {
			sendJsonError(res, err, 'Réordonnancement impossible', 400);
		}
	});

	app.get("/audio/:streamId/status", requireAuth, (req, res) => {
		// Flux actif : ownership strict (403 si un flux ACTIF existe et n'est
		// pas à cet utilisateur) ; sinon la référence TTL d'un flux fini
		// (durée seulement) via le helper séparé — /audio et /stop intacts.
		const active = firstTrackStreams.getStream(req.params.streamId);
		if (active && !firstTrackStreams.isOwner(active, streamPrincipal(req))) {
			return res.status(403).json({ error: "Ce flux appartient à un autre utilisateur" });
		}
		const status = firstTrackStreams.streamStatus(req.params.streamId, streamPrincipal(req));
		if (!status) {
			return res.status(404).json({ error: "Flux introuvable ou expiré" });
		}
		res.json({ state: status.state,
			// Durée totale réelle du flux (extraite du vrai downloader,
			// publiée à l'audio) — additive et seulement quand connue.
			...(Number.isFinite(status.durationSeconds) && status.durationSeconds > 0
				? { duration_seconds: status.durationSeconds } : {}) });
	});

	app.post("/audio/:streamId/stop", requireAuth, (req, res) => {
		// Stop explicite sur une référence TTL finie (même id + owner) : la
		// référence part — jamais celle d'un autre flux/id.
		firstTrackStreams.stopFinishedStream?.(req.params.streamId, streamPrincipal(req));
		const stream = firstTrackStreams.getStream(req.params.streamId);
		if (!stream) {
			return res.status(204).end();
		}
		if (!firstTrackStreams.isOwner(stream, streamPrincipal(req))) {
			return res.status(403).json({ error: "Ce flux appartient à un autre utilisateur" });
		}
		const reason = String(req.body?.reason || "stop");
		if (reason === "finished") {
			firstTrackStreams.finishStream(stream.id, "client_finished");
		} else if (reason === "error") {
			firstTrackStreams.failStream(stream.id, "client_error");
		} else {
			firstTrackStreams.stopStream(stream.id, reason);
		}
		res.status(204).end();
	});

	app.post("/audio/:streamId/seek", requireAuth, async (req, res) => {
		try {
			// Aucun track/URL client : le serveur réutilise la source épinglée
			// du flux (le downloader qui a émis l'audio). Position nombre
			// strictement typé, bornée ; source confirmée obligatoire.
			const position = req.body?.position;
			if (typeof position !== "number" || !Number.isFinite(position)
				|| position < 0 || position > 86400) {
				throw new RequestValidationError('Position de seek invalide');
			}
			const playback = firstTrackStreams.seekStream(
				req.params.streamId, streamPrincipal(req), position);
			if (!playback) {
				throw new RequestValidationError('Seek indisponible pour ce flux', 409);
			}
			res.json(specialStreamResponse(req, playback));
		} catch (err) {
			sendJsonError(res, err, 'Seek impossible', 400);
		}
	});

	app.get("/audio/:streamId", requireAuth, async (req, res) => {
		const stream = firstTrackStreams.getStream(req.params.streamId);
		if (!stream) {
			return res.status(404).json({ error: "Flux introuvable ou expiré" });
		}
		if (!firstTrackStreams.isOwner(stream, streamPrincipal(req))) {
			return res.status(403).json({ error: "Ce flux appartient à un autre utilisateur" });
		}

		try {
			res.setHeader("Content-Type", "audio/mpeg");
			res.setHeader("Cache-Control", "private, no-store");
			res.setHeader("X-Content-Type-Options", "nosniff");
			await firstTrackStreams.openStream(stream.id, streamPrincipal(req), res);
		} catch (err) {
			if (res.headersSent) {
				res.destroy(err);
				return;
			}
			sendJsonError(res, err, "Flux audio indisponible", 502);
		}
	});

	function gestion_ecoute(req) {
		return dequeueNextTrack(req, preloadUpcomingSongs);
	}


    function listen_after(req, id) {
		if (req.session.items?.[id]?.type === 'soundcloud') {
			// Lecture SoundCloud par le relais direct: aucun re-téléchargement
			// anticipé ici; le chemin fichier /play reste le seul à déclencher
			// un téléchargement de compatibilité.
			return;
		}
		// Capture the owner's identity BEFORE the async download task.
		const premiumOwnerId = req.session?.userId ?? null;
		listenAfterQueue(req, id,
			trackId => isDownloadPendingOrDone(trackCacheId(req, trackId), req.sessionID),
			(song, trackId) => {
				const premiumTrack = req.session.items?.[trackId] || null;
				const onPremium = premiumTrack?.type === 'spotify'
					? (scTrack) => recordPremiumAudit(premiumOwnerId, scTrack)
					: null;
				return chargement_video(trackForPlayback(req, trackId) ?? song, trackCacheId(req, trackId), req.sessionID, onPremium, soundcloudFallback, probeYoutubePremium);
			});
	}

	async function prepareResumedPlayback(req, position, playing) {
		firstTrackStreams.stopForSession(req.sessionID, 'resume_playback');
		// Reprise SoundCloud: si la lecture doit repartir, le relais direct
		// reprend à la position demandée; un éventuel marqueur d'échec ne
		// concerne que le chemin fichier et ne l'empêche pas.
		const relay = playing ? soundCloudRelayStream(req, req.session.ecoute_actuelle, position) : null;
		if (relay) return specialStreamResponse(req, relay);
		await retryResumedTrack(req);
		const id = req.session.ecoute_actuelle;
		const readiness = await getTrackPlaybackReadiness(req, id);
		if (playing && readiness.status === 'pending' && req.session.items?.[id]?.type !== 'soundcloud') {
			return specialStreamResponse(req, firstTrackStreams.createStream({
				owner: streamPrincipal(req), track: trackForPlayback(req, id),
				startPosition: position, nextEnabled: true
			}));
		}
		return playbackState(req);
	}

	async function retryResumedTrack(req) {
		const id = req.session.ecoute_actuelle;
		if (!Number.isInteger(id)) return;
		if (req.session.items?.[id]?.type === 'local') return;
		// Reopening is an explicit retry; polling must keep the failure marker
		// so an unavailable remote track cannot enqueue endlessly. SoundCloud
		// follows the same retry: the marker clears here and the private
		// session download starts again through listen_after.
		await fs_promises.rm(path.join(MUSIQ_DIR, req.sessionID, `${trackCacheId(req, id)}.failed`), { force: true });
		listen_after(req, id);
	}

	function validateSessionTrack(req, trackId) {
		if (!Array.isArray(req.session.items) || !req.session.items[trackId]) {
			throw new RequestValidationError("TrackID does not exist", 404);
		}
		return req.session.items[trackId];
	}

	async function getTrackPlaybackReadiness(req, trackId) {
		if (
			Array.isArray(req.session.playlists)
			&& req.session.playlists.length > 0
			&& (!Array.isArray(req.session.items) || req.session.items.length === 0)
		) {
			await refreshSessionTracks(req);
		}
		const track = validateSessionTrack(req, trackId);
		if (track.type === "soundcloud") {
			// Le flux direct ouvert prime sur tout chemin fichier: les polls
			// /play et /play_status ne relancent jamais un second téléchargement
			// pendant que le relais vit pour cette piste courante.
			if (isSpecialTrackRequest(req, trackId)) {
				return { status: "special_stream" };
			}
			// Cache privé : audio re-téléchargé dans la session avant lecture ;
			// piste prête, échec générique, ou re-téléchargement déclenché.
			const cacheId = trackCacheId(req, trackId);
			const sessionRoot = path.join(MUSIQ_DIR, req.sessionID);
			const filePath = path.join(sessionRoot, `${cacheId}.mp3`);
			if (fs.existsSync(filePath)) {
				return { status: "ready", filePath };
			}
			if (fs.existsSync(path.join(sessionRoot, `${cacheId}.failed`))) {
				return { status: "failed", reason: "Téléchargement SoundCloud indisponible" };
			}
			if (fs.existsSync(path.join(sessionRoot, `${cacheId}.downloading`))) {
				return { status: "pending" };
			}
			if (ensureSoundCloudDownload(req, trackId)) {
				return { status: "pending" };
			}
			return { status: "failed", reason: "Téléchargement SoundCloud indisponible" };
		}
		if (isSpecialTrackRequest(req, trackId)) {
			return { status: "special_stream" };
		}
		if (track.type === "local") {
			const filePath = resolveStoredFile(LOCAL_SONG_DIR, track.url);
			if (!fs.existsSync(filePath)) {
				return {
					status: "failed",
					reason: "Fichier local introuvable"
				};
			}
			return {
				status: "ready",
				filePath
			};
		}

		const cacheId = trackCacheId(req, trackId);
		const realPath = path.join(MUSIQ_DIR, req.sessionID, `${cacheId}.mp3`);
		const webmPath = path.join(MUSIQ_DIR, req.sessionID, `${cacheId}.webm`);
		const failedPath = path.join(MUSIQ_DIR, req.sessionID, `${cacheId}.failed`);

		if (fs.existsSync(failedPath)) {
			const reason = await fs_promises.readFile(failedPath, "utf8").catch(() => "Téléchargement impossible");
			return {
				status: "failed",
				reason
			};
		}

		if (fs.existsSync(realPath) && !fs.existsSync(webmPath)) {
			return {
				status: "ready",
				filePath: realPath
			};
		}

		listen_after(req, trackId);
		return {
			status: "pending"
		};
	}

	app.get("/play_status/:trackId", requireAuth, async (req, res) => {
		const trackId = Number(req.params.trackId);
		if (!Number.isInteger(trackId) || trackId < 0) {
			return res.status(400).json({ error: "TrackID invalide" });
		}

		try {
			await ensurePlaybackSources(req);
			const readiness = await getTrackPlaybackReadiness(req, trackId);
			if (readiness.status === "special_stream") {
				return res.status(409).json({
					status: "special_stream",
					error: "Ce titre utilise le flux privé du premier morceau"
				});
			}
			if (readiness.status === "failed") {
				return res.status(502).json({
					status: "failed",
					error: readiness.reason
				});
			}
			res.status(readiness.status === "ready" ? 200 : 202).json({
				status: readiness.status,
				path: readiness.status === "ready" ? `/play/${trackId}` : null
			});
		} catch (err) {
			if (err instanceof RequestValidationError) {
				return res.status(err.statusCode).json({ error: err.message });
			}
			logger.error("Erreur play_status:", err);
			res.status(500).json({ error: "Statut de lecture indisponible" });
		}
	});



	function playbackCollectionIds(req, tracks) {
		const used = new Set();
		return tracks.map(track => {
			const matches = (item, index) => !used.has(index) && !item.__removed && (
				track.__playlist
					? (item.__playlist === track.__playlist && item.__playlistIndex === track.__playlistIndex)
						|| (item.__sourcePlaylist === track.__playlist && item.__sourcePlaylistIndex === track.__playlistIndex)
						|| (item.__queueId && !item.__playlist && !item.__sourcePlaylist && trackLikeKey(item) === trackLikeKey(track))
					: trackLikeKey(item) === trackLikeKey(track));
			const current = req.session.ecoute_actuelle;
			let id = Number.isInteger(current) && req.session.items[current] && matches(req.session.items[current], current)
				? current : req.session.items.findIndex(matches);
			if (id < 0) {
				id = req.session.items.length;
				const queued = { ...track, __queueId: randomUUID(), __retained: false };
				if (track.__playlist) {
					queued.__sourcePlaylist = track.__playlist;
					queued.__sourcePlaylistIndex = track.__playlistIndex;
				}
				delete queued.__playlist;
				delete queued.__playlistIndex;
				delete queued.__selectionIndex;
				req.session.items.push(queued);
			}
			used.add(id);
			return id;
		});
	}

	// SoundCloud metadata insertion: the track joins the queue without any
	// download here. Playback later follows the direct relay stream, or the
	// private cache file for compatibility clients; no per-add queue slot,
	// no session download reservation, nothing to clean up on failure.
	async function addSoundCloudTrack(req, res) {
		if (config.soundcloudDownloadEnabled !== true) {
			throw new RequestValidationError('Téléchargement SoundCloud désactivé', 503);
		}
		const userId = req.session?.userId ?? null;
		if (!AUTH_ENABLED || userId === null) throw new RequestValidationError('Compte requis', 401);
		const body = req.body || {};
		if (body.arg !== undefined || body.playlist !== undefined || body.collection !== undefined
			|| body.index !== undefined || body.key !== undefined || body.collectionIndex !== undefined
			|| (body.enqueue !== undefined && typeof body.enqueue !== 'boolean')
			|| body.controlled !== undefined) {
			throw new RequestValidationError('Chanson SoundCloud invalide', 400);
		}
		const enqueue = body.enqueue === true;
		let permalink;
		try {
			permalink = canonicalSoundCloudTrackUrl(String(body.song?.url ?? ''));
		} catch {
			throw new RequestValidationError('Chanson SoundCloud invalide', 400);
		}
		const title = typeof body.song?.title === 'string' && body.song.title.trim()
			? body.song.title.trim().slice(0, 500)
			: 'Titre SoundCloud';
		const artist = typeof body.song?.artist === 'string' ? body.song.artist.trim().slice(0, 250) : '';
		// The public cover is display-only and strictly CDN-validated; the
		// internal marker keeps it available for playlist and liked
		// persistence through the sanitizing path.
		const publicArtwork = validSoundCloudMediaUrl(body.song?.albumCoverURL) ?? '';

		const sessionID = req.sessionID;
		const uuid = randomUUID();
		try {
			// The insertion stays short, but the account and session are still
			// re-checked before any session mutation.
			if (res.destroyed) throw new RequestValidationError('Requête abandonnée', 409);
			await new Promise((resolve, reject) => req.session.reload(error => (
				error ? reject(new RequestValidationError('Session non rechargée', 409)) : resolve()
			)));
			const user = await store.findUserById(userId);
			if (res.destroyed) throw new RequestValidationError('Requête abandonnée', 409);
			if (req.sessionID !== sessionID || req.session.userId !== userId
				|| !user || (Number(req.session.authVersion) || 0) !== (Number(user.authVersion) || 0)
				|| user.role === 'admin') {
				throw new RequestValidationError('Session ou compte changé', 409);
			}
			if (req.session.playlists?.length) {
				await refreshSessionTracks(req);
			} else if (!Array.isArray(req.session.items)) {
				await initializeSession(req, { preserveCache: true });
			}
			if (!Array.isArray(req.session.list_order) || !Array.isArray(req.session.items)) {
				throw new RequestValidationError("Aucune playlist sélectionnée.");
			}
			const id = req.session.items.length;
			// Metadata only: type, canonical permalink, display fields, public
			// cover and queue id. No session file is expected at this point.
			req.session.items.push({
				type: 'soundcloud', url: permalink, title, artist, __queueId: uuid,
				...(publicArtwork ? { albumCoverURL: publicArtwork } : {}),
				__publicArtwork: publicArtwork
			});
			// "Lire ensuite" keeps the listen-next range consistent; the
			// insertion position is captured so a failed save rolls it back.
			let listenNextAt = -1;
			if (enqueue) {
				insertListenNextTrack(req, id);
				listenNextAt = req.session.listen_next_range?.start ?? req.session.list_order.length - 1;
			} else {
				req.session.list_order.push(id);
			}
			req.session.queue_initialized = true;

			const saved = await new Promise(resolve => req.session.save(error => resolve(!error)));
			if (!saved) {
				req.session.items.pop();
				if (listenNextAt >= 0) {
					req.session.list_order.splice(listenNextAt, 1);
					const range = req.session.listen_next_range;
					if (range) {
						range.count -= 1;
						if (range.count <= 0) req.session.listen_next_range = null;
					}
				} else {
					req.session.list_order.pop();
				}
				throw new RequestValidationError("File d'attente non sauvegardée", 503);
			}
			if (!res.destroyed) {
				res.json({
					message: "Chanson SoundCloud ajoutée à la file d'attente.",
					...playbackState(req),
					first_track_special_pending: hasPendingSpecialTrack(req)
				});
			}
		} catch (error) {
			throw error;
		}
	}

	app.post("/add_song_ecoute", requireAuth, async (req, res) => {
		try {
			if (req.body?.song?.type === 'soundcloud') return await addSoundCloudTrack(req, res);
			await ensurePlaybackSources(req);
			const { arg, song, playlist, index, key, controlled, collection, collectionIndex, enqueue } = req.body || {};
			if (controlled !== undefined && typeof controlled !== 'boolean') throw new RequestValidationError('Lecture invalide.');
			if (enqueue !== undefined && typeof enqueue !== 'boolean') throw new RequestValidationError('Lecture invalide.');
			const remoteTracks = collection === undefined ? null : validatePlaybackCollection(collection, collectionIndex);
			if (remoteTracks && (playlist !== undefined || arg !== undefined)) throw new RequestValidationError('Collection invalide.');
			let track = song === undefined ? null : sanitizeTrackInput(song, { allowLocal: false });
			if (remoteTracks && track && trackLikeKey(track) !== trackLikeKey(remoteTracks[collectionIndex])) {
				throw new RequestValidationError('Le morceau a changé', 409);
			}
			if (remoteTracks) track = remoteTracks[collectionIndex];
			let previewTracks = null;
			if (playlist !== undefined) {
				if (track || arg !== undefined || !Number.isInteger(index) || index < 0) throw new RequestValidationError('Chanson invalide.');
				previewTracks = controlled === true ? await playlistTracksForRequest(req, normalizePlaylistName(playlist)) : null;
				track = (previewTracks || await playlistItemsForRequest(req, normalizePlaylistName(playlist)))[index];
				if (!track) throw new RequestValidationError('Chanson introuvable.', 404);
				if (!key || key !== trackLikeKey(track)) throw new RequestValidationError('Le morceau a changé', 409);
			}
			if (req.session.playlists?.length) await refreshSessionTracks(req);
			else if (track && !Array.isArray(req.session.items)) await initializeSession(req);
			if (!Array.isArray(req.session.list_order) || !Array.isArray(req.session.items)) {
				throw new RequestValidationError("Aucune playlist sélectionnée.");
			}
			let id = Number(arg);
			let collectionIds = null;
			if (remoteTracks || previewTracks) {
				collectionIds = playbackCollectionIds(req, remoteTracks || previewTracks);
				id = collectionIds[remoteTracks ? collectionIndex : index];
				req.session.stable_playlist_indices = true;
			} else if (playlist !== undefined) {
				id = req.session.items.length;
				const queued = { ...track, __queueId: randomUUID() };
				delete queued.__playlist;
				delete queued.__playlistIndex;
				req.session.items.push(queued);
				req.session.queue_initialized = true;
			} else if (track) {
				id = req.session.items.findIndex(item => item.__queueId && trackLikeKey(item) === trackLikeKey(track));
				if (id === -1) {
					id = req.session.items.length;
					req.session.items.push({ ...track, __queueId: randomUUID() });
				}
				req.session.queue_initialized = true;
			}
			if (!Number.isInteger(id)) throw new RequestValidationError('Chanson invalide.');
			if (!req.session.items[id]) throw new RequestValidationError('Chanson introuvable.', 404);
			if (controlled === true && !track) {
				collectionIds = req.session.items[id].__playlist && !req.session.items[id].__retained
					? req.session.items.map((item, index) => ({ item, index }))
						.filter(({ item }) => item.__playlist && !item.__retained && !item.__removed)
						.sort((a, b) => (a.item.__selectionIndex ?? a.index) - (b.item.__selectionIndex ?? b.index))
						.map(({ index }) => index)
					: (req.session.playback_collection || []).filter(index => req.session.items[index] && !req.session.items[index].__removed);
				if (!collectionIds.includes(id)) collectionIds = null;
			}
			if (collectionIds) {
				req.session.stable_playlist_indices = true;
				req.session.list_order = buildControlledQueue(collectionIds, id, controlled === true ? req.session.ecoute_actuelle : null);
				req.session.listen_next_range = null;
				req.session.playback_collection = collectionIds;
				req.session.queue_initialized = true;
				req.session.random = false;
				const selected = new Set(collectionIds);
				for (const [index, item] of req.session.items.entries()) {
					if (item.__queueId && item.__playlist !== LIKED_PLAYLIST) item.__retained = !selected.has(index);
				}
			} else if (enqueue === true) {
				insertListenNextTrack(req, id);
			} else req.session.list_order.push(id);
			const pending = hasPendingSpecialTrack(req);
			if (!pending) listen_after(req, id);
			req.session.save(error => {
				if (error) return res.status(503).json({ error: "File d'attente non sauvegardée" });
				res.json({
					message: "Chanson ajoutée à la file d'attente.",
					...playbackState(req),
					first_track_special_pending: pending
				});
			});
		} catch (error) {
			sendJsonError(res, error, "Ajout à la file impossible", 400);
		}
	});


	return { validateSessionTrack, removeSongFromSessionQueue, refreshSessionTracks };
}
