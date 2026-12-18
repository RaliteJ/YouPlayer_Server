import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { once } from 'node:events';
// Constante partagée du geste retour (bande de bord gauche, mobile).
import { SWIPE_BACK_EDGE_PX } from '../src/track-gestures.js';

const require = createRequire(new URL('../src/package.json', import.meta.url));
const { default: puppeteer } = await import(require.resolve('puppeteer'));

let app;
let server;
let browser;
let baseUrl;
let tempRoot;
let browserSetupError;
const browserExecutablePath = process.env.PUPPETEER_EXECUTABLE_PATH || '/usr/bin/chromium';

test('same account resumes real audio in a separate browser session and pauses the former device', { timeout: 30000 }, async t => {
	if (browserSetupError) return t.skip(`Browser test unavailable: ${browserSetupError.message}`);
	const phone = await browser.createBrowserContext();
	const computer = await browser.createBrowserContext();
	const other = await browser.createBrowserContext();
	let preparingRestoredTrack = false;
	const store = app.locals.youplayerStore;
	const user = await store.createUser({ pseudo: 'browser-resume', password: 'synthetic-resume-password' });
	const samples = 8000 * 60;
	const wav = Buffer.alloc(44 + samples * 2);
	wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4);
	wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16);
	wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
	wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28);
	wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
	wav.write('data', 36); wav.writeUInt32LE(samples * 2, 40);
	await writeFile(path.join(tempRoot, 'local_song', 'account-browser-resume.wav'), wav);
	await writeFile(path.join(tempRoot, 'local_song', 'account-browser-next.wav'), wav);
	await store.appendPlaylistItems(user.id, 'browser-resume', [
		{ type: 'local', url: 'account-browser-resume.wav', title: 'Account resume fixture' },
		{ type: 'local', url: 'account-browser-next.wav', title: 'Upcoming fixture' }
	]);
	const open = async (context, pseudo, password) => {
		const page = await context.newPage();
		page.setDefaultTimeout(6000);
		await page.setRequestInterception(true);
		page.on('request', request => {
			if (preparingRestoredTrack && new URL(request.url()).pathname === '/play_status/0') {
				return void request.respond({ status: 202, contentType: 'application/json', body: JSON.stringify({ status: 'pending' }) });
			}
			if (request.url().startsWith(baseUrl) || /^(blob:|data:)/.test(request.url())) void request.continue();
			else void request.abort();
		});
		await page.goto(baseUrl, { waitUntil: 'networkidle0' });
		await page.evaluate(async ({ pseudo, password }) => {
			const response = await fetch('/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pseudo, password }) });
			if (!response.ok) throw new Error('Synthetic login failed');
		}, { pseudo, password });
		await page.reload({ waitUntil: 'networkidle0' });
		return page;
	};
	try {
		const first = await open(phone, 'browser-resume', 'synthetic-resume-password');
		await first.evaluate(async () => {
			const { App } = await import(document.querySelector('script[type="module"]').src);
			await App.apiFetch('/playlist_used', 'POST', { arg: ['browser-resume.json'], random: false });
			const state = await App.apiFetch('/next_song');
			App.updatePlaybackUi(state);
			App.setMainAudioSource('/play/0');
			await App.lecteur.play();
			App.lecteur.currentTime = 17.25;
			await new Promise(resolve => App.lecteur.addEventListener('seeked', resolve, { once: true }));
			await App.savePlaybackPosition(true);
		});
		preparingRestoredTrack = true;
		const second = await open(computer, 'browser-resume', 'synthetic-resume-password');
		await second.waitForFunction(() => document.getElementById('actual_song')?.innerText === 'Account resume fixture');
		assert.equal(await second.$eval('.player-controls', element => element.classList.contains('visible')), true);
		assert.equal(await second.$eval('#lecteur', audio => audio.currentSrc), '', 'title is shown before the audio is ready');
		preparingRestoredTrack = false;
		await second.waitForFunction(() => {
			const audio = document.getElementById('lecteur');
			return !audio.paused && audio.currentTime >= 17.25 && audio.currentTime < 25;
		});
		await first.waitForFunction(() => document.getElementById('lecteur').paused);
		assert.equal(await second.$$eval('audio', elements => elements.length), 2);
		assert.equal(await second.$eval('#lecteur-next', audio => audio.paused), true);
		assert.equal(await second.evaluate(async () => (await (await fetch('/playback_state')).json()).queue[0].title), 'Upcoming fixture');
		const stranger = await open(other, 'second', 'password123');
		assert.equal(await stranger.$eval('#lecteur', audio => audio.currentSrc), '');
		// The former device's late checkpoint cannot replace the new position.
		await first.evaluate(async () => {
			const { App } = await import(document.querySelector('script[type="module"]').src);
			App.lecteur.currentTime = 2;
			await App.savePlaybackPosition(true);
		});
		await second.reload({ waitUntil: 'networkidle0' });
		await second.waitForFunction(() => document.getElementById('lecteur').currentTime >= 17.25);
		await second.evaluate(async () => {
			const { App } = await import(document.querySelector('script[type="module"]').src);
			await App.nextSong('manual');
			App.lecteur.currentTime = 9;
			await new Promise(resolve => App.lecteur.addEventListener('seeked', resolve, { once: true }));
			await App.savePlaybackPosition(true);
		});
		await second.reload({ waitUntil: 'networkidle0' });
		await second.waitForFunction(() => document.getElementById('actual_song').innerText === 'Upcoming fixture'
			&& document.getElementById('lecteur').currentTime >= 9
			&& !document.getElementById('lecteur').paused);
	} finally {
		await Promise.all([phone.close(), computer.close(), other.close()]);
	}
});

test('reopening the app restores real audio at the saved position and preserves pause', { timeout: 30000 }, async t => {
	if (browserSetupError) return t.skip(`Browser test unavailable: ${browserSetupError.message}`);
	const page = await browser.newPage();
	page.setDefaultTimeout(6000);
	const requests = [];
	let streamResume = false;
	const state = { currentId: 0, current: { type: 'local', url: 'resume-fixture.wav', title: 'Synthetic resume' }, queue: [] };
	const samples = 8000 * 30;
	const wav = Buffer.alloc(44 + samples * 2);
	wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4);
	wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16);
	wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
	wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28);
	wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
	wav.write('data', 36); wav.writeUInt32LE(samples * 2, 40);
	try {
		await page.setRequestInterception(true);
		page.on('request', request => {
			const route = new URL(request.url()).pathname;
			const json = data => request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(data) });
			if (route === '/auth/me') return void json({ user: { id: 'resume-user', role: 'user' }, authEnabled: true });
			if (route === '/playlist_summaries') return void json([]);
			if (route === '/playlist_preferences') return void json({ pinned: [], recent: [] });
			if (route === '/liked_tracks') return void json({ items: [] });
			if (route === '/account_playback/restore' && streamResume) {
                return void json({ ...state, mode: 'special_stream', stream_id: 'resume-stream',
                    audio_url: '/audio/resume-stream', start_position: 42.5,
                    resume: { position: 42.5, playing: true, repeat: false } });
            }
            if (route === '/account_playback' || route === '/account_playback/restore') {
				return void request.respond({ status: 204 });
			}
			if (route === '/playback_state' || route === '/resume_playback') {
				requests.push(route); return void json(state);
			}
			if (route === '/play_status/0') {
                requests.push(route);
                return void json(streamResume ? { status: 'pending' } : { status: 'ready', path: '/play/0' });
            }
			if (route === '/play/0' || route === '/audio/resume-stream') {
				const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers().range || '');
				const start = range ? Number(range[1]) : 0;
				const end = range?.[2] ? Math.min(Number(range[2]), wav.length - 1) : wav.length - 1;
				return void request.respond({ status: range ? 206 : 200, contentType: 'audio/wav',
					headers: { 'Accept-Ranges': 'bytes', ...(range ? { 'Content-Range': `bytes ${start}-${end}/${wav.length}` } : {}) },
					body: wav.subarray(start, end + 1) });
			}
			if (!request.url().startsWith(baseUrl)) return void request.abort();
			void request.continue();
		});
		await page.goto(baseUrl, { waitUntil: 'networkidle0' });
		await page.evaluate(async state => {
			const { App } = await import(document.querySelector('script[type="module"]').src);
			App.updatePlaybackUi(state);
			App.setMainAudioSource('/play/0');
			await new Promise((resolve, reject) => {
				App.lecteur.addEventListener('loadedmetadata', resolve, { once: true });
				setTimeout(() => reject(new Error(`Metadata unavailable: ${App.lecteur.error?.message || App.lecteur.currentSrc}`)), 5000);
			});
			App.lecteur.currentTime = 12.5;
			await new Promise((resolve, reject) => {
				App.lecteur.addEventListener('seeked', resolve, { once: true });
				setTimeout(() => reject(new Error('Seek unavailable')), 5000);
			});
			App.savePlaybackPosition(true);
		}, state);
		await page.reload({ waitUntil: 'networkidle0' });
		await page.waitForFunction(() => {
			const audio = document.getElementById('lecteur');
			return audio.readyState >= 1 && Math.abs(audio.currentTime - 12.5) < 0.1;
		});
		assert.equal(await page.$eval('#lecteur', audio => audio.paused), true);
		assert.equal(await page.$$eval('audio', elements => elements.length), 2);
		assert.equal(requests.filter(path => path === '/resume_playback').length, 1);
		// A formerly playing track resumes, with a real advancing media clock.
		await page.click('#miniPlayPause');
		await page.waitForFunction(() => !document.getElementById('lecteur').paused);
		await page.reload({ waitUntil: 'networkidle0' });
		await page.waitForFunction(() => {
			const audio = document.getElementById('lecteur');
			return !audio.paused && audio.currentTime > 12.5 && audio.currentTime < 18;
		});
        const polls = requests.filter(route => route === '/play_status/0').length;
        streamResume = true;
        await page.reload({ waitUntil: 'networkidle0' });
        await page.waitForFunction(() => {
            const audio = document.getElementById('lecteur');
            const saved = JSON.parse(localStorage.getItem('playbackResume:resume-user'));
            return audio.currentSrc.endsWith('/audio/resume-stream') && !audio.paused
                && audio.currentTime > 0 && saved?.position > 42.5 && saved.position < 50;
        });
        assert.equal(requests.filter(route => route === '/play_status/0').length, polls);
        assert.equal(await page.$$eval('audio', elements => elements.length), 2);

	} catch (error) {
		t.diagnostic(JSON.stringify(await page.evaluate(() => {
			const audio = document.getElementById('lecteur');
			return { position: audio.currentTime, paused: audio.paused, source: audio.currentSrc,
				ready: audio.readyState, saved: localStorage.getItem('playbackResume:resume-user') };
		})));
		throw error;
	} finally {
		await page.close();
	}
});

test('admin installs a checked release explicitly and sees rollback on mobile and desktop', { timeout: 25000 }, async t => {
  if (browserSetupError) return t.skip(`Browser test unavailable: ${browserSetupError.message}`);
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  const pseudo = `release-admin-${process.pid}`;
  await app.locals.youplayerStore.createUser({ pseudo, password: 'synthetic-admin-password', role: 'admin' });
  let state = { online: true, phase: 'idle', installedVersion: 'v1.0.0', canInstall: false };
  const actions = [];
  let configValues;
  try {
    await page.setRequestInterception(true);
    page.on('request', request => {
      const route = new URL(request.url()).pathname;
      if (route === '/admin/config') {
        if (request.method() === 'POST') {
          configValues = JSON.parse(request.postData()).values;
          return void request.respond({ status: 202, contentType: 'application/json', body: JSON.stringify({ requestId: 'config-request' }) });
        }
        return void request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({
          keys: { YOUPLAYER_LOG_LEVEL: true, YOUPLAYER_SESSION_SECRET: true,
            YOUPLAYER_YOUTUBE_API_KEY: true, YOUPLAYER_REDIS_URL: true,
            YOUPLAYER_SPOTIFY_CLIENT_ID: true, YOUPLAYER_SPOTIFY_CLIENT_SECRET: true, YOUPLAYER_SPOTIFY_REDIRECT_URI: false,
            YOUPLAYER_SOUNDCLOUD_ENABLED: false, YOUPLAYER_SOUNDCLOUD_WEB_SEARCH_ENABLED: true,
            YOUPLAYER_SOUNDCLOUD_DOWNLOAD_ENABLED: false, YOUPLAYER_SOUNDCLOUD_CLIENT_ID: true, YOUPLAYER_SOUNDCLOUD_CLIENT_SECRET: false,
            YOUPLAYER_UNKNOWN_SYNTHETIC_KEY: true, FIRST_TRACK_SPECIAL_STREAM: true,
            FIRST_TRACK_SPECIAL_STREAM_NEXT: false },
          phase: configValues ? 'configured' : 'idle', requestId: configValues ? 'config-request' : null
        }) });
      }
      if (route.startsWith('/admin/releases')) {
        if (request.method() === 'POST') {
          const action = route.split('/').at(-1);
          actions.push(action);
          if (action === 'install') assert.deepEqual(JSON.parse(request.postData()), { candidateId: 'a'.repeat(64) });
          state = { ...state, phase: action === 'check' ? 'available' : 'installing', canInstall: action === 'check',
            latestVersion: 'v2.0.0', candidateId: 'a'.repeat(64), requestId: action };
          return void request.respond({ status: 202, contentType: 'application/json', body: JSON.stringify({ requestId: action }) });
        }
        return void request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ deployment: state }) });
      }
      if (request.url().startsWith(baseUrl) || /^(blob:|data:)/.test(request.url())) void request.continue();
      else void request.abort();
    });
    await page.goto(baseUrl, { waitUntil: 'networkidle0' });
    await page.evaluate(async pseudo => {
      await fetch('/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pseudo, password: 'synthetic-admin-password' }) });
    }, pseudo);
    await page.reload({ waitUntil: 'networkidle0' });
    await page.waitForFunction(() => document.getElementById('admin-release-local').textContent.includes('v1.0.0'));
    await page.click('#admin-tab-config');
    await page.waitForSelector('#admin-config-fields select[name="YOUPLAYER_LOG_LEVEL"]');
    // Aides repliables : une par ligne, fermée à l'ouverture, avec texte ;
    // seule l'inconnue reçoit le fallback explicite.
    const helps = await page.$$eval('#admin-config-fields .admin-config-row', rows => rows.map(row => ({
      name: row.querySelector('[data-config-name]')?.dataset.configName,
      count: row.querySelectorAll('details.admin-config-help').length,
      open: row.querySelector('details.admin-config-help')?.open,
      text: row.querySelector('details.admin-config-help p')?.textContent || ''
    })));
    assert.ok(helps.length > 0, 'each config row is rendered');
    assert.ok(helps.every(h => h.count === 1), 'exactly one help per row');
    assert.ok(helps.every(h => !h.open), 'helps stay collapsed until opened');
    assert.ok(helps.every(h => h.text.length > 0), 'each field has a help text');
    assert.deepEqual(helps.filter(h => h.text.includes('non répertoriée')).map(h => h.name),
      ['YOUPLAYER_UNKNOWN_SYNTHETIC_KEY'], 'only the unknown key gets the fallback text');
    // Ouverture clavier dans le groupe Spotify : aucun effet brouillon.
    await page.focus('#admin-config-fields fieldset[data-service="spotify"] details.admin-config-help summary');
    await page.keyboard.press('Enter');
    assert.equal(await page.$eval('#admin-config-fields fieldset[data-service="spotify"] details.admin-config-help', el => el.open), true,
      'keyboard opens the help');
    assert.equal(await page.$eval('#admin-config-form button[type="submit"]', el => el.disabled), true,
      'opening a help does not dirty the form');
    // Regroupement par service : 1 clé YouTube, 3 Spotify, 5 SoundCloud,
    // Redis côté serveur, clé inconnue dans « Autres variables ». Les noms
    // sont triés côté test : l'ordre intra-groupe est le tri du client.
    const groups = await page.$$eval('#admin-config-fields fieldset', elements => elements.map(group => ({
      title: group.querySelector('legend')?.textContent || '',
      service: group.dataset.service || null,
      keys: Array.from(group.querySelectorAll('[data-config-name]')).map(el => el.dataset.configName).sort()
    })));
    assert.deepEqual(groups.map(group => group.title), ['Serveur et lecture', 'YouTube', 'Spotify', 'SoundCloud', 'Autres variables'],
      'groups keep a stable order with the three service sections before the fallback');
    assert.deepEqual(groups.map(group => [group.title, group.service, group.keys]), [
      ['Serveur et lecture', null, ['FIRST_TRACK_SPECIAL_STREAM', 'FIRST_TRACK_SPECIAL_STREAM_NEXT', 'YOUPLAYER_LOG_LEVEL', 'YOUPLAYER_REDIS_URL', 'YOUPLAYER_SESSION_SECRET']],
      ['YouTube', 'youtube', ['YOUPLAYER_YOUTUBE_API_KEY']],
      ['Spotify', 'spotify', ['YOUPLAYER_SPOTIFY_CLIENT_ID', 'YOUPLAYER_SPOTIFY_CLIENT_SECRET', 'YOUPLAYER_SPOTIFY_REDIRECT_URI']],
      ['SoundCloud', 'soundcloud', ['YOUPLAYER_SOUNDCLOUD_DOWNLOAD_ENABLED', 'YOUPLAYER_SOUNDCLOUD_ENABLED', 'YOUPLAYER_SOUNDCLOUD_WEB_SEARCH_ENABLED', 'YOUPLAYER_SOUNDCLOUD_CLIENT_ID', 'YOUPLAYER_SOUNDCLOUD_CLIENT_SECRET'].sort()],
      ['Autres variables', null, ['YOUPLAYER_UNKNOWN_SYNTHETIC_KEY']]
    ]);
    const allConfigNames = groups.flatMap(group => group.keys);
    assert.equal(new Set(allConfigNames).size, allConfigNames.length, 'each config key is rendered once, no duplicates');
    // Accents calculés : rouge YouTube, vert Spotify, orange SoundCloud.
    assert.deepEqual(await page.$$eval('#admin-config-fields fieldset[data-service]', elements =>
      Object.fromEntries(elements.map(group => [group.dataset.service, getComputedStyle(group).borderLeftColor]))), {
      youtube: 'rgb(255, 78, 69)', spotify: 'rgb(30, 215, 96)', soundcloud: 'rgb(255, 138, 67)'
    });
    // Les diagnostics restent uniques et vivent désormais sous le formulaire
    // de Configuration, plus dans le pane Mises à jour.
    assert.deepEqual(await page.evaluate(() => ({
      inConfig: ['admin-youtube-status', 'admin-spotify-status', 'admin-spotify-oauth-status', 'admin-integrations-last-check', 'admin-integrations-check']
        .map(id => document.querySelectorAll(`#admin-pane-config #${CSS.escape(id)}`).length),
      leftInIntegrations: document.querySelectorAll('#admin-pane-integrations .integration-row, #admin-pane-integrations #admin-integrations-check').length
    })), { inConfig: [1, 1, 1, 1, 1], leftInIntegrations: 0 });
    assert.equal(await page.$eval('#admin-config-fields input[name="YOUPLAYER_SESSION_SECRET"]', el => el.value), '');
    assert.equal(await page.$eval('#admin-config-form button[type="submit"]', el => el.disabled), true,
      'the submit button stays inactive until an explicit edit');
    await page.select('#admin-config-fields select[name="YOUPLAYER_LOG_LEVEL"]', 'debug');
    await page.select('#admin-config-fields select[name="YOUPLAYER_SOUNDCLOUD_DOWNLOAD_ENABLED"]', 'false');
    await page.click('#admin-config-fields input[name="clear:YOUPLAYER_SOUNDCLOUD_WEB_SEARCH_ENABLED"]');
    await page.click('#admin-config-form button[type="submit"]');
    await page.waitForFunction(() => document.getElementById('admin-config-status').textContent.includes('appliquée'));
    assert.deepEqual(configValues, { YOUPLAYER_LOG_LEVEL: 'debug', YOUPLAYER_SOUNDCLOUD_DOWNLOAD_ENABLED: 'false', YOUPLAYER_SOUNDCLOUD_WEB_SEARCH_ENABLED: null });
    assert.equal(await page.$eval('#admin-config-form button[type="submit"]', el => el.disabled), true,
      'the submit button returns to inactive after the values are cleared');
    assert.equal(await page.$eval('#admin-config-fields input[name="YOUPLAYER_SESSION_SECRET"]', el => el.value), '');
    assert.equal(await page.$eval('#admin-config-fields input[name="YOUPLAYER_SESSION_SECRET"]', el => el.type), 'password');
    // Après le POST : le clic rouvre réellement une aide, l'aide Spotify
    // nomme le Bridge local, et la boucle viewport déroule aide ouverte.
    assert.ok(helps.some(h => h.name === 'YOUPLAYER_SPOTIFY_CLIENT_ID' && h.text.includes('Bridge local')), 'Spotify help names the local bridge');
    await page.click('#admin-config-fields details.admin-config-help summary');
    assert.equal(await page.$eval('#admin-config-fields details.admin-config-help', el => el.open), true,
      'click reopens a help before the viewport loop');
    // La boucle viewport vérifie réellement l'onglet Configuration.
    for (const width of [320, 390, 768, 1280]) {
      await page.setViewport({ width, height: 900 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `config fits ${width}`);
    }
    // Retour Mises à jour (premier onglet, libellé renommé, ID inchangé) :
    // les releases restent utilisables.
    await page.click('#admin-tab-integrations');
    assert.deepEqual(actions, []);
    assert.equal(await page.$eval('#admin-release-install', el => el.disabled), true);
    await page.click('#admin-release-check');
    await page.waitForFunction(() => !document.getElementById('admin-release-install').disabled);
    page.once('dialog', dialog => void dialog.dismiss());
    await page.click('#admin-release-install');
    assert.deepEqual(actions, ['check']);
    page.once('dialog', dialog => void dialog.accept());
    await page.click('#admin-release-install');
    await page.waitForFunction(() => document.getElementById('admin-release-status').textContent.includes('Installation en cours'));
    assert.deepEqual(actions, ['check', 'install']);
    state = { ...state, phase: 'rolled-back', installedVersion: 'v1.0.0' };
    await page.waitForFunction(() => document.getElementById('admin-release-status').textContent.includes('version précédente a été rétablie'));
    for (const width of [320, 390, 768, 1280]) {
      await page.setViewport({ width, height: 900 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `release panel fits ${width}`);
    }
    await page.click('#admin-tab-security');
    assert.equal(await page.$('#admin-security-fix'), null);
    assert.match(await page.$eval('#admin-pane-security', el => el.textContent), /chaque version de YouPlayer/);
  } finally { await context.close(); }
});

