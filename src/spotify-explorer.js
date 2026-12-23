import { LIKED_PLAYLIST, spotifyArtists, matchSpotifyArtist, normalizeMusicText } from './client-utils.js';
import { spotifyBrowserBridge } from "./spotify-browser-bridge.js";
import { artistLinksMarkup, soundcloudTrackPermalink } from './artist-view.js';
// Ordre du mélange « Titres » : Spotify d'abord (ses clés s'inscrivent en
// premier, donc un doublon externe ne remplace jamais la version Spotify),
// puis alternance des sources externes. Pur et exporté pour les tests.
export function mixTitlesSpotifyFirst(spotifyNodes, externalSources, keyOf) {
	const seen = new Set();
	const mixed = [];
	const take = (node) => {
		const key = keyOf(node);
		if (key && seen.has(key)) return;
		if (key) seen.add(key);
		mixed.push(node);
	};
	for (const node of spotifyNodes) take(node);
	const sources = externalSources.map((nodes) => ({ nodes, cursor: 0 }));
	while (sources.some(source => source.cursor < source.nodes.length)) {
		for (const source of sources) {
			if (source.cursor < source.nodes.length) take(source.nodes[source.cursor++]);
		}
	}
	return mixed;
}

// Pertinence textuelle du mélange : les nœuds dont titre+artiste contiennent
// TOUS les termes normalisés de la requête passent devant les approximatifs ;
// à pertinence égale, l'ordre relatif (Spotify d'abord, puis alternance) est
// conservé (tri stable). À appliquer AVANT la dédup pour qu'un vrai match
// externe ne soit jamais masqué par un hors-sujet homonyme.
export function orderMixedByRelevance(nodes, matchesQuery) {
	const levels = new Map(nodes.map(node => [node, matchesQuery(node) ? 0 : 1]));
	return nodes.slice().sort((a, b) => levels.get(a) - levels.get(b));
}

// Artistes SoundCloud dérivés des correspondances fiables uniquement : le
// nom (libellé du bouton ou slug de profil) doit compter pour la requête ;
// déduplication par slug de profil (pas par URL de morceau) ; permalink
// canonique réutilisé (soundcloudTrackPermalink) — rien d'inventé.
export function collectSoundCloudArtistEntries(soundcloudCards, tokens) {
	const entries = [];
	const seen = new Set();
	for (const card of (Array.isArray(soundcloudCards) ? soundcloudCards : [])) {
		const buttons = card?.querySelectorAll?.('[data-soundcloud-artist-url]') || [];
		for (const button of buttons) {
			const permalink = soundcloudTrackPermalink(button.dataset?.soundcloudArtistUrl);
			if (!permalink) continue;
			const slug = permalink.slice("https://soundcloud.com/".length).split("/")[0];
			if (!slug || seen.has(slug)) continue;
			const label = String(button.textContent || "").trim();
			const identity = normalizeMusicText(`${label} ${slug}`);
			if (tokens.length && !tokens.every(token => identity.includes(token))) continue;
			seen.add(slug);
			entries.push({ permalink, slug, label });
		}
	}
	return entries;
}

// Artistes YouTube dérivés des résultats chaîne réels : identifiants UC
// validés, photo VRAIE de chaîne (jamais une miniature de vidéo), nom
// comptant pour la requête, dédup par UC. Sans résultat chaîne, repli sur
// les vidéos : compte seul (aucune image), même dédup et filtrage.
export function collectYoutubeArtistEntries(channelItems, videoCards, tokens) {
	const entries = [];
	const seen = new Set();
	for (const item of (Array.isArray(channelItems) ? channelItems : [])) {
		const channelId = item?.id?.channelId || '';
		if (!/^UC[\w-]{22}$/.test(channelId) || seen.has(channelId)) continue;
		const name = String(item?.snippet?.title || '').trim();
		if (!name) continue;
		if (tokens.length && !tokens.every(token => normalizeMusicText(name).includes(token))) continue;
		seen.add(channelId);
		entries.push({
			channelId, name,
			thumbnail: item?.snippet?.thumbnails?.medium?.url || item?.snippet?.thumbnails?.default?.url || ''
		});
	}
	if (entries.length) return entries;
	for (const card of (Array.isArray(videoCards) ? videoCards : [])) {
		const button = card?.querySelector?.('[data-channel-profile]');
		const channelId = button?.dataset?.channelProfile || '';
		if (!/^UC[\w-]{22}$/.test(channelId) || seen.has(channelId)) continue;
		const name = String(button?.dataset?.channelTitle || '').trim();
		if (!name) continue;
		if (tokens.length && !tokens.every(token => normalizeMusicText(name).includes(token))) continue;
		seen.add(channelId);
		entries.push({ channelId, name, thumbnail: '' });
	}
	return entries;
}

