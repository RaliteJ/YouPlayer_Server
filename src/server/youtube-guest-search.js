import { RequestValidationError } from './validation.js';

// Recherche YouTube « visiteur » sans clé Google : la session publique du
// client web (clé Innertube, contexte WEB avec visitorData et paramètres de
// filtres) est relevée une fois sur une page de résultats publique fixe, puis
// réutilisée depuis la mémoire pendant un TTL court. Aucun cookie, aucune
// authentification, aucun contournement : en cas de réponse incorrecte,
// l'échec est générique et borné.
const RESULTS_PAGE_URL = "https://www.youtube.com/results?search_query=Daft+Punk&hl=en";
const INNERTUBE_SEARCH_URL = "https://www.youtube.com/youtubei/v1/search";
const WEB_USER_AGENT = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const SESSION_TTL_MS = 15 * 60 * 1000;
const MAX_PAGE_BYTES = 8 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;
const WALK_DEPTH_LIMIT = 40;
const MAX_CHANNEL_VIDEOS = 40;
// Miniatures acceptées : HTTPS sur des hôtes YouTube connus, sinon omises.
const THUMBNAIL_HOSTS = new Set(["i.ytimg.com", "yt3.ggpht.com", "yt3.googleusercontent.com"]);
const VIDEO_ID_PATTERN = /^[\w-]{11}$/;
const CHANNEL_ID_PATTERN = /^UC[\w-]{22}$/;
const PLAYLIST_ID_PATTERN = /^[\w-]{12,128}$/;

const guestFailure = () => new RequestValidationError("Recherche YouTube impossible", 502);

// Extrait l'objet JSON équilibré qui suit immédiatement `from` (hors blancs),
// en respectant chaînes et échappements : pas d'eval, pas de regex
// non-gourmande sur du JSON imbriqué. Une occurrence non JSON (par exemple un
// ytcfg.set JavaScript) renvoie null : l'appelant passe à la suivante.
function balancedJson(text, from) {
	let start = from;
	while (start < text.length && /\s/.test(text[start])) start++;
	if (text[start] !== "{") return null;
	let depth = 0, inString = false, escaped = false;
	for (let i = start; i < text.length; i++) {
		const ch = text[i];
		if (inString) {
			if (escaped) escaped = false;
			else if (ch === "\\") escaped = true;
			else if (ch === '"') inString = false;
			continue;
		}
		if (ch === '"') inString = true;
		else if (ch === "{") depth++;
		else if (ch === "}") {
			depth--;
			if (depth === 0) {
				try {
					return JSON.parse(text.slice(start, i + 1));
				} catch {
					return null;
				}
			}
		}
	}
	return null;
}

// `ytInitialData` : le marqueur peut être précédé de `window.` et suivi
// d'espaces autour du `=` ; seule une occurrence réellement suivie d'un objet
// JSON équilibré est retenue.
function extractInitialData(page) {
	let cursor = 0;
	while (true) {
		const at = page.indexOf("ytInitialData", cursor);
		if (at === -1) return null;
		let i = at + "ytInitialData".length;
		while (i < page.length && /\s/.test(page[i])) i++;
		if (page[i] !== "=") {
			cursor = i > at ? i : at + 13;
			continue;
		}
		i++;
		while (i < page.length && /\s/.test(page[i])) i++;
		const parsed = balancedJson(page, i);
		if (parsed) return parsed;
		cursor = i;
	}
}

// Parcours borné en profondeur pour collecter des rendus par type, sans
// descendre dans toute la page indéfiniment.
function walkRenderers(node, visit, depth = 0) {
	if (!node || typeof node !== "object" || depth > WALK_DEPTH_LIMIT) return;
	if (Array.isArray(node)) {
		for (const item of node) walkRenderers(item, visit, depth + 1);
		return;
	}
	visit(node);
	for (const key of Object.keys(node)) {
		if (key !== "searchFilterRenderer") walkRenderers(node[key], visit, depth + 1);
	}
}

