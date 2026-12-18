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
	// Dernier flux audio FINI par session (référence TTL courte) : un seek
	// reste possible après la fin de production tant que le navigateur lit
	// encore ; sans altérer findForSession/stop/streams actifs. Invalidation
	// : next/remplacement (STOPPED) ; TTL vérifié à l'accès.
	const lastFinishedStreams = new Map();
	const LAST_FINISHED_TTL_MS = 120_000;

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
		// Snapshot minimal du dernier flux audio FINI (seek après fin de
		// production, navigateur lit encore) ; un arrêt/échec (next,
		// remplacement, logout) invalide — même sans flux actif.
		const sessionId = record.owner.sessionId;
		if (state === FIRST_TRACK_STREAM_STATES.FINISHED && record.confirmedSource
			&& Number.isFinite(record.durationSeconds) && record.durationSeconds > 0) {
			const snapshot = {
				id: record.id, owner: record.owner, track: record.track,
				confirmedSource: record.confirmedSource,
				durationSeconds: record.durationSeconds,
				nextEnabled: record.nextEnabled
			};
			const entry = { ...snapshot, expiresAt: Date.now() + LAST_FINISHED_TTL_MS };
			entry.timer = setTimeout(() => {
				if (lastFinishedStreams.get(sessionId) === entry) lastFinishedStreams.delete(sessionId);
			}, LAST_FINISHED_TTL_MS);
			entry.timer.unref?.();
			lastFinishedStreams.set(sessionId, entry);
			for (const [key, stale] of lastFinishedStreams) {
				if (stale.expiresAt <= Date.now()) lastFinishedStreams.delete(key);
			}
		} else if (state !== FIRST_TRACK_STREAM_STATES.FINISHED) {
			lastFinishedStreams.delete(sessionId);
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
		// Stop explicite sur un id fini : la référence TTL correspondante part.
		for (const [sessionKey, entry] of lastFinishedStreams) {
			if (entry.id === streamId) lastFinishedStreams.delete(sessionKey);
		}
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
		const key = String(sessionId || "");
		// Invalide la référence TTL même sans flux actif (remplacement/logout).
		lastFinishedStreams.delete(key);
		const streamId = streamBySession.get(key);
		return streamId ? stopStream(streamId, reason) : false;
	}

	function createStream({ owner, track, nextEnabled = true, startPosition = 0,
		pinnedSource = null, durationSeconds = null, confirmedSource = null }) {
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
			// Source interne épinglée (le downloader qui a émis l'audio du flux
			// précédent) et durée totale confirmée : un seek réutilise la même
			// source, sans nouvelle résolution ni sonde.
			pinnedSource: typeof pinnedSource === "string" && pinnedSource ? pinnedSource : null,
			confirmedSource: typeof confirmedSource === "string" && confirmedSource
				? confirmedSource : null,
			durationSeconds: Number.isFinite(durationSeconds) && durationSeconds > 0
				? durationSeconds : null,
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
		const pinnedIsSoundCloud = typeof record.pinnedSource === "string"
			&& record.pinnedSource.startsWith("https://soundcloud.com/");
		if (record.pinnedSource) {
			// Seek : la source épinglée (celle qui a émis l'audio du flux
			// précédent) est réutilisée telle quelle — aucune résolution,
			// aucune sonde, aucun repli différent.
			source = record.pinnedSource;
		}
		try {
			if (!source) source = String(await resolveSource(record.track) || "").trim();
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
		const canUsePremiumFallback = !record.pinnedSource && !record.track?.__sourceOverride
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
		// Seek : source épinglée — jamais de sonde Premium ni de repli SC.
		if (!record.pinnedSource && canUsePremiumFallback && typeof resolveSoundCloudFallback === "function"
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
		// Durée réelle du candidat courant (ligne YOUPLAYER_DURATION du vrai
		// downloader) ; réinitialisée à chaque enfant, publiée une seule fois
		// quand FFmpeg émet de l'audio (jamais avant le repli final).
		let currentChildDuration = null;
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
					// Durée réelle du titre, sans requête supplémentaire :
					// --print écrit sur stderr (logtostderr automatique quand
					// la sortie par défaut est '-') — stdout reste le flux
					// audio, stderr garde la détection premium ; /dev/stderr
					// est interdit (socket du pipe : ENXIO).
					"--no-simulate",
					"--print", "before_dl:YOUPLAYER_DURATION=%(duration)s",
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
				// Même extraction : --print → stderr (logtostderr automatique),
				// stdout = flux audio ; jamais /dev/stderr (ENXIO sur pipe).
				"--no-simulate",
				"--print", "before_dl:YOUPLAYER_DURATION=%(duration)s",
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
			// Source épinglée SoundCloud : branche SC au même format (sans
			// preview), déterminée en interne — jamais la branche YouTube.
			if (pinnedIsSoundCloud) {
				ytDlp = spawnDownloader(false, record.pinnedSource);
				startedWithSoundCloud = true;
				soundCloudUrls.delete(record.pinnedSource);
				triedSoundCloudUrls.add(record.pinnedSource);
				currentSoundCloudUrl = record.pinnedSource;
			} else {
				ytDlp = spawnNextSoundCloud();
				startedWithSoundCloud = Boolean(ytDlp);
			}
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
			// Durée réelle du VRAI downloader : ligne YOUPLAYER_DURATION
			// imprimée sur stderr avant téléchargement, lignes fragmentées
			// reconstituées ; état propre à chaque enfant (réinitialisé ici).
			let durationText = '';
			currentChildDuration = null;
			child.stderr?.on?.("data", chunk => {
				// Seul l'enfant courant alimente la durée : les données d'un
				// ancien downloader (déjà remplacé par le repli) sont rejetées.
				if (child !== ytDlp) return;
				durationText = (durationText + chunk.toString('utf8')).slice(-8192);
				let at;
				while ((at = durationText.indexOf('\n')) >= 0) {
					const line = durationText.slice(0, at).trim();
					durationText = durationText.slice(at + 1);
					const match = /^YOUPLAYER_DURATION=([\d.]+)\s*$/.exec(line);
					const value = match ? Number(match[1]) : NaN;
					if (Number.isFinite(value) && value > 0) currentChildDuration = value;
				}
			});
			function onFailure(error, retryFastClient) {
				if (!isActive() || child !== ytDlp) return;
				ytDlp = null;
				child.stdout.unpipe(ffmpeg.stdin);
				// Seek épinglé : pas de variante de client ni de repli — la
				// source confirmée a échoué, le flux échoue.
				if (record.pinnedSource) {
					failDownload(error);
				} else if (soundCloudFallback) {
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
				// Durée réelle publiée une seule fois : le candidat courant
				// a réellement produit l'audio FFmpeg (jamais avant le
				// repli final, jamais depuis un enfant sans audio).
				if (Number.isFinite(currentChildDuration) && currentChildDuration > 0
					&& record.durationSeconds == null) {
					record.durationSeconds = currentChildDuration;
				}
				// Source audio confirmée (celle qui émet) : épinglée pour un
				// seek ultérieur.
				if (!record.confirmedSource) {
					record.confirmedSource = providedSoundCloudUrl || record.source || null;
				}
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
		// Logout/arrêt global : aucune référence TTL ne survit.
		lastFinishedStreams.clear();
	}

	// Seek dans un flux spécial : même titre/même source CONFIRMÉE (épinglée
	// depuis le downloader qui a émis l'audio — jamais un autre repli, jamais
	// un flux encore en STARTING), startPosition via le FFmpeg existant,
	// durée confirmée pré-seedée. Fonctionne sur le flux actif ou la
	// référence TTL d'un flux fini.
	function seekStream(streamId, principal, position) {
		let record = streams.get(streamId) || null;
		if (!record) {
			const normalized = normalizePrincipal(principal);
			const entry = normalized.sessionId ? lastFinishedStreams.get(normalized.sessionId) : null;
			if (entry && entry.expiresAt > Date.now() && entry.id === streamId) record = entry;
		}
		if (!record || !isOwner(record, principal)) return null;
		if (!record.confirmedSource) return null;
		// Un flux ACTIF encore en STARTING reste non confirmé (même avec une
		// durée/source héritées) ; le snapshot TTL, sans état, est accepté.
		if (streams.has(record.id) && record.state === FIRST_TRACK_STREAM_STATES.STARTING) return null;
		if (!Number.isFinite(record.durationSeconds) || record.durationSeconds <= 0) return null;
		if (!Number.isFinite(position) || position < 0 || position > 86400) return null;
		if (position >= record.durationSeconds) return null;
		if (streams.has(record.id)) stopStream(record.id, "seek");
		return createStream({
			owner: record.owner,
			track: record.track,
			nextEnabled: record.nextEnabled,
			startPosition: position,
			pinnedSource: record.confirmedSource,
			confirmedSource: record.confirmedSource,
			durationSeconds: record.durationSeconds
		});
	}

	// Statut d'un flux actif OU de la référence TTL finie : sert la durée au
	// client sans altérer les chemins /audio (lecture) et /stop.
	function streamStatus(streamId, principal) {
		const active = streams.get(streamId);
		if (active && isOwner(active, principal)) {
			return { state: active.state, durationSeconds: active.durationSeconds ?? null };
		}
		const normalized = normalizePrincipal(principal);
		const entry = normalized.sessionId ? lastFinishedStreams.get(normalized.sessionId) : null;
		if (entry && entry.expiresAt > Date.now() && entry.id === streamId
			&& isOwner(entry, principal)) {
			return { state: FIRST_TRACK_STREAM_STATES.FINISHED, durationSeconds: entry.durationSeconds ?? null };
		}
		return null;
	}

	return {
		createStream,
		seekStream,
		streamStatus,
		invalidateReference(sessionId) {
			lastFinishedStreams.delete(String(sessionId || ""));
		},
		// Stop explicite sur une référence TTL finie (même id + même owner) :
		// la référence part — sans jamais toucher celle d'un autre flux.
		stopFinishedStream(streamId, principal) {
			const normalized = normalizePrincipal(principal);
			const entry = normalized.sessionId ? lastFinishedStreams.get(normalized.sessionId) : null;
			if (entry && entry.id === streamId && isOwner(entry, principal)) {
				lastFinishedStreams.delete(normalized.sessionId);
			}
		},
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