async function closeServer() {
	if (!server?.listening) return;
	await new Promise((resolve) => server.close(resolve));
}

before(async () => {
	try {
		process.env.NODE_ENV = 'test';
		process.env.PUPPETEER_EXECUTABLE_PATH = browserExecutablePath;
		tempRoot = await mkdtemp(path.join(os.tmpdir(), 'youplayer-browser-'));
		process.env.YOUPLAYER_MUSIQ_DIR = path.join(tempRoot, 'musiq');
		process.env.YOUPLAYER_LOCAL_SONG_DIR = path.join(tempRoot, 'local_song');
		delete process.env.YOUPLAYER_YOUTUBE_API_KEY;
		delete process.env.YOUTUBE_API_KEY;

		({ app } = await import('../src/server/server.js'));
		server = app.listen(0, '127.0.0.1');
		await once(server, 'listening');
		const { port } = server.address();
		baseUrl = `http://127.0.0.1:${port}`;
		browser = await puppeteer.launch({
			executablePath: browserExecutablePath,
			headless: true,
			args: [
				'--no-sandbox',
				'--disable-setuid-sandbox',
				'--disable-dev-shm-usage',
				'--disable-gpu',
				'--no-zygote',
				'--autoplay-policy=no-user-gesture-required'
			]
		});
	} catch (err) {
		browserSetupError = err;
		await browser?.close().catch(() => {});
		await closeServer();
		if (process.env.CI === 'true') throw err;
	}
});

after(async () => {
	await browser?.close();
	await closeServer();
	if (tempRoot) {
		await rm(tempRoot, { recursive: true, force: true });
	}
	delete process.env.YOUPLAYER_MUSIQ_DIR;
	delete process.env.YOUPLAYER_LOCAL_SONG_DIR;
	delete process.env.YOUPLAYER_YOUTUBE_API_KEY;
	delete process.env.YOUTUBE_API_KEY;
});

test('an automatically skipped broken audio file appears on the admin unplayable page', { timeout: 30000 }, async () => {
    if (browserSetupError) throw browserSetupError;
    const listener = await browser.createBrowserContext();
    const manager = await browser.createBrowserContext();
    const store = app.locals.youplayerStore;
    const user = await store.createUser({ pseudo: 'browser-unplayable', password: 'password123' });
    const admin = await store.createUser({ pseudo: 'browser-unplayable-admin', password: 'password123', role: 'admin' });
    const title = '<img src=x onerror="window.failedTrackXss=true"> Broken fixture';
    await writeFile(path.join(tempRoot, 'local_song', 'unplayable.mp3'), 'This is not audio');
    const samples = 8000 * 60;
    const wav = Buffer.alloc(44 + samples * 2);
    wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
    wav.write('data', 36); wav.writeUInt32LE(samples * 2, 40);
    await writeFile(path.join(tempRoot, 'local_song', 'unplayable-next.wav'), wav);
    await store.appendPlaylistItems(user.id, 'Broken audio fixture', [
        { type: 'local', title, artist: 'Fixture artist', url: 'unplayable.mp3' },
        { type: 'local', title: 'Playable next fixture', url: 'unplayable-next.wav' }
    ]);
    const open = async (context, pseudo) => {
        const page = await context.newPage();
        page.setDefaultTimeout(6000);
        await page.setRequestInterception(true);
        page.on('request', request => {
            if (request.url().startsWith(baseUrl) || /^(blob:|data:)/.test(request.url())) void request.continue();
            else void request.abort();
        });
        await page.goto(baseUrl);
        await page.evaluate(async pseudo => {
            const response = await fetch('/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ pseudo, password: 'password123' }) });
            if (!response.ok) throw new Error('Fixture login failed');
        }, pseudo);
        await page.reload({ waitUntil: 'load' });
        await page.waitForFunction(async expected => {
            const { App } = await import(document.querySelector('script[type="module"]').src);
            return App.currentUser?.pseudo === expected && !App.restoringPlayback;
        }, {}, pseudo);
        return page;
    };
    try {
        const page = await open(listener, user.pseudo);
        const reported = [];
        page.on('response', response => {
            if (response.url().endsWith('/playback/unplayable')) reported.push(response.status());
        });
        const result = await page.evaluate(async () => {
            const { App } = await import(document.querySelector('script[type="module"]').src);
            window.failureFixtureApp = App;
            const selection = await App.apiFetch('/playlist_used', 'POST', { arg: ['Broken audio fixture.json'], random: false });
            await App.nextSong('select');
            return { selection, currentId: App.currentId, rejection: App.lastPlayRejection?.name, apiError: App.lastApiError };
        });
        assert.equal(Number(result.currentId), 1, JSON.stringify(result));
        await page.waitForFunction(() => Number(failureFixtureApp.currentId) === 1 && !failureFixtureApp.lecteur.paused);
        assert.deepEqual(reported, [204]);
        const reports = await store.listAuditLogs({ action: 'playback.unplayable' });
        assert.equal(reports.filter(log => log.userId === user.id).length, 1);
        assert.equal(reports.find(log => log.userId === user.id).details.reason, 'play_failed');
        const adminPage = await open(manager, admin.pseudo);
        await adminPage.click('#admin-tab-unplayable');
        await adminPage.waitForFunction(() => document.querySelector('#admin-unplayable-list').textContent.includes('Broken fixture'));
        assert.match(await adminPage.$eval('#admin-unplayable-list', element => element.textContent), /Fixture artist/);
        assert.equal(await adminPage.$$eval('#admin-unplayable-list img', elements => elements.length), 0);
        assert.equal(await adminPage.evaluate(() => window.failedTrackXss === true), false);
        await adminPage.setViewport({ width: 390, height: 844 });
        assert.equal(await adminPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        await adminPage.click('#admin-unplayable-refresh');
        await adminPage.waitForFunction(() => !document.querySelector('#admin-unplayable-refresh').disabled);
        assert.equal(await adminPage.$$eval('#admin-unplayable-list li', elements => elements.length), reports.length);
    } finally {
        await listener.close();
        await manager.close();
    }
});

test('settings offer Firefox and a downloadable Chrome extension with installation steps', { timeout: 20000 }, async () => {
    if (browserSetupError) throw browserSetupError;
    const context = await browser.createBrowserContext();
    const page = await context.newPage();
    await app.locals.youplayerStore.createUser({ pseudo: 'browser-extension-download', password: 'password123' });
    try {
        await page.goto(baseUrl);
        await page.evaluate(async () => {
            const response = await fetch('/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ pseudo: 'browser-extension-download', password: 'password123' }) });
            if (!response.ok) throw new Error('Fixture login failed');
        });
        await page.reload({ waitUntil: 'networkidle0' });
        await page.click('.nav-link[data-view="parametres"]');
        const panel = '#spotify-settings-panel';
        assert.equal(await page.$eval(`${panel} a[target="_blank"]`, link => link.href),
            'https://addons.mozilla.org/fr/firefox/addon/youplayer-spotify-bridge/');
        await page.click(`${panel} summary`);
        assert.match(await page.$eval(`${panel} details`, el => el.textContent), /chrome:\/\/extensions/);
        assert.match(await page.$eval(`${panel} ol`, el => el.textContent), /glisse le ZIP/);
        assert.match(await page.$eval(`${panel} details`, el => el.textContent), /Si le glisser-déposer ne fonctionne pas/);
        for (const width of [320, 390, 768, 1280]) {
            await page.setViewport({ width, height: 900 });
            assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `settings fit at ${width}px`);
        }
        const downloaded = await page.$eval(`${panel} a[download]`, async link => {
            const response = await fetch(link.href);
            if (!response.ok) throw new Error(`Extension download failed: ${response.status}`);
            return [...new Uint8Array(await response.arrayBuffer())];
        });
        assert.deepEqual(Buffer.from(downloaded), await readFile(new URL('../src/downloads/youplayer-spotify-bridge-chromium.zip', import.meta.url)));
    } finally {
        await context.close();
    }
});

test('settings playlist file export and import round trip through the real user interface', { timeout: 30000 }, async t => {
    if (browserSetupError) throw browserSetupError;
    const context = await browser.createBrowserContext();
    const page = await context.newPage();
    const downloadDir = await mkdtemp(path.join(tempRoot, 'playlist-download-'));
    const store = app.locals.youplayerStore;
    const user = await store.createUser({ pseudo: 'browser-playlist-file', password: 'password123' });
    await store.appendPlaylistItems(user.id, 'Voyage navigateur', [
        { type: 'youtube', id: 'abcdefghijk', title: 'Premier' },
        { type: 'spotify', url: 'https://open.spotify.com/track/' + 'A'.repeat(22), title: 'Second' }
    ]);
    try {
        await page.setRequestInterception(true);
        page.on('request', request => {
            if (request.url().startsWith(baseUrl) || /^(blob:|data:)/.test(request.url())) void request.continue();
            else void request.abort();
        });
        await page.goto(baseUrl);
        await page.evaluate(async () => {
            const result = await fetch('/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ pseudo: 'browser-playlist-file', password: 'password123' }) });
            if (!result.ok) throw new Error('Fixture login failed');
        });
        await page.reload({ waitUntil: 'networkidle0' });
        await page.click('.nav-link[data-view="parametres"]');
        await page.waitForSelector('#playlist-export', { visible: true });
        const cdp = await page.createCDPSession();
        await cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: downloadDir });
        await page.click('#playlist-export');
        await page.waitForFunction(() => document.getElementById('playlist-transfer-message').textContent.includes('exportée'));
        const filePath = path.join(downloadDir, 'youplayer-playlists.json');
        let downloaded;
        for (let attempt = 0; attempt < 100; attempt++) {
            try { downloaded = await readFile(filePath, 'utf8'); break; }
            catch (error) { if (error.code !== 'ENOENT') throw error; }
            await new Promise(resolve => setTimeout(resolve, 50));
        }
        assert.ok(downloaded, 'the export button produces an actual downloadable file');
        const archive = JSON.parse(downloaded);
        assert.deepEqual(archive.playlists[0].items.map(t => t.title), ['Premier', 'Second']);
        const fileInput = await page.$('#playlist-import-file');
        await fileInput.uploadFile(filePath);
        await page.click('#playlist-import-form button');
        await page.waitForFunction(() => document.getElementById('playlist-transfer-message').textContent.includes('importée'));
        let names = await store.listPlaylistFiles(user.id);
        assert.equal(names.length, 2);
        const copy = names.find(name => name !== 'Voyage navigateur.json');
        assert.deepEqual((await store.getPlaylistItems(user.id, copy)).map(t => t.title), ['Premier', 'Second']);
        assert.equal(await page.$eval('#playlist-import-file', element => element.value), '');
        await page.click('.nav-link[data-view="accueil"]');
        await page.waitForFunction(() => document.querySelectorAll('#playlists-container li').length >= 2);
        assert.match(await page.$eval('#playlists-container', element => element.textContent), /import/);
        await page.click('.nav-link[data-view="parametres"]');
        const invalid = path.join(downloadDir, 'invalid.json');
        await writeFile(invalid, '{ ceci n’est pas du JSON');
        await fileInput.uploadFile(invalid);
        await page.click('#playlist-import-form button');
        await page.waitForFunction(() => document.getElementById('playlist-transfer-message').textContent.includes('JSON valide'));
        assert.equal((await store.listPlaylistFiles(user.id)).length, 2);
        assert.equal(await page.$eval('#playlist-export', element => element.disabled), false);
        await page.setViewport({ width: 390, height: 844 });
        assert.ok(await page.$eval('#playlist-transfer-panel', element => element.getBoundingClientRect().right <= innerWidth + 1));
        const unsupported = path.join(downloadDir, 'unsupported.json');
        await writeFile(unsupported, JSON.stringify({ format: 'youplayer-playlists', version: 99, playlists: [] }));
        await fileInput.uploadFile(unsupported);
        await page.click('#playlist-import-form button');
        await page.waitForFunction(() => document.getElementById('playlist-transfer-message').textContent.includes('Import refusé'));
        assert.equal((await store.listPlaylistFiles(user.id)).length, 2);
    } finally {
        await context.close();
    }
});

test('renaming a playlist updates its preview and pickers while actual audio, selection and pins stay intact', { timeout: 20000 }, async t => {
    if (browserSetupError) return t.skip(`Browser test unavailable: ${browserSetupError.message}`);
    const user = await app.locals.youplayerStore.createUser({ pseudo: 'rename-browser', password: 'synthetic-password' });
    const samples = 8000 * 30;
    const wav = Buffer.alloc(44 + samples * 2);
    wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4);
    wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28);
    wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
    wav.write('data', 36); wav.writeUInt32LE(samples * 2, 40);
    await writeFile(path.join(tempRoot, 'local_song', 'rename-browser.wav'), wav);
    await app.locals.youplayerStore.appendPlaylistItems(user.id, 'Original', [{ type: 'local', url: 'rename-browser.wav', title: 'Synthetic audio' }]);
    await app.locals.youplayerStore.updateLibraryPreferences(user.id, { action: 'pin', playlist: 'Original.json', enabled: true });
    const context = await browser.createBrowserContext();
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    try {
        await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
        await page.goto(baseUrl, { waitUntil: 'networkidle0' });
        await page.evaluate(async () => {
            await fetch('/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pseudo: 'rename-browser', password: 'synthetic-password' }) });
            const { App } = await import(document.querySelector('script[type="module"]').src);
            window.fixtureApp = App;
            await App.refreshAuth();
            await App.fetchAvailablePlaylists();
            await App.playLibraryPlaylist('Original.json');
            App.loadView('accueil');
        });
        await page.waitForFunction(() => window.fixtureApp.lecteur.currentTime > 0);
        const source = await page.evaluate(() => window.fixtureApp.lecteur.currentSrc);
        await page.click('.playlist-preview-button[data-playlist="Original.json"]');
        await page.waitForFunction(() => !document.getElementById('playlist-rename').hidden);
        await page.click('#playlist-rename');
        assert.equal(await page.$eval('#playlist-rename-title', input => input.value), 'Original');
        await page.click('#playlist-rename-cancel');
        assert.equal(await page.$eval('#playlist-rename-form', form => form.hidden), true);
        await page.click('#playlist-rename');
        await page.$eval('#playlist-rename-title', input => { input.value = 'Voyages <été>'; });
        await page.click('#playlist-rename-form [type="submit"]');
        await page.waitForFunction(() => document.getElementById('playlist-preview-title').textContent === 'Voyages <été>');
        assert.equal(await page.$eval('.playlist-choice-title', element => element.textContent), 'Voyages <été>');
        assert.equal(await page.$eval('.library-pin[data-playlist="Original.json"]', button => button.getAttribute('aria-pressed')), 'true');
        assert.deepEqual(await page.evaluate(() => window.fixtureApp.selectedPlaylists), ['Original.json']);
        assert.equal(await page.evaluate(() => window.fixtureApp.lecteur.currentSrc), source);
        assert.equal(await page.evaluate(() => window.fixtureApp.lecteur.paused), false);
        assert.equal(await page.$eval('#overlay-context', element => element.textContent), 'Voyages <été>');
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        await page.evaluate(() => window.fixtureApp.openAddModal({ type: 'youtube', url: 'https://www.youtube.com/watch?v=abcdefghijk', title: 'Synthetic' }));
        assert.equal(await page.$eval('#modal-playlist-select option[value="Original.json"]', option => option.textContent), 'Voyages <été>');
        assert.equal((await app.locals.youplayerStore.getPlaylistSummaries(user.id))[0].title, 'Voyages <été>');
    } finally { await context.close(); }
});

test('library shortcuts preserve filtered selection, pins and mobile layout; sleep timer blocks late playback', { timeout: 30000 }, async (t) => {
	if (browserSetupError) return t.skip(`Browser test unavailable: ${browserSetupError.message}`);
	const page = await browser.newPage();
	try {
		await page.setRequestInterception(true);
		page.on('request', (request) => {
			if (request.url().startsWith(baseUrl) || /^(blob:|data:)/.test(request.url())) request.continue();
			else request.abort();
		});
		await page.goto(baseUrl, { waitUntil: 'networkidle0' });
		await page.evaluate(async () => {
			const { App } = await import(document.querySelector('script[type="module"]').src);
			window.fixtureApp = App;
			App.currentUser = { id: 'synthetic-browser', role: 'user' };
			window.libraryFixture = { pinned: [], recent: [] };
			window.librarySelections = [];
			window.libraryStarts = 0;
			// Install the API fixture before showApp starts account playback restoration.
			App.apiFetch = async (endpoint, method, body) => {
				if (endpoint === '/playlist_summaries') return [
					{ name: 'ete.json', title: 'Été calme', count: 3 },
					{ name: 'rock.json', title: 'Rock avec un nom volontairement très long pour les petits écrans', count: 5 },
					{ name: 'vide.json', title: 'Vide', count: 0 }
				];
				if (endpoint === '/playlist_preferences') {
					const p = window.libraryFixture;
					if (method === 'POST') {
						if (body.action === 'visit') p.recent = [body.playlist, ...p.recent.filter((name) => name !== body.playlist)].slice(0, 12);
						if (body.action === 'pin') p.pinned = body.enabled ? [body.playlist, ...p.pinned.filter((name) => name !== body.playlist)] : p.pinned.filter((name) => name !== body.playlist);
					}
					return structuredClone(p);
				}
				if (endpoint.startsWith('/playlist_preview?')) return [{ title: 'Titre retrouvé', artist: 'Artiste test', type: 'youtube', url: 'https://www.youtube.com/watch?v=fixture1234', __playlistIndex: 7 }];
				if (endpoint === '/playlist_used') { window.librarySelections.push(body.arg); return 'OK'; }
				if (endpoint === '/account_playback/restore') return null;
				throw new Error(`Unexpected local request: ${endpoint}`);
			};
			App.showApp();
			App.fetchPlaylist = async () => { window.libraryStarts++; };
			App.nextSong = async () => { window.libraryStarts++; };
			App.prefetchUpcomingTrack = async () => {};
			await App.fetchAvailablePlaylists();
		});
		await page.click('.library-pin[data-playlist="rock.json"]');
		await page.waitForFunction(() => document.querySelector('.library-pin[data-playlist="rock.json"]').getAttribute('aria-pressed') === 'true');
		assert.equal(await page.$eval('#playlists-container li', (element) => element.dataset.playlist), 'rock.json');
		await page.click('#library-multi-select');
		await page.click('input[value="rock.json"]');
		await page.type('#library-search', 'ete');
		assert.equal(await page.$$eval('#playlists-container li', (elements) => elements.length), 1);
		await page.click('input[value="ete.json"]');
		await page.click('#playlist-selection-form button[type="submit"]');
		await page.waitForFunction(() => window.librarySelections.length === 1 && window.fixtureApp.libraryPreferences.recent.length === 2);
		assert.deepEqual(await page.evaluate(() => window.librarySelections[0]), ['rock.json', 'ete.json']);
		await page.evaluate(() => { document.getElementById('library-search').value = ''; window.fixtureApp.loadView('accueil'); });
		await page.waitForSelector('.library-play[data-playlist="ete.json"]');
		for (const width of [320, 390, 1280]) {
			await page.setViewport({ width, height: 844 });
			assert.deepEqual(await page.$$eval('nav.menu a', links => links.filter(link => {
				const rect = link.getBoundingClientRect();
				return rect.width > 0 && rect.height > 0 && rect.left >= 0 && rect.right <= innerWidth
					&& rect.top >= 0 && rect.bottom <= innerHeight
					&& link.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
			}).map(link => link.dataset.view).sort()), ['accueil', 'add_spotify', 'parametres', 'playlist'],
				`the four main links are visible and reachable at ${width}px`);
			assert.ok(await page.evaluate(() => ['view-accueil', 'view-add_spotify', 'view-playlist', 'view-parametres']
				.every(id => Boolean(document.getElementById(id)))), `all main view targets exist at ${width}px`);
			assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `no horizontal overflow at ${width}px`);
			assert.ok(await page.$$eval('.library-row-actions button', (buttons) => buttons.every((button) => {
				const rect = button.getBoundingClientRect();
				return rect.left >= 0 && rect.right <= innerWidth + 1;
			})), `playlist actions fit at ${width}px`);
		}
		await page.$eval('#library-search', input => { input.value = 'Artiste test'; });
		await page.click('#library-search-tracks');
		await page.waitForFunction(() => document.querySelectorAll('#playlist-preview-list .playlist-preview-track').length === 3);
		assert.match(await page.$eval('#playlist-preview-list', list => list.textContent), /Été calme/);
		await page.evaluate(() => {
			window.savedEnqueue = window.fixtureApp.enqueueNextSong;
			window.fixtureApp.enqueueNextSong = async (track, options) => { window.searchSelection = { track, options }; };
		});
		await page.click('#playlist-preview-list .song-options');
		await page.click('.song-action-menu [data-action="next"]');
		assert.deepEqual(await page.evaluate(() => [window.searchSelection.track.previewIndex, window.searchSelection.options.playNow]), [7, false]);
		assert.ok(await page.evaluate(() => window.searchSelection.track.previewPlaylist.endsWith('.json')));
		await page.evaluate(() => {
			window.fixtureApp.enqueueNextSong = window.savedEnqueue;
			document.getElementById('library-search').value = '';
			window.fixtureApp.renderLibrary();
		});
		assert.equal(await page.$('#library-recent-section'), null);
		await page.click('.library-pin[data-playlist="rock.json"]');
		await page.waitForFunction(() => !window.fixtureApp.libraryPreferences.pinned.length);
		await page.click('.library-play[data-playlist="ete.json"]');
		await page.waitForFunction(() => window.libraryStarts === 2);
		assert.deepEqual(await page.evaluate(() => window.librarySelections.at(-1)), ['ete.json']);
		await page.evaluate(async () => {
			await window.fixtureApp.fetchAvailablePlaylists();
			window.fixtureApp.loadView('accueil');
		});
		assert.equal(await page.$eval('#playlists-container li', el => el.dataset.playlist), 'ete.json', 'last played playlist moves to the top after reloading preferences');
		await page.evaluate(async () => {
			const App = window.fixtureApp;
			const bytes = new Uint8Array(44 + 16000);
			const view = new DataView(bytes.buffer);
			const text = (offset, value) => [...value].forEach((c, i) => { bytes[offset + i] = c.charCodeAt(0); });
			text(0, 'RIFF'); view.setUint32(4, bytes.length - 8, true); text(8, 'WAVEfmt ');
			view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
			view.setUint32(24, 8000, true); view.setUint32(28, 16000, true);
			view.setUint16(32, 2, true); view.setUint16(34, 16, true); text(36, 'data'); view.setUint32(40, 16000, true);
			App.lecteur.src = URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }));
			App.lecteur.loop = true;
			await App.lecteur.play();
			App.sleepTimer.set(15);
			App.sleepTimer.deadline = Date.now() - 1;
			App.sleepTimer.check();
		});
		assert.equal(await page.evaluate(() => window.fixtureApp.lecteur.paused), true);
		await page.evaluate(() => window.fixtureApp.playAudioWithDiagnostics(window.fixtureApp.lecteur, { trigger: 'network-next-track' }));
		assert.equal(await page.evaluate(() => window.fixtureApp.lecteur.paused), true, 'late transition remains paused');
		await page.evaluate(() => window.fixtureApp.playAudioWithDiagnostics(window.fixtureApp.lecteur, { trigger: 'play-pause-control' }));
		assert.equal(await page.evaluate(() => window.fixtureApp.lecteur.paused), false, 'explicit playback can resume');
		await page.evaluate(() => window.fixtureApp.showAuth());
		assert.equal(await page.$$eval('.library-pin', (buttons) => buttons.length), 0, 'old account data is removed');
	} finally {
		await page.close();
	}
});