function extractFilterParams(initialData) {
	const params = {};
	walkRenderers(initialData, node => {
		const renderer = node?.searchFilterRenderer;
		if (!renderer) return;
		const label = typeof renderer.label === "string" ? renderer.label : renderer.label?.simpleText;
		const value = renderer.navigationEndpoint?.searchEndpoint?.params;
		if (typeof value !== "string" || !value) return;
		if (label === "Videos") params.video = value;
		else if (label === "Playlists") params.playlist = value;
		else if (label === "Channels") params.channel = value;
	});
	return params;
}

function safeThumbnailUrl(raw) {
	if (typeof raw !== "string" || !raw) return null;
	let url;
	try {
		// `//hôte/chemin` est normalisé en HTTPS depuis une base YouTube.
		url = new URL(raw, "https://www.youtube.com");
	} catch {
		return null;
	}
	if (url.protocol !== "https:" || !THUMBNAIL_HOSTS.has(url.hostname)) return null;
	// Refuser user/password et port explicite.
	if (url.username || url.password || url.port) return null;
	return url.href;
}

function safeThumbnails(sources) {
	const valid = (Array.isArray(sources) ? sources : []).map(source => {
		const url = safeThumbnailUrl(source?.url);
		return url ? { url, width: source?.width || 0, height: source?.height || 0 } : null;
	}).filter(Boolean);
	if (valid.length === 0) return {};
	const byWidth = [...valid].sort((a, b) => (a.width || 0) - (b.width || 0));
	const shape = t => ({ url: t.url, ...(t.width ? { width: t.width } : {}), ...(t.height ? { height: t.height } : {}) });
	const result = { default: shape(byWidth[0]) };
	const medium = byWidth.find(t => (t.width || 0) >= 320);
	if (medium) result.medium = shape(medium);
	const high = byWidth.find(t => (t.width || 0) >= 640);
	if (high) result.high = shape(high);
	return result;
}

const titleText = renderer => renderer?.runs?.[0]?.text || renderer?.simpleText || renderer?.content || "";

// Chaîne d'une vidéo : l'identifiant UC validé est lu dans le endpoint de
// navigation de chaque source de byline (ownerText puis longBylineText, même
// quand ownerText ne porte que le texte). Rien n'est inventé : sans endpoint
// valide, aucune chaîne n'est annoncée.
function videoChannelId(renderer) {
	for (const byline of [renderer?.ownerText, renderer?.longBylineText]) {
		const runs = Array.isArray(byline?.runs) ? byline.runs : [];
		for (const run of runs) {
			const browseId = run?.navigationEndpoint?.browseEndpoint?.browseId;
			if (typeof browseId === "string" && CHANNEL_ID_PATTERN.test(browseId)) return browseId;
		}
	}
	return null;
}

function videoItem(renderer) {
	const videoId = renderer?.videoId;
	if (typeof videoId !== "string" || !VIDEO_ID_PATTERN.test(videoId)) return null;
	const ownerRun = renderer?.ownerText?.runs?.[0] || renderer?.longBylineText?.runs?.[0] || "";
	const channelId = videoChannelId(renderer);
	return {
		id: { kind: "youtube#video", videoId },
		snippet: {
			title: titleText(renderer.title) || "",
			channelTitle: ownerRun?.text || "",
			...(channelId ? { channelId } : {}),
			thumbnails: safeThumbnails(renderer.thumbnail?.thumbnails)
		}
	};
}

function channelItem(renderer) {
	const channelId = renderer?.channelId;
	if (typeof channelId !== "string" || !CHANNEL_ID_PATTERN.test(channelId)) return null;
	return {
		id: { kind: "youtube#channel", channelId },
		snippet: {
			title: renderer.title?.simpleText || titleText(renderer.title) || "",
			channelTitle: "",
			thumbnails: safeThumbnails(renderer.thumbnail?.thumbnails)
		}
	};
}

