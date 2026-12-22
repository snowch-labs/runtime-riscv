// SPDX-License-Identifier: MIT
// node verify-sources.mjs [DOWNLOADS]
// Checks each downloaded archive with its publisher: the signature against the
// key fingerprint in sources.json, and the publisher's checksum where there is one.
// Needs gpg, gpgv, curl and xz, and Ubuntu's archive keyring for the files from Ubuntu.
import {execFileSync, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const here = new URL('.', import.meta.url).pathname, folder = process.argv[2] ?? path.join(here, '../../downloads');
const {sources} = JSON.parse(fs.readFileSync(path.join(here, '../sources.json')));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-')), big = {maxBuffer: 1 << 30};
const get = url => { const to = path.join(temp, createHash('sha256').update(url).digest('hex')); if (!fs.existsSync(to)) execFileSync('curl', ['-fsSL', '--retry', '8', '--retry-all-errors', '--retry-delay', '15', '-o', to, url], {stdio: ['ignore', 'ignore', 'pipe']}); return to; };
const gpg = args => spawnSync('gpg', ['--homedir', temp, '--batch', '--status-fd', '1', ...args], big);
const signed = (s, file) => {
  const {url, key, fingerprint} = s.signature;
  gpg(['--import', get(key)]);
  // kernel.org signs the archive before it is compressed.
  const done = url.endsWith('.tar.sign') ?
    spawnSync('bash', ['-o', 'pipefail', '-c', 'xz -dc "$1" | gpg --homedir "$2" --batch --status-fd 1 --verify "$3" -', 'verify', file, temp, get(url)], big) :
    gpg(['--verify', get(url), file]);
  return done.stdout.toString().split('\n').some(line => line.startsWith('[GNUPG:] VALIDSIG ' + fingerprint));
};
const indexes = {};
const inUbuntu = s => {
  if (!indexes[s.index]) {
    const [suite, part] = s.index.split('/'), ubuntu = `http://archive.ubuntu.com/ubuntu/dists/${suite}/`;
    const release = path.join(temp, 'Release-' + suite);
    execFileSync('gpgv', ['--keyring', '/usr/share/keyrings/ubuntu-archive-keyring.gpg', '-o', release, get(ubuntu + 'InRelease')], {stdio: 'ignore'});
    const list = get(`${ubuntu}${part}/source/Sources.xz`), sum = createHash('sha256').update(fs.readFileSync(list)).digest('hex');
    if (!new RegExp(`^ ${sum} +\\d+ ${part}/source/Sources\\.xz$`, 'm').test(fs.readFileSync(release, 'utf8'))) throw Error('Ubuntu\'s index does not match its signed Release file.');
    indexes[s.index] = execFileSync('xz', ['-dc', '--format=xz', list], big).toString();
  }
  return indexes[s.index].includes(` ${s.sha256} ${s.size} ${s.file}\n`);
};
let bad = 0;
try {
  for (const s of sources) {
    const file = path.join(folder, s.file);
    let said;
    if (createHash('sha256').update(fs.readFileSync(file)).digest('hex') !== s.sha256) said = 'WRONG: not the pinned file';
    else try {
      if (s.checksums && !fs.readFileSync(get(s.checksums), 'utf8').includes(`${s.sha256}  ${s.file}\n`)) said = 'WRONG: not in the publisher\'s list of checksums';
      else if (s.signature) said = signed(s, file) ? 'signature is good' + (s.checksums ? ', and the published checksum matches' : '') : 'WRONG: no good signature';
      else if (s.url.startsWith('http://archive.ubuntu.com/')) said = inUbuntu(s) ? 'matches Ubuntu\'s signed index' : 'not in Ubuntu\'s index today: it lists only the newest version';
      else said = 'NOT checked: the publisher gives no checksum or signature';
    } catch (error) { said = 'could not check: ' + error.message.split('\n')[0]; bad++; }
    if (said.startsWith('WRONG')) bad++;
    console.log(`${s.file}: ${said}`);
  }
} finally { fs.rmSync(temp, {recursive: true, force: true}); }
process.exitCode = bad ? 1 : 0;