test('expanded player synchronizes shuffle and repeats audio until disabled', { timeout: 20000 }, async (t) => {
	if (browserSetupError) return t.skip(`Browser test unavailable: ${browserSetupError.message}`);
	const page = await browser.newPage();
	try {
		await page.goto(baseUrl, { waitUntil: 'networkidle0' });
		await page.evaluate(async () => {
			const { App } = await import(document.querySelector('script[type="module"]').src);
			window.fixtureApp = App;
			document.body.classList.remove('auth-required');
			document.querySelector('.auth-screen').hidden = true;
			App.prefetchUpcomingTrack = () => {};
			App.apiFetch = async (path, method, body) => {
				if (path !== '/random') throw new Error('Unexpected request');
				window.shuffleRequest = { method, enabled: body.enabled };
				return window.shuffleFailure ? null : { currentId: 0, queue: [], random: body.enabled };
			};
			App.updatePlaybackUi({ currentId: 0, current: { title: 'Test audio' }, queue: [], random: false });
			window.nextCalls = 0;
			App.nextSong = async () => { window.nextCalls++; };
			window.miniPrevCalls = 0;
			window.miniNextCalls = 0;
			window.realAdvance = App.advanceToNextSong;
			App.previousTrack = async () => { window.miniPrevCalls++; };
			App.advanceToNextSong = async () => { window.miniNextCalls++; };
		});
		for (const width of [320, 390]) {
			await page.setViewport({ width, height: 844 });
			assert.equal(await page.evaluate(() => {
				const bar = document.querySelector('.player-controls');
				return document.documentElement.scrollWidth <= innerWidth
					&& bar.scrollWidth <= bar.clientWidth
					&& ['miniShuffle', 'miniPrev', 'miniPlayPause', 'miniNext'].every(id => {
						const rect = document.getElementById(id).getBoundingClientRect();
						return rect.width > 0 && rect.left >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight;
					});
			}), true, `Mini controls fit on a single line at ${width}px`);
		}
		await page.click('#miniNext');
		await page.click('#miniPrev');
		assert.deepEqual(await page.evaluate(() => ({
			next: window.miniNextCalls,
			prev: window.miniPrevCalls,
			overlayHidden: document.getElementById('now-playing-overlay').hidden
		})), { next: 1, prev: 1, overlayHidden: true }, 'mini skips reach the callbacks without opening the player');
		await page.evaluate(() => { window.fixtureApp.advanceToNextSong = window.realAdvance; });
		await page.evaluate(() => { window.shuffleFailure = true; });
		await page.click('#miniShuffle');
		assert.deepEqual(await page.evaluate(() => ({
			pressed: document.getElementById('miniShuffle').getAttribute('aria-pressed'),
			request: window.shuffleRequest
		})), { pressed: 'false', request: { method: 'POST', enabled: true } },
			'a failed mini shuffle request keeps the last server state');
		await page.evaluate(() => { window.shuffleFailure = false; });
		await page.click('#miniPlayerOpen');
		for (const width of [320, 390, 1280]) {
			await page.setViewport({ width, height: 844 });
			assert.equal(await page.evaluate(() => {
				const overlay = document.getElementById('now-playing-overlay');
				return overlay.scrollWidth <= overlay.clientWidth && ['overlayShuffle', 'reloadBtn', 'queueToggleBtn'].every(id => {
					const rect = document.getElementById(id).getBoundingClientRect();
					return rect.width > 0 && rect.left >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight;
				});
			}), true, `Controls fit at ${width}px`);
		}
		await page.click('#overlayShuffle');
		assert.deepEqual(await page.evaluate(() => ({
			request: window.shuffleRequest,
			checked: document.getElementById('shuffle-mode').checked,
			pressed: document.getElementById('overlayShuffle').getAttribute('aria-pressed')
		})), { request: { method: 'POST', enabled: true }, checked: true, pressed: 'true' });
		assert.equal(await page.$eval('#miniShuffle', el => el.getAttribute('aria-pressed')), 'true', 'the mini shuffle mirrors the expanded player');
		await page.evaluate(() => { window.shuffleFailure = true; });
		await page.click('#overlayShuffle');
		assert.equal(await page.$eval('#overlayShuffle', el => el.getAttribute('aria-pressed')), 'true');
		await page.click('#reloadBtn');
		await page.evaluate(() => {
			// Short synthetic WAV, no project media or external service.
			const data = new Uint8Array(44 + 8000);
			const view = new DataView(data.buffer);
			const text = (offset, value) => [...value].forEach((c, i) => { data[offset + i] = c.charCodeAt(0); });
			text(0, 'RIFF'); view.setUint32(4, data.length - 8, true); text(8, 'WAVEfmt ');
			view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
			view.setUint32(24, 8000, true); view.setUint32(28, 16000, true);
			view.setUint16(32, 2, true); view.setUint16(34, 16, true); text(36, 'data'); view.setUint32(40, 8000, true);
			const audio = window.fixtureApp.lecteur;
			window.loops = 0;
			audio.addEventListener('seeked', () => { window.loops++; });
			audio.src = URL.createObjectURL(new Blob([data], { type: 'audio/wav' }));
			return audio.play();
		});
		await page.waitForFunction(() => window.loops >= 2, { timeout: 5000 });
		assert.equal(await page.evaluate(() => window.nextCalls), 0);
		assert.equal(await page.$eval('#reloadBtn', el => el.getAttribute('aria-pressed')), 'true');
		await page.click('#reloadBtn');
		await page.waitForFunction(() => window.nextCalls === 1, { timeout: 5000 });
		assert.equal(await page.$eval('#reloadBtn', el => el.getAttribute('aria-pressed')), 'false');
	} finally {
		await page.close();
	}
});

test('right swipe queues a track without playing it and leaves vertical scrolling available', { timeout: 20000 }, async (t) => {
	if (browserSetupError) return t.skip(`Browser test unavailable: ${browserSetupError.message}`);
	const page = await browser.newPage();
	try {
		await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
		await page.goto(baseUrl, { waitUntil: 'networkidle0' });
		await page.evaluate(async () => {
			const { App } = await import(document.querySelector('script[type="module"]').src);
			window.fixtureApp = App;
			document.body.classList.remove('auth-required');
			document.querySelector('.auth-screen').hidden = true;
			document.querySelectorAll('.view').forEach(view => view.classList.toggle('active', view.id === 'view-playlist'));
			window.queued = []; window.played = [];
			const tracks = Array.from({ length: 20 }, (_, id) => ({ title: `Fixture ${id}`, artist: 'Test', __sessionIndex: id }));
			App.apiFetch = async (path, method, body) => {
				if (path === '/playlist') return tracks;
				if (path === '/add_song_ecoute') {
					window.queued.push(body.arg);
					return { queue: [tracks[body.arg]], random: false };
				}
				return { currentId: 0, current: tracks[0], queue: [], random: false };
			};
			App.prefetchUpcomingTrack = () => {};
			App.add_song_playlist = id => window.played.push(id);
			await App.fetchPlaylist();
		});
		const row = await page.$('.playlist-item');
		const rect = await row.boundingBox();
		const x = rect.x + 30, y = rect.y + rect.height / 2;
		await page.mouse.move(x, y);
		await page.mouse.down();
		await page.mouse.move(x + 100, y, { steps: 8 });
		await page.mouse.up();
		await page.waitForFunction(() => window.queued.length === 1 && !window.fixtureApp.queueEditPromise);
		assert.deepEqual(await page.evaluate(() => ({ queued: window.queued, played: window.played, current: Number(window.fixtureApp.currentId) })),
			{ queued: [0], played: [], current: 0 });
		// A short drag and a leftward drag must neither enqueue nor start playback.
		for (const dx of [25, -25]) {
			await page.mouse.move(x + 30, y); await page.mouse.down();
			await page.mouse.move(x + 30 + dx, y, { steps: 4 }); await page.mouse.up();
		}
		assert.deepEqual(await page.evaluate(() => [window.queued.length, window.played.length]), [1, 0]);
		const cdp = await page.createCDPSession();
		await page.evaluate(() => {
			window.touchEvents = [];
			for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel']) {
				document.addEventListener(type, e => {
					if (e.pointerType === 'touch') window.touchEvents.push([type, e.clientX, e.clientY, e.button, e.isPrimary, e.target.className]);
				}, true);
			}
		});
		await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
		for (let dx = 20; dx <= 100; dx += 20) {
			await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + dx, y }] });
		}
		await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
		await page.waitForFunction(() => window.queued.length === 2 && !window.fixtureApp.queueEditPromise, { timeout: 5000 });
		await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: y + 150 }] });
		for (let dy = 20; dy <= 120; dy += 20) {
			await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y + 150 - dy }] });
		}
		await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
		await page.waitForFunction(() => document.querySelector('.views-container').scrollTop > 0, { timeout: 5000 });
		assert.deepEqual(await page.evaluate(() => [window.queued.length, window.played.length]), [2, 0]);
		assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
	} catch (error) {
		t.diagnostic(JSON.stringify(await page.evaluate(() => ({
			queued: window.queued, played: window.played,
			touchEvents: window.touchEvents,
			scroll: document.querySelector('.views-container').scrollTop,
			rows: [...document.querySelectorAll('.queue-swipe-row')].slice(0, 2).map(row => ({
				classes: row.className, top: row.getBoundingClientRect().top, touchAction: getComputedStyle(row).touchAction
			}))
		}))));
		throw error;
	} finally {
		await page.close();
	}
});

test('controlled playback persists per account and plays complete Spotify playlists without importing', { timeout: 20000 }, async () => {
	if (browserSetupError) throw browserSetupError;
	const page = await browser.newPage();
	page.setDefaultTimeout(5000);
	try {
		await page.setRequestInterception(true);
		page.on('request', request => {
			if (request.url().startsWith(baseUrl) || /^(blob:|data:)/.test(request.url())) request.continue();
			else request.abort();
		});
		await page.goto(baseUrl, { waitUntil: 'networkidle0' });
		await page.evaluate(async () => {
			const { App } = await import(document.querySelector('script[type="module"]').src);
			window.controlledApp = App;
			App.currentUser = { id: 'controlled-fixture-a', role: 'user' };
			window.controlledRequests = [];
			window.controlledStarts = [];
			const tracks = Array.from({ length: 121 }, (_, index) => ({
				id: String(index + 1).padStart(22, '0'), name: `Titre ${index + 1}`,
				artists: [{ name: 'Artiste test' }]
			}));
			App.apiFetch = async (endpoint, method, body) => {
				window.controlledRequests.push({ endpoint, body });
				if (endpoint === '/spotify_test') {
					if (body.action === 'playlist') return { data: {
						id: 'playlist123456789', name: 'Playlist test',
						tracks: { items: tracks.slice(0, 50).map(track => ({ track })), total: tracks.length, next: 50 }
					} };
					if (body.action === 'playlist_tracks') {
						const offset = body.offset;
						return { data: { items: tracks.slice(offset, offset + 50).map(track => ({ track })),
							total: tracks.length, next: offset + 50 < tracks.length ? offset + 50 : null } };
					}
				}
				if (endpoint === '/add_song_ecoute') return { currentId: 0, queue: [], random: false };
				return [];
			};
			App.showApp();
			App.syncPrefetchedTransitions = async () => {};
			App.prefetchUpcomingTrack = () => {};
			App.nextSong = async reason => window.controlledStarts.push(reason);
			document.querySelectorAll('.view').forEach(view => view.classList.toggle('active', view.id === 'view-add_spotify'));
			document.querySelector('[data-spotify-playlist-url]').value = 'https://open.spotify.com/playlist/playlist123456789';
			document.querySelector('[data-spotify-playlist-open-form]').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
		});
		await page.waitForSelector('[data-play-current]:not([disabled])');
		await page.click('[data-play-current]');
		await page.waitForFunction(() => window.controlledStarts.length === 1);
		let requests = await page.evaluate(() => window.controlledRequests);
		const firstPlay = requests.find(request => request.endpoint === '/add_song_ecoute').body;
		assert.equal(firstPlay.collection.length, 121);
		assert.equal(firstPlay.collectionIndex, 0);
		assert.equal(firstPlay.controlled, undefined);
		assert.equal(requests.filter(request => request.endpoint === '/spotify_test').length, 3);
		assert.ok(!requests.some(request => request.endpoint.includes('import')));
		await page.evaluate(() => document.querySelectorAll('.view').forEach(view => view.classList.toggle('active', view.id === 'view-parametres')));
		await page.click('#controlled-playback');
		assert.equal(await page.evaluate(() => localStorage.getItem('controlledPlayback:controlled-fixture-a')), 'true');
		await page.evaluate(() => { window.controlledApp.currentUser = { id: 'controlled-fixture-b' }; window.controlledApp.renderAuthState(); });
		assert.equal(await page.$eval('#controlled-playback', input => input.checked), false);
		await page.evaluate(() => { window.controlledApp.currentUser = { id: 'controlled-fixture-a' }; window.controlledApp.renderAuthState(); });
		assert.equal(await page.$eval('#controlled-playback', input => input.checked), true);
		for (const width of [320, 390]) {
			await page.setViewport({ width, height: 844 });
			assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `settings fit at ${width}px`);
		}
		await page.evaluate(() => document.querySelectorAll('.view').forEach(view => view.classList.toggle('active', view.id === 'view-add_spotify')));
		await page.evaluate(() => document.querySelector('[data-spotify-playlist-open-form]').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
		await page.waitForSelector('.spotify-track-row[data-collection-index="7"]');
		await page.$eval('.spotify-track-row[data-collection-index="7"]', row => row.click());
		await page.waitForFunction(() => window.controlledStarts.length === 2);
		requests = await page.evaluate(() => window.controlledRequests);
		const selected = requests.filter(request => request.endpoint === '/add_song_ecoute').at(-1).body;
		assert.equal(selected.controlled, true);
		assert.equal(selected.collectionIndex, 7);
		assert.equal(selected.collection.length, 121);
		assert.deepEqual(await page.evaluate(() => window.controlledStarts), ['select', 'select']);
		await page.setViewport({ width: 1280, height: 844 });
		const row = await page.$('.spotify-track-row[data-collection-index="8"]');
		await row.evaluate(element => element.scrollIntoView({ block: 'center', behavior: 'instant' }));
		await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
		const bounds = await row.boundingBox();
		await page.mouse.move(bounds.x + 15, bounds.y + bounds.height / 2);
		await page.mouse.down();
		await page.mouse.move(bounds.x + 115, bounds.y + bounds.height / 2, { steps: 8 });
		await page.mouse.up();
		await page.waitForFunction(() => window.controlledRequests.filter(request => request.endpoint === '/add_song_ecoute').length === 3 && !window.controlledApp.queueEditPromise);
		const queued = await page.evaluate(() => window.controlledRequests.filter(request => request.endpoint === '/add_song_ecoute').at(-1).body);
		assert.equal(queued.controlled, undefined);
		assert.equal(queued.collection, undefined);
		assert.equal(queued.song.title, 'Titre 9');
		assert.equal(await page.evaluate(() => window.controlledStarts.length), 2);
		for (const width of [320, 390, 800, 1280]) {
			await page.setViewport({ width, height: 844 });
			assert.ok(await page.$$eval('.spotify-hero-actions > *', actions => actions.every(action => {
				const rect = action.getBoundingClientRect();
				return rect.left >= 0 && rect.right <= innerWidth + 1;
			})), `Spotify playlist buttons fit at ${width}px`);
		}
	} finally {
		await page.close();
	}
});

test('Spotify playlist scrolling reveals the next 50 tracks on desktop and mobile', { timeout: 20000 }, async (t) => {
	if (browserSetupError) return t.skip(`Browser test unavailable: ${browserSetupError.message}`);
	const page = await browser.newPage();
	page.setDefaultTimeout(5000);
	try {
		await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
		await page.setRequestInterception(true);
		page.on('request', request => {
			if (request.url().startsWith(baseUrl) || /^(blob:|data:)/.test(request.url())) request.continue();
			else request.abort();
		});
		await page.goto(baseUrl, { waitUntil: 'networkidle0' });
		await page.evaluate(async () => {
			const { App } = await import(document.querySelector('script[type="module"]').src);
			App.currentUser = { id: 'synthetic-scroll', role: 'user' };
			document.querySelectorAll('.view').forEach(view => view.classList.toggle('active', view.id === 'view-add_spotify'));
			window.scrollRequests = [];
			App.apiFetch = async (endpoint, method, body) => {
				if (endpoint === '/spotify_test' && body.action === 'playlist') {
					window.scrollRequests.push(body);
					return { data: { id: 'playlist123456789', name: 'Playlist de test', tracks: {
						total: 123, next: null, items: Array.from({ length: 123 }, (_, index) => ({ track: {
							id: `track${index}`, name: `Titre ${index}`, artists: []
						} }))
					} } };
				}
				return {};
			};
			App.showApp();
		});
		for (const width of [390, 1280]) {
			await page.setViewport({ width, height: 844, isMobile: true, hasTouch: true });
			await page.evaluate(() => {
				document.querySelector('[data-spotify-playlist-url]').value = 'playlist123456789';
				document.querySelector('[data-spotify-playlist-open-form]').dispatchEvent(new Event('submit', { cancelable: true }));
			});
			await page.waitForFunction(() => document.querySelectorAll('.spotify-track-row').length === 50);
			assert.equal(await page.$('[data-load-more-playlist]'), null);
			const initial = await page.evaluate(() => {
				const results = document.querySelector('[data-spotify-results]');
				let container = results;
				while (container && !(container.scrollHeight > container.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(container).overflowY))) container = container.parentElement;
				window.playlistScrollContainer = container;
				container.scrollTop = 0;
				container.scrollTop = container.scrollHeight - container.clientHeight;
				return { top: container.scrollTop, isResults: container === results };
			});
			assert.ok(initial.top > 0, `${width}px list scrolls`);
			await page.waitForFunction(() => document.querySelectorAll('.spotify-track-row').length === 100);
			assert.equal(await page.evaluate(() => window.playlistScrollContainer.scrollTop), initial.top, `${width}px keeps its scroll position`);
			await page.evaluate(() => { window.playlistScrollContainer.scrollTop = window.playlistScrollContainer.scrollHeight; });
			await page.waitForFunction(() => document.querySelectorAll('.spotify-track-row').length === 123);
			assert.equal(await page.$('[data-playlist-scroll-hint]'), null);
			assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
			t.diagnostic(`${width}px: scroll container ${initial.isResults ? 'results' : 'ancestor'}, 50 → 100 → 123 tracks`);
		}
		assert.equal(await page.evaluate(() => window.scrollRequests.length), 2);
	} catch (error) {
		t.diagnostic(JSON.stringify(await page.evaluate(() => ({
			requests: window.scrollRequests,
			status: document.querySelector('[data-spotify-status]').textContent,
			rows: document.querySelectorAll('.spotify-track-row').length
		}))));
		throw error;
	} finally {
		await page.close();
	}
});