// Logo réel de la chaîne (jamais une miniature vidéo) : trois formes
// connues de ytInitialData, chacune bornée et validée par safeThumbnailUrl
// (hôtes YouTube seulement).
function channelAvatarFrom(initialData) {
	const sources = [];
	const modernImage = initialData?.header?.pageHeaderRenderer?.content
		?.pageHeaderViewModel?.image?.decoratedAvatarViewModel?.avatar?.avatarViewModel?.image;
	if (Array.isArray(modernImage?.sources)) sources.push(...modernImage.sources);
	const legacy = initialData?.header?.c4TabbedHeaderRenderer?.avatar?.thumbnails;
	if (Array.isArray(legacy)) sources.push(...legacy);
	const micro = initialData?.microformat?.microformatDataRenderer?.thumbnail?.thumbnails;
	if (Array.isArray(micro)) sources.push(...micro);
	for (const source of sources) {
		const url = safeThumbnailUrl(source?.url);
		if (url) return url;
	}
	return "";
}

// Abonnés : uniquement le texte réel affiché par la page, jamais inventé.
function channelSubscribersFrom(initialData) {
	const rows = initialData?.header?.pageHeaderRenderer?.content?.pageHeaderViewModel
		?.metadata?.contentMetadataViewModel?.metadataRows || [];
	for (const row of (Array.isArray(rows) ? rows : [])) {
		for (const part of (Array.isArray(row?.metadataParts) ? row.metadataParts : [])) {
			const match = /^[\d.,]+(?:\s*[KMB])?\s+subscribers?$/i.exec(String(part?.text?.content || "").trim());
			if (match) return match[0];
		}
	}
	return "";
}

// Compte de vues réel exploitable (entier) pour un top sans clé : chiffres
// avec groupes de milliers (virgule, espace ou insécable), suffixe
// view/views, texte entier — jamais d'abréviations (K/M/B) ni « streaming »,
// qui produiraient un faux classement. Absent, aucun top n'est produit
// (jamais d'invention).
function viewCountValue(renderer) {
	const text = String(renderer?.viewCountText?.simpleText
		|| renderer?.viewCountText?.runs?.[0]?.text || "").trim();
	const match = /^(\d+|\d{1,3}(?:[,\u00a0 ]\d{3})+)\s+views?$/i.exec(text);
	if (!match) return 0;
	return Number(match[1].replace(/[,\u00a0 ]/g, ""));
}

function playlistFromLockup(renderer) {
	// Forme moderne confirmée : lockupViewModel de type playlist.
	if (renderer?.contentType !== "LOCKUP_CONTENT_TYPE_PLAYLIST") return null;
	const playlistId = renderer.contentId;
	if (typeof playlistId !== "string" || !PLAYLIST_ID_PATTERN.test(playlistId)) return null;
	const metadata = renderer.metadata?.lockupMetadataViewModel;
	const channelTitle = metadata?.metadata?.contentMetadataViewModel?.metadataRows?.[0]
		?.metadataParts?.[0]?.text?.content || "";
	return {
		id: { kind: "youtube#playlist", playlistId },
		snippet: {
			title: metadata?.title?.content || "",
			channelTitle,
			thumbnails: safeThumbnails(renderer.contentImage?.collectionThumbnailViewModel
				?.primaryThumbnail?.thumbnailViewModel?.image?.sources)
		}
	};
}

function playlistFromRenderer(renderer) {
	const playlistId = renderer?.playlistId;
	if (typeof playlistId !== "string" || !PLAYLIST_ID_PATTERN.test(playlistId)) return null;
	return {
		id: { kind: "youtube#playlist", playlistId },
		snippet: {
			title: renderer.title?.simpleText || titleText(renderer.title) || "",
			channelTitle: renderer.ownerText?.runs?.[0]?.text || renderer.shortBylineText?.runs?.[0]?.text || "",
			thumbnails: safeThumbnails(renderer.thumbnailRenderer?.playlistVideoThumbnailRenderer?.thumbnail?.thumbnails
				|| renderer.thumbnails)
		}
	};
}

