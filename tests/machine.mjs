// SPDX-License-Identifier: MIT
// The real machine, in Node.
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import fs from 'node:fs';
import {Engine} from '../runtime/js/engine.mjs';
export {REG} from '../runtime/js/vm.mjs';
const out = new URL('../out/runtime/', import.meta.url);
globalThis.require = createRequire(import.meta.url);
globalThis.__dirname = fileURLToPath(out);
export async function open() {
  const {default: factory} = await import(new URL('rvemu.mjs', out));
  const engine = new Engine({factory, options: {}, wasm: async () => new Uint8Array(fs.readFileSync(new URL('rvemu.wasm', out))),
    info: JSON.parse(fs.readFileSync(new URL('machine.json', out))), packed: async () => new Uint8Array(fs.readFileSync(new URL('machine.gz', out)))});
  engine.times = await engine.start();
  return engine;
}
