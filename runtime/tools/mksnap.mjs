// SPDX-License-Identifier: MIT
// node mksnap.mjs FIRMWARE KERNEL INITRAMFS OUTDIR RAM_MB
// Starts Linux, waits for the helper, and saves the machine as machine.gz.
import {execFileSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {createHash} from 'node:crypto';
import {dirname, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import fs from 'node:fs';
import {VM} from '../js/vm.mjs';
const [, , firmware, kernel, initramfs, out, ram] = process.argv;
globalThis.require = createRequire(import.meta.url);
globalThis.__dirname = dirname(new URL(import.meta.url).pathname);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const wasm = fs.readFileSync(out + '/rvemu.wasm');
const {default: factory} = await import(pathToFileURL(resolve(out, 'rvemu.mjs')));
const capture = async () => {
  const vm = await VM.create(factory, {wasmBinary: wasm});
  const start = performance.now();
  vm.boot({firmware: fs.readFileSync(firmware), kernel: fs.readFileSync(kernel), initrd: fs.readFileSync(initramfs),
    cmdline: (process.env.VERBOSE ? 'earlycon=sbi' : 'quiet') + ' console=hvc0 rdinit=/init init_on_free=1 no4lvl', ram: Number(ram)});
  const reply = await vm.until('R', 60000);
  if (reply.kind !== 'R') { console.error(vm.log, reply, vm.pc().toString(16), vm.M._rv_priv()); process.exit(1); }
  while (vm.M._rv_tick(100000, 0) !== 1);
  if (process.env.VERBOSE) console.log(vm.log);
  return {memory: vm.save(), ms: Math.round(performance.now() - start), size: vm.M.HEAPU8.length};
};
const first = await capture(), second = await capture();
if (sha256(first.memory) !== sha256(second.memory)) { console.error('Two captures differ.'); process.exit(1); }
// GNU gzip, not Node's zlib: that one packs differently from one version of Node to the next.
const packed = execFileSync('gzip', ['-9nc'], {input: first.memory, maxBuffer: 1 << 26});
fs.writeFileSync(out + '/machine.gz', packed);
fs.writeFileSync(out + '/machine.json', JSON.stringify({
  // The saved machine only fits the emulator it was made with.
  emulator: sha256(wasm), size: first.memory.length, sha256: sha256(first.memory), download: packed.length, downloadSha256: sha256(packed)}, null, 1) + '\n');
console.log(`booted in ${first.ms} ms; ${first.memory.length} bytes, ${packed.length} packed; two captures gave the same bytes`);
