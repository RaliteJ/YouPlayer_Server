import { LIKED_PLAYLIST, trackLikeKey } from '../../client-utils.js';
import { updateLikedTracks } from '../liked-tracks.js';
import path from "path";
import { promises as fs } from "fs";
import { hashPassword, verifyPassword } from "../passwords.js";
import { libraryPreferences, updateLibraryPreferences } from "../library-preferences.js";
import {
	normalizePseudo,
	normalizePlaylistName,
	normalizePlaylistTitle,
	normalizeRole,
	playlistImage,
	playlistTitle,
	publicUser,
	readPlaylistFile
} from "./store-utils.js";

export class MemoryYouplayerStore {
	constructor() {
		this.users = new Map();
		this.usersByPseudo = new Map();
		this.playlists = new Map();
		this.loginEvents = [];
		this.auditLogs = [];
		this.nextUserId = 1;
		this.nextPlaylistId = 1;
		this.nextEventId = 1;
		this.nextAuditId = 1;
	}

	async init() {}

	async close() {}

	async createUser({ pseudo, email, password, role = "user", displayName = "" }) {
		const normalizedPseudo = normalizePseudo(pseudo || email);
		if (!normalizedPseudo) {
			throw new Error("Pseudo requis");
		}
		if (this.usersByPseudo.has(normalizedPseudo)) {
			throw new Error("Un utilisateur existe deja avec ce pseudo");
		}

		const user = {
			id: String(this.nextUserId++),
			pseudo: normalizedPseudo,
			displayName: displayName || normalizedPseudo,
			role: normalizeRole(role),
			passwordHash: await hashPassword(password),
			authVersion: 0,
			createdAt: new Date().toISOString()
		};
		this.users.set(user.id, user);
		this.usersByPseudo.set(user.pseudo, user.id);
		return publicUser(user);
	}

	async findUserByPseudo(pseudo) {
		const userId = this.usersByPseudo.get(normalizePseudo(pseudo));
		return userId ? this.users.get(userId) : null;
	}

	async findUserById(userId) {
		return this.users.get(String(userId)) || null;
	}

	async authenticate(pseudo, password) {
		const user = await this.findUserByPseudo(pseudo);
		if (!user) return null;
		const authVersion = user.authVersion || 0;
		const ok = await verifyPassword(password, user.passwordHash);
		return ok ? { ...publicUser(user), authVersion } : null;
	}

	async changePassword(userId, currentPassword, newPassword) {
		const user = await this.findUserById(userId);
		if (!user) {
			throw new Error("Utilisateur introuvable");
		}
		const ok = await verifyPassword(currentPassword, user.passwordHash);
		if (!ok) {
			throw new Error("Mot de passe actuel invalide");
		}
		user.passwordHash = await hashPassword(newPassword);
		user.authVersion = (user.authVersion || 0) + 1;
		return publicUser(user);
	}

	async setUserPassword(userId, newPassword) {
		const user = await this.findUserById(userId);
		if (!user) {
			throw new Error("Utilisateur introuvable");
		}
		user.passwordHash = await hashPassword(newPassword);
		user.authVersion = (user.authVersion || 0) + 1;
		return publicUser(user);
	}

	async listUsers() {
		return Array.from(this.users.values())
			.map(publicUser)
			.sort((a, b) => a.pseudo.localeCompare(b.pseudo));
	}

	async getLibraryPreferences(userId) {
		const user = await this.findUserById(userId);
		if (!user) throw new Error("Utilisateur introuvable");
		return libraryPreferences(user.libraryPreferences);
	}

	async saveAccountPlayback(userId, snapshot, owner, claim = false) {
		const user = await this.findUserById(userId);
		if (!user) throw new Error('Utilisateur introuvable');
		if (user.playbackResume && user.playbackResume.owner !== owner && !claim) return false;
		user.playbackResume = { owner, snapshot: structuredClone(snapshot) };
		return true;
	}

	async claimAccountPlayback(userId, owner) {
		const user = await this.findUserById(userId);
		if (!user) throw new Error('Utilisateur introuvable');
		if (!user.playbackResume) return null;
		user.playbackResume.owner = owner;
		return structuredClone(user.playbackResume.snapshot);
	}

