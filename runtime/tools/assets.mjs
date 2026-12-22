// SPDX-License-Identifier: MIT
// node assets.mjs            writes release/assets.json from out/ (after build.sh and collect-source.sh)
// node assets.mjs --compare  compares the built files with that list
import {createHash} from 'node:crypto';
import fs from 'node:fs';
const root = new URL('../../', import.meta.url), at = name => new URL(name, root);
const row = (folder, file) => { const bytes = fs.readFileSync(at(folder + file)); return {file, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex')}; };
const BUILT = ['rvemu.mjs', 'rvemu.wasm', 'machine.json', 'machine.gz'], SCRIPTS = ['frame.mjs', 'download.mjs', 'sw.js', 'worker.mjs', 'engine.mjs', 'vm.mjs'];
const runtime = [...SCRIPTS.map(name => ({...row('runtime/js/', name), from: 'git'})), ...BUILT.map(name => ({...row('out/runtime/', name), from: 'build'}))];
if (process.argv.includes('--compare')) {
  const listed = JSON.parse(fs.readFileSync(at('release/assets.json'))).runtime;
  const wrong = runtime.filter(item => listed.find(other => other.file === item.file)?.sha256 !== item.sha256);
  for (const item of wrong) console.log(`${item.file} differs from release/assets.json`);
  if (!wrong.length) console.log('All runtime files are the listed ones.');
  process.exitCode = wrong.length ? 1 : 0;
} else {
  const {sources} = JSON.parse(fs.readFileSync(at('runtime/sources.json')));
  const source = sources.map(({file, size, sha256}) => ({file, size, sha256, required: true}));
  const licences = [{...row('', 'LICENSE'), file: 'MIT.txt'}, ...fs.readdirSync(at('licences')).sort().map(name => row('licences/', name))];
  fs.writeFileSync(at('release/assets.json'), JSON.stringify({
    comment: 'The files a release must carry. None of the source or built files is in git. Written by runtime/tools/assets.mjs.',
    runtime, licences, source,
    // Made for each release from the tagged commit (frame.html from runtime/js/frame.html), so their hashes cannot be listed here. SHA256SUMS holds them.
    made: ['frame.html', 'riscv-runtime-source.tar.gz', 'gcc-objects.txt', 'SOURCES.json', 'SOURCES.md', 'SHA256SUMS'].map(file => ({file, required: true}))}, null, 2) + '\n');
  const sum = list => list.reduce((n, item) => n + item.size, 0).toLocaleString('en');
  console.log(`runtime ${sum(runtime)} bytes, licences ${sum(licences)}, source ${sum(source)}`);
}
