import { createRateLimit } from './rate-limit.js';
import { logger } from './logger.js';
import { canonicalSoundCloudTrackUrl } from './soundcloud-download.js';

// SoundCloud lookup is opt-in and disabled by default. The client
// credentials stay on the server; the application token lives only in memory
// for its TTL and is never logged, persisted or sent to the client.
const SOUNDCLOUD_TOKEN_URL = 'https://secure.soundcloud.com/oauth/token';
const SOUNDCLOUD_TRACKS_URL = 'https://api.soundcloud.com/tracks';
const REQUEST_TIMEOUT_MS = 10_000;
const URN_PATTERN = /^soundcloud:tracks:[0-9]+$/;

function soundcloudEnabled(config) {
	return Boolean(config?.soundcloudEnabled && config.soundcloudClientId && config.soundcloudClientSecret);
}

function validPermalink(value) {
	let url;
	try {
		url = new URL(String(value || ''));
	} catch {
		return false;
	}
	return url.protocol === 'https:'
		&& url.hostname === 'soundcloud.com'
		&& url.pathname.split('/').filter(Boolean).length >= 2
		&& !url.username && !url.password && !url.port
		&& ![...url.searchParams.keys()].length && !url.hash;
}

function eligibleTrack(track) {
	return Boolean(track
		&& track.access === 'playable'
		&& track.sharing === 'public'
		&& track.streamable !== false
		&& typeof track.urn === 'string' && URN_PATTERN.test(track.urn)
		&& typeof track.title === 'string' && track.title.trim()
		&& typeof track.user?.username === 'string' && track.user.username.trim()
		&& validPermalink(track.permalink_url));
}

function httpError(status, message) {
	const error = new Error(message);
	error.status = status;
	return error;
}

// Only official HTTPS HLS stream locations are accepted: no MP3, no preview
// and no third-party host. The original signed query string is kept.
function validStreamUrl(value) {
	let url;
	try {
		url = new URL(String(value || ''));
	} catch {
		return false;
	}
	if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash) return false;
	if (url.origin === 'https://api.soundcloud.com') return /^\/tracks\/[^/]+\/streams\//.test(url.pathname);
	return url.hostname === 'playback.media-streaming.soundcloud.cloud';
}

const PUBLIC_SEARCH_URL = 'https://soundcloud.com/search/sounds';
const MAX_PUBLIC_HTML_BYTES = 512 * 1024;
const ARTIST_SLUG_PATTERN = /^[A-Za-z0-9_-]{1,100}$/;
const RESERVED_ARTIST_SLUGS = /^(?:search|discover|pages|tracks|sets)$/i;

// oEmbed covers for the keyless web mode: a fixed public endpoint, one query
// per canonical track permalink, and only the thumbnail crosses the border.
const SOUNDCLOUD_OEMBED_URL = 'https://soundcloud.com/oembed';
const OEMBED_TIMEOUT_MS = 5_000;
const MAX_OEMBED_JSON_BYTES = 64 * 1024;
const OEMBED_CONCURRENCY = 6;

// Public facts only: permalink → cover image, no user data ever. Failures are
// never cached, so an upstream hiccup never outlives the request that hit it.
const oEmbedArtworkCache = new Map();
const OEMBED_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const OEMBED_CACHE_MAX = 512;

function cachedOEmbedMeta(permalink) {
	const entry = oEmbedArtworkCache.get(permalink);
	if (!entry || entry.expiresAt <= Date.now()) {
		oEmbedArtworkCache.delete(permalink);
		return undefined;
	}
	return entry;
}

function rememberOEmbedMeta(permalink, meta) {
	if (!meta || (meta.artwork === undefined && meta.authorName === undefined && meta.authorSlug === undefined)) return;
	oEmbedArtworkCache.set(permalink, { ...meta, expiresAt: Date.now() + OEMBED_CACHE_TTL_MS });
	if (oEmbedArtworkCache.size > OEMBED_CACHE_MAX) {
		let oldest = null;
		for (const [key, entry] of oEmbedArtworkCache) {
			if (!oldest || entry.expiresAt < oldest[1].expiresAt) oldest = [key, entry];
		}
		if (oldest) oEmbedArtworkCache.delete(oldest[0]);
	}
}

// One global pool for every user and every request: the upstream never sees
// more than OEMBED_CONCURRENCY simultaneous oEmbed calls from this server.
let oEmbedActive = 0;
const oEmbedWaiters = [];