	async updateLibraryPreferences(userId, change) {
		const user = await this.findUserById(userId);
		if (!user) throw new Error("Utilisateur introuvable");
		const available = [...new Set([...(await this.listPlaylistFiles(userId)), LIKED_PLAYLIST])];
		user.libraryPreferences = updateLibraryPreferences(user.libraryPreferences, change, available);
		return libraryPreferences(user.libraryPreferences);
	}

	async getUserSpotifySources(userId) {
		const user = await this.findUserById(userId);
		if (!user) throw new Error("Utilisateur introuvable");
		return { ...(user.spotifySources || {}) };
	}

	async setUserSpotifySource(userId, spotifyId, entry) {
		const user = await this.findUserById(userId);
		if (!user) throw new Error("Utilisateur introuvable");
		user.spotifySources = {
			...(user.spotifySources || {}),
			[spotifyId]: {
				videoId: entry?.videoId ?? null,
				revision: String(entry?.revision || "")
			}
		};
		return structuredClone(user.spotifySources[spotifyId]);
	}

	async mergeUserInto(sourceUserId, targetUserId) {
		const sourceId = String(sourceUserId);
		const targetId = String(targetUserId);
		if (sourceId === targetId) {
			return false;
		}
		const source = await this.findUserById(sourceId);
		const target = await this.findUserById(targetId);
		if (!source || !target) {
			throw new Error("Utilisateur introuvable");
		}

		const sourcePlaylists = Array.from(this.playlists.values())
			.filter((playlist) => playlist.userId === sourceId)
			.map((playlist) => ({ ...playlist, items: playlist.items.map((item) => ({ ...item })) }));

		for (const playlist of sourcePlaylists) {
			const targetKey = this.playlistKey(targetId, playlist.name);
			const existed = this.playlists.has(targetKey);
			await this.appendPlaylistItems(targetId, playlist.name, playlist.items);
			if (!existed) this.playlists.get(targetKey).title = playlist.title;
			this.playlists.delete(this.playlistKey(sourceId, playlist.name));
		}

		for (const event of this.loginEvents) {
			if (event.userId === sourceId) event.userId = targetId;
		}
		for (const log of this.auditLogs) {
			if (log.userId === sourceId) log.userId = targetId;
		}

		this.users.delete(sourceId);
		this.usersByPseudo.delete(source.pseudo);
		return true;
	}

	async recordLoginEvent({ userId = null, pseudo, email, success, ip = "", userAgent = "" }) {
		const event = {
			id: String(this.nextEventId++),
			userId: userId ? String(userId) : null,
			pseudo: normalizePseudo(pseudo || email),
			success: Boolean(success),
			ip,
			userAgent,
			createdAt: new Date().toISOString()
		};
		this.loginEvents.unshift(event);
		return event;
	}

	async recordAuditLog({ userId = null, action, resourceType = "", resourceId = "", details = {} }) {
		const log = {
			id: String(this.nextAuditId++),
			userId: userId ? String(userId) : null,
			action,
			resourceType,
			resourceId: resourceId ? String(resourceId) : "",
			details,
			createdAt: new Date().toISOString()
		};
		this.auditLogs.unshift(log);
		return log;
	}

	async listLoginEvents({ limit = 100 } = {}) {
		return this.loginEvents.slice(0, limit);
	}

	async listAuditLogs({ limit = 100, offset = 0, action = null } = {}) {
		const logs = action === null ? this.auditLogs : this.auditLogs.filter(log => log.action === action);
		return logs.slice(offset, offset + limit);
	}

	playlistKey(userId, playlistName) {
		return `${String(userId)}:${normalizePlaylistName(playlistName)}`;
	}

	async ensurePlaylist(userId, playlistName) {
		const name = normalizePlaylistName(playlistName);
		const key = this.playlistKey(userId, name);
		let playlist = this.playlists.get(key);
		if (!playlist) {
			playlist = {
				id: String(this.nextPlaylistId++),
				userId: String(userId),
				name,
				title: playlistTitle(name),
				items: [],
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString()
			};
			this.playlists.set(key, playlist);
		}
		return playlist;
	}

