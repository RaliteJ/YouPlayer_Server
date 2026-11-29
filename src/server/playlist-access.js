import fs from 'node:fs';
import { promises as fs_promises } from 'node:fs';
import { createHash } from 'node:crypto';
import { LIKED_PLAYLIST, trackLikeKey } from '../client-utils.js';
import { updateLikedTracks } from './liked-tracks.js';
import { getPlaylistSummary, listPlaylistFiles, PLAYLISTS_DIR, playlistPath as filePath, updateJsonFile } from './playlist-files.js';
import { normalizePlaylistName, normalizePlaylistTitle } from './stores/store-utils.js';
import { RequestValidationError, sanitizeTrackInput } from './validation.js';

export function createPlaylistAccess({ authEnabled, store, playlistsDir = PLAYLISTS_DIR }) {
	const playlistPath = name => filePath(name, playlistsDir);
	let localWrite = Promise.resolve();
	function mutateLocal(task) {
		const operation = localWrite.then(task);
		localWrite = operation.catch(() => {});
		return operation;
	}
	async function playlistFilesForRequest(req) {
		if (authEnabled) {
			return store.listPlaylistFiles(req.session.userId);
		}
		return listPlaylistFiles(playlistsDir);
	}

	async function playlistSummariesForRequest(req) {
		const summaries = authEnabled
			? await store.getPlaylistSummaries(req.session.userId)
			: await Promise.all((await listPlaylistFiles(playlistsDir)).map(file => getPlaylistSummary(file, playlistsDir)));
		if (!summaries.some(item => item.name === LIKED_PLAYLIST)) {
			summaries.push({ name: LIKED_PLAYLIST, title: 'liked Youplayer', image: '', count: 0 });
		}
		return summaries;
	}

	async function playlistItemsForRequest(req, playlist) {
		if (playlist === LIKED_PLAYLIST && !(await playlistFilesForRequest(req)).includes(playlist)) return [];
		if (authEnabled) {
			return store.getPlaylistItems(req.session.userId, playlist);
		}
		const data = await fs_promises.readFile(playlistPath(playlist), "utf8");
		const obj = JSON.parse(data);
		return Array.isArray(obj.items) ? obj.items : [];
	}

	async function appendPlaylistItemsForRequest(req, playlist, items) {
		if (normalizePlaylistName(playlist) === LIKED_PLAYLIST) throw new RequestValidationError('Utilise le bouton cœur pour modifier cette playlist', 400);
		if (authEnabled) {
			return store.appendPlaylistItems(req.session.userId, playlist, items);
		}
		return mutateLocal(async () => {
		const filePath = playlistPath(playlist);
		if (!fs.existsSync(filePath)) {
			await fs_promises.writeFile(filePath, JSON.stringify({ items: [] }, null, 2), "utf8");
		}
		await updateJsonFile(filePath, items);
		return {
			playlist,
			added: Array.isArray(items) ? items.length : 1
		};
		});
	}

	async function renamePlaylistForRequest(req, playlist, title) {
		playlist = normalizePlaylistName(playlist);
		title = normalizePlaylistTitle(title);
		if (playlist === LIKED_PLAYLIST) throw new RequestValidationError('Cette playlist automatique ne peut pas être renommée');
		if (authEnabled) {
			if (!await store.setPlaylistTitle(req.session.userId, playlist, title)) throw new RequestValidationError('Playlist introuvable', 404);
		} else {
			await mutateLocal(async () => {
			const target = playlistPath(playlist);
			let data;
			try { data = JSON.parse(await fs_promises.readFile(target, 'utf8')); }
			catch (error) {
				if (error.code === 'ENOENT') throw new RequestValidationError('Playlist introuvable', 404);
				throw error;
			}
			data.title = title;
			data.updatedAt = new Date().toISOString();
			await fs_promises.writeFile(target, JSON.stringify(data, null, 2), 'utf8');
			});
		}
		return { name: playlist, title };
	}

	async function deletePlaylistForRequest(req, playlist) {
		if (normalizePlaylistName(playlist) === LIKED_PLAYLIST) throw new RequestValidationError('Utilise le bouton cœur pour modifier cette playlist', 400);
		if (authEnabled) {
			return store.deletePlaylist(req.session.userId, playlist);
		}
		return mutateLocal(async () => {
		await fs_promises.rm(playlistPath(playlist), { force: true });
		return true;
		});
	}

	async function deletePlaylistItemForRequest(req, playlist, index, expectedKey) {
		if (normalizePlaylistName(playlist) === LIKED_PLAYLIST) throw new RequestValidationError('Utilise le bouton cœur pour modifier cette playlist', 400);
		if (authEnabled) {
			return store.deletePlaylistItem(req.session.userId, playlist, index, expectedKey);
		}

		return mutateLocal(async () => {
		const filePath = playlistPath(playlist);
		const txt = await fs_promises.readFile(filePath, "utf8");
		const obj = JSON.parse(txt);
		if (!Array.isArray(obj.items) || !obj.items[index]) {
			return null;
		}

		if (expectedKey !== undefined && expectedKey !== trackLikeKey(obj.items[index])) {
			throw new RequestValidationError('Le morceau a changé', 409);
		}
		const removed = obj.items.splice(index, 1)[0];
		obj.updatedAt = new Date().toISOString();
		await fs_promises.writeFile(filePath, JSON.stringify(obj, null, 2), "utf8");
		return removed;
		});
	}

	// Ciblé, idempotent, concurrent-safe : seul un item SoundCloud sans aucune
	// image est complété, la clé attendue verrouille la course et un item déjà
	// couvert revient inchangé. Liked compris : c'est une complétion de
	// description d'affichage, pas une réorganisation.
	async function updatePlaylistItemArtworkForRequest(req, { playlist, index, key, artwork }) {
		if (authEnabled) {
			return store.updatePlaylistItemArtwork(req.session.userId, playlist, index, key, artwork);
		}
		return mutateLocal(async () => {
			const filePath = playlistPath(playlist);
			const txt = await fs_promises.readFile(filePath, "utf8");
			const obj = JSON.parse(txt);
			if (!Array.isArray(obj.items) || !obj.items[index]) {
				return null;
			}
			const item = obj.items[index];
			if (key !== undefined && key !== trackLikeKey(item)) {
				throw new RequestValidationError('Le morceau a changé', 409);
			}
			if (item.type !== 'soundcloud'
				|| (typeof item.albumCoverURL === 'string' && item.albumCoverURL)
				|| (typeof item.thumbnail === 'string' && item.thumbnail)) {
				return { ...item, __unchanged: true };
			}
			const updated = { ...item, albumCoverURL: artwork };
			obj.items[index] = updated;
			obj.updatedAt = new Date().toISOString();
			await fs_promises.writeFile(filePath + '.tmp', JSON.stringify(obj, null, 2), { mode: 0o600 });
			await fs_promises.rename(filePath + '.tmp', filePath);
			return updated;
		});
	}

	async function playlistTracksForRequest(req, playlist) {
		const items = await playlistItemsForRequest(req, playlist);
		return items.map((item, index) => ({
			...item,
			__playlist: playlist,
			__playlistIndex: index,
			...(playlist === LIKED_PLAYLIST ? { __queueId: `liked-${createHash('sha256').update(trackLikeKey(item)).digest('hex')}` } : {})
		}));
	}

	// Serialize local read/modify/write operations; a failed write must not block the next one.
	async function setTrackLikedForRequest(req, track, liked) {
		// A like can arrive from a bare session item: persistence keeps the
		// validated minimal form only, SoundCloud included. Session artwork
		// URLs and queue ids never enter the Liked playlist.
		const persistable = track?.type === 'soundcloud' ? sanitizeTrackInput(track) : track;
		if (authEnabled) return store.setTrackLiked(req.session.userId, persistable, liked);
		return mutateLocal(async () => {
			const value = updateLikedTracks(await playlistItemsForRequest(req, LIKED_PLAYLIST), persistable, liked);
			const target = playlistPath(LIKED_PLAYLIST);
			await fs_promises.writeFile(target + '.tmp', JSON.stringify({ items: value }), { mode: 0o600 });
			await fs_promises.rename(target + '.tmp', target);
			return value;
		});
	}
	return { playlistFilesForRequest, playlistSummariesForRequest, playlistItemsForRequest,
		appendPlaylistItemsForRequest, deletePlaylistForRequest, deletePlaylistItemForRequest,
		playlistTracksForRequest, setTrackLikedForRequest, renamePlaylistForRequest,
		updatePlaylistItemArtworkForRequest };
}