function withOEmbedSlot(task) {
	return new Promise((resolve, reject) => {
		oEmbedWaiters.push(() => {
			oEmbedActive += 1;
			Promise.resolve().then(task).then(resolve, reject).finally(() => {
				oEmbedActive -= 1;
				while (oEmbedActive < OEMBED_CONCURRENCY && oEmbedWaiters.length > 0) {
					oEmbedWaiters.shift()();
				}
			});
		});
		if (oEmbedActive < OEMBED_CONCURRENCY) oEmbedWaiters.shift()();
	});
}

// One canonical track permalink, one fixed public oEmbed endpoint. The body
// stays bounded before parsing. Only cover and author metadata are read.
async function fetchSoundCloudOEmbedMeta(permalink, fetchImpl) {
	const cached = cachedOEmbedMeta(permalink);
	if (cached !== undefined) return cached;
	const url = new URL(SOUNDCLOUD_OEMBED_URL);
	url.searchParams.set('format', 'json');
	url.searchParams.set('url', permalink);
	return withOEmbedSlot(async () => {
		const raced = cachedOEmbedMeta(permalink);
		if (raced !== undefined) return raced;
		const response = await fetchImpl(url, {
			headers: { Accept: 'application/json' }, credentials: 'omit',
			redirect: 'error', signal: AbortSignal.timeout(OEMBED_TIMEOUT_MS)
		});
		if (!response.ok || !/^application\/json\b/i.test(response.headers.get('content-type') || '') || !response.body) {
			await response.body?.cancel().catch(() => {});
			throw new Error('Unexpected oEmbed response');
		}
		let bytes = 0;
		let payload = '';
		const decoder = new TextDecoder();
		for await (const chunk of response.body) {
			bytes += chunk.byteLength;
			if (bytes > MAX_OEMBED_JSON_BYTES) throw new Error('oEmbed response too large');
			payload += decoder.decode(chunk, { stream: true });
		}
		payload += decoder.decode();
		const data = JSON.parse(payload);
		const meta = {
			artwork: validSoundCloudMediaUrl(data?.thumbnail_url) ?? undefined,
			authorName: typeof data?.author_name === 'string' && data.author_name.trim() ? data.author_name.trim() : undefined,
			authorSlug: soundCloudProfileSlug(data?.author_url) ?? undefined,
		};
		rememberOEmbedMeta(permalink, meta);
		return meta;
	});
}

function soundCloudProfileSlug(value) {
	try {
		const parsed = new URL(String(value || ''));
		if (parsed.protocol !== 'https:' || parsed.hostname !== 'soundcloud.com'
			|| parsed.username || parsed.password || parsed.port) return null;
		const segments = parsed.pathname.split('/').filter(Boolean);
		if (segments.length !== 1 || !/^[A-Za-z0-9_-]+$/.test(segments[0])) return null;
		return segments[0];
	} catch {
		return null;
	}
}

async function fetchSoundCloudOEmbedArtwork(permalink, fetchImpl) {
	const meta = await fetchSoundCloudOEmbedMeta(permalink, fetchImpl);
	return meta?.artwork;
}

// Cover enrichment: every track gets its best chance, and a missing or failed
// cover only removes itself — the search or the profile answer stays intact.
async function attachSoundCloudArtworks(tracks, fetchImpl) {
	await Promise.all(tracks.map(async track => {
		try {
			const artwork = await fetchSoundCloudOEmbedArtwork(track.url, fetchImpl);
			if (artwork) track.artwork = artwork;
		} catch {
			// A failed cover never fails its track.
		}
	}));
}

// Strict helper for the playlist cover backfill: one canonical SoundCloud
// permalink in, one validated public cover out. Invalid permalinks never
// reach the fetcher and any upstream failure collapses to null: no arbitrary
// URL is ever fetched, nothing unvalidated ever comes back.
export async function soundCloudTrackCover(permalink, fetchImpl = (...args) => fetch(...args)) {
	let canonical;
	try {
		canonical = canonicalSoundCloudTrackUrl(permalink);
	} catch {
		return null;
	}
	try {
		return (await fetchSoundCloudOEmbedArtwork(canonical, fetchImpl)) ?? null;
	} catch {
		return null;
	}
}

// --- Spotify premium fallback: identity matching + standalone SoundCloud search ---

const SC_PREMIUM_VARIANTS = /\b(remix|cover|karaoke|instrumental|acoustic|live|remaster(?:ed)?|slowed|sped up|reverb|nightcore|8d)\b/gi;
const SC_PREMIUM_THRESHOLD_TITLE = 0.88;
const SC_PREMIUM_THRESHOLD_ARTIST = 0.90;

