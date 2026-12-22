// SPDX-License-Identifier: MIT
// Make a version folder for the browser check, from the built files. It is not a release:
// the notices page is a stand-in, and no source file is beside it.
//
//   node tests/browser/stage.mjs FOLDER     writes FOLDER/runtime-riscv/<version>/
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {site, release} from '../../runtime/tools/site.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));

export function stage(to) {
  const folder = path.join(to, site.folder, site.version);
  fs.mkdirSync(folder + '/licences', {recursive: true});
  const files = [];
  const put = (name, bytes, kind) => {
    fs.writeFileSync(path.join(folder, name), bytes);
    files.push({path: name, size: Buffer.byteLength(bytes), sha256: createHash('sha256').update(bytes).digest('hex'), kind});
  };
  const from = (folder, name, to = name, kind = 'runtime') => put(to, fs.readFileSync(path.join(root, folder, name)), kind);
  const values = {runtime: site.runtime, version: site.version, sources: '<li>none: this is a test</li>', archive: release, release, report: site.report};
  put('frame.html', fs.readFileSync(root + 'runtime/js/frame.html', 'utf8').replace(/{{(\w+)}}/g, (_, name) => values[name]), 'runtime');
  for (const name of ['frame.mjs', 'download.mjs', 'sw.js', 'worker.mjs', 'engine.mjs', 'vm.mjs']) from('runtime/js', name);
  for (const name of ['rvemu.mjs', 'rvemu.wasm', 'machine.json', 'machine.gz']) from('out/runtime', name);
  put('index.html', '<!doctype html><title>Test</title><p>A stand-in for the notices page.', 'notice');
  from('', 'LICENSE', 'licences/MIT.txt', 'licence');
  for (const name of fs.readdirSync(root + 'licences')) from('licences', name, 'licences/' + name, 'licence');
  fs.writeFileSync(folder + '/offline-manifest.json', JSON.stringify({version: site.version, files, sets: {core: {title: 'Everything'}}}));
  return folder;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(stage(process.argv[2]));
