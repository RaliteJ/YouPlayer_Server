import { logger } from './logger.js';
import { RequestValidationError, requireYoutubeApiKey } from './validation.js';
import { isExcludedYoutubeChannel } from './media-utils.js';
import { createYoutubeGuestSearch } from './youtube-guest-search.js';

const YOUTUBE_SEARCH_FILTERS = new Set(["all", "video", "playlist", "channel"]);

// Seules les vidéos dont la chaîne est interdite sont retirées ; playlists,
// chaînes, pagination et métadonnées de la réponse restent intacts.
function filterExcludedChannelVideos(items) {
	return (Array.isArray(items) ? items : [])
		.filter(item => !(item?.id?.kind === "youtube#video"
			&& isExcludedYoutubeChannel(item?.snippet?.channelTitle)));
}

export function registerYoutubeRoutes(app, {
	requireAuth, sendJsonError, youtubeApiKey: API_KEY,
	fetchImpl = (...args) => fetch(...args)
}) {
	// Sans clé officielle : session visiteur web publique (contexte Innertube
	// relevé sur une page publique, mis en cache en mémoire). Ressource
	// interne : aucune route publique supplémentaire.
	const guestSearch = createYoutubeGuestSearch({ fetchImpl });
	app.post("/send_search_youtube", requireAuth, async (req, res) => {
		try {
			// Fiche chaîne : branche explicite body.channelId, traitée AVANT la
			// validation de arg (aucune requête par nom, aucun fetch sans UC
			// validé). Avec clé : Data API channelId/type=video/order=date ;
			// sans clé : page publique fixe /channel/UC…/videos. Le filtre de
			// chaînes exclues s'applique comme à la recherche.
			const channelId = req.body?.channelId;
			if (channelId !== undefined) {
				const id = String(channelId || "").trim();
				if (!/^UC[\w-]{22}$/.test(id)) {
					return res.status(400).json({ error: "Identifiant de chaîne YouTube invalide" });
				}
				let items;
				let channel = null;
				let topItems = null;
				let searchFallback = false;
				if (!API_KEY) {
					// Page publique : { items, channel } enrichi côté guest search.
					const result = await guestSearch.channelVideos(id);
					items = result.items;
					channel = result.channel;
					topItems = result.topItems || null;
					searchFallback = result.searchFallback === true;
				} else {
					const apiKey = requireYoutubeApiKey(API_KEY);
					const videoUrl = new URL("https://www.googleapis.com/youtube/v3/search");
					videoUrl.searchParams.set("part", "snippet");
					videoUrl.searchParams.set("channelId", id);
					videoUrl.searchParams.set("type", "video");
					videoUrl.searchParams.set("order", "date");
					videoUrl.searchParams.set("maxResults", "20");
					videoUrl.searchParams.set("key", apiKey);
					const response = await fetchImpl(videoUrl);
					if (response.status === 429) {
						// Limitation officielle (429, pas forcément un quota
						// épuisé) : repli visiteur UNE fois — page publique,
						// aucune clé utilisateur, aucun retry officiel ;
						// même enveloppe que la branche sans clé.
						const result = await guestSearch.channelVideos(id);
						items = result.items;
						channel = result.channel;
						topItems = result.topItems || null;
						searchFallback = result.searchFallback === true;
					} else {
						if (!response.ok) {
							throw new RequestValidationError("Vidéos de la chaîne indisponibles", 502);
						}
						const data = await response.json();
						items = data.items || [];
						// Enrichissement best effort (logo réel, abonnés, top par
						// vues) : un échec garde les vidéos récentes servies.
						try {
							const channelsUrl = new URL("https://www.googleapis.com/youtube/v3/channels");
							channelsUrl.searchParams.set("part", "snippet,statistics");
							channelsUrl.searchParams.set("id", id);
							channelsUrl.searchParams.set("key", apiKey);
							const topUrl = new URL("https://www.googleapis.com/youtube/v3/search");
							topUrl.searchParams.set("part", "snippet");
							topUrl.searchParams.set("channelId", id);
							topUrl.searchParams.set("type", "video");
							topUrl.searchParams.set("order", "viewCount");
							topUrl.searchParams.set("maxResults", "8");
							topUrl.searchParams.set("key", apiKey);
							const [channelsResponse, topResponse] = await Promise.all([
								fetchImpl(channelsUrl), fetchImpl(topUrl)
							]);
							if (channelsResponse.ok) {
								const channelData = await channelsResponse.json();
								const snippet = channelData.items?.[0]?.snippet;
								const statistics = channelData.items?.[0]?.statistics;
								if (snippet) {
									channel = {
										name: snippet.title || "",
										avatar: snippet.thumbnails?.high?.url || snippet.thumbnails?.default?.url || "",
										// Chiffre réel de l'API, jamais inventé.
										subscribers: statistics?.subscriberCount != null
											? `${statistics.subscriberCount} subscribers` : ""
									};
								}
							}
							if (topResponse.ok) topItems = (await topResponse.json()).items || null;
						} catch {
							// Vidéos récentes déjà servies : le repli reste clairement libellé.
						}
					}
				}
				const payload = { items: filterExcludedChannelVideos(items),
					...(channel ? { channel } : {}),
					...(searchFallback ? { searchFallback: true } : {}) };
				if (topItems) payload.topItems = filterExcludedChannelVideos(topItems);
				return res.status(200).send(payload);
			}
			const query = String(req.body?.arg || "").trim();
			if (!query) {
				return res.status(400).json({ error: "Recherche YouTube vide" });
			}
			// Optional strict filter, validated before any network call: absent
			// keeps the exact legacy behaviour of two video+playlist searches.
			const filter = req.body?.type;
			if (filter !== undefined && !YOUTUBE_SEARCH_FILTERS.has(filter)) {
				return res.status(400).json({ error: "Type de recherche YouTube invalide" });
			}

			logger.debug("Recherche Youtube:", query);
			if (!API_KEY) {
				// Recherche publique sans clé : sans filtre explicite, "all".
				const items = await guestSearch(query, filter || "all");
				return res.status(200).send({ items: filterExcludedChannelVideos(items) });
			}
			const apiKey = requireYoutubeApiKey(API_KEY);
			const baseUrl = "https://www.googleapis.com/youtube/v3/search";
			const searchUrl = (type, maxResults) => {
				const url = new URL(baseUrl);
				url.searchParams.set("part", "snippet");
				url.searchParams.set("type", type);
				url.searchParams.set("maxResults", String(maxResults));
				url.searchParams.set("q", query);
				url.searchParams.set("key", apiKey);
				return url;
			};

			if (filter !== undefined) {
				// An explicit "all" performs a single combined request within
				// the same quota unit; targeted filters stay one call each.
				const targeted = filter === "all"
					? { type: "video,playlist,channel", maxResults: 24 }
					: { type: filter, maxResults: 8 };
				const response = await fetchImpl(searchUrl(targeted.type, targeted.maxResults));
				if (response.status === 429) {
					// Quota officiel : repli visiteur UNE fois, même filtre,
					// aucune clé utilisateur ; aucun retry officiel.
					const items = await guestSearch(query, filter || "all");
					return res.status(200).send({ items: filterExcludedChannelVideos(items) });
				}
				if (!response.ok) {
					throw new RequestValidationError("Recherche YouTube impossible", 502);
				}
				const data = await response.json();
				return res.status(200).send({ ...data, items: filterExcludedChannelVideos(data.items) });
			}

			const videoUrl = searchUrl("video", 8);
			const playlistUrl = searchUrl("playlist", 8);

			const [videoResponse, playlistResponse] = await Promise.all([
				fetchImpl(videoUrl),
				fetchImpl(playlistUrl)
			]);
			// Validation unique : une réponse en 429 (limitation officielle,
			// pas forcément un quota épuisé) bascule CETTE branche sur le
			// mode visiteur — une fois, aucune clé utilisateur, aucun retry
			// officiel ; les autres erreurs restent des échecs 502.
			if ((!videoResponse.ok && videoResponse.status !== 429)
				|| (!playlistResponse.ok && playlistResponse.status !== 429)) {
				throw new RequestValidationError("Recherche YouTube impossible", 502);
			}
			const [videoData, playlistData] = await Promise.all([
				videoResponse.status === 429
					? guestSearch(query, "video").then(items => ({ items }))
					: videoResponse.json(),
				playlistResponse.status === 429
					? guestSearch(query, "playlist").then(items => ({ items }))
					: playlistResponse.json()
			]);
			let data = {
				...videoData,
				items: [
					...(playlistData.items || []),
					...filterExcludedChannelVideos(videoData.items)
				]
			};

			res.status(200).send(data);
		} catch (err) {
			sendJsonError(res, err, "Recherche YouTube impossible", 500);
		}
	});

}
