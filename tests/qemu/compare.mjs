// SPDX-License-Identifier: MIT
// node tests/qemu/compare.mjs [GROUP...]
// Runs the same programs on this runtime and on QEMU (qemu-riscv64) and compares
// every register after every tested instruction. Any difference fails.
import {execFileSync, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {open} from '../machine.mjs';
import {GROUPS} from './groups.mjs';
import {NAMES, program, results} from './frame.mjs';

const SIZE = 600, SHOW = 5;
const wanted = process.argv.slice(2), known = GROUPS.map(group => group.name);
for (const name of wanted) if (!known.includes(name)) { console.error(`There is no group "${name}". Groups: ${known.join(', ')}`); process.exit(2); }
const QEMU = process.env.QEMU ?? 'qemu-riscv64', X = process.env.CROSS ?? 'riscv64-linux-gnu-';
console.log(execFileSync(QEMU, ['--version']).toString().split('\n')[0]);

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'compare-'));
const at = name => path.join(folder, name);
function assemble(part, detail = -1) {
  fs.writeFileSync(at('t.s'), program(part));
  execFileSync(X + 'as', ['-march=rv64gc', '-mabi=lp64d', '--defsym', 'DETAIL=' + detail, '-o', at('t.o'), at('t.s')]);
  execFileSync(X + 'ld', ['--no-relax', '-o', at('t'), at('t.o')]);
  return fs.readFileSync(at('t'));
}
function onQemu(count) {
  const done = spawnSync(QEMU, [at('t')], {maxBuffer: 1 << 24, timeout: 60000});
  return {said: done.stdout.toString(), read: results(done.stdout.toString(), count), end: done.signal ?? done.status};
}
async function onRuntime(machine, file, count) {
  const done = await machine.exec({file, limit: 60000});
  return {said: done.out, read: results(done.out, count), end: done.end.signal ? 'signal ' + done.end.signal : done.end.status};
}

const machine = await open();
let failed = 0, total = 0;
try {
  for (const group of GROUPS) {
    if (wanted.length && !wanted.includes(group.name)) continue;
    const all = group.cases(), begin = performance.now();
    let different = 0;
    for (let from = 0; from < all.length; from += SIZE) {
      const part = {cases: all.slice(from, from + SIZE), data: group.data};
      const file = assemble(part), count = part.cases.length;
      const [here, there] = [await onRuntime(machine, file, count), onQemu(count)];
      if (!here.read || !there.read || here.end !== there.end) {
        different++;
        console.log(`  ${group.name}: a program did not finish. Runtime: ${here.end}. QEMU: ${there.end}.`);
        continue;
      }
      const wrong = part.cases.map((_, i) => i).filter(i => here.read.sums[i] !== there.read.sums[i]);
      different += wrong.length;
      // Name the registers. In a mixture one fault spreads, so the first is the one that counts.
      for (const i of wrong.slice(0, Math.max(0, SHOW - (different - wrong.length)))) {
        const again = assemble(part, i), a = (await onRuntime(machine, again, count)).read, b = onQemu(count).read;
        console.log(`  ${group.name}, case ${from + i}: ${part.cases[i].name}`);
        if (a && b) NAMES.forEach((name, n) => { if (a.detail[n] !== b.detail[n]) console.log(`    ${name}: runtime ${a.detail[n]}, QEMU ${b.detail[n]}`); });
      }
    }
    total += all.length; failed += different;
    console.log(`${different ? 'FAIL' : 'ok  '} ${group.name}: ${all.length} cases, ${different} different, ${((performance.now() - begin) / 1000).toFixed(1)} s`);
  }
} finally { fs.rmSync(folder, {recursive: true, force: true}); }
console.log(failed ? `${failed} of ${total} cases differ from QEMU.` : `All ${total} cases match QEMU in every register.`);
process.exitCode = failed || !total ? 1 : 0;
