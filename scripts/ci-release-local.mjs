// CI locale de release de test : construit les images et le binaire hôte en
// mode preview, puis fabrique un ZIP installable — sans installer, sans
// registre externe, sans clé officielle et sans écrire dans le dépôt.
//
//   node scripts/ci-release-local.mjs docker CHEMIN.zip
//   node scripts/ci-release-local.mjs podman CHEMIN.zip
//
// Prérequis : moteur docker/podman, Go (YOUPLAYER_GO ou go dans PATH), git,
// tar et python3. Réseau requis si absent du moteur : images de base
// (node, nginx, redis), dépendances npm du backend et binaire yt-dlp.
import { promises as fs, createReadStream } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL, fileURLToPath } from 'node:url';

const execFileImpl = promisify(execFile);
const registryHost = 'localhost/youplayer-preview';
const version = 'v0.0.0';

const die = (message) => { console.error(message); process.exit(1); };

async function run(program, args, options = {}) {
	const { stdout } = await execFileImpl(program, args, { maxBuffer: 16 * 1024 * 1024, ...options });
	return stdout;
}

async function fileDigest(file) {
	const hash = createHash('sha256');
	await new Promise((resolve, reject) => {
		createReadStream(file).on('data', chunk => hash.update(chunk))
			.on('end', resolve).on('error', reject);
	});
	return hash.digest('hex');
}

