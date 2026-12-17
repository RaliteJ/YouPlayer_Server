import { randomUUID } from "crypto";
import { spawn } from "child_process";
import { YOUTUBE_CHANNEL_MATCH_FILTER } from "./media-utils.js";
import { canonicalSoundCloudTrackUrl } from "./soundcloud-download.js";
import { spotifyTrackIdForSource } from "../client-utils.js";

export const FIRST_TRACK_STREAM_STATES = Object.freeze({
	STARTING: "starting",
	PLAYING: "playing",
	STOPPED: "stopped",
	FINISHED: "finished",
	ERROR: "error"
});

function clearTimer(timer) {
	if (timer) clearTimeout(timer);
}

function normalizePrincipal(principal = {}) {
	return {
		userId: principal.userId === undefined || principal.userId === null
			? null
			: String(principal.userId),
		sessionId: String(principal.sessionId || "")
	};
}

export function createFirstTrackStreamManager({
	resolveSource,
	resolveSoundCloudFallback,
	youtubePremiumProbe,
	onPremiumDetected,
	soundCloudResolutionCache = null,
	logger,
	spawnProcess = spawn,
	createId = randomUUID,
	ytDlpCommand = "yt-dlp",
	ffmpegCommand = "ffmpeg",
	startTimeoutMs = 30_000,
	maxDurationMs = 2 * 60 * 60 * 1000,
	killGraceMs = 1_500
} = {}) {
	if (typeof resolveSource !== "function") {
		throw new TypeError("resolveSource est requis");
	}

	const streams = new Map();
	const streamBySession = new Map();

	function transition(record, state, reason = "") {
		record.state = state;
		record.reason = reason;
		record.updatedAt = Date.now();
		logger?.debug?.("Flux spécial premier titre:", {
			streamId: record.id,
			state,
			reason
		});
	}

	function signalChild(child, signal) {
		if (!child || child.exitCode !== null || child.signalCode) return;
		try {
			if (child.pid && process.platform !== "win32") {
				process.kill(-child.pid, signal);
			} else {
				child.kill(signal);
			}
		} catch {
			try {
				child.kill(signal);
			} catch {
				// Le processus est déjà terminé.
			}
		}
	}

	function terminateChildren(record) {
		for (const child of record.children) {
			signalChild(child, "SIGTERM");
		}
		const forceTimer = setTimeout(() => {
			for (const child of record.children) {
				signalChild(child, "SIGKILL");
			}
		}, killGraceMs);
		forceTimer.unref?.();
	}

	function removeRecord(record) {
		clearTimer(record.startTimer);
		clearTimer(record.maxTimer);
		streams.delete(record.id);
		if (streamBySession.get(record.owner.sessionId) === record.id) {
			streamBySession.delete(record.owner.sessionId);
		}
	}

	function finalize(record, state, reason, { terminate = true, destroyResponse = false } = {}) {
		if (!record || !streams.has(record.id)) return false;
		transition(record, state, reason);
		removeRecord(record);
		if (terminate) terminateChildren(record);
		if (record.response && !record.response.writableEnded && !record.response.destroyed) {
			if (destroyResponse) record.response.destroy();
			else record.response.end();
		}
		return true;
	}

	function isOwner(record, principal) {
		if (!record) return false;
		const normalized = normalizePrincipal(principal);
		if (record.owner.userId !== null) {
			return normalized.userId !== null
				&& record.owner.userId === normalized.userId
				&& Boolean(normalized.sessionId)
				&& record.owner.sessionId === normalized.sessionId;
		}
		return Boolean(normalized.sessionId) && record.owner.sessionId === normalized.sessionId;
	}

	function stopStream(streamId, reason = "stopped") {
		return finalize(streams.get(streamId), FIRST_TRACK_STREAM_STATES.STOPPED, reason, {
			terminate: true,
			destroyResponse: true
		});
	}

	function finishStream(streamId, reason = "natural_end") {
		return finalize(streams.get(streamId), FIRST_TRACK_STREAM_STATES.FINISHED, reason, {
			terminate: true,
			destroyResponse: false
		});
	}

	function failStream(streamId, reason = "client_error") {
		return finalize(streams.get(streamId), FIRST_TRACK_STREAM_STATES.ERROR, reason, {
			terminate: true,
			destroyResponse: true
		});
	}

	function stopForSession(sessionId, reason = "replaced") {
		const streamId = streamBySession.get(String(sessionId || ""));
		return streamId ? stopStream(streamId, reason) : false;
	}

	function createStream({ owner, track, nextEnabled = true, startPosition = 0 }) {
		if (!Number.isFinite(startPosition) || startPosition < 0 || startPosition > 86400) {
			throw new TypeError("Position de streaming invalide");
		}
		const normalizedOwner = normalizePrincipal(owner);
		if (!normalizedOwner.sessionId) {
			throw new TypeError("sessionId est requis pour un flux spécial");
		}
		stopForSession(normalizedOwner.sessionId, "replaced");

		const id = createId();
		const record = {
			id,
			owner: normalizedOwner,
			track,
			startPosition,
			state: FIRST_TRACK_STREAM_STATES.STARTING,
			reason: "",
			createdAt: Date.now(),
			updatedAt: Date.now(),
			children: [],
			response: null,
			nextEnabled: nextEnabled !== false,
			startTimer: null,
			maxTimer: null
		};
		record.startTimer = setTimeout(() => stopStream(id, "start_timeout"), startTimeoutMs);
		record.startTimer.unref?.();
		streams.set(id, record);
		streamBySession.set(normalizedOwner.sessionId, id);
		transition(record, FIRST_TRACK_STREAM_STATES.STARTING, "created");
		return record;
	}

	async function openStream(streamId, principal, response) {
		const record = streams.get(streamId);
		if (!record) {
			const error = new Error("Flux introuvable ou expiré");
			error.statusCode = 404;
			throw error;
		}
		if (!isOwner(record, principal)) {
			const error = new Error("Ce flux appartient à un autre utilisateur");
			error.statusCode = 403;
			throw error;
		}
		if (record.response || record.opening || record.state !== FIRST_TRACK_STREAM_STATES.STARTING) {
			const error = new Error("Ce flux est déjà utilisé");
			error.statusCode = 409;
			throw error;
		}

		record.opening = true;
		let source = "";
		const isSoundCloudTrack = record.track?.type === "soundcloud";
		try {
			source = String(await resolveSource(record.track) || "").trim();
		} catch (cause) {
			finalize(record, FIRST_TRACK_STREAM_STATES.ERROR, "source_error");
			const error = new Error(isSoundCloudTrack ? "Lecture SoundCloud indisponible" : "Source audio YouTube introuvable", { cause });
			error.statusCode = 502;
			throw error;
		}
		if (!source) {
			finalize(record, FIRST_TRACK_STREAM_STATES.ERROR, "source_unavailable");
			const error = new Error(isSoundCloudTrack ? "Lecture SoundCloud indisponible" : "Source audio YouTube introuvable");
			error.statusCode = 502;
			throw error;
		}
		const canUsePremiumFallback = !record.track?.__sourceOverride
			&& (record.track.type === "spotify" || record.track.type === "youtube");
		// Mémoire Spotify → SoundCloud (ce seul sens) : identifiant strict
		// du titre Spotify courant, null sinon.
		const spotifyId = spotifyTrackIdForSource(record.track);
		let sawPremium = false;
		let triedSoundCloud = false;
		const soundCloudUrls = new Set();
		// Permalinks déjà essayés (cache + résultats de recherche) : jamais
		// retentés dans ce flux, donc pas de boucle possible.
		const triedSoundCloudUrls = new Set();
		async function loadSoundCloudUrls() {
			// Lien mémorisé d'abord : un permalink déjà validé joue sans
			// nouvelle recherche ; la recherche ne part que si ce lien échoue
			// (invalidation) — l'ordre initial YouTube reste inchangé.
			if (spotifyId && soundCloudResolutionCache) {
				const remembered = soundCloudResolutionCache.lookup(spotifyId);
				if (remembered && !triedSoundCloudUrls.has(remembered)) {
					soundCloudUrls.add(remembered);
					return;
				}
			}
			triedSoundCloud = true;
			try {
				const urls = await resolveSoundCloudFallback(record.track);
				if (Array.isArray(urls)) {
					for (const url of urls.slice(0, 2)) {
						try {
							const canonical = canonicalSoundCloudTrackUrl(url);
							if (!triedSoundCloudUrls.has(canonical)) soundCloudUrls.add(canonical);
						} catch {
							// Only public SoundCloud track permalinks reach yt-dlp.
						}
					}
				}
			} catch {
				// An unavailable resolver is equivalent to an empty result.
			}
		}
		if (canUsePremiumFallback && typeof resolveSoundCloudFallback === "function"
			&& youtubePremiumProbe && streams.has(streamId) && !response.destroyed) {
			if (youtubePremiumProbe.hasPositive(source)) {
				sawPremium = true;
				await loadSoundCloudUrls();
			} else {
				// A cold probe can warm the shared cache, but only evidence already
				// cached can change this stream's initial source.
				void youtubePremiumProbe.probe(source);
			}
		}
		if (response.destroyed) stopStream(streamId, "client_disconnected");
		if (!streams.has(streamId)) {
			const error = new Error("Flux annulé");
			error.statusCode = 410;
			throw error;
		}
		record.source = source;

		const commonOptions = {
			detached: process.platform !== "win32",
			stdio: ["ignore", "pipe", "pipe"]
		};
		const nodeBinary = process.execPath || "node";
		let ytDlp;
		let ffmpeg;
		let startedWithSoundCloud = false;
		// URL SoundCloud du process courant / de celle qui a émis l'audio :
		// servent à l'invalidation (échec avant audio) et à la mise en cache
		// (seulement quand FFmpeg émet réellement de l'audio).
		let currentSoundCloudUrl = null;
		let providedSoundCloudUrl = null;
		function spawnDownloader(fast, soundCloudFallbackUrl = null) {
			if (isSoundCloudTrack || soundCloudFallbackUrl) {
				const child = spawnProcess(ytDlpCommand, [
					"--ignore-config",
					"--format", soundCloudFallbackUrl
						? "bestaudio[format_id!*=preview]/best[format_id!*=preview]"
						: "bestaudio/best",
					"--downloader", "m3u8:ffmpeg",
					"--no-playlist",
					"--no-cookies",
					"--no-cache-dir",
					"--no-progress",
					"--output", "-",
					"--",
					soundCloudFallbackUrl || source
				], commonOptions);
				record.children.push(child);
				return child;
			}
			const child = spawnProcess(ytDlpCommand, [
				"--js-runtimes", `node:${nodeBinary}`,
				"--remote-components", "ejs:github",
				...(fast ? ["--extractor-args", "youtube:player_client=visionos"] : []),
				"--format", "bestaudio",
				"--no-playlist",
				"--no-cookies",
				"--no-cache-dir",
				"--no-progress",
				"--break-match-filters", YOUTUBE_CHANNEL_MATCH_FILTER,
				"--output", "-",
				"--",
				source
			], commonOptions);
			record.children.push(child);
			return child;
		}
		function spawnNextSoundCloud() {
			for (const url of soundCloudUrls) {
				soundCloudUrls.delete(url);
				triedSoundCloudUrls.add(url);
				try {
					const child = spawnDownloader(false, url);
					currentSoundCloudUrl = url;
					return child;
				} catch {
					// Spawn impossible : URL marquée essayée, candidate suivante.
				}
			}
			return null;
		}
		try {
			ytDlp = spawnNextSoundCloud();
			startedWithSoundCloud = Boolean(ytDlp);
			if (!ytDlp) ytDlp = spawnDownloader(!isSoundCloudTrack);
			ffmpeg = spawnProcess(ffmpegCommand, [
				"-hide_banner",
				"-loglevel", "error",
				"-i", "pipe:0",
				...(record.startPosition > 0 ? ["-ss", String(record.startPosition)] : []),
				"-map", "0:a:0",
				"-vn",
				"-c:a", "libmp3lame",
				"-b:a", "192k",
				"-f", "mp3",
				"pipe:1"
			], {
				...commonOptions,
				stdio: ["pipe", "pipe", "pipe"]
			});
			record.children.push(ffmpeg);
		} catch (cause) {
			finalize(record, FIRST_TRACK_STREAM_STATES.ERROR, "spawn_error");
			const error = new Error("Démarrage du flux audio impossible", { cause });
			error.statusCode = 502;
			throw error;
		}
		record.response = response;
		record.maxTimer = setTimeout(() => stopStream(streamId, "max_duration"), maxDurationMs);
		record.maxTimer.unref?.();

		const fail = (component, error) => {
			logger?.error?.(`Erreur flux spécial ${component}:`, error?.message || "processus interrompu");
			finalize(record, FIRST_TRACK_STREAM_STATES.ERROR, `${component}_error`, {
				terminate: true,
				destroyResponse: true
			});
		};

		const premiumPattern = /(?:premium\s+members?\s+only|members?-only\s+content|requires\s+a\s+premium\s+subscription|music\s+premium\s+members?)/i;
		let anyData = false;

		function isActive() {
			return streams.has(streamId) && !response.destroyed;
		}

		function audioStarted() {
			// Never feed a second source into an FFmpeg input that already received bytes.
			return anyData || record.state === FIRST_TRACK_STREAM_STATES.PLAYING;
		}

		function failDownload(error) {
			if (!isActive()) return;
			if (canUsePremiumFallback && sawPremium && !audioStarted()
				&& record.track.type === "spotify" && typeof onPremiumDetected === "function") {
				try {
					Promise.resolve(onPremiumDetected(record.owner, record.track)).catch(() => {});
				} catch { /* l'audit est best-effort */ }
			}
			fail("yt-dlp", error);
		}

		function tryNextSoundCloud(error) {
			if (!isActive()) return;
			if (!audioStarted()) {
				ytDlp = spawnNextSoundCloud();
				if (ytDlp) {
					connectDownloader(ytDlp, false, true);
					return;
				}
				// Lien mémorisé échoué avant audio et vraie recherche jamais
				// lancée : la recherche SoundCloud passe AVANT YouTube.
				if (startedWithSoundCloud && !triedSoundCloud && typeof resolveSoundCloudFallback === "function") {
					void resolveAndTrySoundCloud(error);
					return;
				}
				if (startedWithSoundCloud) {
					startedWithSoundCloud = false;
					try {
						ytDlp = spawnDownloader(true);
					} catch {
						failDownload(error);
						return;
					}
					connectDownloader(ytDlp, true);
					return;
				}
			}
			failDownload(error);
		}

		async function resolveAndTrySoundCloud(error) {
			await loadSoundCloudUrls();
			tryNextSoundCloud(error);
		}

		function finishYouTubeAttempts(error) {
			if (canUsePremiumFallback && sawPremium && !audioStarted() && !triedSoundCloud
				&& typeof resolveSoundCloudFallback === "function") {
				void resolveAndTrySoundCloud(error);
			} else {
				failDownload(error);
			}
		}

		function connectDownloader(child, fast, soundCloudFallback = false) {
			let stderrText = '';
			function onFailure(error, retryFastClient) {
				if (!isActive() || child !== ytDlp) return;
				ytDlp = null;
				child.stdout.unpipe(ffmpeg.stdin);
				if (soundCloudFallback) {
					// Un lien mémorisé qui échoue avant tout audio est invalidé ;
					// les candidats habituels (recherche) restent disponibles.
					if (!audioStarted() && spotifyId && soundCloudResolutionCache && currentSoundCloudUrl) {
						try { soundCloudResolutionCache.invalidate(spotifyId, currentSoundCloudUrl); } catch { /* best effort */ }
					}
					tryNextSoundCloud(error);
				} else if (fast && !audioStarted() && sawPremium
						&& canUsePremiumFallback
						&& !triedSoundCloud
						&& record.track.type === "youtube"
						&& typeof resolveSoundCloudFallback === "function") {
					// Refus Premium avant tout octet sur une piste YouTube
					// explicite : pas de nouvelle extraction de la même URL,
					// secours SoundCloud ordonné (même FFmpeg).
					finishYouTubeAttempts(error);
				} else if (fast && (retryFastClient || sawPremium) && !audioStarted()) {
					try {
						ytDlp = spawnDownloader(false);
					} catch (spawnError) {
						finishYouTubeAttempts(spawnError);
						return;
					}
					connectDownloader(ytDlp, false);
				} else if (!fast && !isSoundCloudTrack) {
					finishYouTubeAttempts(error);
				} else {
					failDownload(error);
				}
			}
			child.stdout.once("data", () => {
				if (child === ytDlp) {
					anyData = true;
					// La source qui émet réellement est mémorisée ; la mise en
					// cache ne sera validée qu'à l'émission audio de FFmpeg.
					if (soundCloudFallback) providedSoundCloudUrl = currentSoundCloudUrl;
				}
			});
			child.on("error", error => onFailure(error, false));
			child.stdin?.on?.("error", () => {});
			if (canUsePremiumFallback && !soundCloudFallback && !sawPremium) {
				child.stderr?.on("data", chunk => {
					if (child !== ytDlp || sawPremium) return;
					const text = stderrText + chunk;
					sawPremium = premiumPattern.test(text);
					stderrText = text.slice(-8192);
				});
			} else {
				child.stderr?.resume?.();
			}
			child.on("close", (code, signal) => {
				if (!isActive() || child !== ytDlp) return;
				if (code === 0 && (!soundCloudFallback || audioStarted())) {
					ffmpeg.stdin.end();
				} else {
					onFailure(new Error(code === 0 ? "flux vide" : `sortie ${code ?? signal ?? "inconnue"}`), true);
				}
			});
			// Keep FFmpeg waiting while a source can still be replaced.
			child.stdout.pipe(ffmpeg.stdin, { end: false });
		}
		ffmpeg.on("error", (error) => fail("ffmpeg", error));
		ffmpeg.stdin?.on?.("error", () => {});
		ffmpeg.stderr?.resume?.();
		ffmpeg.on("close", (code, signal) => {
			if (!streams.has(streamId)) return;
			if (code === 0) {
				finalize(record, FIRST_TRACK_STREAM_STATES.FINISHED, "natural_end", {
					terminate: true,
					destroyResponse: false
				});
				return;
			}
			fail("ffmpeg", new Error(`sortie ${code ?? signal ?? "inconnue"}`));
		});
		ffmpeg.stdout.once("data", () => {
			if (streams.has(streamId)) {
				clearTimer(record.startTimer);
				record.startTimer = null;
				transition(record, FIRST_TRACK_STREAM_STATES.PLAYING, "audio_started");
				// Mise en cache validée uniquement ici : FFmpeg émet de l'audio
				// au client, donc le lien SoundCloud de secours est jouable.
				if (providedSoundCloudUrl && spotifyId && soundCloudResolutionCache) {
					try { soundCloudResolutionCache.record(spotifyId, providedSoundCloudUrl); } catch { /* best effort */ }
				}
			}
		});

		response.once("close", () => {
			if (!response.writableFinished) stopStream(streamId, "client_disconnected");
		});
		connectDownloader(ytDlp, !isSoundCloudTrack && !startedWithSoundCloud, startedWithSoundCloud);
		ffmpeg.stdout.pipe(response);
		return record;
	}

	function stopAll(reason = "shutdown") {
		for (const streamId of Array.from(streams.keys())) {
			stopStream(streamId, reason);
		}
	}

	return {
		createStream,
		findForSession(sessionId) {
			const streamId = streamBySession.get(String(sessionId || ""));
			return streamId ? streams.get(streamId) || null : null;
		},
		getStream(streamId) {
			return streams.get(streamId) || null;
		},
		isOwner,
		openStream,
		stopStream,
		finishStream,
		failStream,
		stopForSession,
		stopAll
	};
}