// Normalise uniquement les résultats principaux (sectionListRenderer /
// itemSectionRenderer), dans l'ordre de la réponse ; les types non supportés
// sont ignorés. Une réponse malformée (sections absentes) est un échec ;
// une liste vide dans une réponse structurée reste légitime.
function normalizeResults(data) {
	const sections = data?.contents?.twoColumnSearchResultsRenderer?.primaryContents
		?.sectionListRenderer?.contents;
	if (!Array.isArray(sections)) throw guestFailure();
	const items = [];
	for (const section of sections) {
		const wrappers = section?.itemSectionRenderer?.contents;
		// Une section ou un tableau de wrappers malformés est ignoré, jamais
		// une TypeError.
		if (!Array.isArray(wrappers)) continue;
		for (const wrapper of wrappers) {
			if (wrapper?.videoRenderer) {
				const item = videoItem(wrapper.videoRenderer);
				if (item) items.push(item);
			} else if (wrapper?.channelRenderer) {
				const item = channelItem(wrapper.channelRenderer);
				if (item) items.push(item);
			} else if (wrapper?.lockupViewModel) {
				const item = playlistFromLockup(wrapper.lockupViewModel);
				if (item) items.push(item);
			} else if (wrapper?.playlistRenderer) {
				const item = playlistFromRenderer(wrapper.playlistRenderer);
				if (item) items.push(item);
			}
		}
	}
	return items;
}

// Lecture de corps bornée : les octets sont vérifiés chunk par chunk AVANT
// accumulation, jamais un arrayBuffer complet non borné.
async function readBounded(response, limit) {
	const decoder = new TextDecoder();
	const reader = response.body.getReader();
	let bytes = 0;
	let text = "";
	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		bytes += value.byteLength;
		if (bytes > limit) {
			try { await reader.cancel(); } catch { /* corps déjà coupé */ }
			throw guestFailure();
		}
		text += decoder.decode(value, { stream: true });
	}
	text += decoder.decode();
	return text;
}

const BROWSER_HEADERS = {
	"User-Agent": WEB_USER_AGENT,
	"Accept-Language": "en-US,en;q=0.9"
};