test('Spotify artist portraits render and navigation opens and imports an album', { timeout: 15000 }, async (t) => {
	if (browserSetupError) return t.skip(`Browser test unavailable: ${browserSetupError.message}`);
	const page = await browser.newPage();
	page.setDefaultTimeout(5000);
	page.on('pageerror', error => t.diagnostic(error.message));
	try {
		await page.setRequestInterception(true);
		page.on('request', request => {
			if (request.url().startsWith(baseUrl) || /^(blob:|data:)/.test(request.url())) request.continue();
			else request.abort();
		});
		await page.goto(baseUrl, { waitUntil: 'networkidle0' });
		await page.evaluate(async () => {
			const { App } = await import(document.querySelector('script[type="module"]').src);
			window.spotifyApp = App;
			document.body.classList.remove('auth-required');
			document.querySelector('.auth-screen').hidden = true;
			document.querySelectorAll('.view').forEach(view => view.classList.toggle('active', view.id === 'view-add_spotify'));
			window.spotifyRequests = [];
			const images = [{ url: 'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg" width="80" height="80"%3E%3Crect width="80" height="80" fill="%231ed760"/%3E%3C/svg%3E' }];
			window.addEventListener('unhandledrejection', event => { window.spotifyError = event.reason?.stack || String(event.reason); });
			App.apiFetch = async (endpoint, method, body) => {
				window.spotifyRequests.push({ endpoint, method, body });
				if (endpoint === '/spotify_test' && body.action === 'search') return { data: {
					tracks: { items: [] }, playlists: { items: [] }, albums: { items: [] },
					artists: { items: [{ id: 'artist12345', name: 'Artiste test', images }] }
				} };
				if (endpoint === '/spotify_test' && body.action === 'artist') return { data: {
					artist: { id: 'artist12345', name: 'Artiste test', images }, top_tracks: [],
					related_artists: [{ id: 'related12345', name: 'Artiste similaire', images }],
					albums: [{ id: 'album123456', name: 'Album test', artists: [{ id: 'artist12345', name: 'Artiste test' }] }]
				} };
				if (endpoint === '/spotify_test' && body.action === 'album') return { data: {
					id: 'album123456',
					external_urls: { spotify: 'https://open.spotify.com/album/album123456' },
					tracks: { items: [{ id: 'track123456', name: 'Titre test', artists: [{ id: 'artist12345', name: 'Artiste test' }] }] }
				} };
				if (endpoint === '/spotify_import_browser_playlist') return { playlist: body.playlist, count: body.items.length };
				if (endpoint === '/playlist_summaries' || endpoint === '/different_playlist') return {};
				throw new Error(`Unexpected request: ${endpoint}`);
			};
			const input = document.querySelector('[data-spotify-search-input]');
			input.value = 'Artiste test';
			document.querySelector('[data-spotify-search-form]').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
		});
		await page.waitForFunction(() => {
			const card = document.querySelector('[data-entity-type="artist"][data-entity-id="artist12345"]');
			return card && !card.disabled && card.querySelector('img')?.naturalWidth > 0;
		});
		await page.$eval('[data-entity-type="artist"][data-entity-id="artist12345"]', element => element.click());
		await page.waitForFunction(() => {
			const card = document.querySelector('[data-entity-type="album"][data-entity-id="album123456"]');
			return card && !card.disabled;
		});
		await page.waitForFunction(() => document.querySelector('.spotify-hero-cover.artist')?.naturalWidth > 0
			&& document.querySelector('[data-entity-id="related12345"] img')?.naturalWidth > 0);
		for (const width of [320, 1280]) {
			await page.setViewport({ width, height: 844 });
			assert.equal(await page.$eval('.spotify-hero-cover.artist', image =>
				getComputedStyle(image).borderRadius === '50%' && image.getBoundingClientRect().width > 0), true);
			assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `artist portraits fit at ${width}px`);
		}
		await page.$eval('[data-entity-type="album"][data-entity-id="album123456"]', element => element.click());
		await page.waitForSelector('.spotify-results [data-import-current]');
		assert.match(await page.$eval('.spotify-results', element => element.innerText), /Album test/);
		await page.$eval('.spotify-results [data-import-current]', element => element.click());
		await page.waitForFunction(() => window.spotifyRequests.some(request => request.endpoint === '/spotify_import_browser_playlist'));
		const imported = await page.evaluate(() => window.spotifyRequests.find(request => request.endpoint === '/spotify_import_browser_playlist').body);
		assert.equal(imported.playlist, 'Album test');
		assert.deepEqual(imported.items.map(item => item.title), ['Titre test']);
		await page.evaluate(() => {
			window.spotifyActions = [];
			window.spotifyApp.enqueueNextSong = async (track, options = {}) => window.spotifyActions.push({ action: options.playNow ? 'play' : 'queue', type: track.type });
			window.spotifyApp.toggleDiscoveredTrackLike = async track => window.spotifyActions.push({ action: 'like', type: track.type });
			window.spotifyApp.openAddModal = async track => window.spotifyActions.push({ action: 'playlist', type: track.type });
		});
		await page.$eval('.spotify-track-row [data-track-menu]', element => element.click());
		await page.click('.song-action-menu [data-action="play"]');
		await page.$eval('.spotify-track-row [data-track-menu]', element => element.click());
		assert.equal(await page.$('.song-action-menu [data-action="delete"]'), null);
		await page.click('.song-action-menu [data-action="next"]');
		await page.$eval('.spotify-track-row .spotify-like', element => element.click());
		await page.$eval('.spotify-track-row [data-track-menu]', element => element.click());
		await page.click('.song-action-menu [data-action="add"]');
		const row = await page.$('.spotify-track-row');
		await row.evaluate(element => element.scrollIntoView({ block: 'center' }));
		const bounds = await row.boundingBox();
		await page.mouse.move(bounds.x + 15, bounds.y + bounds.height / 2);
		await page.mouse.down();
		await page.mouse.move(bounds.x + 115, bounds.y + bounds.height / 2, { steps: 8 });
		await page.mouse.up();
		await page.waitForFunction(() => window.spotifyActions.length === 5);
		assert.deepEqual(await page.evaluate(() => window.spotifyActions.map(item => item.action)), ['play', 'queue', 'like', 'playlist', 'queue']);
		await page.waitForFunction(() => {
			const transform = getComputedStyle(document.querySelector('.spotify-track-actions')).transform;
			return transform === 'none' || transform === 'matrix(1, 0, 0, 1, 0, 0)';
		});
		for (const width of [320, 390, 800, 1280]) {
			await page.setViewport({ width, height: 844 });
			assert.equal(await page.evaluate(() => {
				const row = document.querySelector('.spotify-track-row').getBoundingClientRect();
				const actions = document.querySelector('.spotify-track-actions').getBoundingClientRect();
				return row.left >= 0 && actions.right <= innerWidth && document.documentElement.scrollWidth <= innerWidth;
			}), true, `Spotify actions fit at ${width}px`);
		}
	} catch (error) {
		t.diagnostic(JSON.stringify(await page.evaluate(() => ({
			requests: window.spotifyRequests,
			error: window.spotifyError,
			status: document.querySelector('[data-spotify-status]')?.textContent,
			results: document.querySelector('[data-spotify-results]')?.innerText
		}))));
		throw error;
	} finally {
		await page.close();
	}
});

test('YouTube results play on click, queue on swipe and open the playlist form from three dots', { timeout: 30000 }, async (t) => {
	if (browserSetupError) return t.skip(`Browser test unavailable: ${browserSetupError.message}`);
	const page = await browser.newPage();
	page.setDefaultTimeout(5000);
	page.on('pageerror', error => t.diagnostic(error.message));
	try {
		// Real playback of synthetic audio through the existing /play path.
		const audio = Buffer.alloc(44 + 8000 * 2 * 30);
		audio.write('RIFF'); audio.writeUInt32LE(audio.length - 8, 4);
		audio.write('WAVEfmt ', 8); audio.writeUInt32LE(16, 16);
		audio.writeUInt16LE(1, 20); audio.writeUInt16LE(1, 22);
		audio.writeUInt32LE(8000, 24); audio.writeUInt32LE(16000, 28);
		audio.writeUInt16LE(2, 32); audio.writeUInt16LE(16, 34);
		audio.write('data', 36); audio.writeUInt32LE(audio.length - 44, 40);
		await page.setRequestInterception(true);
		page.on('request', request => {
			if (new URL(request.url()).pathname.startsWith('/play/')) {
				void request.respond({ status: 200, contentType: 'audio/wav', body: audio });
			} else void request.continue();
		});
		await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
		await page.goto(baseUrl, { waitUntil: 'networkidle0' });
		await page.evaluate(async () => {
			const { App } = await import(document.querySelector('script[type="module"]').src);
			window.fixtureApp = App;
			document.body.classList.remove('auth-required');
			document.querySelector('.auth-screen').hidden = true;
			document.querySelectorAll('.view').forEach(view => view.classList.toggle('active', view.id === 'view-add_youtube'));
			const thumbnail = 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="100" height="70"/>';
			const results = Array.from({ length: 15 }, (_, id) => ({
				id: { kind: 'youtube#video', videoId: `youtube-test-${id}` },
				snippet: { title: `YouTube fixture ${id} with a long title`, channelTitle: 'Source channel', thumbnails: { default: { url: thumbnail } } }
			}));
			results.push({ id: { kind: 'youtube#playlist', playlistId: 'playlist-fixture' }, snippet: { title: 'Playlist fixture' } });
			window.queued = []; window.played = []; window.imported = []; window.liked = [];
			let queue = [], currentId = null, current = null;
			App.prefetchUpcomingTrack = () => {};
			App.requestWakeLock = () => {};
			App.openYoutubePlaylistActionMenu = (_button, playlist) => window.imported.push(playlist.playlistId);
			App.apiFetch = async (path, method, body) => {
				if (path === '/send_search_youtube') return { items: results };
				if (path === '/playlist_summaries') return ['Existing fixture.json'];
				if (path === '/liked_tracks') {
					window.liked.push(body);
					return { items: body.liked ? [body.song] : [] };
				}
				if (path === '/add_song_ecoute') {
					window.queued.push(body.song.url);
					queue.unshift({ ...body.song, __sessionIndex: Number(body.song.url.split('-').at(-1)) });
					return { currentId, current, queue, random: false };
				}
				if (path.startsWith('/next_song')) {
					current = queue.shift(); currentId = current.__sessionIndex;
					window.played.push(currentId);
					return { mode: 'normal', currentId, current, queue, path: `/play/${currentId}` };
				}
				throw new Error(`Unexpected request: ${path}`);
			};
			App.waitForTrackReady = async id => `/play/${id}`;
			window.originalAudio = App.lecteur;
			document.getElementById('query_yt').value = 'fixture';
			await App.searchYoutube();
		});
		for (const width of [320, 390, 768, 800, 1280, 1860]) {
			await page.setViewport({ width, height: 900, isMobile: true, hasTouch: true });
			assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `YouTube fits at ${width}px`);
			assert.equal(await page.$$eval('.video-card', cards => cards.length), 16);
			assert.ok(await page.$$eval('.video-card', cards => cards.every((card, index) => {
				const rect = card.getBoundingClientRect();
				return cards.slice(index + 1).every(other => {
					const next = other.getBoundingClientRect();
					return next.left >= rect.right || next.right <= rect.left || next.top >= rect.bottom;
				});
			})), `YouTube cards do not overlap at ${width}px`);
			assert.ok(await page.$$eval('.youtube-card-actions', rows => rows.every(row => {
				const bounds = row.closest('.video-card').getBoundingClientRect();
				return [...row.children].every(button => {
					const rect = button.getBoundingClientRect();
					return rect.height >= 44 && rect.left >= bounds.left && rect.right <= bounds.right;
				});
			})), `YouTube actions fit at ${width}px`);
		}
		await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
		await page.focus('#query_yt');
		await page.keyboard.press('Enter');
		await page.click('.video-card[data-id="youtube-test-0"] .youtube-options');
		await page.waitForSelector('.song-action-menu [data-action="add"]');
		await page.click('.song-action-menu [data-action="add"]');
		await page.waitForSelector('#playlist-modal', { visible: true });
		assert.equal(await page.evaluate(() => window.fixtureApp.songPendingAdd.title), 'YouTube fixture 0 with a long title');
		assert.deepEqual(await page.evaluate(() => window.played), [], 'adding does not start playback');
		await page.click('#btn-modal-close');

		await page.click('.video-card[data-id="youtube-test-0"] p');
		await page.waitForFunction(() => window.played.length === 1 && !window.fixtureApp.lecteur.paused && !window.fixtureApp.nextSongLoading);
		assert.equal(await page.evaluate(() => window.fixtureApp.lecteur === window.originalAudio), true);
		const card = await page.$('.video-card[data-id="youtube-test-1"]');
		await card.evaluate(element => element.scrollIntoView({ block: 'center' }));
		const rect = await card.boundingBox();
		const x = rect.x + 25, y = rect.y + rect.height / 2;
		await page.mouse.move(x, y); await page.mouse.down();
		await page.mouse.move(x + 100, y, { steps: 8 }); await page.mouse.up();
		await page.waitForFunction(() => window.queued.length === 2 && !window.fixtureApp.queueEditPromise);
		assert.deepEqual(await page.evaluate(() => [window.played, Number(window.fixtureApp.currentId), window.fixtureApp.lecteur.paused]), [[0], 0, false]);
		const cdp = await page.createCDPSession();
		// Le tactile part hors de la bande de bord gauche (réservée au retour
		// mobile) ; le balayage souris de la carte, lui, reste à x.
		const touchX = Math.max(x, SWIPE_BACK_EDGE_PX + 10);
		await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: touchX, y }] });
		for (let dx = 20; dx <= 100; dx += 20) {
			await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: touchX + dx, y }] });
		}
		await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
		await page.waitForFunction(() => window.queued.length === 3 && !window.fixtureApp.queueEditPromise);
		// Another card avoids the deliberate click suppression immediately after a swipe.
		await page.click('.video-card[data-id="youtube-test-0"] .youtube-options');
		await page.click('.song-action-menu [data-action="add"]');
		await page.waitForSelector('#playlist-modal', { visible: true });
		assert.equal(await page.$eval('#modal-playlist-select', el => el.options[0].textContent), 'Existing fixture');
		assert.equal(await page.$eval('#modal-new-playlist', el => el.value), '');
		assert.deepEqual(await page.evaluate(() => [window.queued.length, window.played]), [3, [0]]);
		await page.click('#btn-modal-close');
		await page.click('.video-card[data-id="youtube-test-0"] .youtube-like');
		await page.waitForFunction(() => window.liked.length === 1 && document.querySelector('.youtube-like').getAttribute('aria-pressed') === 'true');
		assert.equal(await page.evaluate(() => window.liked[0].song.type), 'youtube');
		await page.click('.video-card[data-id="youtube-test-2"] p');
		await page.waitForFunction(() => window.played.length === 2 && !window.fixtureApp.nextSongLoading);
		assert.deepEqual(await page.evaluate(() => window.played), [0, 2]);
		for (const width of [320, 390, 1280]) {
			await page.setViewport({ width, height: 844, isMobile: true, hasTouch: true });
			assert.equal(await page.evaluate(() => {
				const button = document.querySelector('.youtube-options').getBoundingClientRect();
				return button.width >= 40 && button.right <= innerWidth && document.documentElement.scrollWidth <= innerWidth;
			}), true, `Three dots fit at ${width}px`);
		}
		await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
		await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 180, y: 550 }] });
		for (let dy = 20; dy <= 140; dy += 20) {
			await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 180, y: 550 - dy }] });
		}
		await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
		await page.waitForFunction(() => document.querySelector('.views-container').scrollTop > 0 || window.fixtureApp.ytResults.scrollTop > 0);
		assert.deepEqual(await page.evaluate(() => [window.queued.length, window.played]), [4, [0, 2]]);
		await page.click('.import-youtube-playlist');
		assert.deepEqual(await page.evaluate(() => window.imported), ['playlist-fixture']);
		assert.deepEqual(await page.evaluate(() => window.played), [0, 2]);
	} catch (error) {
		t.diagnostic(JSON.stringify(await page.evaluate(() => ({
			queued: window.queued, played: window.played,
			currentId: window.fixtureApp?.currentId,
			paused: window.fixtureApp?.lecteur?.paused,
			loading: window.fixtureApp?.nextSongLoading,
			modal: document.getElementById('playlist-modal').style.display,
			scroll: document.querySelector('.views-container').scrollTop,
			resultsScroll: window.fixtureApp?.ytResults?.scrollTop
		}))));
		throw error;
	} finally {
		await page.close();
	}
});

test('browser login unlocks the playlist view', { timeout: 20000 }, async (t) => {
	if (browserSetupError) {
		t.skip(`Browser test unavailable: ${browserSetupError.message}`);
		return;
	}

	const page = await browser.newPage();
	try {
		await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
		await page.waitForSelector('#login-form', { timeout: 5000 });
		await page.type('#login-pseudo', 'user');
		await page.type('#login-password', 'password123');
		await page.click('#login-form button[type="submit"]');
		await page.waitForFunction(() => !document.body.classList.contains('auth-required'), { timeout: 5000 });
		await page.waitForSelector('.playlist-selection-item', { timeout: 5000 });

		const state = await page.evaluate(() => ({
			sessionUser: document.getElementById('session-user')?.textContent || '',
			playlistCount: document.querySelectorAll('.playlist-selection-item').length,
			adminVisible: !document.querySelector('.nav-admin')?.hidden
		}));

		assert.match(state.sessionUser, /user/i);
		assert.ok(state.playlistCount > 0);
		assert.equal(state.adminVisible, false);
	} finally {
		await page.close();
	}
});

test('account password change preserves the session, logs out and rejects the previous password', { timeout: 20000 }, async (t) => {
	if (browserSetupError) return t.skip(`Browser test unavailable: ${browserSetupError.message}`);
	const pseudo = `synthetic-account-${process.pid}`;
	await app.locals.youplayerStore.createUser({ pseudo, password: 'synthetic-old-password', role: 'user' });
	const page = await browser.newPage();
	try {
		await page.setViewport({ width: 390, height: 844 });
		await page.setRequestInterception(true);
		page.on('request', request => {
			if (request.url().startsWith(baseUrl) || /^(blob:|data:)/.test(request.url())) request.continue();
			else request.abort();
		});
		await page.goto(baseUrl, { waitUntil: 'networkidle0' });
		await page.evaluate(async () => {
			const { App } = await import(document.querySelector('script[type="module"]').src);
			window.fixtureApp = App;
			await App.logout();
		});
		await page.$eval('#login-pseudo', input => { input.value = ''; });
		await page.type('#login-pseudo', pseudo);
		await page.type('#login-password', 'synthetic-old-password');
		await page.$eval('#login-form', form => form.requestSubmit());
		await page.waitForFunction(() => !document.body.classList.contains('auth-required'));
		await page.evaluate(() => window.fixtureApp.loadView('parametres'));
		await page.type('#password-change-form [name="currentPassword"]', 'synthetic-old-password');
		await page.type('#password-change-form [name="newPassword"]', 'synthetic-new-password');
		await page.type('#password-change-form [name="confirmPassword"]', 'synthetic-mismatch');
		await page.$eval('#password-change-form', form => form.requestSubmit());
		await page.waitForFunction(() => document.getElementById('password-change-message').classList.contains('error-msg'));
		assert.equal(await page.$eval('#password-change-form [name="newPassword"]', input => input.value), 'synthetic-new-password');
		await page.$eval('#password-change-form [name="confirmPassword"]', input => { input.value = 'synthetic-new-password'; });
		await page.$eval('#password-change-form', form => form.requestSubmit());
		await page.waitForFunction(() => document.getElementById('password-change-message').classList.contains('success-msg'));
		assert.equal(await page.evaluate(() => document.body.classList.contains('auth-required')), false);
		assert.ok(await page.$$eval('#password-change-form input', inputs => inputs.every(input => input.value === '')));
		await page.evaluate(() => window.fixtureApp.logout());
		assert.equal(await page.evaluate(() => window.fixtureApp.currentUser), null);
		assert.equal(await page.evaluate(() => document.body.classList.contains('auth-required')), true);
		await page.type('#login-password', 'synthetic-old-password');
		await page.$eval('#login-form', form => form.requestSubmit());
		await page.waitForFunction(() => document.getElementById('login-error').innerText === 'Identifiants invalides.');
		assert.equal(await page.evaluate(() => document.body.classList.contains('auth-required')), true);
		await page.$eval('#login-password', input => { input.value = ''; });
		await page.type('#login-password', 'synthetic-new-password');
		await page.$eval('#login-form', form => form.requestSubmit());
		await page.waitForFunction(() => !document.body.classList.contains('auth-required'));
		assert.equal(await page.$eval('#login-password', input => input.value), '');
		assert.equal(await page.evaluate(() => window.fixtureApp.currentUser.pseudo), pseudo);
	} finally {
		await page.evaluate(() => window.fixtureApp?.logout()).catch(() => {});
		await page.close();
	}
});

