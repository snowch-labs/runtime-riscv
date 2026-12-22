// SPDX-License-Identifier: MIT
// node --test tests/engine.test.mjs: the engine's interface, on the real machine.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {open} from './machine.mjs';
import {REQUESTS} from '../runtime/js/worker.mjs';
import {GROUPS, NOT_COMPARED} from './qemu/groups.mjs';

const read = name => fs.readFileSync(new URL('../' + name, import.meta.url), 'utf8');
const doc = read('runtime/js/INTERFACE.md'), machine = await open();
const wrap = (...lines) => ['.globl _start', '_start:', ...lines, 'li a0, 0', 'li a7, 93', 'ecall', ''].join('\n');
const build = async source => { const built = await machine.build({source}); assert.ok(built.ok, built.out); return built; };
// The names in the first column of the table under a heading.
const table = (text, heading) => [...text.split(heading)[1].split('\n## ')[0].matchAll(/^\| ((?:`\w+`(?:, )?)+) \|/gm)].flatMap(row => row[1].match(/\w+/g));

test('INTERFACE.md lists every request, and the engine has each one', () => {
  assert.deepEqual(table(doc, '## Requests'), REQUESTS);
  for (const name of REQUESTS) assert.equal(typeof machine[name], 'function', name);
});
test('only vm.mjs touches the emulator', () => {
  for (const name of ['engine.mjs', 'worker.mjs']) assert.doesNotMatch(read('runtime/js/' + name), /_rv_|HEAP|\.M\b/, name);
});
test('a state has only the documented fields', async () => {
  const fields = table(doc, '## A state');
  await build(wrap('li t0, 3'));
  const states = [await machine.step({restart: true}), await machine.step({}), await machine.run({limit: 2000})];
  await build('.globl _start\n_start:\n ld t0, 0(x0)\n');
  states.push(await machine.run({limit: 2000}));
  for (const state of states) for (const name of Object.keys(state)) if (!['steps', 'ms'].includes(name)) assert.ok(fields.includes(name), name);
});
test('README.md lists the groups that are compared with QEMU, and those that are not', () => {
  const readme = read('README.md'), rows = heading => [...readme.split(heading)[1].split('\n#')[0].matchAll(/^\| `([\w-]+)` \|/gm)].map(row => row[1]);
  assert.deepEqual(rows('### Compared today'), GROUPS.map(group => group.name));
  assert.deepEqual(rows('### Not compared yet'), NOT_COMPARED.map(group => group.name));
});

test('steps one instruction at a time, from clear registers', async () => {
  await build(wrap('addi t0, x0, 3', 'addi t1, t0, 4'));
  const first = await machine.step({restart: true}), second = await machine.step({});
  assert.deepEqual([first.ran, first.line, first.changed, first.regs[5]], [3, 4, [5], 3n]);
  assert.ok(first.regs.every((value, i) => i === 2 || i === 5 || value === 0n));
  assert.deepEqual([second.ran, second.changed, second.regs[6]], [4, [6], 7n]);
});
test('gives the registers, output and status of a run', async () => {
  await build('.globl _start\n_start:\nli a0, 1\nla a1, m\nli a2, 6\nli a7, 64\necall\nli s1, -1\nli a0, 3\nli a7, 93\necall\n.data\nm: .ascii "caf\u00e9\\n"\n');
  const done = await machine.run({limit: 2000});
  assert.deepEqual([done.out, done.end, done.exited, done.regs[9]], ['caf\u00e9\n', {status: 3}, true, 0xffffffffffffffffn]);
});
test('gives the assembler\'s and the linker\'s own words', async () => {
  const wrong = await machine.build({source: wrap('adi t0, x0, 3')});
  assert.deepEqual([wrong.ok, wrong.stage, wrong.messages[0].line], [false, 'assemble', 3]);
  assert.match(wrong.messages[0].text, /unrecognized opcode/);
  const missing = await machine.build({source: 'li t0, 3\n'});
  assert.deepEqual([missing.ok, missing.stage], [false, 'link']);
  assert.match(missing.out, /_start/);
});
test('finds the line of a crash', async () => {
  await build('.globl _start\n_start:\nli t0, 1\nld t1, 0(x0)\n');
  const done = await machine.run({limit: 2000});
  assert.deepEqual([done.end, done.crash.line, done.crash.past], [{signal: 11}, 4, false]);
  await build('.globl _start\n_start:\nli t0, 1\n');
  assert.equal((await machine.run({limit: 2000})).crash.past, true);
});
test('stops a program that does not end, and works afterwards', async () => {
  await build(wrap('1: j 1b'));
  assert.deepEqual((await machine.run({limit: 500})).end, {timeout: true});
  await build(wrap('li t0, 8'));
  assert.equal((await machine.run({limit: 2000})).regs[5], 8n);
});
test('trials change what they say', async () => {
  await build(wrap('addi t0, x0, 3', 'addi t1, t0, 1'));
  const [plain, other, changed, any] = await machine.trials({trials: [{}, {start: 1000}, {change: {register: 't0', from: 3, to: 5}}, {change: {any: true, from: 4, to: 9}}]});
  assert.deepEqual([plain, other, changed, any].map(result => [result.regs[5], result.regs[6]]), [[3n, 4n], [3n, 4n], [5n, 6n], [3n, 9n]]);
  assert.notEqual(other.regs[28], 0n);
});
