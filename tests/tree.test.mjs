// SPDX-License-Identifier: MIT
// node --test tests/tree.test.mjs: what may be in git, and whether the lists agree. Needs no build.
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
const root = new URL('..', import.meta.url), at = name => new URL(name, root);
const files = execFileSync('git', ['ls-files', '-z'], {cwd: root}).toString().split('\0').filter(Boolean);
const {sources} = JSON.parse(fs.readFileSync(at('runtime/sources.json')));
const {components, sources: own} = JSON.parse(fs.readFileSync(at('release/components.json')));
// The name of a source file on the release: GitHub replaces a ~ by a dot.
const asset = name => name.replaceAll('~', '.');

// The MIT text of a release is this repository's own LICENSE.
const place = name => name === 'MIT.txt' ? 'LICENSE' : 'licences/' + name;

test('git holds only small text files', () => {
  assert.ok(files.length > 20);
  for (const name of files) {
    const bytes = fs.readFileSync(at(name));
    assert.ok(!bytes.includes(0), name + ' is not text');
    assert.ok(bytes.length < 200000, name + ' is too big');
    assert.doesNotMatch(name, /\.(wasm|gz|xz|bz2|bin|elf|o|a|cpio|img)$/);
  }
});
test('every source has a publisher\'s address, a hash and a word on how it was checked', () => {
  for (const s of sources) {
    assert.match(s.sha256, /^[0-9a-f]{64}$/); assert.ok(s.size > 0 && s.url && s.licence && s.confirmed, s.file);
    assert.ok(['signature', 'checksum', 'no'].includes(s.verified), s.file);
    for (const text of s.licences) assert.ok(files.includes(place(text)), text);
  }
});
test('every source file belongs to a component, with its licence texts', () => {
  const names = [...sources.map(s => asset(s.file)), ...Object.keys(own)];
  assert.equal(new Set(names).size, names.length);
  assert.deepEqual([...new Set(components.flatMap(c => c.source))].sort(), [...names].sort());
  for (const s of sources) {
    const notices = components.filter(c => c.source.includes(asset(s.file))).flatMap(c => c.notices);
    for (const text of s.licences) assert.ok(notices.includes('licences/' + text), `${s.file}: ${text}`);
  }
});
test('a broken download does not stay, and a wrong file is fetched again', () => {
  const temp = fs.mkdtempSync(os.tmpdir() + '/fetch-');
  try {
    fs.writeFileSync(temp + '/there', 'right'); fs.writeFileSync(temp + '/file', 'half');
    const get = (sum, url) => execFileSync('bash', [fileURLToPath(at('runtime/tools/fetch.sh')), temp + '/file', sum, url], {stdio: 'pipe'});
    const right = createHash('sha256').update('right').digest('hex');
    assert.throws(() => get('0'.repeat(64), 'file://' + temp + '/there'), /pinned/);
    assert.deepEqual(fs.readdirSync(temp).sort(), ['file', 'there']);
    get(right, 'file://' + temp + '/there');
    assert.equal(fs.readFileSync(temp + '/file', 'utf8'), 'right');
    get(right, 'file://' + temp + '/gone');            // nothing to fetch any more
    fs.rmSync(temp + '/file');
    fs.writeFileSync(temp + '/other', 'other');         // the first address has another file: the second is tried
    execFileSync('bash', [fileURLToPath(at('runtime/tools/fetch.sh')), temp + '/file', right, 'file://' + temp + '/other', 'file://' + temp + '/there'], {stdio: 'pipe'});
    assert.equal(fs.readFileSync(temp + '/file', 'utf8'), 'right');
  } finally { fs.rmSync(temp, {recursive: true}); }
});
test('every licence text belongs to a component', () => {
  assert.deepEqual([...new Set(components.flatMap(c => c.notices))].map(name => place(name.slice('licences/'.length))).sort(),
    files.filter(name => name.startsWith('licences/') || name === 'LICENSE').sort());
});
test('the pinned compiler and Emscripten are the ones whose source is published', () => {
  const pins = Object.fromEntries(fs.readFileSync(at('runtime/tools/versions.txt'), 'utf8').split('\n').filter(line => /^[^#]/.test(line)).map(line => line.split(' ')));
  const version = file => sources.find(s => file.test(s.file)).version, published = version(/^gcc-13_.*\.dsc$/);
  for (const name of ['gcc-13-riscv64-linux-gnu', 'libgcc-13-dev-riscv64-cross']) assert.equal(pins[name], published + 'cross1', name);
  const emscripten = version(/^emscripten_.*\.dsc$/);
  assert.equal(pins.emscripten, emscripten);
  assert.ok(sources.some(s => s.file === `emscripten_${emscripten}.dsc`));
});
test('the build uses plain paths, however the folder is given', () => {
  const temp = fs.realpathSync(fs.mkdtempSync(os.tmpdir() + '/plain-'));
  try {
    fs.mkdirSync(temp + '/a'); fs.symlinkSync(temp + '/a', temp + '/link');
    const where = BUILD => execFileSync('bash', [fileURLToPath(at('runtime/build.sh')), 'where'], {stdio: 'pipe', env: {...process.env, BUILD, DOWNLOADS: temp + '/d', OUT: temp + '/o'}}).toString();
    for (const given of ['/a', '/a/../a', '/link', '/./a/']) assert.match(where(temp + given), new RegExp(`^build ${temp}/a\n`), given);
    assert.throws(() => where(temp + '/with space'));
  } finally { fs.rmSync(temp, {recursive: true}); }
});
test('the workflows pin their actions, and a job may write only where it must', () => {
  const allowed = {
    'checks.yml': [], 'release.yml': ['publish: attestations', 'publish: contents', 'publish: id-token'],
    'pages.yml': ['deploy: id-token', 'deploy: pages'], 'weekly.yml': ['report: actions', 'report: issues']};
  assert.deepEqual(files.filter(name => name.startsWith('.github/workflows/')).map(name => name.slice(18)).sort(), Object.keys(allowed).sort());
  for (const [name, writes] of Object.entries(allowed)) {
    const text = fs.readFileSync(at('.github/workflows/' + name), 'utf8');
    assert.match(text, name === 'checks.yml' ? /^permissions:\n  contents: read\n/m : /^permissions: \{\}\n/m);
    for (const [, use] of text.matchAll(/uses: (\S+)/g)) assert.match(use, /@[0-9a-f]{40}$/);
    const found = [];
    let job;
    for (const line of text.slice(text.indexOf('\njobs:')).split('\n')) {
      job = line.match(/^  ([\w-]+):$/)?.[1] ?? job;
      const write = line.match(/^      ([\w-]+): write$/)?.[1];
      if (write) found.push(`${job}: ${write}`);
    }
    assert.deepEqual(found.sort(), writes);
    assert.doesNotMatch(text, /write-all|pull_request_target|secrets\./);
    if (name === 'release.yml') assert.doesNotMatch(text, /ALLOW_OTHER_TOOLS:/);
    assert.equal(text.includes('id-token') && name === 'checks.yml', false);
  }
});

test('a release builds the machine again, and stops when a byte differs', () => {
  const text = fs.readFileSync(at('.github/workflows/release.yml'), 'utf8');
  const build = text.slice(text.indexOf('\n  build:\n'), text.indexOf('\n  publish:\n'));
  // Built from source, then compared, and only then made into release files. Nothing may skip the comparison.
  const order = ['run: runtime/build.sh\n', 'run: node runtime/tools/assets.mjs --compare\n', 'tools/release/make.py release '].map(step => build.indexOf(step));
  assert.ok(order[0] > 0 && order[0] < order[1] && order[1] < order[2], String(order));
  assert.doesNotMatch(build, /continue-on-error|actions\/cache|\|\|/);
  assert.match(text, /^    needs: \[plan, build\]\n/m);

  const copy = fs.mkdtempSync(os.tmpdir() + '/compare-');
  try {
    for (const folder of ['runtime/tools', 'release', 'out/runtime']) fs.mkdirSync(`${copy}/${folder}`, {recursive: true});
    fs.copyFileSync(at('runtime/tools/assets.mjs'), copy + '/runtime/tools/assets.mjs');
    const names = ['rvemu.mjs', 'rvemu.wasm', 'machine.json', 'machine.gz'], run = (...args) => execFileSync('node', [copy + '/runtime/tools/assets.mjs', ...args], {stdio: 'pipe'}).toString();
    for (const name of names) fs.writeFileSync(`${copy}/out/runtime/${name}`, name);
    run();
    assert.match(run('--compare'), /All built files are the listed ones/);
    for (const name of names) {
      fs.writeFileSync(`${copy}/out/runtime/${name}`, name + '!');
      assert.throws(() => run('--compare'), error => error.status === 1 && error.stdout.toString().startsWith(name + ' differs'));
      fs.writeFileSync(`${copy}/out/runtime/${name}`, name);
    }
  } finally { fs.rmSync(copy, {recursive: true}); }
});