const [engine, destination] = process.argv.slice(2);
if (!['docker', 'podman'].includes(engine)) die('Usage : node scripts/ci-release-local.mjs [docker|podman] CHEMIN.zip');
if (!destination) die('CHEMIN.zip du ZIP de test attendu.');
const output = path.resolve(destination);
if (!output.endsWith('.zip')) die('La sortie doit être un fichier .zip.');
// Aucune sortie partielle : la destination ne doit pas exister avant le travail.
try {
	await fs.access(output);
	die(`Refusé : ${output} existe déjà ; choisir un nom neuf plutôt que d'écraser.`);
} catch (error) {
	if (error.code !== 'ENOENT') die(`Destination inaccessible : ${error.message}`);
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const goBinary = process.env.YOUPLAYER_GO || 'go';
if (process.platform !== 'linux') die('La release de test est produite pour Linux uniquement.');
const goarch = ({ x64: 'amd64', arm64: 'arm64' })[process.arch];
if (!goarch) die(`Architecture Node non prise en charge : ${process.arch} (AMD64 ou ARM64 requis).`);

async function main() {
	for (const tool of [engine, goBinary, 'git', 'tar', 'python3']) {
		try {
			await run(tool, ['--version']).catch(() => run(tool, ['version']));
		} catch { die(`Prérequis manquant : ${tool} est introuvable dans PATH.`); }
	}
	// Tests Go normaux avant toute construction.
	await run(goBinary, ['test', './...'], { cwd: path.join(root, 'host') });
	const commit = (await run('git', ['rev-parse', 'HEAD'], { cwd: root })).trim();
	if (!/^[a-f0-9]{40}$/.test(commit)) die('commit Git inattendu.');

	// Staging dans le même système de fichiers que la sortie : publication
	// par lien dur, exclusive, sans ZIP partiel visible.
	await fs.mkdir(path.dirname(output), { recursive: true });
	const stage = await fs.mkdtemp(path.join(path.dirname(output), '.youplayer-local-'));
	try {
		console.log('Construction des images backend et frontend…');
		const binDir = path.join(stage, 'bin');
		await fs.mkdir(binDir, { recursive: true });

		// Images : build natif → identifiant natif (iidfile) → tag immuable
		// localhost/youplayer-preview-<service>:<64 hex>.
		const ids = {};
		for (const [service, dockerfile, context] of [
			['backend', 'Dockerfile.backend', path.join(root, 'src')],
			['frontend', 'Dockerfile.frontend', root]
		]) {
			const iidFile = path.join(stage, `iid-${service}`);
			await run(engine, ['build', '--iidfile', iidFile,
				'--build-arg', `YOUPLAYER_BUILD_COMMIT=${commit}`,
				'-f', path.join(root, dockerfile), context]);
			let id = (await fs.readFile(iidFile, 'utf8')).trim();
			id = id.replace(/^sha256:/, '');
			if (!/^[a-f0-9]{64}$/.test(id)) throw new Error(`Identifiant d'image ${service} inattendu : ${id}`);
			ids[service] = id;
			await run(engine, ['tag', id, `${registryHost}-${service}:${id}`]);
		}

		// Binaire hôte natif en mode preview, déposé dans le staging
		// (bin/ et dist/ du dépôt ne sont jamais créés ni remplacés).
		console.log('Compilation du binaire hôte…');
		await run(goBinary, ['build', '-tags', 'youplayer_release_preview', '-trimpath',
			'-ldflags=-s -w', '-o', path.join(binDir, `youplayer-host-linux-${goarch}`), '.'],
			{ cwd: path.join(root, 'host'), env: { ...process.env, CGO_ENABLED: '0', GOOS: 'linux', GOARCH: goarch } });

		// Clé ed25519 jetable en mémoire uniquement : la publique seule part
		// dans l'archive, la privée ne quitte jamais ce processus.
		const { publicKey, privateKey } = generateKeyPairSync('ed25519');
		const publicPem = publicKey.export({ type: 'spki', format: 'pem' });

		// Compose de test : port loopback 18443 en copie modifiée, jamais le
		// compose original.
		const compose = await fs.readFile(path.join(root, 'docker-compose.release.yml'), 'utf8');
		const previewPort = /^([ \t]*-[ \t]+)"8443:443"[ \t]*$/m;
		if (!previewPort.test(compose)) throw new Error('Mapping 8443:443 absent du docker-compose.release.yml : arrêt sans publication.');
		const composeTest = compose.replace(previewPort, '$1"127.0.0.1:18443:443"');
		if (!composeTest.includes('127.0.0.1:18443:443')) throw new Error('Le remapping du port 18443 a échoué.');

		// Manifeste et signature (clé jetable en mémoire uniquement) :
		// plateforme native seule, identifiants d'images immuables.
		const platforms = { [`linux/${goarch}`]: {
			backend: `${registryHost}-backend:${ids.backend}`,
			frontend: `${registryHost}-frontend:${ids.frontend}`
		} };
		const manifest = { schema: 3, contract: 1, dataVersion: 1, rollbackCompatible: true,
			version, commit, sequence: 1, platforms };
		const bytes = Buffer.from(JSON.stringify(manifest));
		const envelope = { payload: bytes.toString('base64'), signature: sign(null, bytes, privateKey).toString('base64') };

		// Contenu de l'archive d'installation : jamais de clé ni de binaire
		// copiés depuis le clone — ils sont générés dans le staging.
		const copied = ['youplayer', 'INSTALL.md', 'UPDATES.md', 'LICENSE'];
		for (const file of copied) {
			await fs.copyFile(path.join(root, file), path.join(stage, file));
			await fs.chmod(path.join(stage, file), file === 'youplayer' ? 0o755 : 0o644);
		}
		await fs.mkdir(path.join(stage, 'keys'));
		await fs.writeFile(path.join(stage, 'keys/release-public-key.pem'), publicPem, { mode: 0o644 });
		await fs.chmod(path.join(stage, 'bin', `youplayer-host-linux-${goarch}`), 0o755);
		await fs.writeFile(path.join(stage, 'docker-compose.release.yml'), composeTest);
		await fs.writeFile(path.join(stage, 'youplayer-release.json'), JSON.stringify(envelope) + '\n');

		const installTar = path.join(stage, 'youplayer-install.tar.gz');
		await run('tar', ['-czf', installTar, '-C', stage,
			...copied, 'keys/release-public-key.pem', `bin/youplayer-host-linux-${goarch}`,
			'docker-compose.release.yml', 'youplayer-release.json']);

		const imagesTar = path.join(stage, 'youplayer-images.tar');
		const imageRefs = [`localhost/youplayer-preview-backend:${ids.backend}`,
			`localhost/youplayer-preview-frontend:${ids.frontend}`];
		if (engine === 'podman') {
			await run(engine, ['save', '--format', 'docker-archive', '--multi-image-archive', '-o', imagesTar, ...imageRefs]);
		} else {
			await run(engine, ['save', '-o', imagesTar, ...imageRefs]);
		}

		const sums = [];
		for (const file of ['youplayer-install.tar.gz', 'youplayer-images.tar']) {
			sums.push(`${await fileDigest(path.join(stage, file))}  ${file}`);
		}
		await fs.writeFile(path.join(stage, 'SHA256SUMS'), sums.join('\n') + '\n');

		// ZIP final : assemblé dans le staging (chemins relatifs), puis
		// publié par lien dur dans le même système de fichiers — aucun
		// ZIP partiel n'apparaît et aucun remplacement n'a lieu.
		console.log('Assemblage du ZIP de test…');
		const zipStage = path.join(stage, 'youplayer-local-test.zip');
		await run('python3', ['-m', 'zipfile', '-c', zipStage,
			'youplayer-install.tar.gz', 'youplayer-images.tar', 'youplayer-release.json', 'SHA256SUMS'],
			{ cwd: stage });
		await fs.link(zipStage, output);

		console.log(`ZIP de test prêt : ${output}`);
		console.log('Sans installation : extraire, vérifier les sommes, charger youplayer-images.tar puis ./youplayer [docker|podman].');
	} finally {
		await fs.rm(stage, { recursive: true, force: true });
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
	main().catch(error => { console.error(error?.message || error); process.exit(1); });
}
