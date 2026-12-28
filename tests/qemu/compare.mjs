// SPDX-License-Identifier: MIT
// node tests/qemu/compare.mjs [GROUP...]
// Runs the same programs on this runtime and on QEMU (qemu-riscv64) and compares
// every register after every tested instruction, and the memory that a group stores
// to. Any difference fails. So does a group without cases.
import {execFileSync, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {open} from '../machine.mjs';
import {GROUPS} from './groups.mjs';
import {LINK, names, program, results} from './frame.mjs';

const SIZE = 600, SHOW = 5;
const wanted = process.argv.slice(2), known = GROUPS.map(group => group.name);
for (const name of wanted) if (!known.includes(name)) { console.error(`There is no group "${name}". Groups: ${known.join(', ')}`); process.exit(2); }
const QEMU = process.env.QEMU ?? 'qemu-riscv64', X = process.env.CROSS ?? 'riscv64-linux-gnu-';
console.log(execFileSync(QEMU, ['--version']).toString().split('\n')[0]);

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'compare-'));
const at = name => path.join(folder, name);
function assemble(part, detail = -1) {
  fs.writeFileSync(at('t.s'), program(part));
  execFileSync(X + 'as', ['-march=rv64gcv_zbb', '-mabi=lp64d', '-mno-relax', '--defsym', 'DETAIL=' + detail, '-o', at('t.o'), at('t.s')]);
  execFileSync(X + 'ld', ['--no-relax', ...(part.far ? LINK : []), '-o', at('t'), at('t.o')]);
  return fs.readFileSync(at('t'));
}
// Vectors of 128 bits and Zbb, as in the runtime. Other groups keep QEMU's own processor.
const CPU = ['-cpu', 'rv64,v=true,vlen=128,elen=64,vext_spec=v1.0,zbb=true'];
function onQemu(count, area, cpu) {
  const done = spawnSync(QEMU, [...(cpu ? CPU : []), at('t')], {maxBuffer: 1 << 24, timeout: 60000});
  return {said: done.stdout.toString(), read: results(done.stdout.toString(), count, area), end: done.signal ?? done.status};
}
async function onRuntime(machine, file, count, area) {
  const done = await machine.exec({file, limit: 60000});
  return {said: done.out, read: results(done.out, count, area), end: done.end.signal ? 'signal ' + done.end.signal : done.end.status};
}

const machine = await open();
let failed = 0, total = 0;
try {
  for (const group of GROUPS) {
    if (wanted.length && !wanted.includes(group.name)) continue;
    const all = group.cases(), {data, area, far} = group, begin = performance.now();
    let different = 0;
    if (!all.length) { failed++; console.log(`FAIL ${group.name}: no cases`); continue; }
    for (let from = 0; from < all.length; from += SIZE) {
      const part = {cases: all.slice(from, from + SIZE), data, area, far}, cpu = group.cpu;
      const file = assemble(part), count = part.cases.length;
      const [here, there] = [await onRuntime(machine, file, count, area), onQemu(count, area, cpu)];
      if (!here.read || !there.read || here.end !== there.end) {
        different++;
        console.log(`  ${group.name}: a program did not finish. Runtime: ${here.end}. QEMU: ${there.end}.`);
        continue;
      }
      const wrong = part.cases.map((_, i) => i).filter(i => here.read.sums[i] !== there.read.sums[i]);
      different += wrong.length;
      // Name the registers. In a mixture one fault spreads, so the first is the one that counts.
      for (const i of wrong.slice(0, Math.max(0, SHOW - (different - wrong.length)))) {
        const again = assemble(part, i), a = (await onRuntime(machine, again, count, area)).read, b = onQemu(count, area, cpu).read;
        console.log(`  ${group.name}, case ${from + i}: ${part.cases[i].name}`);
        if (a && b) names(area).forEach((name, n) => { if (a.detail[n] !== b.detail[n]) console.log(`    ${name}: runtime ${a.detail[n]}, QEMU ${b.detail[n]}`); });
      }
    }
    total += all.length; failed += different;
    console.log(`${different ? 'FAIL' : 'ok  '} ${group.name}: ${all.length} cases, ${different} different, ${((performance.now() - begin) / 1000).toFixed(1)} s`);
  }
} finally { fs.rmSync(folder, {recursive: true, force: true}); }
console.log(failed ? `${failed} of ${total} cases differ from QEMU.` : `All ${total} cases match QEMU in every register, and in memory where a group stores.`);
process.exitCode = failed || !total ? 1 : 0;