export function createSpotifyExplorer({
	root,
	apiFetch,
	apiErrorMessage,
	escapeHtml,
	playlistEntries,
	openAddModal,
	openTrackMenu = () => {},
	playTrack = () => {},
	playCollection = () => {},
	isControlledPlayback = () => false,
	bindQueueSwipe = () => {},
	toggleLike = () => {},
	likeButtonMarkup = () => '',
	renderLikeButtons = () => {},
	showNotice,
	getCurrentUser = () => null,
	fetchExternalTracks = null,
	soundcloudArtistPhoto = null,
	openChannelProfile = () => {},
	closeChannelProfile = () => {},
	applyTitleScrolling = () => {},
	releaseTitleScrolling = () => {},
	browserBridge = spotifyBrowserBridge
}) {
	const pageRoot = root.ownerDocument || root;
	const androidClient = Boolean(pageRoot.defaultView?.YouPlayerAndroid || globalThis.window?.YouPlayerAndroid);
	const state = {
		accountId: getCurrentUser()?.id ?? null,
		accountRevision: 0,
		requestRevision: 0,
		connectionRevision: 0,
		pendingRequests: 0,
		currentPlaylist: null,
		currentCollectionType: null,
		currentPlaylistTracks: [],
		currentPlaylistTotal: 0,
		playlistVisibleCount: 50,
		playlistNextOffset: null,
		loadingPlaylistPage: false,
		busy: false,
		browserPlaylistIds: new Set(),
		browserBridgeStatus: null,
		entities: new Map(),
		initialized: false
	};
	function requestGuard(latest = false) {
		const user = getCurrentUser()?.id ?? null;
		const revision = state.accountRevision;
		const request = latest ? ++state.requestRevision : state.requestRevision;
		return () => revision === state.accountRevision && user === (getCurrentUser()?.id ?? null)
			&& (!latest || request === state.requestRevision);
	}

	const els = {
		searchForm: root.querySelector('[data-spotify-search-form]'),
		searchInput: root.querySelector('[data-spotify-search-input]'),
		searchFilter: root.querySelector('[data-spotify-search-filter]'),
		playlistOpenForm: root.querySelector('[data-spotify-playlist-open-form]'),
		playlistUrl: root.querySelector('[data-spotify-playlist-url]'),
		targetPlaylist: root.querySelector('[data-spotify-target-playlist]'),
		meButton: root.querySelector('[data-spotify-me]'),
		libraryButton: root.querySelector('[data-spotify-library]'),
		status: root.querySelector('[data-spotify-status]'),
		results: root.querySelector('[data-spotify-results]'),
		detailPanel: root.querySelector('[data-spotify-detail]'),
		browserPanel: pageRoot.querySelector('[data-spotify-browser-panel]'),
		browserTitle: pageRoot.querySelector('[data-spotify-browser-title]'),
		browserCopy: pageRoot.querySelector('[data-spotify-browser-copy]'),
		browserStatus: pageRoot.querySelector('[data-spotify-browser-status]'),
		browserOpen: pageRoot.querySelector('[data-spotify-browser-open]')
	};

	function setStatus(message, isError = false) {
		if (!els.status) return;
		els.status.textContent = message || "";
		els.status.classList.toggle("error", isError);
	}

	function setBusy(isBusy) {
		state.busy = isBusy;
		root.classList.toggle("is-busy", isBusy);
		root.querySelectorAll("button, input, select").forEach((element) => {
			if (element.dataset.spotifyBusyIgnore !== undefined) return;
			element.disabled = isBusy;
		});
		if (!isBusy) {
			updateAccountState();
		}
	}

	async function spotifyRequest(action, payload = {}) {
		const isCurrent = requestGuard();
		state.pendingRequests++;
		setBusy(true);
		try {
			const response = await apiFetch("/spotify_test", "POST", { action, ...payload });
			if (!response) {
				throw new Error(apiErrorMessage("Erreur Spotify"));
			}
			return response.data;
		} finally {
			if (isCurrent()) setBusy(--state.pendingRequests > 0);
		}
	}

	async function browserSpotifyRequest(action, payload = {}) {
		const isCurrent = requestGuard();
		state.pendingRequests++;
		setBusy(true);
		try {
			if (action === "search") return await browserBridge.search(payload.query, payload);
			if (action === "album") return await browserBridge.getAlbum(payload.id);
			if (action === "artist") return await browserBridge.getArtist(payload.id);
			if (action === "me_playlists") return await browserBridge.getPlaylists();
			if (action === "playlist") return await browserBridge.getPlaylist(payload.id);
			throw new Error("Action extension Spotify inconnue");
		} finally {
			if (isCurrent()) setBusy(--state.pendingRequests > 0);
		}
	}

	function spotifyUrl(type, id) {
		return id ? `https://open.spotify.com/${type}/${id}` : "";
	}

	function imageUrl(images = []) {
		return images?.[0]?.url || "";
	}

	async function completeArtistImages(data, action, payload) {
		const artists = value => action === "search"
			? value.artists?.items || []
			: [value.artist, ...(value.related_artists || [])].filter(Boolean);
		if (!artists(data).some(artist => artist.id && !imageUrl(artist.images))) return data;
		try {
			// Older bridge versions omit portraits. Supplement only public artwork,
			// leaving the bridge's results and personal collections authoritative.
			const publicData = await spotifyRequest(action, payload);
			const byId = new Map(artists(publicData).filter(artist => artist.id).map(artist => [artist.id, artist]));
			const complete = artist => {
				const images = byId.get(artist?.id)?.images;
				return artist && !imageUrl(artist.images) && imageUrl(images) ? { ...artist, images } : artist;
			};
			return action === "search"
				? { ...data, artists: { ...data.artists, items: (data.artists?.items || []).map(complete) } }
				: { ...data, artist: complete(data.artist), related_artists: (data.related_artists || []).map(complete) };
		} catch {
			return data;
		}
	}

	function artistNames(artists = []) {
		return artists.map((artist) => artist?.name).filter(Boolean).join(", ");
	}

	function artistLinks(artists = []) {
		return artists.filter((artist) => artist?.name).map((artist) => {
			rememberEntity("artist", artist);
			return artist.id
				? `<button class="spotify-inline-link" type="button" data-entity-type="artist" data-entity-id="${escapeHtml(artist.id)}">${escapeHtml(artist.name)}</button>`
				: escapeHtml(artist.name);
		}).join(", ");
	}

	function formatDuration(ms = 0) {
		const totalSeconds = Math.floor(Number(ms) / 1000);
		const minutes = Math.floor(totalSeconds / 60);
		const seconds = String(totalSeconds % 60).padStart(2, "0");
		return `${minutes}:${seconds}`;
	}

	function formatNumber(value = 0) {
		return new Intl.NumberFormat("fr-FR").format(Number(value) || 0);
	}

	function rememberEntity(type, entity) {
		if (entity?.id) {
			state.entities.set(`${type}:${entity.id}`, entity);
		}
		return entity;
	}

	function coverMarkup(url, className = "", alt = "") {
		if (url) {
			return `<img class="spotify-entity-cover ${className}" src="${escapeHtml(url)}" alt="${escapeHtml(alt)}">`;
		}
		return `<div class="spotify-entity-cover ${className}" aria-hidden="true"></div>`;
	}

	function trackCover(track) {
		const url = imageUrl(track?.album?.images || []);
		if (url) {
			return `<img class="spotify-track-cover" src="${escapeHtml(url)}" alt="">`;
		}
		return `<div class="spotify-track-cover" aria-hidden="true"></div>`;
	}

	function trackPayload(track) {
		return {
			title: track.name || "Titre inconnu",
			artist: artistNames(track.artists || []),
			...(spotifyArtists(track.artists).length ? { spotifyArtists: spotifyArtists(track.artists) } : {}),
			album: track.album?.name || "",
			albumCoverURL: imageUrl(track.album?.images || []),
			trackNumber: track.track_number || 0,
			...(Number(track.duration_ms) > 0 ? { duration_ms: track.duration_ms } : {}),
			url: track.external_urls?.spotify || spotifyUrl("track", track.id),
			type: "spotify"
		};
	}

	function renderEntityCard(type, entity, sourceBadge = null) {
		rememberEntity(type, entity);
		const url = imageUrl(entity.images || []);
		const subtitle = {
			artist: "Artiste",
			album: artistLinksMarkup({ spotifyArtists: entity.artists, artist: artistNames(entity.artists || []), type: "spotify" }),
			playlist: escapeHtml(entity.owner?.display_name || "Playlist"),
			track: artistLinksMarkup({ spotifyArtists: entity.artists, artist: artistNames(entity.artists || []), type: "spotify" })
		}[type] || "";
		const badge = sourceBadge ? `<span class="source-badge source-spotify" title="Source : ${escapeHtml(sourceBadge)}">${escapeHtml(sourceBadge)}</span>` : "";

		return `
			<div class="spotify-entity-card" role="button" tabindex="0" data-entity-type="${type}" data-entity-id="${escapeHtml(entity.id)}">
				${coverMarkup(url, type === "artist" ? "artist" : "", entity.name)}
				<span class="spotify-card-title">${escapeHtml(entity.name || "Sans titre")}${badge}</span>
				<span class="spotify-card-meta">${subtitle}</span>
			</div>
		`;
	}

	function renderTrackRows(tracks = [], { sourceBadge = null, forceList = false } = {}) {
		if (!tracks.length) {
			return forceList ? `<div class="spotify-track-list"></div>` : `<p class="muted">Aucun titre.</p>`;
		}

		const badge = sourceBadge ? `<span class="source-badge source-spotify" title="Source : ${escapeHtml(sourceBadge)}">${escapeHtml(sourceBadge)}</span>` : "";
		return `
			<div class="spotify-track-list">
				${tracks.map((track, index) => {
					rememberEntity("track", track);
					const album = track.album?.name || "";
					return `
						<div class="spotify-track-row" role="button" tabindex="0" data-entity-type="track" data-entity-id="${escapeHtml(track.id)}" data-collection-index="${index}">
							${trackCover(track)}
							<div class="spotify-track-main">
								<span class="spotify-track-title">${escapeHtml(track.name || "Sans titre")}</span>
								<span class="spotify-track-artist">${artistLinks(track.artists || [])}</span>
								${badge}
							</div>
							<span class="spotify-track-album">${escapeHtml(album)}</span>
							<span class="spotify-track-time">${formatDuration(track.duration_ms)}</span>
							<div class="spotify-track-actions">
								${likeButtonMarkup(trackPayload(track)).replace('class="song-like"', 'class="song-like spotify-like"')}
								<button class="btn-small" type="button" aria-label="Options pour ${escapeHtml(track.name || 'ce titre')}" aria-haspopup="true" data-track-menu="${escapeHtml(track.id)}">⋯</button>
							</div>
						</div>
					`;
				}).join("")}
			</div>
		`;
	}

	function bindTrackRows() {
		els.results.querySelectorAll?.('.spotify-track-row').forEach(row => {
			const track = state.entities.get(`track:${row.dataset.entityId}`);
			if (track) {
				// Le payload vit sur la rangée comme sur les cartes externes :
				// la multi-sélection lit les cartes de façon uniforme.
				row.dataset.youplayerTrack = JSON.stringify(trackPayload(track));
				bindQueueSwipe(row, trackPayload(track));
			}
		});
		renderLikeButtons();
	}

	function renderSection(title, body, count = "") {
		return `
			<section class="spotify-section">
				<div class="spotify-section-head">
					<h2>${escapeHtml(title)}</h2>
					${count ? `<span class="muted">${escapeHtml(count)}</span>` : ""}
				</div>
				${body}
			</section>
		`;
	}

	function heroMarkup(entity, type, meta, actions = "") {
		const url = imageUrl(entity.images || entity.album?.images || []);
		const coverClass = `spotify-hero-cover${type === "Artiste" ? " artist" : ""}`;
		return `
			<section class="spotify-hero">
				${url ? `<img class="${coverClass}" src="${escapeHtml(url)}" alt="${escapeHtml(entity.name || "")}">` : `<div class="${coverClass}" aria-hidden="true"></div>`}
				<div class="spotify-hero-copy">
					<span class="muted">${escapeHtml(type)}</span>
					<h2>${escapeHtml(entity.name || "Sans titre")}</h2>
					<div class="spotify-hero-meta">${meta}</div>
					<div class="spotify-hero-actions">${actions}</div>
				</div>
			</section>
		`;
	}

	function renderSearch(data, filter = "all", external = null, mixedMode = false, query = "") {
		exitMultiSelect(); // les résultats sont remplacés : la sélection expire
		state.currentPlaylist = null;
		state.currentCollectionType = null;
		state.currentPlaylistTracks = [];
		hideDetail();

		const tracks = (data.tracks?.items || []).filter(Boolean);
		const playlists = (data.playlists?.items || []).filter(Boolean);
		const albums = (data.albums?.items || []).filter(Boolean);
		const artists = (data.artists?.items || []).filter(Boolean);

		// Recherche mixte : la pastille Spotify habille toutes les cartes de
		// résultat (y compris filtres Artistes/Playlists) ; détails et imports
		// restent sans pastille.
		const badge = mixedMode ? "Spotify" : null;
		// En « Tout » mixte : playlists/albums/artistes réduits à leurs
		// correspondances textuelles (titre + artiste) ; une catégorie sans
		// correspondance est omise — jamais un hors-sujet noyé. Hors mixte
		// (sans intégration ou filtres ciblés) : rendu historique inchangé.
		const tokens = mixedMode ? queryTokensOf(query) : [];
		const itemMatches = item => {
			const text = normalizeMusicText([item.name || "", artistNames(item.artists || [])].join(" "));
			return tokens.length === 0 || tokens.every(token => text.includes(token));
		};
		const visiblePlaylists = mixedMode ? playlists.filter(itemMatches) : playlists;
		const visibleAlbums = mixedMode ? albums.filter(itemMatches) : albums;
		const visibleArtists = mixedMode ? artists.filter(itemMatches) : artists;

		// A category view keeps the exact sections, rows and cards of the
		// full rendering; only the displayed section changes.
		const filterKey = ["tracks", "artists", "playlists"].includes(filter) ? filter : "all";
		if (filterKey !== "all") {
			const sections = {
				tracks: mixedMode || tracks.length
					? [renderSection("Titres", renderTrackRows(tracks, { sourceBadge: badge, forceList: mixedMode }))]
					: ["<p class=\"muted\">Aucun titre ne correspond. Essaie « Tout » pour élargir la recherche.</p>"],
				artists: visibleArtists.length
					? [renderSection("Artistes", `<div class="spotify-entity-grid">${visibleArtists.map((item) => renderEntityCard("artist", item, badge)).join("")}</div>`)]
					: ["<p class=\"muted\" data-artists-empty>Aucun artiste ne correspond. Essaie « Tout » pour élargir la recherche.</p>"],
				playlists: visiblePlaylists.length
					? [renderSection("Playlists", `<div class="spotify-entity-grid">${visiblePlaylists.map((item) => renderEntityCard("playlist", item, badge)).join("")}</div>`)]
					: ["<p class=\"muted\">Aucune playlist ne correspond. Essaie « Tout » pour élargir la recherche.</p>"]
			};
			els.results.innerHTML = sections[filterKey].join("");
			bindTrackRows();
			if (mixedMode) {
				// Filtre Titres : mélange des titres externes seulement.
				if (filterKey === "tracks") mixExternalIntoTitles(external, tokens);
				// Filtre Artistes : dérivation des artistes externes seulement
				// (jamais dans la vue Titres).
				if (filterKey === "artists") {
					appendDerivedYoutubeArtists(external, tokens);
					appendDerivedSoundCloudArtists(external, tokens);
				}
			}
			return;
		}

		// En mixte, les meilleurs résultats ne répètent pas les titres
		// et ne montrent que des correspondances réelles : les playlists
		// hors requête n'y entrent jamais (section omise si vide).
		const topCards = mixedMode
			? visiblePlaylists.slice(0, 2).map((item) => ["playlist", item])
			: [
				...tracks.slice(0, 2).map((item) => ["track", item]),
				...playlists.slice(0, 2).map((item) => ["playlist", item])
			];

		els.results.innerHTML = [
			!mixedMode || topCards.length
				? renderSection("Meilleurs résultats", `<div class="spotify-entity-grid">${topCards.map(([type, item]) => renderEntityCard(type, item, badge)).join("")}</div>`)
				: "",
			renderSection("Titres", renderTrackRows(mixedMode ? tracks : tracks.slice(0, 10), { sourceBadge: badge, forceList: mixedMode }),
				mixedMode ? "" : `${formatNumber(data.tracks?.total || tracks.length)} résultats`),
			...(!mixedMode || visiblePlaylists.length
				? [renderSection("Playlists", `<div class="spotify-entity-grid">${visiblePlaylists.map((item) => renderEntityCard("playlist", item, badge)).join("")}</div>`)]
				: []),
			...(!mixedMode || visibleAlbums.length
				? [renderSection("Albums", `<div class="spotify-entity-grid">${visibleAlbums.map((item) => renderEntityCard("album", item, badge)).join("")}</div>`)]
				: []),
			...(!mixedMode || visibleArtists.length
				? [renderSection("Artistes", `<div class="spotify-entity-grid">${visibleArtists.map((item) => renderEntityCard("artist", item, badge)).join("")}</div>`)]
				: [])
		].join("");
		bindTrackRows();
		// Le filtre ici est « all » (branche dédiée) : les dérivations s'appliquent.
		if (mixedMode) {
			appendDerivedYoutubeArtists(external, tokens);
			appendDerivedSoundCloudArtists(external, tokens);
			mixExternalIntoTitles(external, tokens);
		}
	}

	// Liste « Titres » mixte : les cartes YouTube/SoundCloud (éléments DOM
	// prêts) entrelacent les rangées Spotify en round-robin. La pastille
	// source vit en flux (spotify-track-main / youtube-card-copy) et le
	// style de liste s'applique même quand Spotify est seul ; l'observateur
	// de titres reste attaché à els.results, clé stable.
	// Pertinence d'abord (tous les termes de la requête dans titre+artiste),
	// dédoublonnage ensuite par titre normalisé : le premier arrivé gagne.
	const mixedTitleKey = node =>
		String(node?.querySelector(".spotify-track-title, .track-title")?.textContent || "")
			.normalize("NFD").replace(/[\u0300-\u036f]/g, "")
			.toLowerCase().replace(/\s+/g, " ").trim();

	// Pertinence textuelle partagée : tokens normalisés de la requête,
	// correspondance titre + artiste/chaîne.
	const queryTokensOf = query => String(query || "").split(/\s+/)
		.map(token => normalizeMusicText(token)).filter(Boolean);
	const cardTextMatches = (node, tokens) => tokens.length === 0 || tokens.every(token =>
		normalizeMusicText([
			node?.querySelector(".spotify-track-title, .track-title")?.textContent || "",
			node?.querySelector(".spotify-track-artist, .youtube-channel")?.textContent || ""
		].join(" ")).includes(token));

	function mixExternalIntoTitles(external, tokens = []) {
		const list = els.results.querySelector(".spotify-track-list");
		if (!list) return;
		list.classList.add("unified-track-list");
		const sources = [
			{ nodes: [...list.querySelectorAll(".spotify-track-row")], cursor: 0 },
			{ nodes: [...(external?.youtube?.cards || [])], cursor: 0, provider: "youtube" },
			{ nodes: [...(external?.soundcloud?.cards || [])], cursor: 0, provider: "soundcloud" }
		];
		for (const source of sources.slice(1)) {
			for (const card of source.nodes) {
				card?.querySelector(".youtube-card-copy")
					?.insertAdjacentHTML("beforeend", `<span class="source-badge source-${source.provider}" title="Source : ${source.provider === "youtube" ? "YouTube" : "SoundCloud"}">${source.provider === "youtube" ? "YouTube" : "SoundCloud"}</span>`);
			}
		}
		// Ordre fournisseur : Spotify d'abord, puis alternance des externes —
		// priorité Spotify et ordre stable conservés à pertinence égale.
		const externals = sources.slice(1).map(source => source.nodes);
		const alternated = [];
		for (let index = 0; index < Math.max(0, ...externals.map(nodes => nodes.length)); index++) {
			for (const nodes of externals) {
				if (index < nodes.length) alternated.push(nodes[index]);
			}
		}
		const candidates = [...sources[0].nodes, ...alternated];
		// Pertinence AVANT dédup : tous les termes normalisés de la requête
		// dans titre+artiste remontent — un vrai match externe n'est jamais
		// masqué par un hors-sujet homonyme.
		const ordered = orderMixedByRelevance(candidates, node => cardTextMatches(node, tokens));
		// Résultats réels seulement quand ils existent : les hors-sujet
		// quittent la liste ; repli complet sinon (pagination 10 conservée).
		const real = tokens.length ? ordered.filter(node => cardTextMatches(node, tokens)) : ordered;
		const selected = real.length ? real : ordered;
		// Dédup : premier arrivé gagne (à pertinence égale, Spotify d'abord).
		const seen = new Set();
		const mixed = [];
		for (const node of selected) {
			const key = mixedTitleKey(node);
			if (key && seen.has(key)) continue;
			if (key) seen.add(key);
			mixed.push(node);
		}
		// Pagination : 10 titres visibles au départ ; « Afficher plus de titres »
		// ajoute des tranches de 10 et disparaît à épuisement. Les nœuds et
		// leurs listeners sont conservés entre les tranches.
		const all = mixed;
		let cursor = Math.min(10, all.length);
		const more = document.createElement("button");
		more.type = "button";
		more.className = "muted show-more-titles";
		more.textContent = "▾";
		more.title = "Afficher plus de titres";
		more.setAttribute("aria-label", "Afficher plus de titres");
		const refresh = () => {
			if (!all.length) {
				const empty = document.createElement("p");
				empty.className = "muted";
				empty.textContent = "Aucun titre trouvé";
				list.replaceChildren(empty);
				return;
			}
			list.replaceChildren(...all.slice(0, cursor), ...(cursor < all.length ? [more] : []));
			applyTitleScrolling(els.results);
		};
		more.addEventListener("click", () => {
			cursor = Math.min(cursor + 10, all.length);
			refresh();
			// Mode sélection actif : les nouveaux nœuds reçoivent leurs cases.
			if (selection.active) for (const node of trackNodes()) injectCheckbox(node);
		});
		refresh();
	}

	// Cartes artistes SoundCloud dérivées des correspondances fiables
	// uniquement : le nom (libellé ou slug) compte pour la requête, dédup par
	// slug de profil, bouton sans data-entity-type (la capture globale du lien
	// artiste ouvre la fiche, sans lecture). Pastille orange ; placeholder ♫ —
	// jamais une pochette de titre. Les photos réelles arrivent en best effort
	// asynchrone (endpoint fiche existant), max 3, garde compte/génération et
	// nœuds vivants.
	function appendDerivedSoundCloudArtists(external, tokens = []) {
		const realCards = (external?.soundcloud?.cards || []).filter(card => cardTextMatches(card, tokens));
		const entries = collectSoundCloudArtistEntries(realCards, tokens);
		if (!entries.length) return;
		// Des artistes réels existent : le message vide contradictoire s'efface.
		els.results.querySelector("[data-artists-empty]")?.remove();
		const pendingAvatars = [];
		const cards = entries.map(entry => {
			const card = document.createElement("div");
			card.className = "spotify-entity-card is-static";
			const wrap = document.createElement("span");
			wrap.className = "soundcloud-avatar-wrap";
			const placeholder = document.createElement("span");
			placeholder.className = "soundcloud-avatar-placeholder";
			placeholder.textContent = "♫";
			wrap.append(placeholder);
			const button = document.createElement("button");
			button.type = "button";
			button.className = "track-artist-link soundcloud-artist-entry";
			button.dataset.soundcloudArtistUrl = entry.permalink;
			button.title = `Voir ${entry.label} dans YouPlayer`;
			button.textContent = entry.label;
			const badge = document.createElement("span");
			badge.className = "source-badge source-soundcloud";
			badge.title = "Source : SoundCloud";
			badge.textContent = "SoundCloud";
			card.append(wrap, button, badge);
			pendingAvatars.push({ placeholder, slug: entry.slug });
			return card;
		});
		let section = [...els.results.querySelectorAll(".spotify-section")]
			.find(item => item.querySelector(".spotify-section-head h2")?.textContent === "Artistes");
		if (!section) {
			section = document.createElement("section");
			section.className = "spotify-section";
			const head = document.createElement("div");
			head.className = "spotify-section-head";
			head.append(Object.assign(document.createElement("h2"), { textContent: "Artistes" }));
			section.append(head);
			els.results.append(section);
		}
		const grid = document.createElement("div");
		grid.className = "spotify-entity-grid";
		grid.append(...cards);
		section.append(grid);
		// Photos réelles : le GET /soundcloud/artist/:slug existant, seul un
		// média sndcdn validé ressort — jamais une pochette de titre.
		const isCurrent = requestGuard();
		const account = getCurrentUser()?.id;
		for (const { placeholder, slug } of pendingAvatars.slice(0, 3)) {
			void (async () => {
				const url = await soundcloudArtistPhoto?.(slug);
				if (!url || !isCurrent() || getCurrentUser()?.id !== account
					|| !placeholder.isConnected) return;
				const image = document.createElement("img");
				image.src = url;
				image.alt = "";
				image.loading = "lazy";
				image.decoding = "async";
				image.onerror = () => image.remove();
				placeholder.replaceChildren(image);
			})();
		}
	}

	// Cartes artistes YouTube dérivées des résultats chaîne réels : photo
	// vraie de chaîne (jamais une miniature de vidéo), identifiants UC
	// validés, nom comptant, dédup par UC ; repli vidéos = compte seul. Le
	// clic ouvre la fiche native (retour à la recherche unifiée, aucune
	// lecture).
	function appendDerivedYoutubeArtists(external, tokens = []) {
		const entries = collectYoutubeArtistEntries(
			external?.youtube?.channels || [], external?.youtube?.cards || [], tokens);
		if (!entries.length) return;
		const cards = entries.map(entry => {
			const card = document.createElement("div");
			card.className = "spotify-entity-card is-static";
			if (entry.thumbnail && /^https:\/\//.test(entry.thumbnail)) {
				const image = document.createElement("img");
				image.className = "youtube-artist-avatar";
				image.src = entry.thumbnail;
				image.alt = "";
				image.loading = "lazy";
				image.decoding = "async";
				image.onerror = () => image.remove();
				card.append(image);
			} else {
				const wrap = document.createElement("span");
				wrap.className = "soundcloud-avatar-wrap";
				wrap.append(Object.assign(document.createElement("span"),
					{ className: "soundcloud-avatar-placeholder", textContent: "♫" }));
				card.append(wrap);
			}
			const button = document.createElement("button");
			button.type = "button";
			button.className = "track-artist-link youtube-artist-entry";
			button.dataset.channelProfile = entry.channelId;
			button.dataset.channelTitle = entry.name;
			button.dataset.channelThumb = entry.thumbnail;
			button.title = `Voir ${entry.name}`;
			button.textContent = entry.name;
			const badge = document.createElement("span");
			badge.className = "source-badge source-youtube";
			badge.title = "Source : YouTube";
			badge.textContent = "YouTube";
			card.append(button, badge);
			return card;
		});
		let section = [...els.results.querySelectorAll(".spotify-section")]
			.find(item => item.querySelector(".spotify-section-head h2")?.textContent === "Artistes");
		if (!section) {
			section = document.createElement("section");
			section.className = "spotify-section";
			const head = document.createElement("div");
			head.className = "spotify-section-head";
			head.append(Object.assign(document.createElement("h2"), { textContent: "Artistes" }));
			section.append(head);
			els.results.append(section);
		}
		const grid = document.createElement("div");
		grid.className = "spotify-entity-grid";
		grid.append(...cards);
		section.append(grid);
		grid.querySelectorAll("[data-channel-profile]").forEach(button => {
			button.onclick = event => {
				event.stopPropagation();
				openChannelProfile?.({
					channelId: button.dataset.channelProfile,
					title: button.dataset.channelTitle,
					thumbnail: button.dataset.channelThumb,
					container: els.results
				});
			};
		});
	}

	function renderPlaylist(playlist, reset = true) {
		exitMultiSelect(); // hors recherche : la sélection expire
		state.currentPlaylist = playlist;
		state.currentCollectionType = "playlist";
		const playlistItems = playlist.tracks?.items || playlist.items || [];
		state.currentPlaylistTracks = playlistItems
			.map((item) => item && ("track" in item ? item.track : item))
			.filter(Boolean);
		state.currentPlaylistTotal = playlist.tracks?.total || playlist.total || state.currentPlaylistTracks.length;
		// Métadonnées fiables seulement : résumé connu puis pochette réelle
		// du premier titre — jamais de données fabriquées ; le libellé
		// générique remplace le slug de secours « spotify-playlist ».
		const summary = state.entities.get(`playlist:${playlist.id}`) || {};
		const displayName = playlist.name && playlist.name !== "spotify-playlist" ? playlist.name
			: (summary.name || "Playlist Spotify");
		const realImages = (playlist.images || []).filter(image => image?.url).length
			? playlist.images
			: (summary.images?.length ? summary.images : []);
		if (!realImages.length && state.currentPlaylistTracks[0]?.album?.images?.[0]?.url) {
			realImages.push(...state.currentPlaylistTracks[0].album.images);
		}
		const displayPlaylist = { ...playlist, name: displayName, images: realImages };
		if (reset) {
			state.playlistVisibleCount = 50;
			const page = playlist.tracks || playlist;
			state.playlistNextOffset = Number.isInteger(page.next)
				? page.next
				: page.next ? (page.offset || 0) + playlistItems.length : null;
		}
		const visibleTracks = state.currentPlaylistTracks.slice(0, state.playlistVisibleCount);

		const meta = [
			playlist.owner?.display_name,
			`${formatNumber(playlist.followers?.total || 0)} abonnes`,
			`${formatNumber(state.currentPlaylistTotal)} titres`
		].filter(Boolean).map(escapeHtml).join(" • ");

		const actions = `
			<button class="btn-primary" type="button" data-play-current ${!state.currentPlaylistTracks.length ? 'disabled' : ''}>Lire la playlist</button>
			<button class="btn-primary" type="button" data-import-current>Importer</button>
			<a class="btn-small" href="${escapeHtml(displayPlaylist.external_urls?.spotify || spotifyUrl("playlist", playlist.id))}" target="_blank" rel="noreferrer">Ouvrir Spotify</a>
		`;

		const canLoadMore = visibleTracks.length < state.currentPlaylistTracks.length || state.playlistNextOffset !== null;
		hideDetail();
		els.results.innerHTML = [
			heroMarkup(displayPlaylist, "Playlist", meta, actions),
			renderSection("Titres", renderTrackRows(visibleTracks), `${formatNumber(visibleTracks.length)} / ${formatNumber(state.currentPlaylistTotal)}`),
			canLoadMore ? `<p class="muted" data-playlist-scroll-hint>Défile pour afficher les titres suivants.</p>` : ""
		].join("");
		bindTrackRows();
	}

	function rerenderCurrentPlaylist() {
		if (!state.currentPlaylist) return;
		const scrollTop = els.results.scrollTop;
		const playlist = {
			...state.currentPlaylist,
			tracks: {
				...state.currentPlaylist.tracks,
				total: state.currentPlaylistTotal,
				items: state.currentPlaylistTracks.map((track) => ({ track }))
			}
		};
		renderPlaylist(playlist, false);
		els.results.scrollTop = scrollTop;
	}

	function playlistScrollContainer() {
		for (let element = els.results; element; element = element.parentElement) {
			if (element.clientHeight > 0 && element.scrollHeight > element.clientHeight + 1 &&
				/auto|scroll/.test(pageRoot.defaultView?.getComputedStyle(element).overflowY || 'auto')) return element;
		}
		return els.results;
	}

	async function loadPlaylistOnScroll(container) {
		if (state.currentCollectionType !== 'playlist' || state.busy || state.loadingPlaylistPage) return;
		if (state.playlistVisibleCount >= state.currentPlaylistTracks.length && state.playlistNextOffset === null) return;
		if (!container?.clientHeight || container.scrollHeight - container.clientHeight - container.scrollTop > 80) return;
		await loadMorePlaylistTracks();
	}

	function renderAlbum(album) {
		exitMultiSelect();
		state.currentPlaylist = album;
		state.currentCollectionType = "album";
		hideDetail();

		const tracks = (album.tracks?.items || []).map((track) => ({
			...track,
			album: { name: album.name, images: album.images }
		}));
		state.currentPlaylistTracks = tracks;
		state.playlistNextOffset = null;
		const meta = [
			album.release_date?.slice(0, 4),
			`${formatNumber(album.total_tracks || tracks.length)} titres`
		].filter(Boolean).map(escapeHtml).join(" • ");
		const artists = artistLinks(album.artists || []);
		const actions = `
			<button class="btn-primary" type="button" data-play-current ${!tracks.length ? 'disabled' : ''}>Lire l'album</button>
			<button class="btn-primary" type="button" data-import-current>Importer l'album</button>
			<a class="btn-small" href="${escapeHtml(album.external_urls?.spotify || spotifyUrl("album", album.id))}" target="_blank" rel="noreferrer">Ouvrir Spotify</a>
		`;

		els.results.innerHTML = [
			heroMarkup(album, "Album", [artists, meta].filter(Boolean).join(" • "), actions),
			renderSection("Titres", renderTrackRows(tracks))
		].join("");
		bindTrackRows();
	}

	function renderArtist(data) {
		exitMultiSelect();
		state.currentPlaylist = null;
		state.currentCollectionType = null;
		state.currentPlaylistTracks = [];
		hideDetail();

		const artist = data.artist;
		const meta = [
			`${formatNumber(artist.followers?.total || 0)} abonnes`,
			artist.genres?.slice(0, 3).join(", ")
		].filter(Boolean).map(escapeHtml).join(" • ");
		const actions = `<a class="btn-small" href="${escapeHtml(artist.external_urls?.spotify || spotifyUrl("artist", artist.id))}" target="_blank" rel="noreferrer">Ouvrir Spotify</a>`;

		els.results.innerHTML = [
			heroMarkup(artist, "Artiste", meta, actions),
			renderSection("Titres populaires", renderTrackRows(data.top_tracks || [])),
			renderSection("Albums et singles", `<div class="spotify-entity-grid">${(data.albums || []).map((album) => renderEntityCard("album", album)).join("")}</div>`),
			(data.related_artists || []).length
				? renderSection("Artistes similaires", `<div class="spotify-entity-grid">${data.related_artists.map((related) => renderEntityCard("artist", related)).join("")}</div>`)
				: ""
		].join("");
		bindTrackRows();
	}

	function renderLocalLibrary(playlists) {
		state.currentPlaylist = null;
		state.currentCollectionType = null;

		const values = playlistEntries(playlists).filter(item => item.name !== LIKED_PLAYLIST);
		els.results.innerHTML = renderSection(
			"Bibliothèque locale",
			`<div class="spotify-entity-grid">${values.map((playlist) => {
				const label = Number.isInteger(playlist.count)
					? `${formatNumber(playlist.count)} titre${playlist.count > 1 ? "s" : ""}`
					: "Playlist locale";
				return `
					<div class="spotify-entity-card is-static">
						${coverMarkup(playlist.image, "", playlist.title)}
						<span class="spotify-card-title">${escapeHtml(playlist.title)}</span>
						<span class="spotify-card-meta">${escapeHtml(label)}</span>
					</div>
				`;
			}).join("")}</div>`,
			`${formatNumber(values.length)} playlists`
		);
		setStatus("");
	}

	function renderSpotifyUserPlaylists(data = {}) {
		state.currentPlaylist = null;
		state.currentCollectionType = null;
		state.currentPlaylistTracks = [];

		const playlists = (data.items || []).filter(Boolean);
		state.browserPlaylistIds = new Set(playlists.map((playlist) => playlist.id).filter(Boolean));
		els.results.innerHTML = renderSection(
			"Mes playlists Spotify",
			`<div class="spotify-entity-grid">${playlists.map((playlist) => renderEntityCard("playlist", playlist)).join("")}</div>`,
			`${formatNumber(data.total || playlists.length)} playlists`
		);
		setStatus("");
	}

	// Le panneau détail n'existe que pour une vraie fiche (titre) : il est
	// caché et vidé sur toute action de recherche ou de collection.
	function hideDetail() {
		if (!els.detailPanel) return;
		els.detailPanel.hidden = true;
		els.detailPanel.innerHTML = '<div class="spotify-detail-empty">Aucune sélection</div>';
		// La présentation « fiche ouverte » ne survit jamais à une réécriture
		// des résultats (une classe résiduelle masquerait tout) ; appels sûrs
		// pour les vieux fake DOM des tests.
		els.results?.classList?.remove?.("channel-profile-open");
	}

	function showDetail(type, entity) {
		if (!entity) return;
		if (type !== "track") {
			// Playlist/album/artiste : la vue plein écran remplace le détail.
			hideDetail();
			return;
		}
		const url = imageUrl(entity.images || entity.album?.images || []);
		const external = entity.external_urls?.spotify || spotifyUrl(type, entity.id);
		const subtitle = type === "track"
			? [artistLinksMarkup({ spotifyArtists: entity.artists, artist: artistNames(entity.artists || []), title: entity.name, type: "spotify" }), escapeHtml(entity.album?.name || '')].filter(Boolean).join(" • ")
			: type;
		const addAction = type === "track"
			? `<button class="btn-primary" type="button" data-detail-add-track="${escapeHtml(entity.id)}">Ajouter</button>`
			: "";

		els.detailPanel.innerHTML = `
			<div class="spotify-detail-card">
				${url ? `<img src="${escapeHtml(url)}" alt="">` : `<div class="spotify-hero-cover" aria-hidden="true"></div>`}
				<div class="spotify-detail-meta">
					<h2>${escapeHtml(entity.name || "Sans titre")}</h2>
					<p>${subtitle}</p>
					${type === "track" ? `<p>${formatDuration(entity.duration_ms)}</p>` : ""}
					<div class="spotify-hero-actions">
						${addAction}
						<a class="btn-small" href="${escapeHtml(external)}" target="_blank" rel="noreferrer">Ouvrir Spotify</a>
					</div>
				</div>
			</div>
		`;
		els.detailPanel.hidden = false;
	}

	function updateAccountState() {
		if (!els.meButton) return;
		els.meButton.hidden = false;
		els.meButton.title = androidClient ? 'Utilise ton compte Spotify dans cette application' : state.browserBridgeStatus?.installed
			? "Utilise la session ouverte dans open.spotify.com"
			: "Necessite l'extension YouPlayer Spotify Bridge";
	}

	function renderBrowserBridgeStatus(status = state.browserBridgeStatus) {
		if (!els.browserPanel) return;
		const ready = status?.installed && status?.tokenCaptured && status?.authenticated;
		const unavailable = status?.unavailable === true;
		const restoring = status?.restoring === true;
		pageRoot.querySelectorAll?.('[data-spotify-extension-install]').forEach(element => { element.hidden = androidClient; });
		els.browserPanel.classList.toggle("is-connected", Boolean(ready));
		els.browserPanel.classList.toggle("is-disabled", status?.installed === false);
		if (els.browserTitle) {
			els.browserTitle.textContent = restoring ? 'Reconnexion Spotify en cours'
				: unavailable ? 'Connexion Spotify indisponible'
				: ready
				? "WebPlayer Spotify connecte"
				: status?.installed || androidClient
					? "Connecte-toi dans Spotify"
					: "Installe l'extension YouPlayer";
		}
		if (els.browserCopy) {
			els.browserCopy.textContent = restoring ? 'Restauration de ta session locale. Patiente un instant puis réessaie.'
				: unavailable ? 'La connexion ne répond pas pour le moment. Réessaie ; cela ne signifie pas que le Bridge est absent.'
				: ready && androidClient ? 'Ton compte Spotify est prêt. Sa session reste uniquement dans cette application.'
				: !ready && androidClient ? 'Connecte ton compte dans l’écran Spotify intégré. Aucune extension à installer.'
				: ready
				? "Recherches, albums et playlists utilisent ton compte Spotify dans ce navigateur. Le bearer ne quitte jamais l'extension."
				: status?.anonymous
					? "Spotify a fourni un jeton anonyme. Verifie que ton compte est connecte dans le WebPlayer, puis recharge Spotify."
					: status?.spotifyContentReady
						? "L'extension est injectee dans Spotify, mais elle attend encore le jeton WebPlayer. Recharge l'onglet Spotify."
						: status?.installed
							? "Ouvre Spotify dans ce navigateur, connecte-toi puis recharge la page Spotify."
							: "Installe une extension compatible avec le pont YouPlayer, puis recharge cette page.";
		}
		if (els.browserStatus) {
			els.browserStatus.textContent = restoring ? 'Reconnexion…' : unavailable ? 'Indisponible' : ready
				? "Pret"
				: status?.anonymous
					? "Anonyme"
					: status?.installed
						? "En attente"
						: "Extension absente";
		}
		if (els.browserOpen) {
			els.browserOpen.textContent = unavailable ? 'Réessayer' : status?.installed || androidClient ? "Ouvrir Spotify" : "Instructions";
		}
	}

	async function refreshBrowserBridgeStatus() {
		const isCurrent = requestGuard();
		const revision = ++state.connectionRevision;
		let status;
		try {
			status = await browserBridge.status();
		} catch {
			status = { installed: null, unavailable: true };
		}
		if (!isCurrent() || revision !== state.connectionRevision) return status;
		state.browserBridgeStatus = status;
		renderBrowserBridgeStatus();
		updateAccountState();
		return state.browserBridgeStatus;
	}

	async function loadExistingPlaylists() {
		const isCurrent = requestGuard();
		const playlists = await apiFetch("/playlist_summaries") || await apiFetch("/different_playlist");
		if (!isCurrent()) return [];
		const entries = playlistEntries(playlists || {}).filter(item => item.name !== LIKED_PLAYLIST);
		const options = [`<option value="">Nouvelle playlist</option>`]
			.concat(entries.map((playlist) =>
				`<option value="${escapeHtml(playlist.name)}">${escapeHtml(playlist.title)}</option>`
			));
		els.targetPlaylist.innerHTML = options.join("");
		return playlists || {};
	}

	async function fetchSpotifySearch(query) {
		if (state.browserBridgeStatus?.authenticated && state.browserBridgeStatus?.tokenCaptured) {
			try {
				const data = await browserSpotifyRequest("search", { query, limit: 16 });
				return await completeArtistImages(data, "search", { query, limit: 16 });
			} catch {
				// Le pont échoue : la recherche publique prend le relais ci-dessous.
			}
		}
		return await spotifyRequest("search", { query, limit: 16 });
	}

	async function runSearch(query, filter = "all", sources = null) {
		const isCurrent = requestGuard(true);
		// Artistes reste disponible avec n'importe laquelle des trois sources
		// (dérivations SoundCloud/YouTube) ; Playlists exige Spotify — option
		// devenue invalide : repli « Tout ».
		if (sources && ["artists", "playlists"].includes(filter)) {
			const filterValid = filter === "playlists"
				? sources.includes("spotify")
				: sources.some(source => ["spotify", "soundcloud", "youtube"].includes(source));
			if (!filterValid) filter = "all";
		}
		setStatus("Recherche...");
		// Mode mixte : les titres YouTube/SoundCloud sont collectés en parallèle ;
		// un échec externe est isolé et rapporté dans le statut compact. Le filtre
		// Artistes ouvre la dérivation des artistes SoundCloud (aucun fake).
		const mixedMode = ["all", "tracks", "artists"].includes(filter) && typeof fetchExternalTracks === "function";
		// Filtre Artistes : chaîne YouTube + SoundCloud (dérivations) — jamais
		// de requête vidéo ici ; les cases restent respectées.
		const externalSources = !mixedMode ? null
			: filter === "artists"
				? (sources ? sources.filter(source => source !== "spotify") : ["soundcloud", "youtube"])
				: sources;
		const externalPromise = mixedMode && (!externalSources || externalSources.some(source => source !== "spotify"))
			? Promise.resolve(fetchExternalTracks(query, externalSources, filter)).catch(() => null)
			: null;
		let data;
		try {
			// Spotify décoché : aucune requête lancée, la recherche reste possible
			// pour les autres sources.
			if (sources && !sources.includes("spotify")) data = {};
			else data = await fetchSpotifySearch(query);
		} catch (err) {
			// En mixte, l'échec Spotify seul n'empêche pas les autres titres ;
			// hors mixte, l'erreur remonte au gestionnaire existant.
			if (!mixedMode) throw err;
			data = {};
		}
		if (!isCurrent()) return;
		const external = externalPromise ? await externalPromise : null;
		if (!isCurrent()) return; // recherche obsolète : ni rendu ni statut tardif
		// Dernière vraie recherche mémorisée UNIQUEMENT après succès, avant le
		// rendu — les cases du sélecteur ne sont jamais relues ici.
		state.lastSearch = { query, filter, sources };
		renderSearch(data, filter, external, mixedMode, query);
		if (!mixedMode) {
			setStatus("");
			return;
		}
		// Statut compact : pannes réelles seulement — les listes vides sont
		// affichées dans la liste commune (« Aucun titre trouvé ») ; un
		// « aucun résultat » isolé ne se rapporte pas quand la liste a des titres.
		const mixedTitles = els.results.querySelectorAll(".unified-track-list > .video-card, .unified-track-list > .spotify-track-row").length;
		const providerStatuses = [];
		const spotifyRequested = !sources || sources.includes("spotify");
		if (spotifyRequested && !Object.keys(data).length) providerStatuses.push("Spotify indisponible");
		for (const status of [external?.youtube?.status, external?.soundcloud?.status]) {
			if (!status || (mixedTitles > 0 && status.startsWith("Aucun résultat"))) continue;
			providerStatuses.push(status);
		}
		setStatus(providerStatuses.join(" · "));
	}

	async function openPlaylist(idOrUrl) {
		const isCurrent = requestGuard(true);
		setStatus("Chargement de la playlist...");
		const playlistId = String(idOrUrl || "").match(/[A-Za-z0-9]{10,64}/)?.[0] || "";
		let data;
		if (playlistId && state.browserPlaylistIds.has(playlistId)) {
			try {
				data = await browserSpotifyRequest("playlist", { id: playlistId });
			} catch {
				if (!isCurrent()) return;
				data = await spotifyRequest("playlist", { id: idOrUrl });
			}
		} else {
			data = await spotifyRequest("playlist", { id: idOrUrl });
		}
		if (!isCurrent()) return;
		renderPlaylist(data);
		setStatus("");
	}

	async function openAlbum(id) {
		const isCurrent = requestGuard(true);
		setStatus("Chargement de l'album...");
		const summary = state.entities.get(`album:${id}`) || {};
		let album;
		if (state.browserBridgeStatus?.authenticated && state.browserBridgeStatus?.tokenCaptured) {
			try {
				album = await browserSpotifyRequest("album", { id });
			} catch {
				if (!isCurrent()) return;
				album = await spotifyRequest("album", { id });
			}
		} else {
			album = await spotifyRequest("album", { id });
		}
		if (!isCurrent()) return;
		renderAlbum({
			...summary,
			...album,
			artists: album.artists?.length ? album.artists : summary.artists,
			images: album.images?.length ? album.images : summary.images,
			external_urls: Object.keys(album.external_urls || {}).length ? album.external_urls : summary.external_urls
		});
		setStatus("");
	}

	async function openArtist(id) {
		const isCurrent = requestGuard(true);
		setStatus("Chargement de l'artiste...");
		let data;
		if (state.browserBridgeStatus?.authenticated && state.browserBridgeStatus?.tokenCaptured) {
			try {
				data = await browserSpotifyRequest("artist", { id });
				if (!isCurrent()) return;
				data = await completeArtistImages(data, "artist", { id });
			} catch {
				if (!isCurrent()) return;
				data = await spotifyRequest("artist", { id });
			}
		} else {
			data = await spotifyRequest("artist", { id });
		}
		if (!isCurrent()) return;
		renderArtist(data);
		setStatus("");
	}

	async function loadMorePlaylistTracks({ forPlayback = false } = {}) {
		if (!state.currentPlaylist || state.loadingPlaylistPage) return false;
		state.loadingPlaylistPage = true;
		const playlist = state.currentPlaylist;
		const nextVisibleCount = state.playlistVisibleCount + 50;
		try {
			if ((forPlayback || state.currentPlaylistTracks.length < nextVisibleCount) && state.playlistNextOffset !== null) {
				setStatus("Chargement des titres...");
				const offset = state.playlistNextOffset;
				const data = await spotifyRequest("playlist_tracks", { id: playlist.id, offset, limit: 50 });
				if (state.currentPlaylist !== playlist) return false;
				const items = data.items || [];
				const moreTracks = items.map((item) => item && ("track" in item ? item.track : item)).filter(Boolean);
				const next = Number.isInteger(data.next) ? data.next : data.next ? offset + items.length : null;
				if (next !== null && next <= offset) throw new Error('Pagination Spotify invalide');
				state.currentPlaylistTracks.push(...moreTracks);
				state.currentPlaylistTotal = data.total ?? state.currentPlaylistTotal;
				state.playlistNextOffset = next > offset ? next : null;
			}
			state.playlistVisibleCount = nextVisibleCount;
			rerenderCurrentPlaylist();
			setStatus("");
			return true;
		} catch (err) {
			if (forPlayback) throw err;
			setStatus("Spotify est momentanément indisponible. Réessaie dans un instant.", true);
		} finally {
			state.loadingPlaylistPage = false;
		}
	}

	async function completePlaybackTracks() {
		const id = state.currentPlaylist?.id;
		const type = state.currentCollectionType;
		if (!id || !state.currentPlaylistTracks.length) return [];
		while (state.playlistNextOffset !== null) {
			if (!await loadMorePlaylistTracks({ forPlayback: true })) throw new Error('Chargement en cours');
			if (state.currentPlaylist?.id !== id || state.currentCollectionType !== type) throw new Error('La playlist a changé');
		}
		return state.currentPlaylistTracks.map(trackPayload);
	}

	async function importCurrentPlaylist() {
		const isCurrent = requestGuard();
		const url = state.currentPlaylist?.external_urls?.spotify;
		if (!url) return;

		setStatus("Import en cours...");
		let response;
		if (state.currentCollectionType === "album" || state.browserPlaylistIds.has(state.currentPlaylist?.id)) {
			const tracks = state.currentPlaylistTracks.map((track) => trackPayload(track));
			let targetPlaylist = els.targetPlaylist.value || state.currentPlaylist.name || "spotify-playlist";
			let imported = 0;
			for (let offset = 0; offset < tracks.length; offset += 50) {
				if (!isCurrent()) return;
				response = await apiFetch("/spotify_import_browser_playlist", "POST", {
					playlist: targetPlaylist,
					items: tracks.slice(offset, offset + 50)
				});
				if (!isCurrent()) return;
				if (!response) break;
				targetPlaylist = response.playlist;
				imported += response.count;
			}
			if (!response || imported !== tracks.length) {
				setStatus(apiErrorMessage("Import Spotify incomplet"), true);
				return;
			}
			response = { playlist: targetPlaylist, count: imported };
		} else {
			response = await apiFetch("/spotify_import_playlist", "POST", {
				url,
				playlist: els.targetPlaylist.value || null
			});
			if (!isCurrent()) return;
			if (!response) {
				setStatus(apiErrorMessage("Import Spotify impossible"), true);
				return;
			}
		}
		setStatus(`Import termine: ${response.playlist} (${response.count} titres)`);
		showNotice(`${state.currentCollectionType === "album" ? "Album" : "Playlist"} importe: ${response.playlist} (${response.count} titres)`);
		await loadExistingPlaylists();
	}

	async function loadMySpotifyPlaylists() {
		const isCurrent = requestGuard(true);
		setStatus("Chargement des playlists Spotify...");
		const status = await refreshBrowserBridgeStatus();
		if (!isCurrent()) return;
		if (status.unavailable) {
			setStatus('Connexion Spotify indisponible. Réessaie dans un instant.', true);
			return;
		}
		if (!status.installed) {
			setStatus("Installe le pont Spotify depuis les Paramètres pour retrouver tes playlists.", true);
			return;
		}
		if (!status.authenticated || !status.tokenCaptured) {
			await browserBridge.openSpotify();
			setStatus("Connecte-toi dans l’onglet Spotify ouvert, puis réessaie.", true);
			return;
		}
		const data = await browserSpotifyRequest("me_playlists");
		if (!isCurrent()) return;
		renderSpotifyUserPlaylists(data);
	}

	function addTrackById(trackId) {
		const track = state.entities.get(`track:${trackId}`);
		if (!track) return;
		openAddModal(trackPayload(track));
	}

	// --- Multi-sélection de la RECHERCHE (appui long sur un morceau) ---
	// Scope strict : les cartes MORCEAU de la liste mixte (`.spotify-track-list`)
	// — jamais les collections/bibliothèque/playlist ni les cartes
	// artistes/albums/playlists. Pré-activation : scroll/swipe/clic lecture
	// intacts (hold ~350 ms immobile, moves > 10px = annulation) ; boutons
	// imbriqués (like/artiste/⋯) exclus ; sortie = Esc/Annuler/nouvelle
	// recherche/filtre/compte ; le ⋯ d'un morceau coché = l'ajout GROUPÉ.
	const selection = { active: false, account: null, checked: new Set(), bar: null };

	function trackNodes() {
		return [...els.results?.querySelectorAll?.(
			'.spotify-track-list .spotify-track-row, .spotify-track-list .video-card.track-card') || []];
	}

	function trackNodePayload(node) {
		if (!node) return null;
		if (node.classList.contains('spotify-track-row')) {
			const track = state.entities.get(`track:${node.dataset.entityId}`);
			if (track) return trackPayload(track);
		}
		// Rangées Spotify liées (bindTrackRows) et cartes externes : le
		// payload complet vit sur la carte — lecture uniforme.
		try { return JSON.parse(node.dataset.youplayerTrack || 'null'); } catch { return null; }
	}

	function trackNodeKey(node) {
		const payload = trackNodePayload(node);
		if (!payload) return null;
		if (payload.type === 'spotify') return `spotify:${node.dataset.entityId}`;
		return `${payload.type}:${payload.url || payload.title}`;
	}

	function isInteractiveTarget(event) {
		return Boolean(event.target?.closest?.('button, input, select, a, [data-track-menu], .song-like, .spotify-inline-link, [data-channel-profile], [data-soundcloud-artist-url]'));
	}

	function injectCheckbox(node) {
		if (node.querySelector?.(':scope > .multi-select-box')) return;
		const checkbox = document.createElement('input');
		checkbox.type = 'checkbox';
		checkbox.className = 'multi-select-box';
		const payload = trackNodePayload(node);
		checkbox.setAttribute('aria-label', `Sélectionner ${payload?.title || 'ce titre'}`);
		checkbox.addEventListener('click', event => event.stopPropagation());
		checkbox.addEventListener('change', () => toggleChecked(node, checkbox.checked));
		node.prepend?.(checkbox);
		node.classList.add('multi-select-active');
	}

	function toggleChecked(node, on) {
		const key = trackNodeKey(node);
		if (!key) return;
		if (on) selection.checked.add(key); else selection.checked.delete(key);
		node.classList.toggle('multi-selected', on);
		const box = node.querySelector?.(':scope > .multi-select-box');
		if (box) box.checked = on;
		updateSelectionBar();
	}

	function showSelectionBar() {
		if (selection.bar) return;
		const bar = document.createElement('div');
		bar.className = 'multi-select-bar';
		bar.setAttribute('role', 'status');
		const label = document.createElement('span');
		label.className = 'multi-select-count';
		const cancel = document.createElement('button');
		cancel.type = 'button';
		cancel.className = 'btn-small multi-select-cancel';
		cancel.textContent = 'Annuler';
		cancel.addEventListener('click', () => exitMultiSelect());
		bar.append(label, cancel);
		const list = els.results?.querySelector?.('.spotify-track-list');
		(list?.parentElement || els.results)?.prepend?.(bar);
		selection.bar = bar;
		updateSelectionBar();
	}

	function updateSelectionBar() {
		if (!selection.bar) return;
		const label = selection.bar.querySelector?.('.multi-select-count');
		if (label) label.textContent =
			`${selection.checked.size} sélectionné${selection.checked.size > 1 ? 's' : ''}`;
	}

	function enterMultiSelect(firstNode) {
		selection.active = true;
		selection.account = getCurrentUser()?.id ?? null;
		selection.checked = new Set();
		for (const node of trackNodes()) injectCheckbox(node);
		showSelectionBar();
		toggleChecked(firstNode, true);
	}

	function exitMultiSelect() {
		selection.active = false;
		selection.checked = new Set();
		for (const node of trackNodes()) {
			node.classList.remove('multi-select-active', 'multi-selected');
			node.querySelector?.(':scope > .multi-select-box')?.remove();
		}
		selection.bar?.remove();
		selection.bar = null;
	}

	// Le groupe cochée, dans l'ordre DOM visible — null hors mode ou si la
	// carte cliquée n'est pas cochée (les actions individuelles s'appliquent).
	function groupAddPayloads(button) {
		if (!selection.active) return null;
		if ((getCurrentUser()?.id ?? null) !== selection.account) { exitMultiSelect(); return null; }
		const card = button?.closest?.('.spotify-track-row, .video-card.track-card');
		if (!card?.classList.contains('multi-selected')) return null;
		const payloads = [];
		for (const node of trackNodes()) {
			if (!node.classList.contains('multi-selected')) continue;
			const payload = trackNodePayload(node);
			if (payload) payloads.push(payload);
		}
		return payloads.length ? { multiAdd: payloads } : null;
	}

	let selectionHold = null;
	// Fin d'un appui long : le clic parasite au relâchement ne doit JAMAIS
	// jouer la carte (suppression en capture, une fois).
	let suppressCardClickUntil = 0;
	function cancelSelectionHold() {
		if (!selectionHold) return;
		clearTimeout(selectionHold.timer);
		selectionHold = null;
	}

	function bindMultiSelectEvents() {
		// Appui long = entrée en sélection (ou toggle d'une autre carte) ;
		// tout mouvement > 10px avant activation = scroll/swipe ordinaire.
		els.results?.addEventListener?.('pointerdown', event => {
			if (isInteractiveTarget(event)) return;
			const node = event.target?.closest?.('.spotify-track-row, .video-card.track-card');
			if (!node || !trackNodePayload(node)) return;
			cancelSelectionHold();
			selectionHold = { x: event.clientX, y: event.clientY, timer: setTimeout(() => {
				selectionHold = null;
				// Le relâchement qui suit ne doit jamais jouer la carte.
				suppressCardClickUntil = Date.now() + 500;
				if (selection.active) toggleChecked(node, !node.classList.contains('multi-selected'));
				else enterMultiSelect(node);
			}, 350) };
		});
		els.results?.addEventListener?.('pointermove', event => {
			if (!selectionHold) return;
			if (Math.abs(event.clientX - selectionHold.x) > 10
				|| Math.abs(event.clientY - selectionHold.y) > 10) cancelSelectionHold();
		});
		els.results?.addEventListener?.('pointerup', cancelSelectionHold);
		els.results?.addEventListener?.('pointercancel', cancelSelectionHold);
		// En mode sélection, un clic sur une carte ne JOUE JAMAIS (toggle par
		// case/appui long seulement) ; le relâchement d'un appui long est
		// toujours supprimé une fois — le tout EN CAPTURE (avant le onclick
		// propre de la carte) ; les cases/boutons passent normalement.
		els.results?.addEventListener?.('click', event => {
			if (selection.active && !isInteractiveTarget(event)) {
				event.preventDefault();
				event.stopImmediatePropagation();
				return;
			}
			if (Date.now() >= suppressCardClickUntil) return;
			event.preventDefault();
			event.stopImmediatePropagation();
		}, true);
		// Esc = sortie de sélection.
		pageRoot.addEventListener?.('keydown', event => {
			if (event.key === 'Escape' && selection.active) exitMultiSelect();
		});
	}

	function bindEvents() {
		bindMultiSelectEvents();
		const scrollPositions = new WeakMap();
		pageRoot.addEventListener?.('scroll', async (event) => {
			const container = event.target === pageRoot ? pageRoot.scrollingElement : event.target;
			if (container !== els.results && !container?.contains?.(els.results)) return;
			const previous = scrollPositions.get(container) || 0;
			scrollPositions.set(container, container.scrollTop);
			if (container.scrollTop > previous) await loadPlaylistOnScroll(container);
		}, { capture: true, passive: true });
		// Une nouvelle tentative reste possible lorsque le defilement est deja en butee.
		root.addEventListener?.('wheel', async (event) => {
			if (event.deltaY > 0) await loadPlaylistOnScroll(playlistScrollContainer());
		}, { passive: true });
		let touchY = null;
		root.addEventListener?.('touchstart', (event) => {
			touchY = event.touches[0]?.clientY ?? null;
		}, { passive: true });
		root.addEventListener?.('touchmove', async (event) => {
			const nextY = event.touches[0]?.clientY ?? null;
			const downward = touchY !== null && nextY !== null && nextY < touchY;
			touchY = nextY;
			if (downward) await loadPlaylistOnScroll(playlistScrollContainer());
		}, { passive: true });
		els.searchForm?.addEventListener("submit", async (event) => {
			event.preventDefault();
			const query = els.searchInput.value.trim();
			if (!query) return;
			const filter = els.searchFilter?.value || "all";
			// Le DOM est la seule source de vérité : les cases sont lues au
			// moment du submit ; sans contrôles (tests, usage légué), le
			// comportement historique des trois sources s'applique.
			const controls = els.searchForm?.querySelectorAll?.("[data-provider]");
			const sources = controls && controls.length
				? [...controls].filter(input => input.checked).map(input => input.dataset.provider)
				: null;
			if (sources && !sources.length) {
				requestGuard(true); // invalide les résultats du submit précédent en vol
				setStatus("Sélectionne au moins une source.", true);
				return;
			}
			try {
				await runSearch(query, filter, sources);
			} catch (err) {
				setStatus("Spotify est momentanément indisponible. Réessaie dans un instant.", true);
			}
		});

		// Playlists exige Spotify ; Artistes reste disponible avec n'importe
		// laquelle des trois sources (dérivations) — retour à « Tout » quand
		// l'option courante devient invalide. Le change ne déclenche jamais
		// de recherche.
		els.searchForm?.addEventListener("change", (event) => {
			if (!event.target.matches?.("[data-provider]")) return;
			const controls = els.searchForm.querySelectorAll("[data-provider]");
			const spotifyOn = [...controls].some(input => input.dataset.provider === "spotify" && input.checked);
			const soundcloudOn = [...controls].some(input => input.dataset.provider === "soundcloud" && input.checked);
			const youtubeOn = [...controls].some(input => input.dataset.provider === "youtube" && input.checked);
			const current = els.searchFilter?.value;
			const filterValid = current === "playlists" ? spotifyOn
				: current === "artists" ? (spotifyOn || soundcloudOn || youtubeOn) : true;
			for (const option of els.searchFilter?.querySelectorAll?.('option[value="artists"], option[value="playlists"]') || []) {
				option.disabled = option.value === "playlists" ? !spotifyOn
					: !(spotifyOn || soundcloudOn || youtubeOn);
			}
			if (!filterValid) els.searchFilter.value = "all";
		});

		els.playlistOpenForm?.addEventListener("submit", async (event) => {
			event.preventDefault();
			const value = els.playlistUrl.value.trim();
			if (!value) return;
			try {
				await openPlaylist(value);
			} catch (err) {
				setStatus("Spotify est momentanément indisponible. Réessaie dans un instant.", true);
			}
		});

		els.libraryButton?.addEventListener("click", async () => {
			try {
				const playlists = await loadExistingPlaylists();
				renderLocalLibrary(playlists);
			} catch (err) {
				setStatus("Spotify est momentanément indisponible. Réessaie dans un instant.", true);
			}
		});

		els.meButton?.addEventListener("click", async () => {
			try {
				await loadMySpotifyPlaylists();
			} catch (err) {
				setStatus("Spotify est momentanément indisponible. Réessaie dans un instant.", true);
			}
		});

		els.browserOpen?.addEventListener("click", async () => {
			try {
				if (state.browserBridgeStatus?.unavailable) await refreshBrowserBridgeStatus();
				if (!state.browserBridgeStatus?.installed && !androidClient) {
					setStatus(state.browserBridgeStatus?.unavailable
						? 'Connexion Spotify indisponible. Réessaie dans un instant.'
						: "Installe une extension compatible avec le pont YouPlayer", true);
					return;
				}
				await browserBridge.openSpotify();
			} catch (err) {
				setStatus("Spotify est momentanément indisponible. Réessaie dans un instant.", true);
			}
		});

		els.results?.addEventListener("click", async (event) => {
			try {
				if (event.target.closest('[data-play-current]')) {
					const collection = await completePlaybackTracks();
					if (collection.length) await playCollection(collection, 0);
					return;
				}
				const importButton = event.target.closest("[data-import-current]");
				if (importButton) {
					await importCurrentPlaylist();
					return;
				}

				const menuButton = event.target.closest('[data-track-menu]');
				if (menuButton) {
					event.stopPropagation();
					// Le menu s'ouvre normalement : le groupe coché est appliqué
					// par openSongActionMenu sur l'action « Ajouter » seulement.
					const track = state.entities.get(`track:${menuButton.dataset.trackMenu}`);
					if (track) openTrackMenu(menuButton, trackPayload(track));
					return;
				}
				const likeButton = event.target.closest('.spotify-like');
				if (likeButton) {
					event.stopPropagation();
					const row = likeButton.closest('.spotify-track-row');
					const track = state.entities.get(`track:${row?.dataset.entityId}`);
					if (track) await toggleLike(trackPayload(track));
					return;
				}

				const entityEl = event.target.closest("[data-entity-type][data-entity-id]");
				if (!entityEl) return;

				const type = entityEl.dataset.entityType;
				const id = entityEl.dataset.entityId;
				const entity = state.entities.get(`${type}:${id}`);
				if (type === 'track' && entityEl.classList.contains('spotify-track-row')) {
					const index = Number(entityEl.dataset.collectionIndex);
					if (entity && isControlledPlayback() && state.currentPlaylist && state.currentPlaylistTracks[index]?.id === id) {
						const collection = await completePlaybackTracks();
						await playTrack(collection[index], { collection, collectionIndex: index });
					} else if (entity) await playTrack(trackPayload(entity));
					return;
				}
				showDetail(type, entity);

				if (type === "playlist") {
					await openPlaylist(id);
				} else if (type === "album") {
					await openAlbum(id);
				} else if (type === "artist") {
					await openArtist(id);
				}
			} catch {
				setStatus("Spotify est momentanément indisponible. Réessaie dans un instant.", true);
			}
		});

		els.results?.addEventListener("keydown", (event) => {
			if (event.key !== "Enter" && event.key !== " ") return;
			const entityEl = event.target.closest("[data-entity-type][data-entity-id]");
			if (entityEl && event.target === entityEl && entityEl.tagName !== 'BUTTON') {
				event.preventDefault();
				entityEl.click();
			}
		});

		els.detailPanel?.addEventListener("click", (event) => {
			const addButton = event.target.closest("[data-detail-add-track]");
			if (addButton) {
				addTrackById(addButton.dataset.detailAddTrack);
			}
		});
	}

	return {
		// Multi-sélection de recherche : le groupe coché (ordre DOM visible)
		// pour le menu ⋯ d'une carte cochée ; null hors mode/hors recherche.
		groupAddPayloads(button) {
			return groupAddPayloads(button);
		},
		reset() {
			exitMultiSelect();
			state.accountId = getCurrentUser()?.id ?? null;
			state.accountRevision++;
			state.requestRevision++;
			state.connectionRevision++;
			state.pendingRequests = 0;
			state.lastSearch = null;
			state.currentPlaylist = null;
			state.currentCollectionType = null;
			state.currentPlaylistTracks = [];
			state.currentPlaylistTotal = 0;
			state.playlistNextOffset = null;
			state.loadingPlaylistPage = false;
			state.browserPlaylistIds.clear();
			state.entities.clear();
			state.browserBridgeStatus = null;
			for (const element of [els.results, els.detailPanel, els.targetPlaylist]) {
				if (element) element.innerHTML = '';
			}
			releaseTitleScrolling(els.results);
			if (els.detailPanel) els.detailPanel.hidden = true;
			setBusy(false);
			setStatus('');
			renderBrowserBridgeStatus();
		},
		// Croix d'effacement de la recherche unifiée : la requête en vol est
		// annulée, résultats/chargement disparaissent, la fiche chaîne se
		// ferme ; filtres/options/cible d'import et cases conservées.
		clearSearch() {
			requestGuard(true);
			exitMultiSelect();
			closeChannelProfile?.();
			hideDetail();
			state.lastSearch = null;
			state.currentPlaylist = null;
			state.currentCollectionType = null;
			state.currentPlaylistTracks = [];
			state.currentPlaylistTotal = 0;
			state.playlistNextOffset = null;
			state.loadingPlaylistPage = false;
			if (els.results) {
				els.results.innerHTML = '';
				els.results.classList?.remove?.('channel-profile-open');
			}
			releaseTitleScrolling(els.results);
			setBusy(false);
			setStatus('');
		},
		hasVisibleDetail() {
			return Boolean(els.detailPanel && !els.detailPanel.hidden);
		},
		closeDetail() {
			hideDetail();
		},
		// Retour à la dernière vraie recherche (swipe) : seulement quand un
		// héros Spotify est réellement affiché (fiche playlist/album/artiste
		// ouverte — les autres rendus laissent la zone vide) ; les cases du
		// sélecteur ne bougent pas (sources passées en argument) ; un échec
		// de restauration est signalé.
		restoreLastSearch() {
			const last = state.lastSearch;
			if (!last) return false;
			const hero = els.results?.querySelector('.spotify-hero:not(.youtube-channel-hero)');
			if (!hero) return false;
			runSearch(last.query, last.filter, last.sources).catch(() => {
				setStatus('Recherche momentanément indisponible. Réessaie dans un instant.', true);
			});
			return true;
		},
		async openTrackArtist(artist) {
			this.init();
			const isCurrent = requestGuard(true);
			await refreshBrowserBridgeStatus();
			if (!isCurrent()) return;
			if (artist.id) return openArtist(artist.id);
			let data;
			let tracks;
			for (const query of new Set([`${artist.name} ${artist.title || ''}`.trim(), artist.name])) {
				const payload = { query, limit: 20 };
				if (state.browserBridgeStatus?.authenticated && state.browserBridgeStatus?.tokenCaptured) {
					try { data = await browserSpotifyRequest('search', payload); }
					catch { if (!isCurrent()) return; data = await spotifyRequest('search', payload); }
				} else data = await spotifyRequest('search', payload);
				if (!isCurrent()) return;
				tracks ||= data?.tracks?.items || [];
				const match = matchSpotifyArtist(artist, tracks, data?.artists?.items || []);
				if (match) return openArtist(match.id);
			}
			renderSearch(data);
			setStatus('Correspondance incertaine : choisis l’artiste dans les résultats Spotify.');
		},
		init() {
			if (state.initialized) return;
			state.initialized = true;
			bindEvents();

			updateAccountState();
			renderBrowserBridgeStatus({ installed: androidClient ? true : null, restoring: androidClient });
		},
		async activate() {
			this.init();
			const isCurrent = requestGuard();
			updateAccountState();
			await loadExistingPlaylists();
			if (!isCurrent()) return;
			await refreshBrowserBridgeStatus();
		},
		async refreshConnection() {
			this.init();
			await refreshBrowserBridgeStatus();
		},
		refreshAccountState() {
			if (state.accountId !== (getCurrentUser()?.id ?? null)) this.reset();
			updateAccountState();
		}
	};
}
