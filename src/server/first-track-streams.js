import { randomUUID } from "crypto";
import { spawn } from "child_process";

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
	onPremiumDetected,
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
		function spawnDownloader(fast) {
			// SoundCloud joue en flux direct: aucun drapeau d'extraction YouTube,
			// aucune brique distante, aucune tentative de remplacement, et le
			// premier essai est l'essai unique. YouTube garde son pipeline complet.
			if (record.track?.type === "soundcloud") {
				const child = spawnProcess(ytDlpCommand, [
					"--ignore-config",
					"--format", "bestaudio/best",
					"--downloader", "m3u8:ffmpeg",
					"--no-playlist",
					"--no-cookies",
					"--no-cache-dir",
					"--no-progress",
					"--output", "-",
					"--",
					source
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
				"--output", "-",
				"--",
				source
			], commonOptions);
			record.children.push(child);
			return child;
		}
		try {
			ytDlp = spawnDownloader(record.track?.type === "soundcloud" ? false : true);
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

		// Premium detection: the first (fast) yt-dlp client's stderr is
		// captured and checked for the Music Premium refusal. The evidence
		// survives the YouTube retry, so a normal-client failure of any
		// kind still triggers the audit — as long as NO audio was ever
		// produced and the track is Spotify (never a manual source override).
		const premiumPattern = /(?:premium\s+members?\s+only|members?-only\s+content|requires\s+a\s+premium\s+subscription|music\s+premium\s+members?)/i;
		let sawPremium = false;
		let anyData = false;
		let premiumAudited = false;

		function connectDownloader(child, fast) {
			let stderrText = '';
			child.stdout.once("data", () => { anyData = true; });
			child.on("error", (error) => {
				if (child === ytDlp) fail("yt-dlp", error);
			});
			child.stdin?.on?.("error", () => {});
			if (child.stderr) {
				child.stderr.on("data", chunk => {
					if (stderrText.length < 8192) stderrText += chunk;
				});
			}
			child.on("close", (code, signal) => {
				if (!streams.has(streamId) || child !== ytDlp) return;
				if (code === 0) {
					ffmpeg.stdin.end();
				} else if (fast && !anyData) {
					// Preserve the Music Premium evidence from the fast
					// client before spawning the normal retry.
					if (premiumPattern.test(stderrText)) sawPremium = true;
					try {
						ytDlp = spawnDownloader(false);
						connectDownloader(ytDlp, false);
					} catch (error) { fail("yt-dlp", error); }
				} else {
					// Audit a Music Premium refusal before the stream fails:
					// only if the first client showed premium, no audio was
					// ever produced, the track is Spotify and not a manual
					// source override. Fire-and-forget, never blocks the skip.
					if (sawPremium && !anyData && !premiumAudited
						&& !record.track?.__sourceOverride
						&& record.track?.type === 'spotify'
						&& typeof onPremiumDetected === 'function') {
						premiumAudited = true;
						try { onPremiumDetected(record.owner, record.track); }
						catch { /* audit is best-effort, never blocks the skip */ }
					}
					fail("yt-dlp", new Error(`sortie ${code ?? signal ?? "inconnue"}`));
				}
			});
			// Keep FFmpeg waiting if the first client fails without producing audio.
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
			}
		});

		response.once("close", () => {
			if (!response.writableFinished) stopStream(streamId, "client_disconnected");
		});
		connectDownloader(ytDlp, !isSoundCloudTrack);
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