test('admin account forms create a user and reset its password without exposing admin controls to that user', { timeout: 20000 }, async (t) => {
	if (browserSetupError) return t.skip(`Browser test unavailable: ${browserSetupError.message}`);
	const adminPseudo = `synthetic-admin-ui-${process.pid}`;
	const memberPseudo = `synthetic-member-ui-${process.pid}`;
	await app.locals.youplayerStore.createUser({ pseudo: adminPseudo, password: 'synthetic-admin-password', role: 'admin' });
	const page = await browser.newPage();
	let integrationChecks = 0, releaseChecks = 0;
	try {
		await page.setViewport({ width: 1280, height: 844 });
		await page.setRequestInterception(true);
		page.on('request', async request => {
			if (request.url().startsWith(`${baseUrl}/admin/releases`)) {
                const checking = request.url().endsWith('/check');
                if (checking) {
                    releaseChecks++;
                    assert.equal(request.method(), 'POST');
                    await new Promise(resolve => setTimeout(resolve, 150));
                }
                return request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({
                    localCommit: 'a'.repeat(40), state: checking ? 'release_ahead' : 'not_checked',
                    latestRelease: checking ? { tag: 'v2.0.0-' + 'synthetic'.repeat(16) } : null,
                    checkedAt: checking ? '2026-10-18T12:00:00Z' : null
                }) });
            }
			if (request.url() === `${baseUrl}/admin/integrations/check`) {
				integrationChecks++;
				await new Promise(resolve => setTimeout(resolve, 150));
				return request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({
					checkedAt: '2026-10-05T12:00:00Z', connections: {
						youtube: { state: 'quota_exceeded' }, spotifyPublic: { state: 'connected' }, spotifyOAuth: { state: 'rejected' }
					}, private: 'synthetic-private-token'
				}) });
			}
			if (request.url().startsWith(baseUrl) || /^(blob:|data:)/.test(request.url())) request.continue();
			else request.abort();
		});
		await page.goto(baseUrl, { waitUntil: 'networkidle0' });
		await page.evaluate(async () => {
			const { App } = await import(document.querySelector('script[type="module"]').src);
			window.fixtureApp = App;
			await App.logout();
		});
		await page.$eval('#login-pseudo', input => { input.value = ''; });
		await page.type('#login-pseudo', adminPseudo);
		await page.type('#login-password', 'synthetic-admin-password');
		await page.$eval('#login-form', form => form.requestSubmit());
		await page.waitForFunction(() => !document.body.classList.contains('auth-required'));
		assert.equal(await page.$eval('.nav-admin', link => link.hidden), false);
		await page.waitForFunction(() => document.getElementById('admin-youtube-status').textContent === 'Non configurée');
		for (const width of [320, 390, 768, 1280]) {
			await page.setViewport({ width, height: 844 });
			const state = await page.evaluate(() => {
				const visible = selector => Array.from(document.querySelectorAll(selector)).some(el => el.getBoundingClientRect().width > 0);
				return {
					admin: document.getElementById('view-admin').classList.contains('active'),
					music: visible('.player-controls, [data-view="accueil"], [data-view="add_spotify"], [data-view="playlist"]'),
					overflow: document.documentElement.scrollWidth > innerWidth,
					spotify: document.getElementById('admin-spotify-status').textContent
				};
			});
			assert.equal(state.admin, true);
			assert.equal(state.music, false);
			assert.equal(state.overflow, false, `admin overflow at ${width}`);
			assert.equal(state.spotify, 'Non vérifiée');
		}
		assert.equal(await page.$('#admin-tab-updates'), null);
		assert.equal(await page.$('#admin-update-install'), null);
		assert.equal(await page.$eval('#admin-tab-integrations', el => el.getAttribute('aria-selected')), 'true');
		await page.focus('#admin-tab-integrations');
		await page.keyboard.press('ArrowRight');
		assert.equal(await page.$eval('#admin-tab-accounts', el => el.getAttribute('aria-selected')), 'true');
		assert.equal(await page.$eval('#admin-pane-integrations', el => el.hidden), true);
		await page.keyboard.press('End');
		assert.equal(await page.$eval('#admin-tab-security', el => el === document.activeElement), true);
		await page.keyboard.press('Home');
		for (const width of [320, 390, 768, 1280]) {
			await page.setViewport({ width, height: 844 });
			for (const name of ['accounts', 'history', 'security', 'integrations']) {
				await page.click(`#admin-tab-${name}`);
				assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `${name} fits at ${width}`);
				assert.equal(await page.$$eval('#view-admin [role="tabpanel"]', panels => panels.filter(panel => !panel.hidden).length), 1);
			}
		}
        assert.equal(releaseChecks, 0, 'Opening Admin must not check GitHub');
        assert.match(await page.$eval('#admin-release-local', el => el.textContent), /commit aaaaaaaaaaaa/);
        await page.click('#admin-release-check');
        await page.waitForFunction(() => document.getElementById('admin-release-check').disabled);
        await page.waitForFunction(() => document.getElementById('admin-release-status').textContent.includes('nouvelle release'));
        assert.equal(releaseChecks, 1);
        assert.match(await page.$eval('#admin-release-latest', el => el.textContent), /v2.0.0/);
        assert.equal(await page.$('#admin-update-install'), null);
        for (const width of [320, 390, 768, 1280]) {
            await page.setViewport({ width, height: 844 });
            assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `release fits at ${width}`);
        }
		assert.equal(integrationChecks, 0, 'Opening Admin must not start a live probe');
		// Le bloc de diagnostics vit désormais dans l'onglet Configuration :
		// l'ouvrir avant le clic, et l'ouverture ne lance aucune sonde.
		await page.click('#admin-tab-config');
		await page.waitForFunction(() => !document.getElementById('admin-pane-config').hidden);
		assert.equal(integrationChecks, 0, 'Opening Configuration must not start a live probe');
		await page.click('#admin-integrations-check');
		await page.waitForFunction(() => document.getElementById('admin-integrations-check').disabled);
		await page.waitForFunction(() => document.getElementById('admin-youtube-status').textContent === 'Quota dépassé');
		assert.equal(integrationChecks, 1);
		assert.equal(await page.$eval('#admin-spotify-status', el => getComputedStyle(el).backgroundColor), 'rgb(23, 107, 59)');
		for (const width of [320, 390, 768, 1280]) {
			await page.setViewport({ width, height: 844 });
			const state = await page.evaluate(() => ({
				public: document.getElementById('admin-spotify-status').textContent,
				oauth: document.getElementById('admin-spotify-oauth-status').textContent,
				last: document.getElementById('admin-integrations-last-check').textContent,
				disabled: document.getElementById('admin-integrations-check').disabled,
				overflow: document.documentElement.scrollWidth > innerWidth,
				privateDetail: document.body.textContent.includes('synthetic-private-token')
			}));
			assert.equal(state.public, 'Accessible');
			assert.equal(state.oauth, 'Accès refusé');
			assert.match(state.last, /Dernière vérification/);
			assert.equal(state.disabled, false);
			assert.equal(state.overflow, false, `integration overflow at ${width}`);
			assert.equal(state.privateDetail, false);
		}
		await page.evaluate(() => window.fixtureApp.loadView('add_spotify'));
		assert.equal(await page.$eval('#view-admin', el => el.classList.contains('active')), true);
		await page.evaluate(() => window.fixtureApp.loadView('parametres'));
		assert.equal(await page.$eval('#spotify-settings-panel', el => el.getBoundingClientRect().width), 0);
		assert.ok(await page.$eval('#password-change-form', el => el.getBoundingClientRect().width) > 0);
		assert.deepEqual(await page.$eval('#source-code-panel a', link => ({
			href: link.href,
			visible: link.getBoundingClientRect().width > 0
		})), { href: 'https://github.com/RaliteJ/YouPlayer_Server', visible: true });
		await page.setViewport({ width: 1280, height: 844 });
		await page.evaluate(() => window.fixtureApp.loadView('admin'));
		await page.click('#admin-tab-accounts');
		await page.waitForSelector('#admin-users .admin-user-row');
		await page.type('#admin-create-user [name="pseudo"]', memberPseudo);
		await page.type('#admin-create-user [name="password"]', 'synthetic-member-old');
		await page.select('#admin-create-user [name="role"]', 'user');
		await page.$eval('#admin-create-user', form => form.requestSubmit());
		await page.waitForFunction(pseudo => Array.from(document.querySelectorAll('#admin-users .admin-user-row')).some(row => row.querySelector('.admin-user-main span').textContent === pseudo), {}, memberPseudo);
		assert.equal(await page.$eval('#admin-create-user [name="password"]', input => input.value), '');
		await page.evaluate(pseudo => {
			const row = Array.from(document.querySelectorAll('#admin-users .admin-user-row')).find(row => row.querySelector('.admin-user-main span').textContent === pseudo);
			const form = row.querySelector('.admin-password-reset');
			window.syntheticResetForm = form;
			form.querySelector('input').value = 'synthetic-member-new';
			form.requestSubmit();
		}, memberPseudo);
		await page.waitForFunction(() => window.syntheticResetForm.querySelector('input').value === '');
		await page.evaluate(() => window.fixtureApp.logout());
		await page.$eval('#login-pseudo', (input, pseudo) => { input.value = pseudo; }, memberPseudo);
		await page.type('#login-password', 'synthetic-member-old');
		await page.$eval('#login-form', form => form.requestSubmit());
		await page.waitForFunction(() => document.getElementById('login-error').innerText === 'Identifiants invalides.');
		await page.$eval('#login-password', input => { input.value = ''; });
		await page.type('#login-password', 'synthetic-member-new');
		await page.$eval('#login-form', form => form.requestSubmit());
		await page.waitForFunction(() => !document.body.classList.contains('auth-required'));
		assert.equal(await page.$eval('.nav-admin', link => link.hidden), true);
		await page.evaluate(() => window.fixtureApp.loadView('parametres'));
		assert.ok(await page.$eval('#source-code-panel a', link => link.getBoundingClientRect().width) > 0);
		await page.evaluate(() => window.fixtureApp.loadView('admin'));
		assert.equal(await page.$eval('#view-admin', view => view.classList.contains('active')), false);
	} finally {
		await page.evaluate(() => window.fixtureApp?.logout()).catch(() => {});
		await page.close();
	}
});

test('playlist cards keep titles and actions on one compact row without horizontal overflow', { timeout: 20000 }, async (t) => {
	if (browserSetupError) {
		t.skip(`Browser test unavailable: ${browserSetupError.message}`);
		return;
	}

	const page = await browser.newPage();
	try {
		await page.setViewport({
			width: 390,
			height: 844,
			deviceScaleFactor: 1,
			isMobile: true
		});
		await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
		const authenticationRequired = await page.evaluate(() =>
			document.body.classList.contains('auth-required'));
		if (authenticationRequired) {
			await page.type('#login-pseudo', 'user');
			await page.type('#login-password', 'password123');
			await page.$eval('#login-form', (form) => form.requestSubmit());
			await page.waitForFunction(() => !document.body.classList.contains('auth-required'), { timeout: 5000 });
		}
		await page.waitForSelector('.playlist-selection-item', { timeout: 5000 });

		await page.evaluate(async () => {
			const { App } = await import(document.querySelector('script[type="module"]').src);
			App.availablePlaylists = [
				{ name: 'compact.json', title: 'Une playlist avec un titre très long qui doit rester lisible', count: 124 },
				{ name: 'autre.json', title: 'Autre playlist', count: 5 }
			];
			App.renderLibrary();
		});

		for (const width of [320, 390, 768, 800, 1280, 1860]) {
			await page.setViewport({
				width,
				height: 844,
				deviceScaleFactor: 1,
				isMobile: true
			});

			const layout = await page.evaluate(() => {
				const card = document.querySelector('.playlist-selection-item');
				const preview = card.querySelector('.playlist-preview-button').getBoundingClientRect();
				const rowActions = card.querySelector('.library-row-actions');
				const children = [...rowActions.children].filter((element) => !element.hidden && getComputedStyle(element).display !== 'none');
				const cardRect = card?.getBoundingClientRect();
				const childRects = children.map((element) => element.getBoundingClientRect());
				const centers = childRects.map((rect) => rect.top + rect.height / 2);
				const menu = document.querySelector('nav.menu');
				const player = document.querySelector('.player-controls');
				player.classList.add('visible');

				return {
					actionsBesideTitle: rowActions.getBoundingClientRect().left >= preview.right && rowActions.getBoundingClientRect().top < preview.bottom,
					titleWidth: card.querySelector('.playlist-choice-title').getBoundingClientRect().width,
					childrenContained: childRects.every((rect) =>
						rect.left >= cardRect.left && rect.right <= cardRect.right
					),
					sameLine: Math.max(...centers) - Math.min(...centers) < 2,
					touchTargets: [...rowActions.querySelectorAll('button:not([hidden])')].every((button) => button.getBoundingClientRect().height >= 44),
					pageHasHorizontalOverflow:
						document.documentElement.scrollWidth > document.documentElement.clientWidth,
					menuHasHorizontalOverflow: menu.scrollWidth > menu.clientWidth,
					playerHasHorizontalOverflow: player.scrollWidth > player.clientWidth
				};
			});

			assert.equal(layout.actionsBesideTitle, true, `${width}px actions must sit beside the title`);
			assert.ok(layout.titleWidth >= 48, `${width}px title must remain readable`);
			assert.equal(layout.touchTargets, true, `${width}px actions must remain touchable`);
			assert.equal(layout.childrenContained, true, `${width}px card children must stay contained`);
			assert.equal(layout.sameLine, true, `${width}px card controls must stay on one line`);
			assert.equal(layout.pageHasHorizontalOverflow, false, `${width}px page must not overflow`);
			assert.equal(layout.menuHasHorizontalOverflow, false, `${width}px main menu must not overflow`);
			assert.equal(layout.playerHasHorizontalOverflow, false, `${width}px player must not overflow`);
		}
	} finally {
		await page.close();
	}
});

test('the persistent audio element binds ended exactly once', { timeout: 20000 }, async (t) => {
	if (browserSetupError) {
		t.skip(`Browser test unavailable: ${browserSetupError.message}`);
		return;
	}

	const page = await browser.newPage();
	try {
		await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
		await page.waitForSelector('#lecteur');
		const result = await page.evaluate(async () => {
			const { App } = await import(document.querySelector('script[type="module"]').src);
			let calls = 0;
			const originalAdvance = App.advanceToNextSong;
			App.advanceToNextSong = () => { calls += 1; };
			try {
				App.lecteur.dispatchEvent(new Event('ended'));
				const afterFirstEnd = calls;
				App.bindAudioEvents();
				App.lecteur.dispatchEvent(new Event('ended'));
				return {
					afterFirstEnd,
					afterSecondEnd: calls,
					hasDetachedAudioPreloader: 'nextAudioPreloader' in App
				};
			} finally {
				App.advanceToNextSong = originalAdvance;
			}
		});

			assert.deepEqual(result, {
				afterFirstEnd: 1,
				afterSecondEnd: 2,
				hasDetachedAudioPreloader: false
			});
	} finally {
		await page.close();
	}
});

test('audio background diagnostics are opt-in and keep stable player instance ids', { timeout: 20000 }, async (t) => {
	if (browserSetupError) {
		t.skip(`Browser test unavailable: ${browserSetupError.message}`);
		return;
	}

	const page = await browser.newPage();
	const consoleMessages = [];
	page.on('console', (message) => consoleMessages.push(message.text()));
	try {
		await page.goto(`${baseUrl}/?audioDebug=1`, { waitUntil: 'domcontentloaded' });
		await page.waitForFunction(() => document.querySelectorAll('audio').length === 2);
		const result = await page.evaluate(async () => {
			const { App } = await import(document.querySelector('script[type="module"]').src);
			const before = [App.lecteur, App.specialPlayer]
				.map((audio) => App.diagnosticInstanceId(audio));
			App.logAudioEvent('test-event', App.lecteur, { role: 'main-player' });
			const after = [App.lecteur, App.specialPlayer]
				.map((audio) => App.diagnosticInstanceId(audio));
			return {
				enabled: App.audioBackgroundDebug,
				uniqueIds: new Set(before).size,
				stableIds: JSON.stringify(before) === JSON.stringify(after),
				heartbeatActive: App.heartbeatTimer !== null,
				bufferedEntries: window.__YOUPLAYER_AUDIO_DIAGNOSTICS__?.length || 0
			};
		});

		assert.equal(result.enabled, true);
		assert.equal(result.uniqueIds, 1);
		assert.equal(result.stableIds, true);
		assert.equal(result.heartbeatActive, true);
		assert.ok(result.bufferedEntries >= 5);
		assert.ok(consoleMessages.some((message) => message.startsWith('[PLAYER_INSTANCE]')));
		assert.ok(consoleMessages.some((message) => message.startsWith('[AUDIO_DIAG]')));
	} finally {
		await page.close();
	}
});

test('ended handling remains wired while the tab is in background', { timeout: 20000 }, async (t) => {
	if (browserSetupError) {
		t.skip(`Browser test unavailable: ${browserSetupError.message}`);
		return;
	}

	const page = await browser.newPage();
	const foregroundPage = await browser.newPage();
	try {
		await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
		await page.evaluate(async () => {
			const { App } = await import(document.querySelector('script[type="module"]').src);
			window.__backgroundEndedCalls = 0;
			window.__originalAdvanceToNextSong = App.advanceToNextSong;
			App.advanceToNextSong = () => { window.__backgroundEndedCalls += 1; };
		});

		await foregroundPage.goto('about:blank');
		await foregroundPage.bringToFront();
		const result = await page.evaluate(async () => {
			const { App } = await import(document.querySelector('script[type="module"]').src);
			const wasHidden = document.hidden;
			App.lecteur.dispatchEvent(new Event('ended'));
			const calls = window.__backgroundEndedCalls;
			App.advanceToNextSong = window.__originalAdvanceToNextSong;
			return { calls, wasHidden };
		});
		assert.deepEqual(result, { calls: 1, wasHidden: true });
	} finally {
		await foregroundPage.close();
		await page.close();
	}
});

test('a YouTube click replaces a stalled play without stale retries or a false audio error', { timeout: 15000 }, async t => {
	if (browserSetupError) return t.skip(`Browser test unavailable: ${browserSetupError.message}`);
	const samples = 8000 * 8;
	const tone = Buffer.alloc(44 + samples * 2);
	tone.write('RIFF'); tone.writeUInt32LE(tone.length - 8, 4);
	tone.write('WAVEfmt ', 8); tone.writeUInt32LE(16, 16);
	tone.writeUInt16LE(1, 20); tone.writeUInt16LE(1, 22);
	tone.writeUInt32LE(8000, 24); tone.writeUInt32LE(16000, 28);
	tone.writeUInt16LE(2, 32); tone.writeUInt16LE(16, 34);
	tone.write('data', 36); tone.writeUInt32LE(samples * 2, 40);
	for (let i = 0; i < samples; i++) tone.writeInt16LE(Math.round(2000 * Math.sin(i * Math.PI * 440 / 4000)), 44 + i * 2);
	const page = await browser.newPage();
	page.setDefaultTimeout(4000);
	const mediaRequests = [];
	try {
		await page.setRequestInterception(true);
		page.on('request', request => {
			const route = new URL(request.url()).pathname;
			if (route.startsWith('/play/old-loading') || route === '/audio/selected-fixture') mediaRequests.push(route);
			if (route.startsWith('/play/old-loading')) return;
			if (route === '/audio/selected-fixture') {
				return void request.respond({ status: 200, contentType: 'audio/wav', body: tone });
			}
			if (request.url().startsWith(baseUrl)) void request.continue();
			else void request.abort();
		});
		await page.goto(baseUrl, { waitUntil: 'networkidle0' });
		await page.evaluate(async () => {
			const { App } = await import(document.querySelector('script[type="module"]').src);
			window.fixtureApp = App;
			window.playbackNotices = [];
			App.currentUser = { id: 'source-replacement-fixture', role: 'user' };
			const track = { type: 'youtube', url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa', title: 'Selected fixture' };
			App.apiFetch = async endpoint => {
				if (endpoint === '/account_playback/restore') return null;
				if (endpoint === '/liked_tracks') return { items: [] };
				if (endpoint === '/send_search_youtube') return { items: [{ id: { videoId: 'aaaaaaaaaaa' }, snippet: { title: track.title, thumbnails: {} } }] };
				if (endpoint === '/add_song_ecoute') return { currentId: 0, queue: [{ ...track, __sessionIndex: 51 }], first_track_special_pending: true };
				if (endpoint === '/next_song?reason=select') return { mode: 'special_stream', stream_id: 'selected-fixture', audio_url: '/audio/selected-fixture', currentId: 51, current: track, queue: [] };
				return [];
			};
			App.showApp();
			App.showNotice = message => window.playbackNotices.push(message);
			App.loadView('add_youtube');
			document.getElementById('query_yt').value = 'Selected fixture';
			await App.searchYoutube();
			App.currentId = 0;
			window.oldPlayback = App.loadAndPlayMainSource('/play/old-loading', { trigger: 'restore-playback' });
		});
		await page.waitForFunction(() => window.fixtureApp.lecteur.networkState === HTMLMediaElement.NETWORK_LOADING);
		await page.click('.video-card[data-id="aaaaaaaaaaa"]');
		await page.waitForFunction(() => Number(window.fixtureApp.currentId) === 51 && window.fixtureApp.lecteur.currentTime > 0.05);
		assert.equal(await page.evaluate(() => window.oldPlayback), null);
		assert.deepEqual(await page.evaluate(() => window.playbackNotices), []);
		assert.equal(await page.evaluate(() => window.fixtureApp.lastPlayRejection), null);
		assert.deepEqual(mediaRequests, ['/play/old-loading', '/audio/selected-fixture']);
	} catch (error) {
		t.diagnostic(JSON.stringify({ mediaRequests, state: await page.evaluate(() => {
			const app = window.fixtureApp;
			return app ? { id: app.currentId, source: app.lecteur.src, paused: app.lecteur.paused,
				error: app.lecteur.error?.message, notices: window.playbackNotices } : null;
		}) }));
		throw error;
	} finally { await page.close(); }
});

test('second audio actually plays in background while first-stream stop HTTP is stalled', { timeout: 20000 }, async (t) => {
	if (browserSetupError) {
		t.skip(`Browser test unavailable: ${browserSetupError.message}`);
		return;
	}
	// Generated tone fixtures, no user media or external downloads.
	const tone = (seconds) => {
		const samples = 8000 * seconds;
		const data = Buffer.alloc(44 + samples * 2);
		data.write('RIFF'); data.writeUInt32LE(data.length - 8, 4);
		data.write('WAVEfmt ', 8); data.writeUInt32LE(16, 16);
		data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22);
		data.writeUInt32LE(8000, 24); data.writeUInt32LE(16000, 28);
		data.writeUInt16LE(2, 32); data.writeUInt16LE(16, 34);
		data.write('data', 36); data.writeUInt32LE(samples * 2, 40);
		for (let i = 0; i < samples; i++) data.writeInt16LE(Math.round(2000 * Math.sin(i * 2 * Math.PI * 440 / 8000)), 44 + i * 2);
		return data;
	};
	const page = await browser.newPage();
	const foregroundPage = await browser.newPage();
	let heldStop;
	const mediaRequests = [];
	try {
		await page.bringToFront();
		await page.setRequestInterception(true);
		page.on('request', (request) => {
			const route = new URL(request.url()).pathname;
			if (/^\/(audio|play|prefetched)/.test(route)) mediaRequests.push(route);
			if (route === '/audio/fixture/stop') { heldStop = request; return; }
			if (route === '/audio/fixture' || route === '/play/1') {
				void request.respond({ status: 200, contentType: 'audio/wav', body: tone(route === '/play/1' ? 4 : 1) });
			} else if (route === '/play_status/1') {
				void request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'ready', path: '/play/1' }) });
			} else if (route === '/prefetched_next') {
				void request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ currentId: 1, current: { title: 'Second fixture' }, queue: [] }) });
			} else void request.continue();
		});
		await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
		await page.waitForNetworkIdle();
		await page.evaluate(async () => {
			const { App } = await import(document.querySelector('script[type="module"]').src);
			window.fixtureApp = App;
			const queue = [{ __sessionIndex: 1, title: 'Second fixture' }];
			App.currentId = 0;
			App.lastPlaybackState = { currentId: 0, queue };
			void App.startSpecialPlayback({ stream_id: 'fixture', audio_url: '/audio/fixture', queue });
		});
		await page.waitForFunction(() => window.fixtureApp.nextTrackPrefetch?.trackId === 1
			&& !window.fixtureApp.lecteur.paused, { timeout: 8000 });
		await foregroundPage.goto('about:blank');
		await foregroundPage.bringToFront();
		await page.waitForFunction(() => {
			const app = window.fixtureApp;
			return Number(app.currentId) === 1 && !app.lecteur.paused && app.lecteur.currentTime > 0.15;
		}, { timeout: 8000, polling: 100 });
		assert.ok(heldStop, 'stop request must still be awaiting a response');
		const result = await page.evaluate(() => ({ hidden: document.hidden, source: new URL(window.fixtureApp.lecteur.currentSrc).pathname }));
		assert.deepEqual(result, { hidden: true, source: '/play/1' });
	} catch (error) {
		t.diagnostic(JSON.stringify({ mediaRequests, state: await page.evaluate(() => {
			const app = window.fixtureApp;
			return app ? { id: app.currentId, prefetch: app.nextTrackPrefetch?.trackId,
				time: app.lecteur.currentTime, paused: app.lecteur.paused, error: app.lecteur.error?.message,
				source: app.lecteur.currentSrc, loading: app.nextSongLoading } : null;
		}) }));
		throw error;
	} finally {
		if (heldStop) await heldStop.respond({ status: 200, contentType: 'application/json', body: '{}' }).catch(() => {});
		await foregroundPage.close();
		await page.close();
	}
});