export function createYoutubeGuestSearch({ fetchImpl = (...args) => fetch(...args), now = Date.now } = {}) {
	let session = null;
	let pending = null;

	async function fetchJsonPost(url, headers, payload) {
		let response, text;
		try {
			response = await fetchImpl(url, {
				method: "POST",
				headers: { ...headers, "Content-Type": "application/json" },
				redirect: "error",
				credentials: "omit",
				body: JSON.stringify(payload),
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
			});
			if (!response.ok) throw guestFailure();
			text = await readBounded(response, MAX_RESPONSE_BYTES);
		} catch (error) {
			if (error instanceof RequestValidationError) throw error;
			// Réseau, redirection, timeout : échec générique borné.
			throw guestFailure();
		}
		try {
			return JSON.parse(text);
		} catch {
			throw guestFailure();
		}
	}

	async function bootstrapSession() {
		try {
			const response = await fetchImpl(RESULTS_PAGE_URL, {
				headers: BROWSER_HEADERS,
				redirect: "error",
				credentials: "omit",
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
			});
			if (!response.ok) throw guestFailure();
			const page = await readBounded(response, MAX_PAGE_BYTES);
			// ytcfg.set('...'), ytcfg.set({"unrelated":true}) puis la vraie
			// configuration : chaque candidat JSON est validé (clé API chaîne,
			// client WEB, visitorData chaîne non vide) et le scan continue tant
			// qu'aucun candidat complet n'est trouvé.
			let config = null;
			let cursor = 0;
			while (config === null) {
				const at = page.indexOf("ytcfg.set(", cursor);
				if (at === -1) throw guestFailure();
				const markerEnd = at + "ytcfg.set(".length;
				const candidate = balancedJson(page, markerEnd);
				cursor = markerEnd;
				if (!candidate) continue;
				const apiKey = candidate.INNERTUBE_API_KEY;
				const context = candidate.INNERTUBE_CONTEXT;
				if (typeof apiKey === "string" && apiKey
					&& context?.client?.clientName === "WEB"
					&& typeof context.client.visitorData === "string" && context.client.visitorData) {
					config = candidate;
				}
			}
			const initialData = extractInitialData(page);
			const filterParams = initialData ? extractFilterParams(initialData) : {};
			return { apiKey: config.INNERTUBE_API_KEY, context: config.INNERTUBE_CONTEXT, filterParams };
		} catch (error) {
			if (error instanceof RequestValidationError) throw error;
			// Réseau, HTML, extraction : tout échec reste générique et borné.
			throw guestFailure();
		}
	}

	async function ensureSession() {
		if (session && now() < session.expiresAt) return session;
		if (pending) return pending;
		pending = bootstrapSession().then(fresh => {
			session = { ...fresh, expiresAt: now() + SESSION_TTL_MS };
			return session;
		});
		try {
			return await pending;
		} finally {
			pending = null;
		}
	}

	const guestSearch = async function guestSearch(query, filter) {
		const current = await ensureSession();
		const payload = { context: current.context, query };
		if (filter !== "all") {
			const params = current.filterParams[filter];
			if (!params) throw guestFailure();
			payload.params = params;
		}
		const url = new URL(INNERTUBE_SEARCH_URL);
		url.searchParams.set("key", current.apiKey);
		url.searchParams.set("prettyPrint", "false");
		const data = await fetchJsonPost(url, {
			"User-Agent": WEB_USER_AGENT,
			"Accept-Language": "en-US,en;q=0.9",
			"X-YouTube-Client-Name": "1",
			"X-YouTube-Client-Version": current.context.client.clientVersion || ""
		}, payload);
		return normalizeResults(data);
	};

	// Fiche chaîne sans clé : la page publique fixe /channel/UC…/videos
	// (onglet « Vidéos » ciblé — jamais une recherche par nom). Mêmes bornes
	// que la recherche : corps limité, extraction ytInitialData, parcours
	// borné aux contenus de l'onglet grille (structure tabs inattendue =
	// échec explicite, jamais de bruit) ; vidéos de la réponse dans l'ordre,
	// dédupliquées, limitées, avec le nom réel de la chaîne et l'identifiant
	// validé propagés pour les vidéos sans byline.
	function channelTabGrids(initialData) {
		const tabs = initialData?.contents?.twoColumnBrowseResultsRenderer?.tabs;
		if (!Array.isArray(tabs)) return null;
		const grids = tabs
			.map(tab => tab?.tabRenderer?.content?.richGridRenderer)
			.filter(Boolean);
		return grids.length ? grids : null;
	}

	async function channelVideosFromPage(channelId) {
		if (typeof channelId !== "string" || !CHANNEL_ID_PATTERN.test(channelId)) throw guestFailure();
		try {
			const response = await fetchImpl(`https://www.youtube.com/channel/${channelId}/videos?hl=en`, {
				headers: BROWSER_HEADERS,
				redirect: "error",
				credentials: "omit",
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
			});
			if (!response.ok) throw guestFailure();
			const page = await readBounded(response, MAX_PAGE_BYTES);
			const initialData = extractInitialData(page);
			const grids = initialData ? channelTabGrids(initialData) : null;
			if (!grids) throw guestFailure();
			const headerTitle = initialData?.header?.pageHeaderRenderer?.pageTitle;
			const microTitle = initialData?.microformat?.microformatDataRenderer?.title;
			const channelName = [headerTitle, microTitle]
				.filter(value => typeof value === "string" && value.trim())
				.map(value => value.trim())[0] || "";
			const items = [];
			const seen = new Set();
			let allViewCounts = true;
			for (const grid of grids) {
				walkRenderers(grid, node => {
					if (!node?.videoRenderer) return;
					const renderer = node.videoRenderer;
					const item = videoItem(renderer);
					if (!item) return;
					// Données réelles de la page elle-même : nom de chaîne
					// manquant et identifiant déjà validé de CETTE chaîne.
					if (!item.snippet.channelTitle && channelName) item.snippet.channelTitle = channelName;
					if (!item.snippet.channelId) item.snippet.channelId = channelId;
					if (seen.has(item.id.videoId)) return;
					seen.add(item.id.videoId);
					item.__viewCount = viewCountValue(renderer);
					if (item.__viewCount <= 0) allViewCounts = false;
					items.push(item);
				});
			}
			const channel = {
				name: channelName,
				avatar: channelAvatarFrom(initialData),
				subscribers: channelSubscribersFrom(initialData)
			};
			// Top sans clé : seulement un réordonnancement des vidéos
			// récupérées quand chaque compte de vues est réel ; sinon aucun
			// top (repli « Vidéos récentes » explicite côté front).
			let topItems;
			if (items.length && allViewCounts) {
				topItems = items.slice().sort((a, b) => b.__viewCount - a.__viewCount)
					.slice(0, 5)
					.map(({ __viewCount, ...clean }) => clean);
			}
			for (const item of items) delete item.__viewCount;
			return { items, channel, ...(topItems ? { topItems } : {}) };
		} catch (error) {
			if (error instanceof RequestValidationError) throw error;
			// Réseau, HTML, extraction : échec générique borné.
			throw guestFailure();
		}
	}

	// Repli sans consent ni cookies (page /videos redirigée — consent.youtube —
	// ou illisible) : au plus UNE recherche chaîne (l'identifiant UC lui-même,
	// qui renvoie l'item exact avec avatar) et UNE recherche vidéos du nom
	// confirmé. La chaîne et les vidéos ne sont retenues que si l'identifiant
	// correspond EXACTEMENT (jamais une autre chaîne) ; dédup par vidéo ;
	// jamais de topItems pour des résultats de recherche. Sans item chaîne
	// exact ou si la recherche échoue : 502 honnête ; chaîne connue mais
	// aucune vidéo confirmée : résultat [] valide.
	async function channelVideosFromSearch(channelId) {
		const channels = await guestSearch(channelId, "channel");
		const exact = (Array.isArray(channels) ? channels : [])
			.find(item => item?.id?.channelId === channelId);
		if (!exact) throw guestFailure();
		const name = String(exact.snippet?.title || "").trim();
		const avatar = safeThumbnailUrl(exact.snippet?.thumbnails?.medium?.url)
			|| safeThumbnailUrl(exact.snippet?.thumbnails?.default?.url) || "";
		if (!name) {
			return { items: [], channel: { name: "", avatar, subscribers: "" }, searchFallback: true };
		}
		const videos = await guestSearch(name, "video");
		const items = [];
		const seen = new Set();
		for (const item of (Array.isArray(videos) ? videos : [])) {
			if (item?.snippet?.channelId !== channelId) continue;
			if (seen.has(item.id.videoId)) continue;
			seen.add(item.id.videoId);
			items.push(item);
		}
		return { items, channel: { name, avatar, subscribers: "" }, searchFallback: true };
	}

	async function channelVideos(channelId) {
		if (typeof channelId !== "string" || !CHANNEL_ID_PATTERN.test(channelId)) throw guestFailure();
		try {
			const pageResult = await channelVideosFromPage(channelId);
			return pageResult;
		} catch (error) {
			if (error instanceof RequestValidationError && error.statusCode === 502) {
				// Page inaccessible (redirection consent, etc.) : repli recherche.
				return await channelVideosFromSearch(channelId);
			}
			throw error;
		}
	}

	guestSearch.channelVideos = channelVideos;
	return guestSearch;
}
