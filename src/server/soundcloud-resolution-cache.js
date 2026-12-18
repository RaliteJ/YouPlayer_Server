import fs from 'node:fs';
import path from 'node:path';
import { canonicalSoundCloudTrackUrl } from './soundcloud-download.js';
import { logger } from './logger.js';

// Mémoire Spotify → SoundCloud (ce seul sens) : un permalink public
// canonique par identifiant Spotify strict, persisté dans un JSON borné
// voisin du stockage persistant (store.json jamais touché). Aucun secret,
// aucune URL de flux temporaire, aucune donnée utilisateur : uniquement des
// identifiants publics stables. Best-effort : tout échec est journalisé et
// ignoré, le flux de secours habituel reprend comme avant.
const SPOTIFY_ID_PATTERN = /^[A-Za-z0-9]{22}$/;
const MAX_ENTRIES = 2000;

export function soundCloudResolutionCachePath(env = process.env) {
	const dataFile = String(env.YOUPLAYER_DATA_FILE || '').trim();
	if (dataFile) return path.join(path.dirname(dataFile), 'soundcloud-resolution-cache.json');
	return '/var/lib/youplayer/soundcloud-resolution-cache.json';
}

export function createSoundCloudResolutionCache({
	filePath = soundCloudResolutionCachePath(),
	maxEntries = MAX_ENTRIES,
	now = Date.now
} = {}) {
	let loaded = false;
	// Map triée par réutilisation (delete+set) : la plus ancienne updatedAt
	// part en premier quand la borne est dépassée.
	const entries = new Map();

	function load() {
		if (loaded) return;
		loaded = true;
		try {
			const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
			const source = raw && typeof raw === 'object' && Array.isArray(raw.entries) ? raw.entries : [];
			for (const entry of source) {
				if (!entry || typeof entry.id !== 'string' || !SPOTIFY_ID_PATTERN.test(entry.id)
					|| typeof entry.url !== 'string' || typeof entry.updatedAt !== 'number') continue;
				entries.set(entry.id, { url: entry.url, updatedAt: entry.updatedAt });
			}
		} catch (err) {
			if (err?.code !== 'ENOENT') {
				logger.warn('Cache résolution SoundCloud illisible:', err.message);
			}
		}
	}

	// Écriture atomique (fichier temporaire + renommage) et sérialisée : les
	// appels sont synchrones et le process monothread, jamais deux écritures
	// simultanées. Un échec ne remonte jamais à l'appelant (best-effort).
	function persist() {
		try {
			fs.mkdirSync(path.dirname(filePath), { recursive: true });
			const tmp = `${filePath}.tmp`;
			fs.writeFileSync(tmp, JSON.stringify({
				version: 1,
				entries: [...entries].map(([id, value]) => ({ id, ...value }))
			}), 'utf8');
			fs.renameSync(tmp, filePath);
		} catch (err) {
			logger.warn('Cache résolution SoundCloud non persisté:', err.message);
		}
	}

	function trim() {
		while (entries.size > maxEntries) {
			let oldest = null;
			for (const [id, value] of entries) {
				if (!oldest || value.updatedAt < entries.get(oldest).updatedAt) oldest = id;
			}
			entries.delete(oldest);
		}
	}

	return {
		// Relecture stricte : seul un permalink canonique public ressort ; une
		// entrée devenue invalide ou obsolète est oubliée sur place.
		lookup(spotifyId) {
			if (typeof spotifyId !== 'string' || !SPOTIFY_ID_PATTERN.test(spotifyId)) return null;
			load();
			const entry = entries.get(spotifyId);
			if (!entry) return null;
			try {
				return canonicalSoundCloudTrackUrl(entry.url);
			} catch {
				entries.delete(spotifyId);
				persist();
				return null;
			}
		},
		// Enregistrement/rafraîchissement après un téléchargement réussi.
		record(spotifyId, permalink) {
			if (typeof spotifyId !== 'string' || !SPOTIFY_ID_PATTERN.test(spotifyId)) return false;
			let canonical;
			try {
				canonical = canonicalSoundCloudTrackUrl(permalink);
			} catch {
				return false;
			}
			load();
			entries.delete(spotifyId);
			entries.set(spotifyId, { url: canonical, updatedAt: now() });
			trim();
			persist();
			return true;
		},
		// Invalidation d'un lien en échec : seulement s'il correspond encore
		// à l'entrée (jamais au détriment d'un enregistrement plus récent).
		invalidate(spotifyId, url = null) {
			if (typeof spotifyId !== 'string' || !SPOTIFY_ID_PATTERN.test(spotifyId)) return false;
			load();
			const entry = entries.get(spotifyId);
			if (!entry) return false;
			if (url && entry.url !== url) return false;
			entries.delete(spotifyId);
			persist();
			return true;
		}
	};
}