test('crossfade duration setting persists and zero disables overlap', { timeout: 15000 }, async (t) => {
	if (browserSetupError) { t.skip(`Browser test unavailable: ${browserSetupError.message}`); return; }
	const page = await browser.newPage();
	try {
		await page.goto(baseUrl, { waitUntil: 'networkidle0' });
		for (const seconds of [10, 0]) {
			await page.evaluate(seconds => {
				const input = document.getElementById('crossfade-duration');
				input.value = String(seconds);
				input.dispatchEvent(new Event('input', { bubbles: true }));
				input.dispatchEvent(new Event('change', { bubbles: true }));
			}, seconds);
			await page.reload({ waitUntil: 'networkidle0' });
			const state = await page.evaluate(async () => {
				const { App } = await import(document.querySelector('script[type="module"]').src);
				return { duration: App.crossfade.duration, enabled: App.crossfade.enabled,
					value: document.getElementById('crossfade-duration').value };
			});
			assert.deepEqual(state, { duration: seconds, enabled: seconds > 0, value: String(seconds) });
		}
	} finally {
		await page.evaluate(() => localStorage.removeItem('crossfade-duration'));
		await page.close();
	}
});

for (const startupLag of [0, 0.25]) {
test(`dual audio crossfade alternates real streaming players without reloading (lag ${startupLag}s)`, { timeout: 25000 }, async (t) => {
	if (browserSetupError) { t.skip(`Browser test unavailable: ${browserSetupError.message}`); return; }
	const samples = 8000 * 9;
	const tone = Buffer.alloc(44 + samples * 2);
	tone.write('RIFF'); tone.writeUInt32LE(tone.length - 8, 4);
	tone.write('WAVEfmt ', 8); tone.writeUInt32LE(16, 16);
	tone.writeUInt16LE(1, 20); tone.writeUInt16LE(1, 22);
	tone.writeUInt32LE(8000, 24); tone.writeUInt32LE(16000, 28);
	tone.writeUInt16LE(2, 32); tone.writeUInt16LE(16, 34);
	tone.write('data', 36); tone.writeUInt32LE(samples * 2, 40);
	for (let i = 0; i < samples; i++) tone.writeInt16LE(Math.round(2000 * Math.sin(i * Math.PI * 440 / 4000)), 44 + i * 2);
	const nextTone = Buffer.from(tone);
	for (let i = 0; i < samples; i++) nextTone.writeInt16LE(Math.round(2000 * Math.sin(i * Math.PI * 660 / 4000)), 44 + i * 2);
	const page = await browser.newPage();
	let transitions = 0;
	try {
		await page.setRequestInterception(true);
		page.on('request', request => {
			const route = new URL(request.url()).pathname;
			if (/^\/play\/[012]$/.test(route)) {
				const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers().range || '');
				const start = range ? Number(range[1]) : 0;
				const end = range?.[2] ? Math.min(Number(range[2]), tone.length - 1) : tone.length - 1;
				void request.respond({ status: range ? 206 : 200, contentType: 'audio/wav',
					headers: { 'Accept-Ranges': 'bytes', ...(range ? { 'Content-Range': `bytes ${start}-${end}/${tone.length}` } : {}) },
					body: (route === '/play/1' ? nextTone : tone).subarray(start, end + 1) });
			} else if (/^\/play_status\/[12]$/.test(route)) {
				void request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'ready', path: `/play/${route.split('/').pop()}` }) });
			} else if (route === '/prefetched_next') {
				transitions++;
				const id = JSON.parse(request.postData()).expectedTrackId;
				void request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ currentId: id, current: { title: `Fixture ${id}` }, queue: id === 1 ? [{ __sessionIndex: 2, title: 'Fixture C' }] : [] }) });
			} else void request.continue();
		});
		await page.goto(baseUrl, { waitUntil: 'networkidle0' });
		await page.evaluate(async startupLag => {
			const { App } = await import(document.querySelector('script[type="module"]').src);
			window.fixtureApp = App;
			window.originalAudio = App.lecteur;
			window.incomingAudio = App.crossfade.nextAudio;
			App.crossfade.setDuration(5);
			if (startupLag) {
				const play = window.incomingAudio.play.bind(window.incomingAudio);
				window.incomingAudio.play = async () => {
					await new Promise(resolve => setTimeout(resolve, startupLag * 1000));
					return play();
				};
			}
			window.incomingLoads = 0;
			window.incomingAudio.addEventListener('loadedmetadata', () => window.incomingLoads++);
			App.currentId = 0;
			const queue = [{ __sessionIndex: 1, title: 'Fixture B' }, { __sessionIndex: 2, title: 'Fixture C' }];
			App.lastPlaybackState = { currentId: 0, queue };
			await App.crossfade.unlock();
			window.fadeAnalyser = App.crossfade.context.createAnalyser();
			window.fadeAnalyser.fftSize = 1024;
			App.crossfade.mainGain.connect(window.fadeAnalyser);
			App.crossfade.nextGain.connect(window.fadeAnalyser);
			await App.prefetchUpcomingTrack(queue);
			await App.loadAndPlayMainSource('/play/0');
		}, startupLag);
		await page.waitForFunction(() => window.fixtureApp.crossfade.nextAudio.readyState >= 3);
		await page.evaluate(() => window.fixtureApp.seekPlayer(4.1));
		await page.waitForFunction(() => window.fixtureApp.crossfade.preview?.started);
		const paused = await page.evaluate(() => {
			const app = window.fixtureApp;
			app.togglePlayback();
			return { preview: !!app.crossfade.preview, paused: app.lecteur.paused, nextPaused: app.crossfade.nextAudio.paused };
		});
		assert.deepEqual(paused, { preview: false, paused: true, nextPaused: true });
		await page.evaluate(() => { window.fixtureApp.seekPlayer(4.1); window.fixtureApp.togglePlayback(); });
		await page.waitForFunction(() => {
			const c = window.fixtureApp.crossfade;
			return c.preview?.started && c.mainGain.gain.value > 0.1 && c.mainGain.gain.value < 0.8
				&& c.nextGain.gain.value > 0.1 && c.nextGain.gain.value < 0.9;
		});
		assert.equal(await page.evaluate(() => window.fixtureApp.currentId), 0, 'overlap does not advance the queue');
		await page.evaluate(() => {
			window.fadeSamples = [];
			const data = new Float32Array(window.fadeAnalyser.fftSize);
			window.fadeSampler = setInterval(() => {
				window.fadeAnalyser.getFloatTimeDomainData(data);
				window.fadeSamples.push({ id: Number(window.fixtureApp.currentId), time: performance.now(),
					rms: Math.sqrt(data.reduce((sum, v) => sum + v * v, 0) / data.length) });
			}, 10);
		});
		await page.waitForFunction(() => {
			const app = window.fixtureApp;
			return Number(app.currentId) === 1 && !app.lecteur.paused && app.lecteur.currentTime >= 3;
		}, { timeout: 8000 });
		assert.deepEqual(await page.evaluate(() => ({
			promoted: window.fixtureApp.lecteur === window.incomingAudio,
			activeId: document.getElementById('lecteur') === window.incomingAudio,
			loads: window.incomingLoads,
			rate: window.fixtureApp.lecteur.playbackRate
		})), { promoted: true, activeId: true, loads: 1, rate: 1 });
		await page.waitForFunction(() => window.fadeSamples.some(sample => sample.id === 1));
		const samples = await page.evaluate(() => { clearInterval(window.fadeSampler); return window.fadeSamples; });
		const pausedAfterPromotion = await page.evaluate(() => {
			const app = window.fixtureApp;
			app.togglePlayback();
			return { incoming: app.lecteur === window.incomingAudio, paused: app.lecteur.paused,
				nextPaused: app.crossfade.nextAudio.paused };
		});
		assert.deepEqual(pausedAfterPromotion, { incoming: true, paused: true, nextPaused: true });
		await page.evaluate(() => { window.fixtureApp.seekPlayer(3); window.fixtureApp.togglePlayback(); });
		await page.waitForFunction(() => Number(window.fixtureApp.currentId) === 2, { timeout: 8000 });
		await page.waitForFunction(() => window.fixtureApp.pendingPrefetchedTransitions.length === 0);
		assert.equal(transitions, 2);
		assert.equal(await page.evaluate(() => window.fixtureApp.lecteur === window.originalAudio), true, 'third track reuses the first player');
		assert.ok(samples.some(s => s.id === 0) && samples.some(s => s.id === 1));
		let silenceStart = null;
		for (const sample of samples) {
			if (sample.rms >= 0.005) silenceStart = null;
			else silenceStart ??= sample.time;
			assert.ok(silenceStart === null || sample.time - silenceStart < 60, 'promotion must not produce 60 ms of silence');
		}
	} catch (error) {
		t.diagnostic(JSON.stringify(await page.evaluate(() => {
			const app = window.fixtureApp;
			return { id: app?.currentId, time: app?.lecteur.currentTime, paused: app?.lecteur.paused,
				src: app?.lecteur.currentSrc, pending: app?.nextSongLoading,
				preview: !!app?.crossfade.preview, prepared: app?.crossfade.prepared,
				next: { time: app?.crossfade.nextAudio.currentTime, ready: app?.crossfade.nextAudio.readyState,
					paused: app?.crossfade.nextAudio.paused } };
		})));
		throw error;
	} finally { await page.close(); }
});
}

test('playlist switch keeps actual audio playing until its natural end', { timeout: 15000 }, async (t) => {
    if (browserSetupError) throw browserSetupError;
    const page = await browser.newPage();
    try {
        await page.setRequestInterception(true);
        page.on('request', request => {
            if (request.url().startsWith(baseUrl) || /^(blob:|data:)/.test(request.url())) request.continue();
            else request.abort();
        });
        await page.goto(baseUrl, { waitUntil: 'networkidle0' });
        await page.evaluate(async () => {
            const { App } = await import(document.querySelector('script[type="module"]').src);
            window.fixtureApp = App;
            App.currentUser = { id: 'synthetic-switch', role: 'user' };
            if (App.crossfade) App.crossfade.enabled = false;
            App.prefetchUpcomingTrack = () => {};
            App.changeLibraryPreference = async () => {};
            App.requestWakeLock = () => {};
            window.switchNext = 0;
            App.nextSong = async () => { window.switchNext++; };
            App.apiFetch = async path => {
                if (path === '/playlist_used') return {
                    preserved: true, currentId: 0, current: { title: 'Current synthetic' },
                    queue: [{ title: 'New synthetic', __sessionIndex: 3 }]
                };
                return null;
            };
            App.showApp();
            const rate = 8000, samples = rate * 4;
            const data = new Uint8Array(44 + samples * 2), view = new DataView(data.buffer);
            const text = (offset, value) => [...value].forEach((char, i) => view.setUint8(offset + i, char.charCodeAt(0)));
            text(0, 'RIFF'); view.setUint32(4, data.length - 8, true); text(8, 'WAVEfmt ');
            view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
            view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true);
            view.setUint16(32, 2, true); view.setUint16(34, 16, true);
            text(36, 'data'); view.setUint32(40, samples * 2, true);
            for (let i = 0; i < samples; i++) view.setInt16(44 + i * 2, Math.sin(i * 2 * Math.PI * 220 / rate) * 1000, true);
            const audio = App.lecteur;
            audio.src = URL.createObjectURL(new Blob([data], { type: 'audio/wav' }));
            await audio.play();
            window.originalSwitchAudio = audio;
            window.originalSwitchSrc = audio.src;
        });
        await page.waitForFunction(() => window.fixtureApp.lecteur.currentTime > 0.2);
        await page.evaluate(async () => {
            window.switchTime = window.fixtureApp.lecteur.currentTime;
            window.switchResult = await window.fixtureApp.selectLibraryPlaylists(['new.json']);
        });
        assert.deepEqual(await page.evaluate(() => ({
            success: window.switchResult,
            sameAudio: window.fixtureApp.lecteur === window.originalSwitchAudio,
            sameSrc: window.fixtureApp.lecteur.src === window.originalSwitchSrc,
            paused: window.fixtureApp.lecteur.paused,
            next: window.switchNext
        })), { success: true, sameAudio: true, sameSrc: true, paused: false, next: 0 });
        await page.waitForFunction(() => window.fixtureApp.lecteur.currentTime > window.switchTime + 0.3);
        await page.waitForFunction(() => window.fixtureApp.lecteur.ended && window.switchNext === 1);
    } finally { await page.close(); }
});

test('like buttons sync between playlist rows and expanded player on mobile', { timeout: 15000 }, async () => {
    if (browserSetupError) throw browserSetupError;
    const page = await browser.newPage();
    try {
        await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
        await page.setRequestInterception(true);
        page.on('request', request => {
            if (request.url().startsWith(baseUrl) || /^(blob:|data:)/.test(request.url())) request.continue();
            else request.abort();
        });
        await page.goto(baseUrl, { waitUntil: 'networkidle0' });
        await page.evaluate(async () => {
            const { App } = await import(document.querySelector('script[type="module"]').src);
            const { trackLikeKey } = await import('/client-utils.js');
            window.fixtureApp = App;
            window.likesFixture = [];
            window.likeWrites = 0;
            window.likePlaybackStarts = 0;
            const track = { type: 'youtube', id: 'like-browser', title: 'Un titre synthétique suffisamment long pour vérifier les petits écrans', artist: 'Artiste', __sessionIndex: 0 };
            App.refreshLikes = async () => { App.likedKeys = new Set(window.likesFixture.map(trackLikeKey)); App.renderLikeButtons(); };
            App.currentUser = { id: 'likes-browser', role: 'user' };
            App.richPlaylistDisplay = true;
            App.prefetchUpcomingTrack = () => {};
            App.nextSong = App.add_song_playlist = async () => { window.likePlaybackStarts++; };
            App.apiFetch = async (path, method, body) => {
                if (path === '/playlist') return [track, { ...track, __sessionIndex: 1 }];
                if (path === '/playback_state') return { currentId: 0, current: track, queue: [], random: false };
                if (path === '/liked_tracks') {
                    window.likeWrites++;
                    if (window.failLike) return null;
                    window.likesFixture = body.liked ? [track] : [];
                    return { items: window.likesFixture };
                }
                return null;
            };
            App.showApp();
            await App.loadView('playlist');
        });
        await page.click('#playlist-list .song-like');
        await page.waitForFunction(() => !window.fixtureApp.likeBusy && window.likeWrites === 1);
        assert.deepEqual(await page.$$eval('#playlist-list .song-like', buttons => buttons.map(button => button.getAttribute('aria-pressed'))), ['true', 'true']);
        await page.evaluate(() => window.fixtureApp.openNowPlaying());
        assert.equal(await page.$eval('#overlayLike', button => button.getAttribute('aria-pressed')), 'true');
        await page.click('#overlayLike');
        await page.waitForFunction(() => !window.fixtureApp.likeBusy && window.likeWrites === 2);
        assert.deepEqual(await page.$$eval('#playlist-list .song-like', buttons => buttons.map(button => button.getAttribute('aria-pressed'))), ['false', 'false']);
        await page.evaluate(() => { window.failLike = true; });
        await page.click('#overlayLike');
        await page.waitForFunction(() => !window.fixtureApp.likeBusy && window.likeWrites === 3);
        assert.equal(await page.$eval('#overlayLike', button => button.getAttribute('aria-pressed')), 'false');
        assert.equal(await page.evaluate(() => window.likePlaybackStarts), 0);
        for (const width of [320, 390]) {
            await page.setViewport({ width, height: 844, isMobile: true, hasTouch: true });
            assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
            assert.ok(await page.$eval('#overlayLike', button => button.getBoundingClientRect().width >= 44));
        }
    } finally { await page.close(); }
});

test('home playlist preview uses row play, right swipe, heart and options on mobile', { timeout: 15000 }, async (t) => {
    if (browserSetupError) return t.skip(`Browser test unavailable: ${browserSetupError.message}`);
    const context = await browser.createBrowserContext();
    const page = await context.newPage();
    try {
        await page.setViewport({ width: 320, height: 700, isMobile: true, hasTouch: true });
        await page.setRequestInterception(true);
        page.on('request', request => {
            if (request.url().startsWith(baseUrl) || /^(blob:|data:)/.test(request.url())) request.continue();
            else request.abort();
        });
        await page.goto(baseUrl, { waitUntil: 'networkidle0', timeout: 5000 });
        await page.evaluate(async () => {
            const { App } = await import(document.querySelector('script[type="module"]').src);
            window.fixtureApp = App;
            window.previewCalls = [];
            window.previewAdded = [];
            window.previewPlayed = [];
            let items = [{ type: 'youtube', id: 'home-preview', title: 'Un titre assez long pour passer sur deux lignes', __playlistIndex: 0 }];
            App.currentUser = { id: 'preview-browser', role: 'user' };
            App.refreshLikes = async () => {};
            App.prefetchUpcomingTrack = async () => {};
            App.fetchAvailablePlaylists = async () => {};
            App.openAddModal = async track => { window.previewAdded.push(track.title); };
            App.nextSong = async reason => { window.previewPlayed.push(reason); };
            window.confirm = () => true;
            App.apiFetch = async (endpoint, method, body) => {
                if (endpoint.startsWith('/playlist_preview?')) return [...items];
                if (endpoint === '/liked_tracks') {
                    window.previewCalls.push(['like', body.index]);
                    return { items: body.liked ? [items[0]] : [] };
                }
                if (endpoint === '/add_song_ecoute') {
                    window.previewCalls.push(['enqueue', body.index]);
                    return { currentId: 0, queue: [{ ...items[0], __sessionIndex: 1 }] };
                }
                if (endpoint === '/delete_from_playlist') {
                    window.previewCalls.push(['delete', body.index]);
                    items = [];
                    return { message: 'OK' };
                }
                return null;
            };
            App.showApp();
            await App.openPlaylistPreview({ name: 'home-preview.json', title: 'Ma playlist' });
        });
        for (const width of [320, 390, 1280]) {
            await page.setViewport({ width, height: 700, isMobile: true, hasTouch: true });
            assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
            assert.ok(await page.$$eval('#playlist-preview-list .playlist-preview-actions button', buttons => buttons.every(button => button.getBoundingClientRect().height >= 44)));
            const rowHeight = await page.$eval('#playlist-preview-list .playlist-preview-track', row => row.getBoundingClientRect().height);
            assert.ok(rowHeight <= 70, `preview row ${rowHeight}px at ${width}px`);
        }
        await page.setViewport({ width: 320, height: 700, isMobile: true, hasTouch: true });
        await page.$eval('#playlist-preview-list .queue-title', element => element.scrollIntoView({ block: 'center' }));
        const box = await page.$eval('#playlist-preview-list .queue-title', element => {
            const r = element.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height };
        });
        const x = box.x + Math.min(20, box.width / 2), y = box.y + box.height / 2;
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(x + 100, y, { steps: 8 });
        await page.mouse.up();
        await page.waitForFunction(() => window.previewCalls.length === 1 && !window.fixtureApp.queueEditPromise, { timeout: 3000 });
        assert.deepEqual(await page.evaluate(() => window.previewPlayed), []);
        await new Promise(resolve => setTimeout(resolve, 550));
        await page.click('#playlist-preview-list .queue-title');
        await page.waitForFunction(() => window.previewPlayed.length === 1, { timeout: 3000 });
        await page.click('#playlist-preview-list .song-like');
        await page.waitForFunction(() => document.querySelector('#playlist-preview-list .song-like').getAttribute('aria-pressed') === 'true', { timeout: 3000 });
        await page.click('#playlist-preview-list .song-options');
        await page.click('.song-action-menu [data-action="add"]');
        await page.click('#playlist-preview-list .song-options');
        await page.click('.song-action-menu [data-action="delete"]');
        await page.waitForFunction(() => document.querySelector('#playlist-preview-list .playlist-preview-empty'), { timeout: 3000 });
        assert.deepEqual(await page.evaluate(() => ({ calls: window.previewCalls, added: window.previewAdded, played: window.previewPlayed })), {
            calls: [['enqueue', 0], ['enqueue', 0], ['like', 0], ['delete', 0]],
            added: ['Un titre assez long pour passer sur deux lignes'], played: ['select']
        });
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    } catch (error) {
        t.diagnostic(JSON.stringify(await page.evaluate(() => ({ calls: window.previewCalls, played: window.previewPlayed, added: window.previewAdded, notice: document.getElementById('app-notice')?.textContent, html: document.getElementById('playlist-preview-list')?.textContent }))));
        throw error;
    } finally { await context.close(); }
});

