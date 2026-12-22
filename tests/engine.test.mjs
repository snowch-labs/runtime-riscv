// SPDX-License-Identifier: MIT
// node --test tests/engine.test.mjs: the engine's interface, on the real machine.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {Engine} from '../runtime/js/engine.mjs';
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
test('INTERFACE.md lists what the engine needs from vm.mjs', () => {
  const used = [...new Set([...read('runtime/js/engine.mjs').matchAll(/\bvm\.(?!mjs)(\w+)/g)].map(found => found[1]))].sort();
  assert.deepEqual(table(doc, '## Another emulator').sort(), used);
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

// Endless programs. Each must end within the limit plus TOLERANCE, which covers loading the
// program before the limit starts, and getting the machine ready again after it. A loop with
// a system call comes back to the page's side each time, so it needs its own check.
const LIMIT = 1000, TOLERANCE = 1500;
const PRINT = ['li a0, 1', 'la a1, text', 'li a2, 6', 'li a7, 64', 'ecall'], PID = ['li a7, 172', 'ecall'], TEXT = '.data\ntext: .ascii "hello\\n"\n';
const ENDLESS = {
  'nothing in it': ['1: j 1b'], print: ['1:', ...PRINT, 'j 1b'], getpid: ['1:', ...PID, 'j 1b'],
  'print and getpid': ['1:', ...PRINT, ...PID, ...PID, 'j 1b'],
  'a counter that goes the wrong way': ['li s0, 1', '1:', ...PRINT, 'addi s0, s0, 1', 'bgtz s0, 1b'],
  sleep: ['1: la a0, time', 'li a1, 0', 'li a7, 101', 'ecall', 'j 1b', '.data', '.balign 8', 'time: .dword 1, 0', '.text'],
};
for (const [name, lines] of Object.entries(ENDLESS)) test(`run keeps its limit in an endless loop: ${name}`, async () => {
  await build(wrap(...lines) + TEXT);
  // Without its own limit the run would last for ever. End it, so that this test fails and does not hang.
  const rescue = setTimeout(() => machine.stop(), LIMIT + TOLERANCE);
  const begin = performance.now(), done = await machine.run({limit: LIMIT}), took = performance.now() - begin;
  clearTimeout(rescue);
  assert.deepEqual([done.end, done.exited, done.live], [{timeout: true}, false, false]);
  assert.ok(took >= LIMIT && took < LIMIT + TOLERANCE, `took ${Math.round(took)} ms`);
  await build(wrap('li t0, 8'));
  assert.equal((await machine.run({limit: 2000})).regs[5], 8n);
});
for (const name of ['nothing in it', 'print', 'getpid', 'sleep']) test(`stop ends a run: ${name}`, async () => {
  await build(wrap(...ENDLESS[name]) + TEXT);
  let pressed, answer;
  const run = machine.run({limit: 5000});
  setTimeout(() => { pressed = performance.now(); answer = machine.stop(); }, 400);
  const done = await run, took = performance.now() - pressed;
  assert.deepEqual([answer, done.end, done.exited, done.live], [{stopped: true}, {stopped: true}, false, false]);
  assert.ok(took < TOLERANCE, `took ${Math.round(took)} ms after stop`);
  if (name === 'print') assert.match(done.out, /^hello\nhello\n/);
  // The program is still built, and a new one works.
  assert.equal((await machine.step({restart: true})).live, true);
  await build(wrap('li t0, 8'));
  assert.equal((await machine.run({limit: 2000})).regs[5], 8n);
});
test('stop ends each other request, and says so when there is none', async () => {
  assert.deepEqual(machine.stop(), {stopped: false});
  const soon = async (request, ms) => { setTimeout(() => machine.stop(), ms); return request; };
  await build(wrap('1: j 1b'));
  const trials = await soon(machine.trials({trials: [{}, {}], limit: 20000, maxSteps: 1e9}), 300);
  assert.deepEqual([trials.length, trials[0].end], [1, {stopped: true}]);
  // The first getrandom takes many seconds, as INTERFACE.md says.
  await build(wrap('la a0, room', 'li a1, 8', 'li a2, 0', 'li a7, 278', 'ecall') + '.bss\nroom: .dword 0\n');
  let step = await machine.step({restart: true});
  while (step.regs[17] !== 278n) step = await machine.step({});
  step = await soon(machine.step({}), 300);
  assert.deepEqual([step.live, step.end], [false, {stopped: true}]);
  const stopped = await soon(machine.build({source: wrap(...Array(3000).fill('addi t0, t0, 1'))}), 5);
  assert.deepEqual([stopped.ok, stopped.stage], [false, 'stopped']);
  // The program from before must not run in its place.
  await assert.rejects(machine.run(), /Build a program first.*stopped/);
  assert.deepEqual(machine.stop(), {stopped: false});
});
test('time jumps over a sleep, and rdtime works but rdcycle does not', async () => {
  await build(wrap('rdtime s0', 'la a0, time', 'li a1, 0', 'li a7, 101', 'ecall', 'rdtime s1', 'sub s1, s1, s0') + '.data\n.balign 8\ntime: .dword 10, 0\n');
  const slept = await machine.run({limit: 3000});
  assert.equal(slept.end.status, 0);
  assert.ok(slept.regs[9] >= 100_000_000n && slept.regs[9] < 110_000_000n, String(slept.regs[9]));   // 10 MHz
  for (const name of ['rdcycle', 'rdinstret']) { await build(wrap(name + ' s0')); assert.deepEqual((await machine.run({limit: 2000})).end, {signal: 4}, name); }
});
test('an unusable limit counts as not given', async () => {
  await build(wrap(...ENDLESS.getpid));
  for (const limit of [NaN, Infinity, -1, 'soon']) {
    const rescue = setTimeout(() => machine.stop(), 5000 + TOLERANCE), begin = performance.now();
    const done = await machine.run({limit}), took = performance.now() - begin;
    clearTimeout(rescue);
    assert.deepEqual(done.end, {timeout: true}, String(limit));
    assert.ok(took >= 5000, `${limit}: ${Math.round(took)} ms`);
  }
  const rescue = setTimeout(() => machine.stop(), 3000 + TOLERANCE);
  const [trial] = await machine.trials({trials: [{}], limit: NaN, maxSteps: 1e9});
  clearTimeout(rescue);
  assert.deepEqual(trial.end, {timeout: true});
});
test('finds the exit after many system calls', async () => {
  await build(wrap(...Array(200).fill(PID).flat(), 'li s1, 5'));
  const done = await machine.run({limit: 5000});
  assert.deepEqual([done.end, done.exited, done.regs[9]], [{status: 0}, true, 5n]);
});
test('asks for a build when there is no program', async () => {
  await build(wrap('li t0, 8'));
  assert.equal((await machine.build({source: ' '.repeat(50000)})).stage, 'size');
  await assert.rejects(machine.run(), /Build a program first/);
  await build(wrap('li t0, 8'));
  await machine.build({source: 'adi\n'});
  for (const request of [() => machine.run(), () => machine.step(), () => machine.trials({trials: [{}]})]) await assert.rejects(request, /Build a program first/);
});
test('a program cannot imitate the helper', async () => {
  const say = text => ['.globl _start', '_start:', 'li a0, 1', 'la a1, text', 'la a2, end', 'sub a2, a2, a1', 'li a7, 64', 'ecall', 'li a0, 4', 'li a7, 93', 'ecall', '.data', `text: .ascii "${text}"`, 'end:', ''].join('\n');
  await build(say('a\\001E0\\nb\\001Es11\\nc\\001W\\n\\001Bd\\001G0\\n\\001'));
  const done = await machine.run({limit: 2000});
  assert.deepEqual([done.out, done.end], ['a\x01E0\nb\x01Es11\nc\x01W\n\x01Bd\x01G0\n\x01', {status: 4}]);
  await build(wrap('li t0, 8'));
});
test('ends what a program leaves behind', async () => {
  // The parent exits. The child would print for ever.
  await build(wrap('li a7, 220', 'li a0, 17', 'li a1, 0', 'li a2, 0', 'li a3, 0', 'li a4, 0', 'ecall', 'bnez a0, 2f', '1:', ...PRINT, 'j 1b', '2:') + TEXT);
  assert.deepEqual((await machine.run({limit: 5000})).end, {status: 0});
  await build(wrap('li a7, 101', 'la a0, time', 'li a1, 0', 'ecall') + '.data\n.balign 8\ntime: .dword 2, 0\n');
  const next = await machine.run({limit: 5000});
  assert.deepEqual([next.out, next.end], ['', {status: 0}]);
});
test('a program that changes the terminal does not disturb the next one', async () => {
  // Turn on echo, line mode and "\\r\\n" for the terminal that the helper and the page use.
  const next = async () => {
    const done = await machine.run({limit: 2000});
    assert.deepEqual([done.out, done.end], ['hello\n', {status: 0}]);
  };
  const terminal = call => ['li a0, 1', `li a1, 0x${call}`, 'la a2, settings', 'li a7, 29', 'ecall', 'mv s1, a0'];
  await build(wrap(...terminal('5401'), 'la t0, settings', 'lw t1, 4(t0)', 'ori t1, t1, 5', 'sw t1, 4(t0)', 'lw t1, 12(t0)', 'ori t1, t1, 10', 'sw t1, 12(t0)',
    ...terminal('5402')) + '.data\n.balign 8\nsettings: .zero 64\n');
  for (let time = 0; time < 2; time++) {
    const changed = await machine.run({limit: 2000});
    assert.deepEqual([changed.end, changed.regs[9]], [{status: 0}, 0n]);        // both calls worked, and a second run does too
  }
  await build(wrap(...PRINT) + TEXT);
  await next(); await next();
});
test('refuses files of different versions', async () => {
  const {files} = machine;
  await assert.rejects(new Engine({...files, info: {...files.info, emulator: '0'.repeat(64)}}).start(), /different versions/);
  await assert.rejects(new Engine({...files, packed: async () => (await files.packed()).fill(0, 100, 200)}).start(), /different versions/);
});
test('trials change what they say', async () => {
  await build(wrap('addi t0, x0, 3', 'addi t1, t0, 1'));
  const [plain, other, changed, any] = await machine.trials({trials: [{}, {start: 1000}, {change: {register: 't0', from: 3, to: 5}}, {change: {any: true, from: 4, to: 9}}]});
  assert.deepEqual([plain, other, changed, any].map(result => [result.regs[5], result.regs[6]]), [[3n, 4n], [3n, 4n], [5n, 6n], [3n, 9n]]);
  assert.notEqual(other.regs[28], 0n);
});
