import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execute = promisify(execFile);
test('Bash entrypoint uses the bundled executable, prompts without env and preserves existing configuration', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'youplayer-installer-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.copyFile(new URL('../../youplayer', import.meta.url), path.join(root, 'youplayer'));
  const bin = path.join(root, 'bin');
  await fs.mkdir(bin);
  const calls = path.join(root, 'calls');
  const tools = path.join(root, 'tools');
  await fs.mkdir(tools);
  for (const tool of ['systemctl', 'loginctl', 'podman', 'podman-compose', 'docker']) {
    await fs.writeFile(path.join(tools, tool), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  }
  for (const arch of ['amd64', 'arm64']) await fs.writeFile(path.join(bin, `youplayer-host-linux-${arch}`),
    '#!/bin/sh\nprintf "%s\\n" "$1 $2" >> "$INSTALLER_CALLS"\n', { mode: 0o700 });
  const options = { cwd: os.tmpdir(), env: { ...process.env, PATH: `${tools}:${process.env.PATH}`, INSTALLER_CALLS: calls } };
  const { stdout: checked } = await execute('bash', [path.join(root, 'youplayer'), 'check', 'docker'], options);
  assert.match(checked, /Prérequis de la release vérifiés/);
  assert.equal(await fs.readFile(calls, 'utf8'), 'check docker\n');
  await fs.writeFile(calls, '');
  await assert.rejects(execute('bash', [path.join(root, 'youplayer'), 'podman'], options), error => {
    assert.match(error.stderr, /terminal interactif/);
    return error.code === 1;
  });
  assert.equal(await fs.readFile(calls, 'utf8'), 'check podman\n');
  await fs.writeFile(path.join(root, '.env'), 'synthetic', { mode: 0o600 });
  await fs.writeFile(calls, '');
  const { stderr } = await execute('bash', [path.join(root, 'youplayer'), 'docker'], {
    ...options, env: { ...options.env, YOUPLAYER_INSTALL_DEBUG: '1' }
  });
  assert.match(stderr, /\[install\] Vérification des prérequis/);
  assert.match(stderr, /\[install\] Démarrage avec la configuration existante/);
  assert.doesNotMatch(stderr, /synthetic/);
  assert.equal(await fs.readFile(calls, 'utf8'), 'check docker\ninstall docker\n');
  assert.equal(await fs.readFile(path.join(root, '.env'), 'utf8'), 'synthetic');
  await fs.writeFile(calls, '');
  await fs.rm(path.join(root, '.env'));
  await execute('bash', [path.join(root, 'youplayer'), 'stop'], options);
  await execute('bash', [path.join(root, 'youplayer'), 'uninstall'], options);
  assert.equal(await fs.readFile(calls, 'utf8'), 'stop \nuninstall \n');
  await fs.rm(bin, { recursive: true });
  await assert.rejects(execute('bash', [path.join(root, 'youplayer')], options), error => {
    assert.match(error.stderr, /youplayer-install.tar.gz/); return error.code === 1;
  });
});

test('preflight reports a missing dependency without starting the host installer', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'youplayer-preflight-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin');
  await fs.mkdir(bin);
  await fs.copyFile(new URL('../../youplayer', import.meta.url), path.join(root, 'youplayer'));
  for (const arch of ['amd64', 'arm64']) {
    await fs.writeFile(path.join(bin, `youplayer-host-linux-${arch}`),
      '#!/bin/sh\necho host-started >> "$INSTALLER_CALLS"\n', { mode: 0o700 });
  }
  const tools = path.join(root, 'tools');
  await fs.mkdir(tools);
  for (const tool of ['uname', 'dirname', 'systemctl', 'loginctl', 'podman']) {
    const source = tool === 'uname' ? '#!/bin/sh\necho x86_64\n' :
      tool === 'dirname' ? '#!/bin/sh\necho "${2%/*}"\n' : '#!/bin/sh\nexit 0\n';
    await fs.writeFile(path.join(tools, tool), source, { mode: 0o700 });
  }
  const calls = path.join(root, 'calls');
  await assert.rejects(execute('/bin/bash', [path.join(root, 'youplayer'), 'podman'], {
    env: { PATH: tools, INSTALLER_CALLS: calls }
  }), error => {
    assert.match(error.stderr, /Prérequis manquant : podman-compose/);
    return error.code === 1;
  });
  await assert.rejects(fs.stat(calls), { code: 'ENOENT' });
});