function scPremiumNormalize(value) {
	return String(value || '').normalize('NFKD')
		.replace(/\p{M}/gu, '').toLowerCase().replace(/&/g, ' and ')
		.replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/\s+/g, ' ');
}

function scPremiumCleanTitle(value) {
	return String(value || '')
		.replace(/\s*[([]\s*(?:feat\.?|ft\.?)\s+[^)\]]*[)\]]/gi, '')
		.replace(/[([]\s*(?:(?:official\s+)?(?:music\s+video|audio|video|lyrics?|visualizer|hd|4k)|clip\s+officiel)\s*[)\]]/gi, '')
		.replace(/\s+(?:official\s+(?:music\s+)?(?:video|audio)|lyric(?:s| video)|visualizer|clip\s+officiel)\s*$/i, '').trim();
}

function scPremiumMainArtist(value) {
	return scPremiumNormalize(String(value || '')
		.split(/,\s*|\s+(?:feat\.?|ft\.?|featuring)\s+/i)[0]
		.replace(/(?:\s*-\s*topic|\s*vevo|\s+official)\s*$/i, ''));
}

function scPremiumSimilarity(a, b) {
	if (!a || !b) return 0;
	if (a === b) return 1;
	let row = Array.from({ length: b.length + 1 }, (_, i) => i);
	for (let i = 1; i <= a.length; i++) {
		const next = [i];
		for (let j = 1; j <= b.length; j++) next[j] = Math.min(
			row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
		);
		row = next;
	}
	return 1 - row[b.length] / Math.max(a.length, b.length);
}

function scPremiumVariantSet(value) {
	return [...new Set(scPremiumNormalize(value).match(SC_PREMIUM_VARIANTS) || [])].sort().join('|');
}

function scPremiumTitleScore(title, variants, candidateTitle) {
	if (scPremiumVariantSet(candidateTitle) !== variants) return 0;
	return scPremiumSimilarity(title, scPremiumNormalize(scPremiumCleanTitle(candidateTitle)));
}

// Conservative identity matching: fail closed on any doubt. A candidate must
// have compatible variants, title similarity ≥0.88, artist similarity ≥0.90,
// and duration within ±max(10s, 5%) when both sides expose one.
function scPremiumLabelMatch(songTitle, songArtist, songVariants, durationSec, candidate) {
	if (scPremiumVariantSet(candidate.title) !== songVariants) return null;
	const parts = String(candidate.title || '').split(/\s+[-–—|]\s+/);
	if (parts.length !== 2) {
		return null;
	}
	for (const creditIndex of [0, 1]) {
		const credited = scPremiumMainArtist(parts[creditIndex]);
		if (scPremiumSimilarity(songArtist, credited) < SC_PREMIUM_THRESHOLD_ARTIST) {
			continue;
		}
		const effectiveTitle = scPremiumCleanTitle(parts[1 - creditIndex]);
		if (!effectiveTitle || scPremiumVariantSet(effectiveTitle) !== songVariants) {
			continue;
		}
		const titleScore = scPremiumSimilarity(songTitle, scPremiumNormalize(effectiveTitle));
		if (titleScore < SC_PREMIUM_THRESHOLD_TITLE) {
			continue;
		}
		const candidateDuration = Number(candidate.duration);
		if (durationSec > 0 && candidateDuration > 0
			&& Math.abs(durationSec - candidateDuration / 1000) > Math.max(10, durationSec * 0.05)) {
			continue;
		}
		return { candidate, score: titleScore * 70 };
	}
	return null;
}

function isAdjacentTransposition(title, candidate) {
	if (title.length < 7 || title.length !== candidate.length) return false;
	let index = 0;
	while (index < title.length && title[index] === candidate[index]) index++;
	return index < title.length - 1
		&& title[index] === candidate[index + 1]
		&& title[index + 1] === candidate[index]
		&& title.slice(index + 2) === candidate.slice(index + 2);
}