test('large Liked playlists render without waiting for likes, scroll in batches of 60 and keep all tracks searchable', { timeout: 20000 }, async () => {
    if (browserSetupError) throw browserSetupError;
    const page = await browser.newPage();
    try {
        await page.setViewport({ width: 1280, height: 800, isMobile: true, hasTouch: true });
        await page.setRequestInterception(true);
        page.on('request', request => {
            if (request.url().startsWith(baseUrl) || /^(blob:|data:)/.test(request.url())) request.continue();
            else request.abort();
        });
        await page.goto(baseUrl, { waitUntil: 'networkidle0' });
        // Le responsive anime la sidebar mobile (padding/max-height/margin) :
        // figer ses transitions pour que la mesure de scroll pagination reste
        // stable pendant les changements de viewport du test.
        await page.addStyleTag({ content: '*, *::before, *::after { transition: none !important; }' });
        await page.evaluate(async () => {
            const { App } = await import(document.querySelector('script[type="module"]').src);
            window.fixtureApp = App;
            App.currentUser = { id: 'large-liked-fixture', role: 'user' };
            // Keep the scroll viewport fixed while measuring pagination.
            App.updateMobileHeader = () => {};
            App.refreshLikes = () => new Promise(() => {});
            App.refreshPlaybackState = async () => {};
            App.nextSong = async () => {};
            App.add_song_playlist = async index => { window.largeLikedSelection = index; };
            App.playerBar.classList.add('visible');
            const tracks = Array.from({ length: 3000 }, (_, index) => ({
                title: `Synthetic liked ${index}`, type: 'local', url: `fixture-${index}`,
                __playlistIndex: index, __sessionIndex: index + 10
            }));
            App.playlistTracks = tracks;
            App.apiFetch = async endpoint => endpoint === '/playlist' || endpoint.startsWith('/playlist_preview?') ? tracks : null;
            App.showApp();
            void App.openPlaylistPreview({ name: 'liked Youplayer.json', title: 'Liked' });
        });
        await page.waitForSelector('#playlist-preview-list .playlist-preview-track', { timeout: 1500 });
        assert.equal(await page.$$eval('#playlist-preview-list .playlist-preview-track', rows => rows.length), 60);
        await page.$eval('#playlist-preview-list .track-list-more button', button => button.click());
        assert.equal(await page.$$eval('#playlist-preview-list .playlist-preview-track', rows => rows.length), 120);
        assert.ok(await page.$$eval('#playlist-preview-list .song-like', buttons => buttons.every(button => button.getAttribute('aria-pressed') === 'true')));
        for (const width of [390, 1280]) {
            await page.setViewport({ width, height: 800, isMobile: true, hasTouch: true });
            for (const view of ['accueil', 'playlist']) {
                const selector = view === 'accueil' ? '#playlist-preview-list' : '#playlist-list';
                const rowSelector = `${selector} > li:not(.track-list-more)`;
                await page.evaluate(view => {
                    document.querySelectorAll('.view, .views-container, #playlist-preview-list, #playlist-list').forEach(element => { element.scrollTop = 0; });
                    document.querySelectorAll('.view').forEach(element => element.classList.toggle('active', element.id === `view-${view}`));
                    const App = window.fixtureApp;
                    if (view === 'accueil') App.renderPlaylistPreview({ name: 'liked Youplayer.json', title: 'Liked' }, App.playlistTracks);
                    else App.renderPlaylistTracks();
                }, view);
                assert.equal(await page.$$eval(rowSelector, rows => rows.length), 60);
                const bottom = await page.evaluate(selector => {
                    const list = document.querySelector(selector);
                    window.firstScrollRow = list.firstElementChild;
                    let scroller = list;
                    while (scroller && !(scroller.scrollHeight > scroller.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(scroller).overflowY))) scroller = scroller.parentElement;
                    scroller.scrollTop = scroller.scrollHeight;
                    window.localPlaylistScroller = scroller;
                    return scroller.scrollTop;
                }, selector);
                await page.waitForFunction((selector) => document.querySelectorAll(selector).length === 120, {}, rowSelector);
                const position = await page.evaluate(() => window.localPlaylistScroller.scrollTop);
                assert.ok(Math.abs(position - bottom) <= 1, `${view} at ${width}px keeps its position within 1px (${position} vs ${bottom})`);
                assert.equal(await page.$eval(selector, list => list.firstElementChild === window.firstScrollRow), true);
                await page.$eval(selector, list => list.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true })));
                assert.equal(await page.$$eval(rowSelector, rows => rows.length), 120);
                await page.evaluate(selector => {
                    const list = document.querySelector(selector);
                    // Continue swiping while already at the boundary, before a scroll event fires.
                    window.localPlaylistScroller.scrollTop = window.localPlaylistScroller.scrollHeight;
                    list.dispatchEvent(Object.assign(new Event('touchstart', { bubbles: true }), { touches: [{ clientY: 250 }] }));
                    list.dispatchEvent(Object.assign(new Event('touchmove', { bubbles: true }), { touches: [{ clientY: 150 }] }));
                }, selector);
                await page.waitForFunction((selector) => document.querySelectorAll(selector).length === 180, {}, rowSelector);
            }
        }
        await page.evaluate(() => {
            document.querySelectorAll('.view, .views-container, #playlist-list').forEach(element => { element.scrollTop = 0; });
            void window.fixtureApp.loadView('playlist');
        });
        await page.waitForSelector('#playlist-list .playlist-item', { timeout: 1500 });
        assert.equal(await page.$$eval('#playlist-list .playlist-item', rows => rows.length), 60);
        await page.type('#playlist-search', 'Synthetic liked 2999');
        assert.deepEqual(await page.$$eval('#playlist-list .playlist-item', rows => rows.map(row => row.dataset.trackId)), ['3009']);
        for (const width of [390, 1280]) {
            await page.setViewport({ width, height: 800, isMobile: true, hasTouch: true });
            assert.ok(await page.$eval('#playlist-list .song-title', element => element.getBoundingClientRect().width > 0));
            assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        }
        await page.click('#playlist-list .song-title');
        assert.equal(await page.evaluate(() => window.largeLikedSelection), 3009);
        await page.evaluate(() => {
            window.fixtureApp.apiFetch = async () => [];
            void window.fixtureApp.openPlaylistPreview({ name: 'empty.json', title: 'Empty' });
        });
        await page.waitForSelector('#playlist-preview-list .playlist-preview-empty');
        assert.equal(await page.$('#playlist-preview-list .track-list-more'), null);
        assert.equal(await page.evaluate(() => window.fixtureApp.trackPageCleanups.has(window.fixtureApp.playlistPreviewList)), false);
    } finally { await page.close(); }
});

test('local upload form sends edited title, artist and resized cover', { timeout: 15000 }, async (t) => {
    if (browserSetupError) return t.skip(`Browser test unavailable: ${browserSetupError.message}`);
    const page = await browser.newPage();
    try {
        await page.setViewport({ width: 390, height: 700, isMobile: true, hasTouch: true });
        await page.goto(baseUrl, { waitUntil: 'networkidle0' });
        await page.evaluate(async () => {
            const { App } = await import(document.querySelector('script[type="module"]').src);
            window.fixtureApp = App;
            App.currentUser = { id: 'local-upload-browser', role: 'user' };
            App.refreshLikes = async () => {};
            App.apiFetch = async endpoint => endpoint === '/playlist_summaries' ? {} : null;
            App.showApp();
            const canvas = document.createElement('canvas');
            canvas.width = canvas.height = 2;
            canvas.getContext('2d').fillRect(0, 0, 2, 2);
            const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
            const transfer = new DataTransfer();
            transfer.items.add(new File([blob], 'cover.png', { type: 'image/png' }));
            await App.openAddModal({ type: 'local', title: 'source', file: new File(['audio'], 'source.mp3', { type: 'audio/mpeg' }) });
            document.getElementById('modal-local-artwork').files = transfer.files;
            window.fetch = async (url, options) => {
                if (!String(url).endsWith('/upload_to_playlist')) throw new Error('Unexpected request');
                window.uploadData = {
                    title: options.body.get('title'), artist: options.body.get('artist'),
                    cover: options.body.get('albumCoverURL'), playlist: options.body.get('playlist')
                };
                return { ok: true };
            };
        });
        assert.equal(await page.$eval('#modal-local-metadata', element => element.hidden), false);
        for (const width of [320, 390]) {
            await page.setViewport({ width, height: 700, isMobile: true, hasTouch: true });
            assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        }
        await page.$eval('#modal-local-title', element => { element.value = 'Titre choisi'; });
        await page.$eval('#modal-local-artist', element => { element.value = 'Artiste choisi'; });
        await page.evaluate(() => window.fixtureApp.confirmAddSong('edited-local.json'));
        assert.deepEqual(await page.evaluate(() => ({
            title: window.uploadData?.title, artist: window.uploadData?.artist,
            playlist: window.uploadData?.playlist,
            coverIsImage: /^data:image\/(webp|png);base64,/.test(window.uploadData?.cover || '')
        })), { title: 'Titre choisi', artist: 'Artiste choisi', playlist: 'edited-local.json', coverIsImage: true });
        assert.equal(await page.$eval('#playlist-modal', element => element.style.display), 'none');
    } finally { await page.close(); }
});

test('YouTube playlist menu creates or appends an import, excludes Liked and keeps playback untouched', { timeout: 15000 }, async (t) => {
    if (browserSetupError) return t.skip(`Browser test unavailable: ${browserSetupError.message}`);
    const page = await browser.newPage();
    try {
        await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
        await page.goto(baseUrl, { waitUntil: 'networkidle0' });
        await page.evaluate(async () => {
            const { App } = await import(document.querySelector('script[type="module"]').src);
            window.fixtureApp = App;
            window.originalAudio = App.lecteur;
            window.playlistImports = [];
            window.libraryReloads = 0;
            const { LIKED_PLAYLIST } = await import('/client-utils.js');
            App.currentUser = { id: 'synthetic-import-user', role: 'user' };
            App.loadView('add_youtube');
            App.currentId = 17;
            App.fetchAvailablePlaylists = async () => { window.libraryReloads++; };
            App.apiFetch = async (path, method, body) => {
                if (path === '/send_search_youtube') return { items: [{
                    id: { kind: 'youtube#playlist', playlistId: 'PLsynthetic' },
                    snippet: { title: 'Synthetic playlist' }
                }] };
                if (path === '/playlist_summaries') return ['Existing fixture.json', LIKED_PLAYLIST];
                if (path === '/youtube_import_playlist') {
                    window.playlistImports.push(body);
                    return { playlist: body.playlist || 'Synthetic playlist.json', count: 2 };
                }
                if (path === '/account_playback/restore') return null;
                throw new Error(`Unexpected request: ${path}`);
            };
            App.showApp();
            document.getElementById('query_yt').value = 'synthetic';
            await App.searchYoutube();
        });
        await page.click('.import-youtube-playlist');
        await page.click('.song-action-menu [data-action="append"]');
        await page.waitForSelector('.song-action-menu [data-playlist]');
        assert.deepEqual(await page.$$eval('.song-action-menu [data-playlist]', buttons => buttons.map(button => button.dataset.playlist)), ['Existing fixture.json']);
        await page.click('.song-action-menu [data-action="back"]');
        await page.waitForSelector('.song-action-menu [data-action="create"]');
        await page.click('.song-action-menu [data-action="create"]');
        await page.waitForFunction(() => window.libraryReloads === 1);
        await page.click('.import-youtube-playlist');
        await page.click('.song-action-menu [data-action="append"]');
        await page.waitForSelector('.song-action-menu [data-playlist]');
        await page.click('.song-action-menu [data-playlist]');
        await page.waitForFunction(() => window.libraryReloads === 2);
        assert.deepEqual(await page.evaluate(() => window.playlistImports), [
            { playlistId: 'PLsynthetic', title: 'Synthetic playlist', playlist: null },
            { playlistId: 'PLsynthetic', title: 'Synthetic playlist', playlist: 'Existing fixture.json' }
        ]);
        assert.deepEqual(await page.evaluate(() => ({
            id: window.fixtureApp.currentId,
            sameAudio: window.fixtureApp.lecteur === window.originalAudio,
            source: window.fixtureApp.lecteur.getAttribute('src'),
            menuClosed: window.fixtureApp.songActionMenu === null
        })), { id: 17, sameAudio: true, source: null, menuClosed: true });
    } finally { await page.close(); }
});

test('SponsorBlock is opt-in, skips real audio, can be disabled per track and preserves native ended', { timeout: 20000 }, async () => {
    if (browserSetupError) throw browserSetupError;
    const page = await browser.newPage();
    page.setDefaultTimeout(6000);
    const wav = Buffer.alloc(44 + 8000 * 8 * 2);
    wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4);
    wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28);
    wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
    wav.write('data', 36); wav.writeUInt32LE(wav.length - 44, 40);
    try {
        await page.setRequestInterception(true);
        page.on('request', request => {
            if (new URL(request.url()).pathname === '/play/42') {
                const range = /bytes=(\d+)-(\d*)/.exec(request.headers().range || '');
                const start = range ? Number(range[1]) : 0;
                const end = range?.[2] ? Math.min(Number(range[2]), wav.length - 1) : wav.length - 1;
                return void request.respond({ status: range ? 206 : 200, contentType: 'audio/wav',
                    headers: { 'Accept-Ranges': 'bytes', 'Content-Length': String(end - start + 1),
                        ...(range ? { 'Content-Range': `bytes ${start}-${end}/${wav.length}` } : {}) },
                    body: wav.subarray(start, end + 1) });
            }
            if (request.url().startsWith(baseUrl) || /^(blob:|data:)/.test(request.url())) void request.continue();
            else void request.abort();
        });
        await page.goto(baseUrl, { waitUntil: 'networkidle0' });
        await page.evaluate(async () => {
            const { App } = await import(document.querySelector('script[type="module"]').src);
            window.sbApp = App;
            window.sbRequests = 0;
            window.sbEnded = [];
            localStorage.removeItem('sponsorblock:sb-test');
            App.currentUser = { id: 'sb-test', role: 'user' };
            App.apiFetch = async endpoint => {
                if (endpoint.startsWith('/sponsorblock?')) {
                    window.sbRequests++;
                    return { available: true, key: 'youtube:abcdefghijk', segments: [
                        { start: 1, end: 3, duration: 8 }, { start: 5, end: 8, duration: 8 }
                    ] };
                }
                return null;
            };
            App.showApp();
            App.accountPlaybackReady = false;
            App.crossfade?.setDuration(0);
            App.advanceToNextSong = async reason => window.sbEnded.push(reason);
            App.updatePlaybackUi({ currentId: 42, current: { id: 'abcdefghijk', type: 'youtube', title: 'Synthetic clip' }, queue: [] });
            App.setMainAudioSource('/play/42');
            await App.lecteur.play();
            window.sbAudio = App.lecteur;
            App.loadView('parametres');
        });
        assert.equal(await page.evaluate(() => window.sbRequests), 0);
        await page.click('#sponsorblock-enabled');
        await page.waitForFunction(() => window.sbApp.lecteur.currentTime >= 3);
        assert.equal(await page.evaluate(() => window.sbRequests), 1);
        assert.match(await page.$eval('#sponsorblock-status', el => el.textContent), /sauté/);
        await page.evaluate(() => window.sbApp.openNowPlaying());
        await page.click('#sponsorblock-track-enabled');
        await page.evaluate(() => { window.sbApp.seekPlayer(1.1); });
        await page.waitForFunction(() => !window.sbApp.lecteur.seeking && window.sbApp.lecteur.currentTime >= 1.3);
        assert.ok(await page.evaluate(() => window.sbApp.lecteur.currentTime < 2.5));
        await page.click('#sponsorblock-track-enabled');
        await page.waitForFunction(() => window.sbApp.lecteur.currentTime >= 3);
        await page.evaluate(() => window.sbApp.seekPlayer(5.1));
        await page.waitForFunction(() => window.sbEnded.length === 1);
        assert.deepEqual(await page.evaluate(() => window.sbEnded), ['ended']);
        assert.equal(await page.evaluate(() => window.sbAudio === document.getElementById('lecteur')), true);
        assert.equal(await page.$$eval('audio', items => items.length), 2);
        const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('playbackResume:sb-test')));
        assert.ok(saved.position === 0 || saved.position >= 5, 'checkpoints keep the original timeline');
        await page.evaluate(() => {
            window.sbApp.currentUser = { id: 'different-account', role: 'user' };
            window.sbApp.renderAuthState();
        });
        assert.equal(await page.$eval('#sponsorblock-enabled', input => input.checked), false);
        await page.evaluate(() => {
            window.sbApp.currentUser = { id: 'sb-test', role: 'user' };
            window.sbApp.renderAuthState();
        });
        assert.equal(await page.$eval('#sponsorblock-enabled', input => input.checked), true);
    } finally { await page.close(); }
});

test('artist links navigate from playlists, previews, queue and both players without triggering playback', { timeout: 15000 }, async t => {
    if (browserSetupError) return t.skip(`Browser test unavailable: ${browserSetupError.message}`);
    const page = await browser.newPage();
    try {
        await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
        await page.goto(baseUrl, { waitUntil: 'networkidle0' });
        const result = await page.evaluate(async () => {
            const { App } = await import(document.querySelector('script[type="module"]').src);
            App.currentUser = { id: 'artist-fixture', role: 'user' };
            App.apiFetch = async endpoint => endpoint === '/account_playback/restore' ? null : endpoint === '/liked_tracks' ? { items: [] } : [];
            App.showApp();
            const track = { type: 'youtube', id: 'aaaaaaaaaaa', title: 'Titre de test', artist: 'Artiste de test', spotifyArtists: [{ id: 'A'.repeat(22), name: 'Artiste de test' }] };
            App.updatePlaybackUi({ currentId: 0, current: track, queue: [track] });
            const opened = [];
            let played = 0;
            App.spotifyExplorer.openTrackArtist = async artist => opened.push(artist);
            App.renderPlaylistPreview({ name: 'fixture.json' }, [{ ...track, __playlistIndex: 0 }]);
            const row = document.createElement('li');
            row.innerHTML = App.playlistItemMarkup(track);
            row.addEventListener('click', () => played++);
            document.body.append(row);
            const links = [row.querySelector('[data-track-artist]'),
                App.playlistPreviewList.querySelector('[data-track-artist]'),
                App.upcomingContainers[0].querySelector('[data-track-artist]'),
                App.songArtist.querySelector('[data-track-artist]'), App.overlayArtist.querySelector('[data-track-artist]')];
            for (const link of links) link.click();
            App.loadView('accueil');
            return { opened, played, nestedButtons: document.querySelectorAll('button button').length,
                audioCount: document.querySelectorAll('audio').length, sameAudio: App.lecteur === document.getElementById('lecteur') };
        });
        assert.equal(result.opened.length, 5);
        assert.equal(result.opened.every(artist => artist.id === 'A'.repeat(22)), true);
        assert.equal(result.played, 0);
        assert.equal(result.nestedButtons, 0);
        assert.equal(result.audioCount, 2);
        assert.equal(result.sameAudio, true);
        await page.focus('#actual_artist button');
        await page.keyboard.press('Enter');
        assert.equal(await page.$eval('#view-add_spotify', element => element.classList.contains('active')), true);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    } finally { await page.close(); }
});

test('Spotify lyrics load on demand, follow seek and offsets and render unsynced text safely', { timeout: 15000 }, async t => {
    if (browserSetupError) return t.skip(`Browser test unavailable: ${browserSetupError.message}`);
    const page = await browser.newPage();
    try {
        await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
        await page.goto(baseUrl, { waitUntil: 'networkidle0' });
        await page.evaluate(async () => {
            const { App } = await import(document.querySelector('script[type="module"]').src);
            const { spotifyBrowserBridge } = await import('/spotify-browser-bridge.js');
            window.featureApp = App;
            window.lyricsRequests = 0;
            spotifyBrowserBridge.status = async () => ({ authenticated: true });
            spotifyBrowserBridge.getLyrics = async () => {
                window.lyricsRequests++;
                return { available: true, found: true, source: 'Spotify', sourceUrl: `https://open.spotify.com/track/${'A'.repeat(22)}`,
                    plainLyrics: 'Texte <img src=x> de test', timedLines: [{ time: 1, text: 'Première ligne' }, { time: 10, text: 'Deuxième ligne' }] };
            };
            App.currentUser = { id: 'lyrics-fixture', role: 'user' };
            App.apiFetch = async endpoint => endpoint === '/account_playback/restore' ? null : [];
            App.showApp();
            App.playerState.duration = 180;
            App.playerState.currentTime = 2;
            App.updatePlaybackUi({ currentId: 0, current: { type: 'spotify', url: `https://open.spotify.com/track/${'A'.repeat(22)}`,
                duration_ms: 180000, title: 'Titre de test', artist: 'Artiste' }, queue: [] });
            App.openNowPlaying();
        });
        assert.equal(await page.evaluate(() => window.lyricsRequests), 0);
        await page.click('#lyrics-toggle');
        await page.waitForFunction(() => document.querySelector('#lyrics-content .is-active'));
        assert.equal(await page.$eval('#lyrics-content .is-active', el => el.textContent), 'Première ligne');
        await page.evaluate(() => { featureApp.playerState.currentTime = 12; featureApp.updatePlayerProgress(); });
        assert.equal(await page.$eval('#lyrics-content .is-active', el => el.textContent), 'Deuxième ligne');
        await page.$eval('#lyrics-offset', el => { el.value = '10'; el.dispatchEvent(new Event('input')); });
        assert.equal(await page.$eval('#lyrics-content .is-active', el => el.textContent), 'Première ligne');
        await page.evaluate(() => { featureApp.playerState.duration = 200; featureApp.renderLyrics(); });
        assert.equal(await page.$eval('#lyrics-sync', el => el.disabled), true);
        assert.equal(await page.$('#lyrics-content img'), null);
        assert.match(await page.$eval('#lyrics-content', el => el.textContent), /<img src=x>/);
        assert.equal(await page.evaluate(() => window.lyricsRequests), 1);
    } finally { await page.close(); }
});

