import { youtubeVideoIdForSource } from '../../client-utils.js';

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_ENTRIES = 256;
const POSITIVE_TTL_MS = 5 * 60_000;
const PLAYER_SCRIPT = /<script(?:\s[^>]*)?>\s*(?:var\s+)?ytInitialPlayerResponse\s*=\s*/i;

async function readPremiumStatus(response, videoId, signal) {
	if (signal.aborted || !response.ok || !response.body) return false;
	const reader = response.body.getReader();
	const cancel = () => { void reader.cancel().catch(() => {}); };
	signal.addEventListener('abort', cancel, { once: true });
	const decoder = new TextDecoder();
	let bytes = 0;
	let html = '';
	let playerStart = -1;
	try {
		for (;;) {
			const { value, done } = await reader.read();
			if (done) return false;
			bytes += value.byteLength;
			if (bytes > MAX_BYTES) return false;
			const previousLength = html.length;
			html += decoder.decode(value, { stream: true });
			if (playerStart === -1) {
				const searchStart = Math.max(0, previousLength - 1024);
				const match = PLAYER_SCRIPT.exec(html.slice(searchStart));
				if (!match) continue;
				playerStart = searchStart + match.index + match[0].length;
			}
			const end = html.indexOf('</script>', Math.max(playerStart, previousLength - 8));
			if (end === -1) continue;
			const player = JSON.parse(html.slice(playerStart, end).trim().replace(/;$/, ''));
			const status = player?.playabilityStatus;
			return (!player?.videoDetails?.videoId || player.videoDetails.videoId === videoId)
				&& status?.status === 'UNPLAYABLE'
				&& typeof status.reason === 'string'
				&& /\bMusic\s+Premium\b/i.test(status.reason);
		}
	} finally {
		signal.removeEventListener('abort', cancel);
		cancel();
	}
}

function videoIdFromSource(source) {
	if (typeof source !== 'string') return null;
	return /^[A-Za-z0-9_-]{11}$/.test(source) ? source : youtubeVideoIdForSource(source);
}

export function createYoutubePremiumProbe({ fetchImpl = fetch, now = Date.now, timeoutMs = 2000 } = {}) {
	const positives = new Map();
	const pending = new Map();

	function hasPositive(source) {
		return positives.get(videoIdFromSource(source)) > now();
	}

	async function probe(source) {
		const id = videoIdFromSource(source);
		if (!id) return false;
		if (positives.get(id) > now()) return true;
		positives.delete(id);
		if (pending.has(id)) return pending.get(id);
		if (pending.size >= MAX_ENTRIES) return false;

		const controller = new AbortController();
		let timer;
		const deadline = new Promise(resolve => {
			timer = setTimeout(() => {
				resolve(false);
				controller.abort();
			}, Math.min(timeoutMs, 2000));
		});
		const task = Promise.race([
			deadline,
			Promise.resolve().then(async () => {
				const response = await fetchImpl(`https://www.youtube.com/watch?v=${id}`, {
					headers: { 'Accept-Language': 'en-US,en;q=0.9' },
					redirect: 'error',
					signal: controller.signal
				});
				return readPremiumStatus(response, id, controller.signal);
			}).catch(() => false)
		]);
		pending.set(id, task);
		try {
			const premium = await task;
			if (premium) {
				if (positives.size >= MAX_ENTRIES) positives.delete(positives.keys().next().value);
				positives.set(id, now() + POSITIVE_TTL_MS);
			}
			return premium;
		} finally {
			clearTimeout(timer);
			controller.abort();
			pending.delete(id);
		}
	}

	return { hasPositive, probe };
}