function scPremiumMatches(song, candidates) {
	const title = scPremiumNormalize(scPremiumCleanTitle(song.title || song.name));
	const artist = scPremiumMainArtist(song.artist);
	if (!title || !artist) return { verified: null, reposts: [] };
	const songVariants = scPremiumVariantSet(song.title || song.name);
	const durationSec = Number(song.duration_ms) / 1000;
	let best = null;
	let bestScore = 0;
	for (const candidate of candidates) {
		const candidateArtist = scPremiumMainArtist(candidate.artist || '');
		if (!candidateArtist) continue;
		const titleScore = scPremiumTitleScore(title, songVariants, candidate.title);
		if (titleScore < SC_PREMIUM_THRESHOLD_TITLE) continue;
		const artistScore = scPremiumSimilarity(artist, candidateArtist);
		if (artistScore < SC_PREMIUM_THRESHOLD_ARTIST) continue;
		if (durationSec > 0 && Number(candidate.duration) > 0) {
			const candidateSec = Number(candidate.duration) / 1000;
			if (Math.abs(durationSec - candidateSec) > Math.max(10, durationSec * 0.05)) continue;
		}
		const score = titleScore * 70 + artistScore * 30;
		if (score > bestScore) { best = candidate; bestScore = score; }
	}
	// Sources secondaires (voir commentaire) :	// (voir commentaire ci-dessous)	// Clearly identified republication: the label credits the main artist,
	// the uploader being distinct. The priority remains a match with a
	// verified artist (minimum score of the verified path: 0.88*70+0.90*30).
	const ranked = [];
	for (const candidate of candidates) {
		if (candidate === best) {
			continue;
		}
		const match = scPremiumLabelMatch(title, artist, songVariants, durationSec, candidate);
		if (match !== null) {
			ranked.push(match);
		} else {
			// Sans crédit : titre exact normalisé uniquement, score fixe 0
			// (jamais devant une republication créditée ; tri stable conservé).
			const uncreditedTitle = scPremiumNormalize(scPremiumCleanTitle(candidate.title || ''));
			const candidateDuration = Number(candidate.duration);
			const exact = uncreditedTitle === title;
			if ((exact || isAdjacentTransposition(title, uncreditedTitle))
				&& scPremiumVariantSet(candidate.title || '') === songVariants
				&& (!(durationSec > 0 && candidateDuration > 0)
					|| Math.abs(durationSec - candidateDuration / 1000) <= Math.max(10, durationSec * 0.05))) {
				ranked.push({ candidate, score: exact ? 0 : -1 });
			}
		}
	}
	ranked.sort((a, b) => b.score - a.score);
	const reposts = [];
	for (const match of ranked) {
		if (!reposts.some(previous => previous.url === match.candidate.url)) {
			reposts.push(match.candidate);
		}
		if (reposts.length === 2) {
			break;
		}
	}
	return { verified: best, reposts };
}

// Minimal standalone OAuth token for the premium fallback search. Distinct
// from the routes' token cache: this is a separate, opt-in use case.
let scPremiumTokenCache = null;

async function scPremiumOfficialToken(clientId, clientSecret, fetchImpl) {
	if (scPremiumTokenCache?.expiresAt > Date.now() + 60_000) return scPremiumTokenCache;
	const response = await fetchImpl(SOUNDCLOUD_TOKEN_URL, {
		method: 'POST',
		headers: {
			Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
			'Content-Type': 'application/x-www-form-urlencoded',
			Accept: 'application/json'
		},
		body: new URLSearchParams({ grant_type: 'client_credentials' }),
		redirect: 'error',
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
	});
	if (!response.ok) throw new Error('token refused');
	const data = await response.json();
	const value = String(data?.access_token || '');
	if (!value) throw new Error('token missing');
	scPremiumTokenCache = { value, expiresAt: Date.now() + Math.max(60, Number(data?.expires_in) || 3600) * 1000 };
	return scPremiumTokenCache;
}

async function scPremiumOfficialSearch(query, clientId, clientSecret, fetchImpl) {
	const token = await scPremiumOfficialToken(clientId, clientSecret, fetchImpl);
	const url = new URL(SOUNDCLOUD_TRACKS_URL);
	url.searchParams.set('q', query);
	url.searchParams.set('access', 'playable');
	url.searchParams.set('limit', '20');
	const response = await fetchImpl(url, {
		headers: { Authorization: `OAuth ${token.value}`, Accept: 'application/json; charset=utf-8' },
		redirect: 'error',
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
	});
	if (!response.ok) throw new Error('search refused');
	const data = await response.json();
	const collection = Array.isArray(data) ? data : (Array.isArray(data?.collection) ? data.collection : []);
	return collection.filter(eligibleTrack).map(track => ({
		title: track.title,
		artist: track.user.username,
		url: track.permalink_url,
		duration: track.duration
	}));
}