	async appendPlaylistItems(userId, playlistName, newItems) {
		const playlist = await this.ensurePlaylist(userId, playlistName);
		const items = Array.isArray(newItems) ? newItems : [newItems];
		if (Array.isArray(newItems)) playlist.items.push(...items);
		else playlist.items.unshift(newItems);
		playlist.updatedAt = new Date().toISOString();
		return {
			playlist: playlist.name,
			count: playlist.items.length,
			added: items.length
		};
	}

	async setTrackLiked(userId, track, liked) {
		const playlist = await this.ensurePlaylist(userId, LIKED_PLAYLIST);
		playlist.items = updateLikedTracks(playlist.items, track, liked);
		playlist.updatedAt = new Date().toISOString();
		return playlist.items.map(item => ({ ...item }));
	}

	async listPlaylistFiles(userId) {
		return Array.from(this.playlists.values())
			.filter((playlist) => playlist.userId === String(userId))
			.map((playlist) => playlist.name)
			.sort((a, b) => a.localeCompare(b, "fr", { sensitivity: "base" }));
	}

	async getPlaylistItems(userId, playlistName) {
		const playlist = this.playlists.get(this.playlistKey(userId, playlistName));
		if (!playlist) {
			throw new Error("Playlist introuvable");
		}
		return playlist.items.map((item) => ({ ...item }));
	}

	async getPlaylistSummaries(userId) {
		const names = await this.listPlaylistFiles(userId);
		return names.map((name) => {
			const playlist = this.playlists.get(this.playlistKey(userId, name));
			return {
				name,
				title: playlist.title,
				image: playlistImage(playlist.items),
				count: playlist.items.length,
				updatedAt: playlist.updatedAt
			};
		});
	}

	async setPlaylistTitle(userId, playlistName, title) {
		title = normalizePlaylistTitle(title);
		const playlist = this.playlists.get(this.playlistKey(userId, playlistName));
		if (!playlist) return false;
		playlist.title = title;
		playlist.updatedAt = new Date().toISOString();
		return true;
	}

	async deletePlaylist(userId, playlistName) {
		return this.playlists.delete(this.playlistKey(userId, playlistName));
	}

	async deletePlaylistItem(userId, playlistName, index, expectedKey) {
		const playlist = this.playlists.get(this.playlistKey(userId, playlistName));
		if (!playlist) {
			throw new Error("Playlist introuvable");
		}
		if (!Number.isInteger(index) || index < 0) {
			return null;
		}
		if (expectedKey !== undefined && expectedKey !== trackLikeKey(playlist.items[index])) {
			throw Object.assign(new Error('Le morceau a changé'), { statusCode: 409 });
		}
		if (!playlist.items[index]) return null;
		const [removed] = playlist.items.splice(index, 1);
		playlist.updatedAt = new Date().toISOString();
		return removed;
	}

	// Targeted, idempotent cover backfill: only a SoundCloud item without any
	// existing image is touched, the expected key guards concurrent edits and
	// an already-covered item comes back unchanged. No batch rewrite ever runs.
	async updatePlaylistItemArtwork(userId, playlistName, index, expectedKey, artwork) {
		const playlist = this.playlists.get(this.playlistKey(userId, playlistName));
		if (!playlist) {
			throw new Error("Playlist introuvable");
		}
		if (!Number.isInteger(index) || index < 0 || !playlist.items[index]) {
			return null;
		}
		const item = playlist.items[index];
		if (expectedKey !== undefined && expectedKey !== trackLikeKey(item)) {
			throw Object.assign(new Error('Le morceau a changé'), { statusCode: 409 });
		}
		if (item.type !== 'soundcloud'
			|| (typeof item.albumCoverURL === 'string' && item.albumCoverURL)
			|| (typeof item.thumbnail === 'string' && item.thumbnail)) {
			return { ...item, __unchanged: true };
		}
		const updated = { ...item, albumCoverURL: artwork };
		playlist.items[index] = updated;
		playlist.updatedAt = new Date().toISOString();
		return { ...updated };
	}

	async importPlaylistsFromDirectory(userId, playlistsDir) {
		const files = await fs.readdir(playlistsDir).catch(() => []);
		for (const file of files.filter((name) => name.endsWith(".json"))) {
			const filePath = path.join(playlistsDir, file);
			const items = await readPlaylistFile(filePath);
			const playlist = await this.ensurePlaylist(userId, file);
			playlist.items = items;
			playlist.updatedAt = new Date().toISOString();
		}
	}
}
