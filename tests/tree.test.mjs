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
const assets = JSON.parse(fs.readFileSync(at('release/assets.json')));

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
test('every source is a required release asset', () => {
  for (const s of sources) {
    const row = assets.source.find(item => item.file === s.file);
    assert.deepEqual([row?.size, row?.sha256, row?.required], [s.size, s.sha256, true], s.file);
  }
});
test('the listed page files are the ones here', () => {
  const rows = assets.runtime.filter(row => row.from === 'git');
  assert.ok(rows.length);
  for (const row of rows) assert.equal(createHash('sha256').update(fs.readFileSync(at('runtime/js/' + row.file))).digest('hex'), row.sha256, `${row.file}: run runtime/tools/assets.mjs`);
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
  } finally { fs.rmSync(temp, {recursive: true}); }
});
test('the listed licence texts are the ones here', () => {
  assert.deepEqual(assets.licences.map(row => place(row.file)).sort(), files.filter(name => name.startsWith('licences/') || name === 'LICENSE').sort());
  for (const row of assets.licences) assert.equal(createHash('sha256').update(fs.readFileSync(at(place(row.file)))).digest('hex'), row.sha256, row.file);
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
test('the workflow pins its actions and asks only to read', () => {
  const text = fs.readFileSync(at('.github/workflows/checks.yml'), 'utf8');
  assert.match(text, /^permissions:\n  contents: read\n/m);
  for (const [, use] of text.matchAll(/uses: (\S+)/g)) assert.match(use, /@[0-9a-f]{40}$/);
});