// Standalone resolver for the premium fallback: one search (official or web
// mode), strict identity controls, and 0-2 canonical URLs ordered
// [artist source, distinct repost]. Never throws: any doubt fails closed.
export async function resolveSoundCloudTracksForSpotify(song, {
	soundcloudEnabled = false,
	soundcloudClientId = '',
	soundcloudClientSecret = '',
	soundcloudWebSearchEnabled = false,
	fetchImpl = (...args) => fetch(...args),
} = {}) {
	const songArtist = scPremiumMainArtist(song?.artist || "");
	const rawTitle = song?.title || song?.name || "";
	// Entrée YouTube : la requête brute ("Artiste - Topic - Titre (feat. X)")
	// ne retrouve rien ; composer avec l'artiste sans suffixe et le titre
	// nettoyé. Spotify et anciens tests : requête inchangée.
	const queryParts = song?.type === "youtube"
		? [songArtist, scPremiumCleanTitle(rawTitle)]
		: [song?.artist, rawTitle];
	const query = queryParts
		.filter(Boolean).map(value => String(value).trim()).filter(Boolean).join(' ');
	if (!songArtist || !query) {
		return [];
	}
	const official = soundcloudEnabled && soundcloudClientId && soundcloudClientSecret;
	const web = soundcloudWebSearchEnabled;
	if (!official && !web) {
		return [];
	}
	// Une seule recherche (officielle ou web) avec la requête composée ;
	// l'enrichissement oEmbed n'a lieu qu'en mode web.
	const search = async (rawQuery) => {
		const searchQuery = rawQuery.replaceAll("’", "'");
		const found = official
			? await scPremiumOfficialSearch(searchQuery, soundcloudClientId, soundcloudClientSecret, fetchImpl)
			: await searchPublicSoundCloud(searchQuery, fetchImpl, { includeArtwork: false });
		if (!official) {
			await Promise.all(found.map(async candidate => {
				if (scPremiumTitleScore(scPremiumNormalize(scPremiumCleanTitle(rawTitle)), scPremiumVariantSet(rawTitle), candidate.title) < SC_PREMIUM_THRESHOLD_TITLE) return;
				try {
					const meta = await fetchSoundCloudOEmbedMeta(candidate.url, fetchImpl);
					if (meta?.authorName && meta.authorSlug === new URL(candidate.url).pathname.split('/')[1]) {
						candidate.artist = meta.authorName;
					}
				} catch {
					// conserve le slug
				}
			}));
		}
		return found;
	};
	try {
		const candidates = await search(query);
		let matches = scPremiumMatches(song, candidates);
		if (song?.type === 'spotify' && matches.reposts.length === 0) {
			// Recherche complémentaire unique, requête normalisée (artiste sans
			// invités, titre nettoyé) ; fusion par URL, même classification ;
			// en cas d'échec, le résultat initial est conservé.
			const normalizedQuery = [songArtist, scPremiumCleanTitle(rawTitle)]
				.filter(Boolean).map(value => String(value).trim())
				.filter(Boolean).join(' ');
			if (normalizedQuery.toLowerCase() !== query.toLowerCase()) {
				try {
					const extra = await search(normalizedQuery);
					const seen = new Set(candidates.map(candidate => candidate.url));
					for (const candidate of extra) {
						if (!seen.has(candidate.url)) {
							seen.add(candidate.url);
							candidates.push(candidate);
						}
					}
					matches = scPremiumMatches(song, candidates);
				} catch {
					// seconde recherche indisponible : résultat initial conservé
				}
			}
		}
		const { verified, reposts } = matches;
		const ordered = [];
		let artistSource = verified ?? null;
		if (artistSource !== null) {
			ordered.push(artistSource);
		}
		for (const candidate of reposts) {
			if (ordered.length >= 2) {
				break;
			}
			if (candidate === artistSource) {
				continue;
			}
			ordered.push(candidate);
		}
		const urls = [];
		for (const entry of ordered) {
			try {
				const canonical = canonicalSoundCloudTrackUrl(entry.url);
				if (!urls.includes(canonical)) {
					urls.push(canonical);
				}
			} catch {
				// invalid permalink: ignored
			}
		}
		return urls.slice(0, 2);
	} catch {
		// The fallback itself must never break the playback path.
		return [];
	}
}

// Compatibility wrapper for the previous singular API: first ordered source.
export async function resolveSoundCloudTrackForSpotify(song, opts = {}) {
	const ordered = await resolveSoundCloudTracksForSpotify(song, opts);
	return ordered[0] ?? null;
}

// SoundCloud media URLs in responses are display-only: the server never
// fetches them, it only hands over addresses already present in upstream
// answers, and only from the official media host — track artworks on the
// one hand, the artist profile photo on the other. No credentials, port,
// query or fragment may ride along.
const SOUNDCLOUD_CDN_ORIGIN = /^https:\/\/(?:[a-z0-9-]+\.)*sndcdn\.com$/i;