test('Spotify lyrics use the extension bridge without any server lyrics fallback', { timeout: 15000 }, async t => {
    if (browserSetupError) return t.skip(`Browser test unavailable: ${browserSetupError.message}`);
    const page = await browser.newPage();
    try {
        await page.goto(baseUrl, { waitUntil: 'networkidle0' });
        const result = await page.evaluate(async () => {
            const { App } = await import(document.querySelector('script[type="module"]').src);
            let fallback = 0, missing = false;
            const actions = [];
            const id = 'A'.repeat(22);
            window.addEventListener('message', event => {
                const message = event.data;
                if (message?.source !== 'youplayer-app') return;
                actions.push(message.action);
                const data = message.action === 'status' ? { authenticated: true }
                    : missing ? { available: true, found: false }
                    : { available: true, found: true, source: 'Spotify', sourceUrl: `https://open.spotify.com/track/${id}`,
                        plainLyrics: 'Test <img src=x>', timedLines: [{ time: 1, text: 'Test <img src=x>' }] };
                window.postMessage({ source: 'youplayer-spotify-extension', requestId: message.requestId, ok: true, data }, location.origin);
            });
            App.currentUser = { id: 'spotify-lyrics-fixture', role: 'user' };
            App.apiFetch = async endpoint => {
                if (endpoint.startsWith('/lyrics?')) {
                    fallback++;
                    throw new Error('Backend lyrics must not be requested');
                }
                return endpoint === '/account_playback/restore' ? null : [];
            };
            App.showApp();
            App.playerState.duration = 180;
            App.playerState.currentTime = 2;
            App.updatePlaybackUi({ currentId: 0, current: { type: 'spotify', url: `https://open.spotify.com/track/${id}`,
                duration_ms: 180000, title: 'Test', artist: 'Artist' }, queue: [] });
            await App.loadLyrics();
            const synced = { source: App.lyricsData?.source, enabled: !App.lyricsSync.disabled,
                text: App.lyricsContent.textContent, images: App.lyricsContent.querySelectorAll('img').length,
                sourceUrl: App.lyricsSource.href, fallback };
            App.playerState.duration = 190;
            App.renderLyrics();
            const mismatched = App.lyricsSync.disabled;
            missing = true;
            App.lyricsData = null;
            await App.loadLyrics();
            return { synced, mismatched, actions, fallback, fallbackText: App.lyricsContent.textContent };
        });
        assert.equal(result.synced.source, 'Spotify');
        assert.equal(result.synced.enabled, true);
        assert.match(result.synced.text, /<img src=x>/);
        assert.equal(result.synced.images, 0);
        assert.equal(result.synced.sourceUrl, `https://open.spotify.com/track/${'A'.repeat(22)}`);
        assert.equal(result.synced.fallback, 0);
        assert.equal(result.mismatched, true);
        assert.ok(result.actions.includes('get-lyrics'));
        assert.equal(result.fallback, 0);
        assert.equal(result.fallbackText, '');
    } finally { await page.close(); }
});

test('YouTube search starts audio and resolves Spotify lyrics only when the lyrics panel opens', { timeout: 20000 }, async () => {
    if (browserSetupError) throw browserSetupError;
    const page = await browser.newPage();
    page.setDefaultTimeout(6000);
    const wav = Buffer.alloc(44 + 8000 * 180 * 2);
    wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4);
    wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28);
    wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
    wav.write('data', 36); wav.writeUInt32LE(wav.length - 44, 40);
    try {
        await page.coverage.startJSCoverage({ resetOnNavigation: false });
        await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
        await page.setRequestInterception(true);
        page.on('request', request => {
            if (new URL(request.url()).pathname === '/play/42') {
                const range = /bytes=(\d+)-(\d*)/.exec(request.headers().range || '');
                const start = range ? Number(range[1]) : 0;
                const end = range?.[2] ? Math.min(Number(range[2]), wav.length - 1) : wav.length - 1;
                return void request.respond({ status: range ? 206 : 200, contentType: 'audio/wav',
                    headers: { 'Accept-Ranges': 'bytes', 'Content-Length': String(end - start + 1),
                        ...(range ? { 'Content-Range': `bytes ${start}-${end}/${wav.length}` } : {}) },
                    body: wav.subarray(start, end + 1) });
            }
            if (request.url().startsWith(baseUrl) || /^(blob:|data:)/.test(request.url())) void request.continue();
            else void request.abort();
        });
        await page.goto(baseUrl, { waitUntil: 'networkidle0' });
        await page.evaluate(async () => {
            const { App } = await import(document.querySelector('script[type="module"]').src);
            window.youtubeLyricsApp = App;
            window.lyricsBridgeActions = [];
            const id = 'A'.repeat(22);
            window.addEventListener('message', event => {
                const message = event.data;
                if (message?.source !== 'youplayer-app') return;
                window.lyricsBridgeActions.push(message.action);
                const data = message.action === 'status' ? { authenticated: true }
                    : message.action === 'search' ? { tracks: { items: [
                        { id: 'B'.repeat(22), name: 'La lumière', artists: [{ name: 'Un autre artiste' }], duration_ms: 180000 },
                        { id, name: 'La lumière', artists: [{ name: 'Étoile' }], duration_ms: 180000 }
                    ] } }
                    : { available: true, found: true, timedLines: [{ time: 0, text: 'Première ligne' }, { time: 10, text: 'Deuxième ligne' }] };
                window.postMessage({ source: 'youplayer-spotify-extension', requestId: message.requestId, ok: true, data }, location.origin);
            });
            window.youtubeAudioUrl = `${location.origin}/play/42`;
            let selected;
            App.currentUser = { id: 'youtube-lyrics-user', role: 'user' };
            App.apiFetch = async (endpoint, method, body) => {
                if (endpoint === '/send_search_youtube') return { items: [{
                    id: { kind: 'youtube#video', videoId: 'chosen00001' },
                    snippet: { title: 'Étoile - La lumière (Clip Officiel)', channelTitle: 'Une chaîne de clips' }
                }] };
                if (endpoint === '/add_song_ecoute') {
                    selected = body.song;
                    return { currentId: null, current: null, queue: [selected] };
                }
                if (endpoint.startsWith('/next_song')) return { currentId: 42, current: selected, queue: [] };
                if (endpoint.startsWith('/play_status/')) return { status: 'ready', path: '/play/42' };
                return endpoint === '/account_playback/restore' ? null : [];
            };
            App.showApp();
            App.accountPlaybackReady = false;
            App.crossfade.setDuration(0);
            App.loadView('add_youtube');
            document.getElementById('query_yt').value = 'Étoile La lumière';
            await App.searchYoutube();
        });
        await page.click('.video-card .youtube-card-copy p');
        await page.waitForFunction(() => !youtubeLyricsApp.lecteur.paused && youtubeLyricsApp.playerState.duration === 180);
        assert.equal(await page.evaluate(() => lyricsBridgeActions.includes('search')), false);
        await page.click('#actual_song');
        await page.click('#lyrics-toggle');
        await page.waitForFunction(() => document.querySelector('#lyrics-content .is-active')?.textContent === 'Première ligne');
        assert.equal(await page.$eval('#lyrics-source', source => source.href), `https://open.spotify.com/track/${'A'.repeat(22)}`);
        assert.equal(await page.$eval('#lyrics-sync', input => input.disabled), false);
        const state = await page.evaluate(() => ({
            audio: youtubeLyricsApp.lecteur.currentSrc, expected: youtubeAudioUrl,
            track: youtubeLyricsApp.playerState.currentTrack.url, type: youtubeLyricsApp.playerState.currentTrack.type,
            playing: !youtubeLyricsApp.lecteur.paused, players: document.querySelectorAll('audio').length,
            searches: lyricsBridgeActions.filter(action => action === 'search').length
        }));
        assert.equal(state.audio, state.expected);
        assert.equal(state.track, 'https://www.youtube.com/watch?v=chosen00001');
        assert.equal(state.type, 'youtube');
        assert.equal(state.playing, true);
        assert.equal(state.players, 2);
        assert.equal(state.searches, 1);
        await page.evaluate(() => youtubeLyricsApp.seekPlayer(11));
        await page.waitForFunction(() => document.querySelector('#lyrics-content .is-active')?.textContent === 'Deuxième ligne');
        await page.click('#lyrics-toggle');
        await page.click('#lyrics-toggle');
        assert.equal(await page.evaluate(() => lyricsBridgeActions.filter(action => action === 'search').length), 1);
        const coverage = await page.coverage.stopJSCoverage();
        await writeFile('/tmp/youplayer-youtube-lyrics-browser-coverage.json', JSON.stringify(coverage.filter(entry => /\/(lyrics-view|client-utils|artist-view)\.js/.test(entry.url))));
    } finally { await page.close(); }
});

test('late YouTube to Spotify searches cannot request lyrics after a track change or logout', { timeout: 15000 }, async () => {
    if (browserSetupError) throw browserSetupError;
    const page = await browser.newPage();
    try {
        await page.goto(baseUrl, { waitUntil: 'networkidle0' });
        const result = await page.evaluate(async () => {
            const { App } = await import(document.querySelector('script[type="module"]').src);
            const { spotifyBrowserBridge } = await import('/spotify-browser-bridge.js');
            App.currentUser = { id: 'youtube-lyrics-race', role: 'user' };
            App.apiFetch = async endpoint => endpoint === '/account_playback/restore' ? null : [];
            App.showApp();
            const searches = [], lyrics = [];
            spotifyBrowserBridge.status = async () => ({ authenticated: true });
            spotifyBrowserBridge.search = () => new Promise(resolve => searches.push(resolve));
            spotifyBrowserBridge.getLyrics = async id => { lyrics.push(id); return { available: true, found: true, plainLyrics: id }; };
            const settle = () => new Promise(resolve => setTimeout(resolve, 0));
            const select = index => App.updatePlaybackUi({ currentId: index,
                current: { type: 'youtube', id: `chosen0000${index}`, title: 'Artiste - Titre' }, queue: [] });
            const response = letter => ({ tracks: { items: [{ id: letter.repeat(22), name: 'Titre', artists: [{ name: 'Artiste' }], duration_ms: 180000 }] } });
            select(0);
            App.lyricsPanel.hidden = false;
            const old = App.loadLyrics();
            await settle();
            select(1);
            await settle();
            searches[1](response('B'));
            await settle();
            searches[0](response('A'));
            await old;
            const text = App.lyricsContent.textContent;
            select(2);
            await settle();
            App.currentUser = null;
            App.showAuth();
            searches[2](response('C'));
            await settle();
            return { text, lyrics, afterLogout: App.lyricsContent.textContent, closed: App.lyricsPanel.hidden };
        });
        assert.equal(result.text, 'B'.repeat(22));
        assert.deepEqual(result.lyrics, ['B'.repeat(22)]);
        assert.equal(result.afterLogout, '');
        assert.equal(result.closed, true);
    } finally { await page.close(); }
});

test('late Spotify lyrics cannot replace another track or survive logout', { timeout: 15000 }, async t => {
    if (browserSetupError) return t.skip(`Browser test unavailable: ${browserSetupError.message}`);
    const page = await browser.newPage();
    try {
        await page.goto(baseUrl, { waitUntil: 'networkidle0' });
        const result = await page.evaluate(async () => {
            const { App } = await import(document.querySelector('script[type="module"]').src);
            const { spotifyBrowserBridge } = await import('/spotify-browser-bridge.js');
            App.currentUser = { id: 'lyrics-race', role: 'user' };
            App.apiFetch = async endpoint => endpoint === '/account_playback/restore' ? null : [];
            App.showApp();
            const pending = [];
            spotifyBrowserBridge.status = async () => ({ authenticated: true });
            spotifyBrowserBridge.getLyrics = () => new Promise(resolve => pending.push(resolve));
            const settle = () => new Promise(resolve => setTimeout(resolve, 0));
            const select = (index, letter) => App.updatePlaybackUi({ currentId: index,
                current: { type: 'spotify', url: `https://open.spotify.com/track/${letter.repeat(22)}`, title: letter, artist: 'Test' }, queue: [] });
            const response = name => ({ available: true, found: true, source: 'Spotify', plainLyrics: name, timedLines: [] });
            select(0, 'A');
            App.lyricsPanel.hidden = false;
            const old = App.loadLyrics();
            await settle();
            select(1, 'B');
            await settle();
            pending[1](response('nouveau'));
            await settle();
            pending[0](response('ancien'));
            await old;
            const text = App.lyricsContent.textContent;
            select(2, 'C');
            await settle();
            App.currentUser = null;
            App.showAuth();
            pending[2](response('troisieme'));
            await settle();
            return { text, afterLogout: App.lyricsContent.textContent, closed: App.lyricsPanel.hidden };
        });
        assert.equal(result.text, 'nouveau');
        assert.equal(result.afterLogout, '');
        assert.equal(result.closed, true);
    } finally { await page.close(); }
});

test('synced lyrics keep the current line centered from first to last without manual scrolling', { timeout: 20000 }, async t => {
    if (browserSetupError) return t.skip(`Browser test unavailable: ${browserSetupError.message}`);
    const context = await browser.createBrowserContext();
    const page = await context.newPage();
    const expectCentered = async index => {
        await page.waitForFunction(index => {
            const content = document.getElementById('lyrics-content');
            const line = content.querySelector('[aria-current="true"]');
            if (!line || window.scrollLyricsApp.lyricsActiveLine !== index) return false;
            const box = content.getBoundingClientRect(), active = line.getBoundingClientRect();
            return Math.abs(active.top + active.height / 2 - box.top - content.clientTop - content.clientHeight / 2) <= 2
                && box.top >= 0 && box.bottom <= innerHeight + 1;
        }, { timeout: 3000 }, index);
    };
    try {
        await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
        await page.goto(baseUrl, { waitUntil: 'networkidle0' });
        await page.evaluate(async () => {
            const { App } = await import(document.querySelector('script[type="module"]').src);
            const { spotifyBrowserBridge } = await import('/spotify-browser-bridge.js');
            window.scrollLyricsApp = App;
            App.currentUser = { id: 'lyrics-scroll-fixture', role: 'user' };
            App.apiFetch = async endpoint => {
                if (endpoint === '/account_playback/restore') return null;
                if (endpoint === '/liked_tracks') return { items: [] };
                return [];
            };
            spotifyBrowserBridge.status = async () => ({ authenticated: true });
            spotifyBrowserBridge.getLyrics = async () => ({
                available: true, found: true, source: 'Spotify', sourceUrl: `https://open.spotify.com/track/${'A'.repeat(22)}`,
                timedLines: Array.from({ length: 24 }, (_, index) => ({ time: index * 5,
                    text: index % 5 === 0 ? `Ligne ${index} suffisamment longue pour revenir à la ligne sur un petit écran` : `Ligne ${index}` }))
            });
            App.showApp();
            App.playerState.duration = 180;
            App.playerState.currentTime = 1;
            App.updatePlaybackUi({ currentId: 0, current: { type: 'spotify', url: `https://open.spotify.com/track/${'A'.repeat(22)}`, duration_ms: 180000, title: 'Titre de test', artist: 'Artiste de test' }, queue: [] });
            App.openNowPlaying();
        });
        await page.click('#lyrics-toggle');
        await expectCentered(0);
        assert.ok(await page.$eval('#lyrics-content', content => content.scrollTop > 0), 'even the first line has room above it');
        const overlayScroll = await page.$eval('#now-playing-overlay', overlay => overlay.scrollTop);
        for (const index of [10, 23, 3]) {
            await page.evaluate(index => { window.scrollLyricsApp.playerState.currentTime = index * 5 + 1; window.scrollLyricsApp.updatePlayerProgress(); }, index);
            await expectCentered(index);
            assert.ok(Math.abs(await page.$eval('#now-playing-overlay', overlay => overlay.scrollTop) - overlayScroll) <= 1, 'only the lyrics viewport follows each line');
        }
        for (const viewport of [{ width: 320, height: 700 }, { width: 1200, height: 900 }, { width: 844, height: 390 }]) {
            await page.setViewport({ ...viewport, isMobile: true, hasTouch: true });
            await expectCentered(3);
            assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        }
        await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
        await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
        await page.evaluate(() => { window.scrollLyricsApp.playerState.currentTime = 116; window.scrollLyricsApp.updatePlayerProgress(); });
        await expectCentered(23);
        await page.evaluate(() => {
            const App = window.scrollLyricsApp;
            App.closeNowPlaying();
            App.playerState.currentTime = 36;
            App.updatePlayerProgress();
            App.openNowPlaying();
        });
        await expectCentered(7);
        await page.screenshot({ path: '/tmp/youplayer-lyrics-centered-mobile.png' });
        await page.evaluate(() => {
            const App = window.scrollLyricsApp;
            App.lyricsData = { available: true, found: true, source: 'Spotify', plainLyrics: 'Texte seul sans horodatages' };
            App.lyricsLines = [];
            App.renderLyrics();
        });
        assert.equal(await page.$eval('#lyrics-content', content => content.classList.contains('is-synced')), false);
        assert.equal(await page.$('#lyrics-content [aria-current]'), null);
        assert.equal(await page.$eval('#lyrics-content', content => content.textContent), 'Texte seul sans horodatages');
    } finally { await context.close(); }
});

test('SoundCloud covers: bounded square cards, real persist chain, legacy preview backfill', { timeout: 45000 }, async t => {
	if (browserSetupError) return t.skip(`Browser test unavailable: ${browserSetupError.message}`);
	const context = await browser.createBrowserContext();
	const originalFetch = globalThis.fetch;
	try {
		const store = app.locals.youplayerStore;
		const user = await store.createUser({ pseudo: 'sc-cover-e2e', password: 'synthetic-sc-cover-password' });
		const cdnCover = 'https://i1.sndcdn.com/artworks-sc-cover-e2e.jpg';
		await store.appendPlaylistItems(user.id, 'sc-e2e-new.json', []);
		await store.appendPlaylistItems(user.id, 'sc-e2e-legacy.json', {
			type: 'soundcloud', title: 'E2E Legacy', artist: 'JuL',
			url: 'https://soundcloud.com/jul/e2e-legacy', albumCoverURL: ''
		});

		// Le serveur résout l'oEmbed de l'ancien titre sans réseau réel.
		globalThis.fetch = async (url, ...args) => {
			if (String(url).startsWith('https://soundcloud.com/oembed')) {
				return Response.json({ thumbnail_url: cdnCover });
			}
			return originalFetch(url, ...args);
		};

		const page = await context.newPage();
		page.setDefaultTimeout(10000);
		const pngCover = Buffer.from(
			'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
		const origin = new URL(baseUrl).origin;
		await page.setRequestInterception(true);
		page.on('request', request => {
			const url = new URL(request.url());
			if (url.pathname === '/soundcloud/status' && request.method() === 'GET') {
				return void request.respond({ status: 200, contentType: 'application/json',
					body: JSON.stringify({ enabled: true, mode: 'web', downloadEnabled: true }) });
			}
			if (url.pathname === '/soundcloud/search' && request.method() === 'POST') {
				return void request.respond({ status: 200, contentType: 'application/json',
					body: JSON.stringify({ tracks: [{
						title: 'E2E fresh', artist: 'JuL',
						url: 'https://soundcloud.com/jul/e2e-fresh', artwork: cdnCover
					}], source: 'web' }) });
			}
			if (url.href === cdnCover) {
				return void request.respond({ status: 200, contentType: 'image/png', body: pngCover });
			}
			if (url.origin === origin || /^(blob:|data:)/.test(request.url())) return void request.continue();
			return void request.abort();
		});

		await page.goto(baseUrl, { waitUntil: 'networkidle0' });
		await page.evaluate(async ({ pseudo, password }) => {
			const response = await fetch('/auth/login', { method: 'POST',
				headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pseudo, password }) });
			if (!response.ok) throw new Error('Synthetic login failed');
		}, { pseudo: 'sc-cover-e2e', password: 'synthetic-sc-cover-password' });
		await page.reload({ waitUntil: 'networkidle0' });

		// Onglet SoundCloud : recherche fictive, pochette carrée bornée sur la carte.
		await page.evaluate(async () => {
			const { App } = await import(document.querySelector('script[type="module"]').src);
			window.scCoverApp = App;
			await App.loadView('add_soundcloud');
			await App.openSoundCloudTab();
			document.getElementById('query_sc').value = 'e2e';
			await App.searchSoundCloud();
		});
		const coverHandle = await page.waitForFunction(() => {
			const image = document.querySelector('.soundcloud-card .soundcloud-artwork');
			return image && image.src;
		});
		assert.equal(await coverHandle.jsonValue(), cdnCover, 'the real card shows the genuine cover');
		const box = await page.$eval('.soundcloud-card .soundcloud-artwork', image => {
			const rect = image.getBoundingClientRect();
			return { width: rect.width, height: rect.height };
		});
		assert.ok(box.width > 0, 'the card cover renders with layout');
		assert.ok(box.height <= 128, `the card visual stays bounded (saw ${box.height}px)`);
		assert.ok(box.height > 0, 'the card visual renders with height');

		// Chaîne réelle du nouveau titre : modal, ajout, JSON persisté.
		// Le bouton ⋯ porte `.soundcloud-options` (le ▶ partage la dimension
		// de `.youtube-options` — cibler le vrai menu).
		await page.click('.soundcloud-card .soundcloud-options');
		await page.waitForSelector('.song-action-menu [data-action="add"]');
		await page.click('.song-action-menu [data-action="add"]');
		await page.waitForSelector('#modal-playlist-select option[value="sc-e2e-new.json"]');
		await page.select('#modal-playlist-select', 'sc-e2e-new.json');
		await page.click('#btn-modal-add-existing');
		await page.waitForFunction(() => document.getElementById('playlist-modal').style.display === 'none');
		let persistedCover = '';
		for (let attempt = 0; attempt < 50 && !persistedCover; attempt++) {
			const items = await store.getPlaylistItems(user.id, 'sc-e2e-new.json');
			persistedCover = items[0]?.albumCoverURL || '';
			if (!persistedCover) await new Promise(resolve => setTimeout(resolve, 100));
		}
		assert.equal(persistedCover, cdnCover,
			'the whole card → modal → /update_playlist chain persisted the public cover');

		// Consultation de l'aperçu : l'ancien titre reçoit sa pochette, ciblé.
		await page.evaluate(async () => {
			const App = window.scCoverApp;
			await App.openPlaylistPreview({ name: 'sc-e2e-legacy.json', title: 'sc-e2e-legacy' });
		});
		await page.waitForFunction(expected => {
			const image = document.querySelector('#playlist-preview-list [data-preview-index="0"] img.queue-cover');
			return image && image.src === expected;
		}, { timeout: 8000 }, cdnCover);
		let legacyCover = '';
		for (let attempt = 0; attempt < 50 && !legacyCover; attempt++) {
			const items = await store.getPlaylistItems(user.id, 'sc-e2e-legacy.json');
			legacyCover = items[0]?.albumCoverURL || '';
			if (!legacyCover) await new Promise(resolve => setTimeout(resolve, 100));
		}
		assert.equal(legacyCover, cdnCover, 'the legacy preview consultation completed its cover in the JSON');
	} finally {
		globalThis.fetch = originalFetch;
		await context.close();
	}
});
