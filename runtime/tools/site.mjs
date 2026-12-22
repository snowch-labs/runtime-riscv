// SPDX-License-Identifier: MIT
// The addresses of the version that this tree builds. release/site.json is the one
// place that sets them.
//
//   node runtime/tools/site.mjs source    the text of SOURCE.txt inside Linux
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';

export const site = JSON.parse(fs.readFileSync(new URL('../../release/site.json', import.meta.url)));
export const tag = `${site.runtime}-${site.version}`;
export const home = site.origin + site.folder;                     // the runtime's site on Pages
export const folder = `${home}${site.version}/`;                   // this version's own folder there
export const notices = folder + 'index.html';
export const release = `https://github.com/${site.repository}/releases/tag/${tag}`;
export const download = file => `https://github.com/${site.repository}/releases/download/${tag}/${file}`;

export const sourceText = `${site.runtime} ${site.version}

What runs here, its licences, and the complete source of exactly this version:
  ${notices}
  ${release}
`;

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2] === 'source') process.stdout.write(sourceText);