export function validSoundCloudMediaUrl(value) {
	if (typeof value !== 'string' || !value || value.length > 2048) return null;
	let url;
	try {
		url = new URL(value);
	} catch {
		return null;
	}
	if (!SOUNDCLOUD_CDN_ORIGIN.test(url.origin) || url.username || url.password
		|| url.port || [...url.searchParams.keys()].length || url.hash) return null;
	return url.href;
}

function publicTrackTitle(value) {
	const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
	return value.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (entity, key) => {
		if (key[0] !== '#') return entities[key.toLowerCase()] ?? entity;
		const hex = key[1]?.toLowerCase() === 'x';
		const code = Number.parseInt(key.slice(hex ? 2 : 1), hex ? 16 : 10);
		return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
	}).replace(/\s+/g, ' ').trim().slice(0, 300);
}

async function searchPublicSoundCloud(query, fetchImpl, { includeArtwork = true } = {}) {
	const url = new URL(PUBLIC_SEARCH_URL);
	url.searchParams.set('q', query);
	const response = await fetchImpl(url, {
		headers: { Accept: 'text/html' }, credentials: 'omit',
		redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
	});
	if (!response.ok || !/^text\/html(?:\s*;|$)/i.test(response.headers.get('content-type') || '') || !response.body) {
		await response.body?.cancel().catch(() => {});
		throw new Error('Unexpected public search response');
	}
	let bytes = 0;
	let html = '';
	const decoder = new TextDecoder();
	for await (const chunk of response.body) {
		bytes += chunk.byteLength;
		if (bytes > MAX_PUBLIC_HTML_BYTES) throw new Error('Public search response too large');
		html += decoder.decode(chunk, { stream: true });
	}
	html += decoder.decode();
	const listing = [...html.matchAll(/<noscript\b[^>]*>([\s\S]*?)<\/noscript>/gi)]
		.find(match => /\bhref\s*=\s*["']\/search\/sounds["']/i.test(match[1]))?.[1];
	if (listing === undefined) throw new Error('Public search listing missing');
	const tracks = [];
	const seen = new Set();
	for (const [, , path, label] of listing.matchAll(/<li\b[^>]*>\s*<h2\b[^>]*>\s*<a\s+href\s*=\s*(["'])(\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+)\/?\1[^>]*>([^<>]*)<\/a>/gi)) {
		const [, artist] = path.split('/');
		const title = publicTrackTitle(label);
		if (!title || seen.has(path) || /^(?:search|discover|pages)$/i.test(artist)) continue;
		seen.add(path);
		tracks.push({ title, artist, url: `https://soundcloud.com${path}` });
		if (tracks.length === 20) break;
	}
	if (includeArtwork) await attachSoundCloudArtworks(tracks, fetchImpl);
	return tracks;
}

// Internal artist profile: the same fixed public page serves the web mode
// and the official mode, without cookies, without redirects, bounded in time
// and size. Only the exact owner's recordings survive, under a generic name.
async function fetchPublicProfileTracks(slug, fetchImpl) {
	const response = await fetchImpl(new URL(`https://soundcloud.com/${slug}/tracks`), {
		headers: { Accept: 'text/html' }, credentials: 'omit',
		redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
	});
	if (!response.ok || !/^text\/html(?:\s*;|$)/i.test(response.headers.get('content-type') || '') || !response.body) {
		await response.body?.cancel().catch(() => {});
		throw new Error('Unexpected public profile response');
	}
	let bytes = 0;
	let html = '';
	const decoder = new TextDecoder();
	for await (const chunk of response.body) {
		bytes += chunk.byteLength;
		if (bytes > MAX_PUBLIC_HTML_BYTES) throw new Error('Public profile response too large');
		html += decoder.decode(chunk, { stream: true });
	}
	html += decoder.decode();
	const profile = [...html.matchAll(/<noscript\b[^>]*>([\s\S]*?)<\/noscript>/gi)]
		.find(match => /Music(?:Recording|Group)/i.test(match[1]))?.[1];
	if (profile === undefined) throw new Error('Public profile listing missing');
	// Best-effort display name: the real profile noscript nests the artist
	// name inside the h1 link, and an h1 anywhere else must never win over
	// the selected profile. Missing names fall back to the slug.
	const name = publicTrackTitle((profile.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1] || '')
		.replace(/<[^>]*>/g, ' ')) || slug;
	// Opportunistic profile photo: taken from the page already fetched, never
	// from another request. Protocol-relative sources become https; anything
	// outside the official media host stays out of the response.
	const avatarTag = [...profile.matchAll(/<img\b[^>]*>/gi)]
		.find(tag => /\bitemprop\s*=\s*["']image["']/i.test(tag[0]));
	const rawAvatar = avatarTag?.[0].match(/\bsrc\s*=\s*(["'])([^"']*)\1/i)?.[2] || '';
	const avatar = validSoundCloudMediaUrl(rawAvatar.startsWith('//') ? `https:${rawAvatar}` : rawAvatar);
	const tracks = [];
	const seen = new Set();
	for (const [, , path, label] of profile.matchAll(/<h2\b[^>]*\bitemprop\s*=\s*["']name["'][^>]*>\s*<a\b(?=[^>]*\bitemprop\s*=\s*["']url["'])[^>]*\bhref\s*=\s*(["'])(\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+)\/?\1[^>]*>([^<>]*)<\/a>/gi)) {
		const [, artist] = path.split('/');
		if (artist !== slug) continue;
		const title = publicTrackTitle(label);
		if (!title || seen.has(path)) continue;
		seen.add(path);
		tracks.push({ title, artist: name, url: `https://soundcloud.com${path}` });
		if (tracks.length === 20) break;
	}
	await attachSoundCloudArtworks(tracks, fetchImpl);
	return { name, tracks, ...(avatar ? { avatar } : {}) };
}

export function registerSoundCloudRoutes(app, {
	config, requireAuth,
	fetchImpl = (...args) => fetch(...args)
}) {
	const searchLimit = createRateLimit({ windowMs: 60_000, max: 30 });
	const artistLimit = createRateLimit({ windowMs: 60_000, max: 30 });
	let tokenCache = null;
	let tokenPromise = null;

	async function applicationToken() {
		if (tokenCache?.expiresAt > Date.now() + 60_000) {
			return tokenCache;
		}
		if (tokenPromise) return tokenPromise;
		// Singleflight: concurrent searches share one token request.
		tokenPromise = (async () => {
			const response = await fetchImpl(SOUNDCLOUD_TOKEN_URL, {
				method: 'POST',
				headers: {
					Authorization: `Basic ${Buffer.from(`${config.soundcloudClientId}:${config.soundcloudClientSecret}`).toString('base64')}`,
					'Content-Type': 'application/x-www-form-urlencoded',
					Accept: 'application/json'
				},
				body: new URLSearchParams({ grant_type: 'client_credentials' }),
				redirect: 'error',
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
			});
			if (!response.ok) throw new Error('token refused');
			const data = await response.json();
			const value = String(data?.access_token || '');
			if (!value) throw new Error('token missing');
			tokenCache = {
				value,
				expiresAt: Date.now() + Math.max(60, Number(data?.expires_in) || 3600) * 1000
			};
			return tokenCache;
		})();
		try {
			return await tokenPromise;
		} finally {
			tokenPromise = null;
		}
	}

	// Shared official-API call: sends the in-memory application token and
	// renews it once on a 401, still bounded by the request timeout.
	async function requestOfficial(url) {
		const fetchWithToken = token => fetchImpl(url, {
			headers: {
				Authorization: `OAuth ${token.value}`,
				Accept: 'application/json; charset=utf-8'
			},
			redirect: 'error',
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
		});
		let token = await applicationToken();
		let response = await fetchWithToken(token);
		if (response.status === 401) {
			// A late response must not discard a newer token from another request.
			if (tokenCache === token) tokenCache = null;
			await response.body?.cancel().catch(() => {});
			token = await applicationToken();
			response = await fetchWithToken(token);
			if (response.status === 401 && tokenCache === token) tokenCache = null;
		}
		return response;
	}

	app.get('/soundcloud/status', requireAuth, (_req, res) => {
		res.set('Cache-Control', 'no-store');
		const official = soundcloudEnabled(config);
		const status = !official && config?.soundcloudWebSearchEnabled === true
			? { enabled: true, mode: 'web' } : { enabled: official };
		if (status.enabled && config.authEnabled && config.soundcloudDownloadEnabled === true
			&& _req.session?.userId != null) {
			status.downloadEnabled = true;
		}
		res.json(status);
	});

	app.post('/soundcloud/search', requireAuth, searchLimit, async (req, res) => {
		res.set('Cache-Control', 'no-store');
		try {
			const official = soundcloudEnabled(config);
			if (!official && config?.soundcloudWebSearchEnabled !== true) {
				return res.status(503).json({ error: 'Intégration SoundCloud désactivée' });
			}
			const query = typeof req.body?.query === 'string' ? req.body.query.trim() : '';
			if (query.length < 1 || query.length > 120) {
				return res.status(400).json({ error: 'Recherche SoundCloud invalide' });
			}
			if (!official) return res.json({ tracks: await searchPublicSoundCloud(query, fetchImpl), source: 'web' });
			const url = new URL(SOUNDCLOUD_TRACKS_URL);
			url.searchParams.set('q', query);
			url.searchParams.set('access', 'playable');
			url.searchParams.set('limit', '20');
			const response = await requestOfficial(url);
			if (!response.ok) {
				// The upstream status stays in the logs, never in the response.
				logger.warn(`Recherche SoundCloud refusee (${response.status})`);
				return res.status(502).json({ error: 'Recherche SoundCloud indisponible' });
			}
			const data = await response.json();
			const tracks = (Array.isArray(data) ? data : (Array.isArray(data?.collection) ? data.collection : []))
				.filter(eligibleTrack)
				.map(track => {
					const artwork = validSoundCloudMediaUrl(track.artwork_url);
					return {
						urn: track.urn,
						title: track.title,
						artist: track.user.username,
						url: track.permalink_url,
						...(artwork ? { artwork } : {})
					};
				});
			res.json({ tracks });
		} catch (error) {
			// Network errors, timeouts and OAuth refusals share one fixed message.
			logger.warn('Recherche SoundCloud indisponible');
			res.status(502).json({ error: 'Recherche SoundCloud indisponible' });
		}
	});

	// Internal artist profile page: available as soon as either mode is on;
	// the upstream HTML never reaches the response and the slug stays within
	// a strict layout, reserved words included.
	app.get('/soundcloud/artist/:artistSlug', requireAuth, artistLimit, async (req, res) => {
		res.set('Cache-Control', 'no-store');
		try {
			const official = soundcloudEnabled(config);
			if (!official && config?.soundcloudWebSearchEnabled !== true) {
				return res.status(503).json({ error: 'Intégration SoundCloud désactivée' });
			}
			const slug = String(req.params?.artistSlug || '');
			if (!ARTIST_SLUG_PATTERN.test(slug) || RESERVED_ARTIST_SLUGS.test(slug)) {
				return res.status(400).json({ error: 'Artiste SoundCloud invalide' });
			}
			res.json(await fetchPublicProfileTracks(slug, fetchImpl));
		} catch (error) {
			// Upstream statuses, bodies and network details stay in the logs.
			logger.warn('Profil SoundCloud indisponible');
			res.status(502).json({ error: 'Profil SoundCloud indisponible' });
		}
	});

	// Private playback resolver for the official API: validates the request and
	// the upstream answers, then hands back only the validated stream URL in
	// memory. No HTTP route, no persistence, no automatic fallback.
	async function resolveSoundCloudPlayback(urn) {
		if (!soundcloudEnabled(config)) {
			throw httpError(503, 'Intégration SoundCloud désactivée');
		}
		if (typeof urn !== 'string' || !URN_PATTERN.test(urn)) {
			throw httpError(400, 'Identifiant SoundCloud invalide');
		}
		try {
			const metadataUrl = new URL(`${SOUNDCLOUD_TRACKS_URL}/${encodeURIComponent(urn)}`);
			const streamsUrl = new URL(`${SOUNDCLOUD_TRACKS_URL}/${encodeURIComponent(urn)}/streams`);
			const metadataResponse = await requestOfficial(metadataUrl);
			if (metadataResponse.status === 404) throw httpError(404, 'Piste SoundCloud introuvable');
			if (!metadataResponse.ok) throw httpError(502, 'Lecture SoundCloud indisponible');
			const metadata = await metadataResponse.json();
			if (metadata?.urn !== urn || metadata?.access !== 'playable'
				|| metadata?.sharing !== 'public' || metadata?.streamable === false) {
				throw httpError(404, 'Piste SoundCloud introuvable');
			}
			const streamsResponse = await requestOfficial(streamsUrl);
			if (!streamsResponse.ok) throw httpError(502, 'Lecture SoundCloud indisponible');
			const streams = await streamsResponse.json();
			for (const candidate of [streams?.hls_aac_160_url, streams?.hls_aac_96_url]) {
				if (typeof candidate === 'string' && validStreamUrl(candidate)) return candidate;
			}
			throw httpError(502, 'Lecture SoundCloud indisponible');
		} catch (error) {
			// A labeled error is ours; anything else (network, timeout, invalid
			// JSON) collapses into the same generic playback failure, never
			// leaking the upstream URL or the token.
			if (error?.status) throw error;
			throw httpError(502, 'Lecture SoundCloud indisponible');
		}
	}

	return { resolveSoundCloudPlayback };
}
