// SPDX-License-Identifier: MIT
// node --test tests/engine.test.mjs: the engine's interface, on the real machine.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {Engine, layout} from '../runtime/js/engine.mjs';
import {open} from './machine.mjs';
import {REQUESTS} from '../runtime/js/worker.mjs';
import {sourceText} from '../runtime/tools/site.mjs';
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
const LIMIT = 1000, TOLERANCE = 3500;      // a busy machine needs the room. Together less than the usual limit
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
  // One step that takes for ever: the program waits for a child that never ends.
  await build(wrap('li a7, 220', 'li a0, 17', 'li a1, 0', 'li a2, 0', 'li a3, 0', 'li a4, 0', 'ecall', '1: beqz a0, 1b', 'li a1, 0', 'li a2, 0', 'li a3, 0', 'li a7, 260', 'ecall'));
  let step = await machine.step({restart: true});
  while (step.regs[17] !== 260n) step = await machine.step({});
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

// Programs that read. ECHO writes back each line that it reads, until its input ends.
const READ = ['li a0, 0', 'la a1, room', 'li a2, 64', 'li a7, 63', 'ecall'], ROOM = '.bss\nroom: .zero 64\n';
const ECHO = wrap('1:', ...READ, 'blez a0, 2f', 'mv a2, a0', 'li a0, 1', 'la a1, room', 'li a7, 64', 'ecall', 'j 1b', '2: li s1, 7') + ROOM;
const brief = ({state, status, out}) => [state, status, out];
test('open, type and end: a program reads one line at a time', async () => {
  await build(ECHO);
  assert.deepEqual(brief(await machine.open()), ['wait', 0, '']);
  assert.deepEqual(brief(await machine.type({line: 'caf\u00e9'})), ['wait', 0, 'caf\u00e9\n']);
  assert.deepEqual(brief(await machine.type({line: ''})), ['wait', 0, '\n']);
  assert.deepEqual(brief(await machine.type({line: 'one\ntwo\x03'})), ['wait', 0, 'one\n']);      // a line is one line
  const done = await machine.end();
  assert.deepEqual([...brief(done), done.exited, done.regs[9]], ['exit', 0, '', true, 7n]);
  for (const request of ['type', 'more', 'end', 'close']) assert.deepEqual(brief(await machine[request]({})), ['gone', 0, ''], request);
  // The program is still built, and run gives it no input.
  assert.deepEqual((await machine.run()).end, {status: 0});
});
test('a line of 1000 bytes arrives whole, and a longer one is cut between letters', async () => {
  await build(wrap('1:', 'li a0, 0', 'la a1, room', 'li a2, 2000', 'li a7, 63', 'ecall', 'mv s1, a0') + '.bss\nroom: .zero 2000\n');
  for (const [line, got] of [['x'.repeat(1000), 1001n], ['x'.repeat(3000), 1001n], ['x' + '\u00e9'.repeat(900), 1000n]]) {
    await machine.open();
    assert.equal((await machine.type({line})).regs[9], got);
  }
});
test('readv waits too', async () => {
  await build(wrap('li a0, 0', 'la a1, parts', 'li a2, 1', 'li a7, 65', 'ecall', 'lbu s1, room') + ROOM + '.data\n.balign 8\nparts: .dword room, 64\n');
  assert.equal((await machine.open()).state, 'wait');
  assert.equal((await machine.type({line: 'r'})).regs[9], 114n);
});
test('a line typed too early waits until the program reads', async () => {
  await build(wrap('li s0, 60000000', '1: addi s0, s0, -1', 'bnez s0, 1b', ...READ, 'lbu s1, room', ...READ, 'lbu s2, room') + ROOM);
  let answer = await machine.open({turnMs: 20});
  assert.equal(answer.state, 'run');
  answer = await machine.type({line: 'A', turnMs: 20});
  answer = await machine.type({line: 'B', turnMs: 20});
  while (answer.state === 'run') answer = await machine.more();
  assert.deepEqual([answer.state, answer.regs[9], answer.regs[18]], ['exit', 65n, 66n]);
});
test('waiting for the learner does not count towards the limit, running does', async () => {
  await build(wrap(...READ, '1: j 1b') + ROOM);
  await machine.open({seconds: 1});
  await new Promise(done => setTimeout(done, 1500));
  let answer = await machine.type({line: 'go'});
  assert.equal(answer.state, 'run');
  await new Promise(done => setTimeout(done, 1000));                 // nor does the time between two requests
  answer = await machine.more();
  assert.equal(answer.state, 'run');
  answer = await machine.more({turnMs: 3000});
  assert.deepEqual([answer.state, answer.status, answer.exited], ['time', 137, false]);
  assert.ok(answer.ms >= 1000 && answer.ms < 3000, String(answer.ms));
});
test('a program that prints without end stops at the output limit', async () => {
  await build(wrap('1:', ...PRINT, 'j 1b') + TEXT);
  let answer = await machine.open(), size = answer.out.length;
  while (answer.state === 'run') { answer = await machine.more(); size += answer.out.length; }
  assert.deepEqual([answer.state, size], ['output', 65536]);
});
// A handler for Ctrl+C that adds 1 to s2.
const HANDLE = ['li a0, 2', 'la a1, action', 'li a2, 0', 'li a3, 8', 'li a7, 134', 'ecall'];
const HANDLER = '.data\n.balign 8\naction: .dword handler, 0, 0\n.text\nhandler: la t0, count\n ld t1, 0(t0)\n addi t1, t1, 1\n sd t1, 0(t0)\n ret\n.bss\n.balign 8\ncount: .dword 0\n';
test('interrupt ends a program that waits or runs, and one that handles it goes on', async () => {
  assert.deepEqual(await machine.interrupt(), {interrupted: false, ended: true});
  for (const lines of [READ, ENDLESS.getpid, ENDLESS['nothing in it']]) {
    await build(wrap(...lines) + ROOM);
    await machine.open({turnMs: 50});
    const {interrupted, ended, answer} = await machine.interrupt();
    assert.deepEqual([interrupted, ended, answer.state, answer.status, answer.crash], [true, true, 'exit', 130, undefined]);
  }
  await build(wrap(...HANDLE, '1:', ...READ, 'ld s2, count', 'li t0, -4', 'beq a0, t0, 1b') + ROOM + HANDLER);
  assert.equal((await machine.open()).state, 'wait');
  for (let n = 0; n < 2; n++) {
    const {ended, answer} = await machine.interrupt();
    assert.deepEqual([ended, answer.state], [false, 'wait']);
  }
  assert.equal((await machine.type({line: 'x'})).regs[18], 2n);
});
test('close ends a program that waits or runs, and it stays built', async () => {
  for (const lines of [READ, ENDLESS.getpid, ENDLESS['nothing in it']]) {
    await build(wrap(...lines) + ROOM);
    await machine.open({turnMs: 50});
    assert.deepEqual(brief(await machine.close()), ['stop', 137, '']);
    assert.equal((await machine.step({restart: true})).live, true);
  }
});
test('interrupt ends any other request at once', async () => {
  await build(wrap('1: j 1b'));
  const run = machine.run({limit: 5000});
  await new Promise(done => setTimeout(done, 300));
  assert.equal(machine.urgent('interrupt'), true);
  assert.deepEqual(await machine.interrupt(), {interrupted: true, ended: true});
  assert.deepEqual((await run).end, {stopped: true});
  assert.equal(machine.urgent('interrupt'), false);
});
test('a long program has all its instructions, and its exit is seen', async () => {
  const built = await build(wrap('.rept 2500', 'addi t0, t0, 1', '.endr'));
  assert.equal(built.code.length, 2503);
  assert.equal((await machine.trials({trials: [{}]}))[0].regs[5], 2500n);
});
test('a step that reads waits for a line, and shows the registers from before', async () => {
  await build(wrap(...READ, 'lbu s1, room') + ROOM);
  let state = await machine.step({restart: true});
  while (state.regs[17] !== 63n) state = await machine.step();
  for (let n = 0; n < 2; n++) {
    const waits = await machine.step();
    assert.deepEqual([waits.waiting, waits.live, waits.ran, waits.changed, waits.regs], [true, true, 7, [], state.regs]);
  }
  state = await machine.type({line: 'hi'});
  assert.deepEqual([state.waiting, state.live, state.ran, state.line, state.changed, state.regs[10]], [undefined, true, 7, 8, [10], 3n]);
  while (state.live) state = await machine.step();
  assert.equal(state.regs[9], 104n);
  // Ctrl+C and a new start both end one that waits.
  while (!(state = await machine.step({})).waiting);
  const {ended, answer} = await machine.interrupt();
  assert.deepEqual([ended, answer.end, answer.ran, answer.crash], [true, {signal: 2}, 7, undefined]);       // not a crash
  while (!(state = await machine.step({})).waiting);
  assert.equal((await machine.step({restart: true})).steps, 1);
});
test('finds the line of a crash that needs input', async () => {
  await build(wrap(...READ, 'lbu t0, room', 'li t1, 66', 'bne t0, t1, 1f', 'ld t2, 0(x0)', '1:', ...READ) + ROOM);
  await machine.open();
  const answer = await machine.type({line: 'B'});
  assert.deepEqual([answer.state, answer.status, answer.crash.line], ['exit', 139, 11]);
});
test('check runs the program once for each set of lines', async () => {
  await build(ECHO);
  const sets = [{lines: ['a', 'b'], end: true}, {lines: ['c']}, {lines: [], end: true}];
  const results = await machine.check({sets});
  assert.deepEqual(results.map(result => [result.state, result.status, result.out, result.turns]),
    [['exit', 0, 'a\nb\n', ['', 'a\n', 'b\n', '']], ['wait', 137, 'c\n', ['', 'c\n']], ['exit', 0, '', ['', '']]]);
  assert.equal(results[0].regs[9], 7n);
  await build(wrap(...READ, 'beqz a0, 2f', '1: j 1b', '2:') + ROOM);
  assert.deepEqual((await machine.check({seconds: 1, sets: [{lines: [], end: true}, {lines: ['x']}, {lines: []}]})).map(result => result.state), ['exit', 'time', 'skip']);
  setTimeout(() => machine.interrupt(), 300);
  assert.deepEqual((await machine.check({sets: [{lines: ['x']}, {lines: []}]})).map(result => result.state), ['stop', 'skip']);
});
test('a trial can type lines', async () => {
  await build(wrap(...READ, 'lbu s1, room', ...READ, 'mv s2, a0') + ROOM);
  const [one, none] = await machine.trials({trials: [{lines: ['q']}, {}]});
  assert.deepEqual([one.regs[9], one.regs[18], none.regs[9]], [113n, 0n, 0n]);
});
test('getrandom and /dev/urandom answer at once, with the same bytes after each fresh start', async () => {
  const ask = ['la a0, room', 'li a1, 8', 'li a2, 0', 'li a7, 278', 'ecall'], seen = [];
  await build(wrap(...ask, 'mv s1, a0', 'ld s2, room') + ROOM);
  for (let n = 0; n < 2; n++) {
    await machine.recover();
    const done = await machine.run({limit: 3000});
    assert.deepEqual([done.end, done.regs[9]], [{status: 0}, 8n]);
    seen.push(done.regs[18]);
  }
  assert.ok(seen[0] !== 0n && seen[0] === seen[1]);
});
test('Linux holds the addresses of its source', async () => {
  // Any program can read them: open the file, read it, print it.
  await build(wrap('li a0, -100', 'la a1, name', 'li a2, 0', 'li a7, 56', 'ecall', 'la a1, room', 'li a2, 1000', 'li a7, 63', 'ecall', 'mv a2, a0', 'li a0, 1', 'li a7, 64', 'ecall') +
    '.data\nname: .asciz "/usr/share/doc/runtime-riscv/SOURCE.txt"\n.bss\nroom: .zero 1000\n');
  assert.equal((await machine.run()).out, sourceText);
});
test('refuses files of different versions', async () => {
  const {files} = machine;
  await assert.rejects(new Engine({...files, info: {...files.info, emulator: '0'.repeat(64)}}).start(), /different versions/);
  await assert.rejects(new Engine({...files, packed: async () => (await files.packed()).fill(0, 100, 200)}).start(), /different versions/);
});
test('trials change what they say', async () => {
  await build(wrap('addi t0, x0, 3', 'addi t1, t0, 1'));
  const [plain, other, changed, any] = await machine.trials({trials: [{}, {start: 1000}, {changes: [{register: 't0', from: 3, to: 5}]}, {changes: [{from: 4, to: 9}]}]});
  assert.deepEqual([plain, other, changed, any].map(result => [result.regs[5], result.regs[6]]), [[3n, 4n], [3n, 4n], [5n, 6n], [3n, 9n]]);
  assert.notEqual(other.regs[28], 0n);
  assert.deepEqual([plain, other, changed, any].map(result => result.changed), [0, 0, 1, 1]);
});
test('a trial makes several changes, each one once', async () => {
  // Lesson 2.13: the loop brings t1 back to 3, and that must stay.
  await build(wrap('li t0, 3', 'li t1, 7', 'li t2, 0', '1: add t2, t2, t1', 'addi t0, t0, -1', 'bnez t0, 1b', 'li t0, 3'));
  const [both, none] = await machine.trials({trials: [{changes: [{register: 't0', from: 3, to: 4}, {register: 't1', from: 7, to: -5}]}, {changes: [{register: 't3', from: 3, to: 4}]}]});
  assert.deepEqual([both.regs[5], both.regs[7], both.changed], [3n, BigInt.asUintN(64, -20n), 2]);
  assert.deepEqual([none.regs[7], none.changed], [21n, 0]);
  await assert.rejects(machine.trials({trials: [{changes: [{register: 'x9', from: 1, to: 2}]}]}), /no register "x9"/);
  assert.equal((await machine.run()).regs[5], 3n);
});
test('a trial can put the program at another address (lesson 3.6)', async () => {
  const at = 0x400000;
  for (const [fix, right] of [['addi t1, t0, 0', true], ['la t1, _start', true], ['li t1, 0x100b0', false]]) {
    const built = await build(wrap('auipc t0, 0', fix));
    const [first, moved, again] = await machine.trials({trials: [{}, {address: at}, {}]});
    assert.equal(first.entry, BigInt(built.code[0].address));
    assert.deepEqual([first.regs[5], first.regs[6]], [first.entry, first.entry], 'right for the first place: ' + fix);
    assert.ok(moved.entry >= BigInt(at) && moved.entry < BigInt(at + 4096));
    assert.equal(moved.regs[5], moved.entry);
    assert.equal(moved.regs[6] === moved.entry, right, fix);
    assert.deepEqual([again.entry, moved.end], [first.entry, {status: 0}]);
  }
  await assert.rejects(machine.trials({trials: [{address: 5}]}), /multiple of 4096/);
  assert.equal((await machine.run()).exited, true);
});
test('a trial stops after maxSteps and says so', async () => {
  await build(wrap('1: j 1b'));
  const begin = performance.now(), [endless] = await machine.trials({trials: [{}], maxSteps: 20000});
  assert.deepEqual([endless.end, endless.steps, endless.regs], [{steps: 20000}, 20000, null]);
  assert.ok(performance.now() - begin < TOLERANCE);
  await build(wrap('li t0, 8'));
  assert.equal((await machine.run()).regs[5], 8n);
});
test('build lists the real instructions, and a step does one of them', async () => {
  const built = await build(wrap('li t0, 4097', 'add t2, t0, t1'));
  assert.deepEqual(built.code.slice(0, 3).map(({line, word, text}) => [line, word, text]),
    [[3, 0x000012b7, 'lui t0,0x1'], [3, 0x0012829b, 'addiw t0,t0,1'], [4, 0x006283b3, 'add t2,t0,t1']]);
  let state = await machine.step({restart: true});
  assert.deepEqual([state.ran, state.line, state.pc, state.regs[5]], [3, 3, BigInt(built.code[1].address), 4096n]);
  state = await machine.step();
  assert.deepEqual([state.ran, state.line, state.regs[5]], [3, 4, 4097n]);
});
test('a trial keeps its limit when single steps are slow', async () => {
  // Each turn of the loop waits in one step (wait4) for a child that counts for a while.
  await build(wrap('1: li a7, 220', 'li a0, 17', 'li a1, 0', 'li a2, 0', 'li a3, 0', 'li a4, 0', 'ecall', 'beqz a0, 2f',
    'li a0, -1', 'li a1, 0', 'li a2, 0', 'li a3, 0', 'li a7, 260', 'ecall', 'j 1b', '2: li t0, 20000000', '3: addi t0, t0, -1', 'bnez t0, 3b'));
  const begin = performance.now(), [trial] = await machine.trials({trials: [{}], limit: LIMIT}), took = performance.now() - begin;
  assert.deepEqual(trial.end, {timeout: true});
  assert.ok(took < LIMIT + 2 * TOLERANCE, `took ${Math.round(took)} ms`);
});
test('input is not a place to write to', async () => {
  await build(wrap(...PRINT.map(line => line === 'li a0, 1' ? 'li a0, 0' : line), 'mv s1, a0') + TEXT);
  const done = await machine.run();
  assert.deepEqual([done.out, done.regs[9]], ['', BigInt.asUintN(64, -9n)]);
});

// Takes 256 MB, a page at a time. The machine has 32 MB.
const EAT = ['li a0, 0', 'li a1, 0x10000000', 'li a2, 3', 'li a3, 0x4022', 'li a4, -1', 'li a5, 0', 'li a7, 222', 'ecall', 'mv s0, a0', 'li t1, 4096', '9: sd t1, 0(s0)', 'add s0, s0, t1', 'j 9b'];
const FORK = ['li a7, 220', 'li a0, 17', 'li a1, 0', 'li a2, 0', 'li a3, 0', 'li a4, 0', 'ecall'];
const THREAD = ['li a7, 220', 'li a0, 0x10f00', 'la a1, top', 'li a2, 0', 'li a3, 0', 'li a4, 0', 'ecall'], STACK = '.balign 16\nstack: .zero 4096\ntop:\n';
test('a program that takes too much memory: the reply says so, and Linux\'s own words stay out of the output', async () => {
  await build(wrap(...PRINT, ...EAT) + TEXT);
  const run = await machine.run();
  assert.deepEqual([run.out, run.end, run.crash], ['hello\n', {signal: 9, memory: true}, undefined]);
  const answer = await machine.open({turnMs: 4000});
  assert.deepEqual([brief(answer), answer.memory, answer.crash], [['exit', 137, 'hello\n'], true, undefined]);
  const [checked] = await machine.check({sets: [{}]}), [trial] = await machine.trials({trials: [{}]});
  assert.deepEqual([checked.out, checked.memory, trial.out, trial.end], ['hello\n', true, 'hello\n', {signal: 9, memory: true}]);
  // Only a child took it. The program itself ends as it wants.
  await build(wrap(...FORK, 'bnez a0, 2f', ...EAT, '2: li a0, -1', 'li a1, 0', 'li a2, 0', 'li a3, 0', 'li a7, 260', 'ecall'));
  assert.deepEqual((await machine.run()).end, {status: 0, memory: true});
  // The next program has all of its memory again, and one that ends itself did not run out.
  await build(wrap(...PID, 'li a1, 9', 'li a7, 129', 'ecall'));
  const killed = await machine.run();
  assert.deepEqual([killed.end, killed.crash.line], [{signal: 9}, 7]);
  // Too large to start at all.
  await build(wrap('li t0, 8') + '.bss\n.zero 0x8000000\n');
  await assert.rejects(machine.run(), /more memory than this machine has/);
});
test('a program that is too large for the assembler gives its own stage', async () => {
  // The assembler gets no memory at first, or Linux ends it later.
  for (const times of [4000000, 500000]) {
    const large = await machine.build({source: wrap(`.rept ${times}`, 'addi t0, t0, 1', '.endr')});
    assert.deepEqual([large.ok, large.stage, large.messages], [false, 'memory', []], String(times));
    assert.doesNotMatch(large.out, /Killed process/);
  }
  await build(wrap('li t0, 8'));
});
for (const [name, start] of [['a child', FORK], ['a thread', THREAD]]) test(`the limit counts while ${name} runs and the program itself waits for a line`, async () => {
  await build(wrap(...start, 'bnez a0, 2f', '1: j 1b', '2:', ...READ) + ROOM + STACK);
  const rescue = setTimeout(() => machine.stop(), 3 * TOLERANCE), begin = performance.now();
  let answer = await machine.open({seconds: 1}), turns = 1;
  while (answer.state === 'run') { answer = await machine.more(); turns++; }
  assert.equal(answer.state, 'time');
  assert.ok(turns > 1 && answer.ms >= 1000, `${turns} turns, ${answer.ms} ms`);
  assert.equal((await machine.check({seconds: 1, sets: [{lines: []}]}))[0].state, 'time');
  assert.ok(performance.now() - begin >= 2000);
  clearTimeout(rescue);
});
test('a program that waits for itself in place of its input ends a trial and a run', async () => {
  // It puts the reading end of an empty pipe of its own at input 0, so no line can reach it.
  // It keeps the real input open elsewhere, so what is typed piles up there.
  await build(wrap('li a0, 0', 'li a7, 23', 'ecall', 'la a0, room', 'li a1, 0', 'li a7, 59', 'ecall', 'lw a0, room', 'li a1, 0', 'li a2, 0', 'li a7, 24', 'ecall', ...READ) + ROOM);
  const [trial] = await machine.trials({trials: [{lines: ['a']}], limit: 1000});
  assert.deepEqual([trial.end, trial.regs], [{timeout: true}, null]);
  assert.deepEqual((await machine.run({limit: 1000})).end, {timeout: true});
  // Far more than its pipe can hold. The helper must not wait for room, or it cannot end the program.
  await machine.open();
  for (let n = 0; n < 80; n++) assert.equal((await machine.type({line: 'x'.repeat(1000)})).state, 'wait');
  const begin = performance.now();
  assert.equal((await machine.interrupt()).answer.state, 'exit');
  assert.ok(performance.now() - begin < 1000);
});
test('interrupt answers soon, also when the page asked for a long turn', async () => {
  await build(wrap('1: j 1b'));
  await machine.open({seconds: 60, turnMs: 20});
  const begin = performance.now(), more = machine.more({turnMs: 60000});
  await new Promise(done => setTimeout(done, 200));
  assert.equal(machine.urgent('interrupt'), false);
  machine.hurry();
  assert.equal((await more).state, 'run');
  const {ended, answer} = await machine.interrupt();
  assert.deepEqual([ended, answer.status], [true, 130]);
  // A program that starts others without end.
  await build(wrap('1:', ...FORK, 'j 1b'));
  await machine.open({seconds: 60, turnMs: 500});
  await machine.interrupt();
  assert.ok(performance.now() - begin < 3 * TOLERANCE, `took ${Math.round(performance.now() - begin)} ms`);
  await machine.close();
  await build(wrap('li t0, 8'));
  assert.equal((await machine.run()).regs[5], 8n);
});
// Neither can be ended by a signal to each process: there is always a new one.
for (const [name, body] of [
  ['every copy starts copies', '1: li a0, 17\nli a1, 0\nli a2, 0\nli a3, 0\nli a4, 0\nli a7, 220\necall\nj 1b\n'],
  ['a chain of copies, while the program waits for a line', 'li a0, 17\nli a1, 0\nli a2, 0\nli a3, 0\nli a4, 0\nli a7, 220\necall\nbnez a0, 2f\n' +
    '1: li a0, 17\nli a1, 0\nli a2, 0\nli a3, 0\nli a4, 0\nli a7, 220\necall\nbeqz a0, 1b\nli a0, 0\nli a7, 93\necall\n' +
    '2: li a0, 0\nla a1, room\nli a2, 8\nli a7, 63\necall\nj 2b\n.bss\nroom: .zero 8\n']]) test(`a program that keeps starting copies of itself always ends: ${name}`, async () => {
  await build('.globl _start\n_start:\n' + body);
  const soon = async work => { const began = Date.now(), answer = await work; assert.ok(Date.now() - began < 1000 + TOLERANCE, `${Date.now() - began} ms`); return answer; };
  assert.deepEqual((await soon(machine.run({limit: 1000}))).end, {timeout: true});
  for (const end of ['interrupt', 'stop']) {
    const run = machine.run({limit: 60000});
    await new Promise(done => setTimeout(done, 300));
    await soon(machine[end]());
    assert.deepEqual((await soon(run)).end, {stopped: true});
  }
  let answer = await soon(machine.open({seconds: 1, turnMs: 200}));
  for (let n = 0; n < 40 && answer.state === 'run'; n++) answer = await soon(machine.more({turnMs: 200}));
  assert.ok(['wait', 'time'].includes(answer.state), answer.state);
  await soon(machine.close());
  // Nothing is left of it.
  await build(wrap('li t0, 3'));
  assert.deepEqual((await soon(machine.run({limit: 2000}))).end, {status: 0});
});

// Memory.
const LIST = '.data\nnumbers: .dword 7, 5, 12, 9\n.section .rodata\nfixed: .dword 77\n.bss\n.align 12\nroom: .zero 9000\n.text\n.globl _start\n_start:\n' +
  'la t0, numbers\nld t1, 8(t0)\naddi t1, t1, 1\nsd t1, 8(t0)\naddi sp, sp, -16\nsd t1, 8(sp)\nli a0, 0\nli a7, 93\necall\n';
const at = (built, name) => built.labels.find(label => label.name === name)?.address;
const words = bytes => Array.from(new BigUint64Array(bytes.slice().buffer), Number);
const memory = (address, length) => machine.read({address, length}).bytes;

test('build gives the labels, their sizes and their sections, and only the program\'s own', async () => {
  const names = built => built.labels.map(({name, size, section}) => [name, size, section]);
  assert.deepEqual(names(await build(LIST)), [['_start', 40, '.text'], ['fixed', 8, '.rodata'], ['numbers', 32, '.data'], ['room', 9000, '.bss']]);
  // Two at one address, one at the end, a name that the linker also uses, and some that are not labels.
  const built = await build('.equ n, 4\n.data\na:\nb: .byte 1\n.align 3\n.Lc: .dword 2\nmy_end:\nend:\n.text\n.globl _start\n_start:\n1: la t0, _end\nj 1b\n');
  assert.deepEqual(names(built).slice(1), [['a', 16, '.data'], ['b', 16, '.data'], ['my_end', 0, '.data'], ['end', 0, '.data']]);
  assert.equal(at(built, 'a'), at(built, 'b'));
  // Neighbours, and memory of a thread, which has no address of its own.
  assert.deepEqual(names(await build('.data\na: .byte 1\nb: .byte 2, 3\nc: .byte 4\n.section .tbss,"awT",@nobits\nt: .zero 64\n.text\n.globl _start\n_start: nop\n')),
    [['_start', 4, '.text'], ['a', 1, '.data'], ['b', 2, '.data'], ['c', 1, '.data']]);
});
test('a name that is set to an address is a label too, and one set to a number is not', async () => {
  const built = await build('.data\nnumbers: .dword 7, 5, 12, 9\n.equ second, numbers + 8\n.equ size, . - numbers\n.text\n.globl _start\n_start: nop\n');
  assert.deepEqual(built.labels.slice(1).map(({name, size}) => [name, size]), [['numbers', 8], ['second', 24]]);
});
test('a long run of letters does not hold up a build', () => {
  const begin = performance.now();
  for (const text of ['a'.repeat(47000), 'a '.repeat(23000), 'a' + ' '.repeat(47000)]) layout('', text);
  assert.ok(performance.now() - begin < 300, String(performance.now() - begin));
  // The names that the learner used, also when the linker has them too.
  const row = name => '0000000000010000 g       .data\t0000000000000000 ' + name + '\n', part = '  0 .data 00000008  0000000000010000  0000000000010000  00000000  2**0\n                  CONTENTS, ALLOC, LOAD, DATA\n';
  const names = source => layout(part + ['_end', '_edata', 'mine'].map(row).join(''), source).labels.map(({name}) => name);
  assert.deepEqual([names(''), names('_end: nop'), names('x:_end :\n my_edata: _edata')], [['mine'], ['_end', 'mine'], ['_end', 'mine']]);
});
test('after a refused request there is nothing left of its program, nor of the one before', async () => {
  for (const trial of [{set: [{label: 'numbers', offset: -1, bytes: [1]}]}, {changes: [{register: 'q9', from: 1, to: 2}]}]) {
    const built = await build(LIST), first = await machine.step();
    await assert.rejects(machine.trials({trials: [{start: 5, address: 0x200000, ...trial}]}), /offset must be|There is no register/);
    assert.equal(memory(at(built, 'numbers'), 8), null);
    const {pc, regs, steps} = await machine.step();
    assert.deepEqual([pc, regs, steps], [first.pc, first.regs, 1], 'the next step begins the learner\'s own program');
  }
  const built = await build(LIST);
  await machine.step();
  assert.equal((await machine.build({source: '#'.repeat(50000)})).stage, 'size');
  assert.equal(memory(at(built, 'numbers'), 8), null, 'a source that is too long');
});
test('a page that the program took away ends the program when it is read, and the next request works', async () => {
  const built = await build('.data\n.align 12\npage: .dword 7\n.zero 4088\n.text\n.globl _start\n_start:\nla a0, page\nli a1, 4096\nli a7, 215\necall\nli a7, 93\necall\n');
  assert.deepEqual((await machine.run()).end, {status: 0});
  assert.deepEqual((await machine.run({memory: [{label: 'page', length: 8}]})).end, {signal: 11}, 'INTERFACE.md says so');
  assert.deepEqual((await machine.run()).end, {status: 0});
  assert.equal(at(built, 'page') % 4096, 0);
});
test('reads the memory of a paused program, from the first step on', async () => {
  const built = await build(LIST), numbers = at(built, 'numbers');
  assert.equal(memory(numbers, 8), null, 'before the first step');
  let state = await machine.step();
  assert.deepEqual(words(memory(numbers, 32)), [7, 5, 12, 9]);
  assert.deepEqual(words(memory(BigInt(at(built, 'fixed')), 8)), [77]);
  assert.deepEqual([memory(at(built, 'room') + 4090, 4096).length, memory(at(built, 'room') + 8999, 1)], [4096, Uint8Array.of(0)]);
  for (let i = 0; i < 6; i++) state = await machine.step();
  assert.deepEqual(words(memory(numbers, 32)), [7, 6, 12, 9]);
  assert.deepEqual(words(memory(state.regs[2] + 8n, 8)), [6]);
  while (!state.end) state = await machine.step();
  assert.deepEqual([state.end, memory(numbers, 8)], [{status: 0}, null]);
});
test('a program does not notice a read, wherever it is', async () => {
  const built = await build(LIST), walk = async look => {
    const seen = [];
    let state = await machine.step({restart: true});
    for (; !state.end; state = await machine.step()) { seen.push([state.pc, state.regs]); look(state); }
    return [seen, state.end, state.regs];
  };
  const plain = await walk(() => {});
  assert.deepEqual(await walk(({regs}) => {
    for (const address of [0, 8, 0x10000000, 2 ** 40, 2 ** 47, 2n ** 63n, 2n ** 64n - 1n, 0xffffffff80000000n]) assert.equal(memory(address, 4096).length, 0, String(address));
    memory(regs[2] - 4096n, 4096); memory(regs[2], 4096);
    assert.equal(memory(2 ** 38 - 1, 4096).length, 1, 'the last byte of the stack');
    for (const {address} of built.labels) assert.equal(memory(address, 8).length, 8);
    // Up to the end of what is there, and no further.
    const rest = memory(at(built, 'room') + 8999, 4096).length;
    assert.ok(rest >= 1 && rest < 4096, String(rest));
  }), plain);
});
test('memory is null while a program runs or waits, and after a Stop', async () => {
  const ECHO = '.globl _start\n_start:\nli a0, 0\nla a1, line\nli a2, 8\nli a7, 63\necall\n1: j 1b\n.data\nline: .dword 3\n', line = at(await build(ECHO), 'line');
  let state = await machine.step();
  assert.deepEqual(words(memory(line, 8)), [3]);
  while (!state.waiting) state = await machine.step();
  assert.equal(memory(line, 8), null, 'a step that waits');
  await machine.type({line: 'ab'});
  assert.deepEqual([...memory(line, 4)], [97, 98, 10, 0]);
  assert.equal((await machine.open({turnMs: 30})).state, 'wait');
  assert.equal(memory(line, 8), null, 'open waits');
  for (const turnMs of [0, 5, 40]) { await machine.type({line: 'ab', turnMs}).catch(() => {}); assert.equal(memory(line, 8), null, 'open runs'); }
  await machine.close();
  assert.equal(memory(line, 8), null, 'closed');
  await machine.run({limit: 50});
  assert.equal(memory(line, 8), null, 'after a run');
});
test('refuses an address or a length that makes no sense', async () => {
  await build(LIST); await machine.step();
  for (const address of [undefined, null, '65768', -1, -1n, 1.5, NaN, Infinity]) assert.throws(() => memory(address, 8), /address must be/, String(address));
  for (const length of [undefined, 0, -8, 1.5, 4097, '8', NaN]) assert.throws(() => memory(65768, length), /length must be/, String(length));
  for (const wanted of [{}, [{}], [{label: 'numbers'}], [{label: 'numbers', length: 4097}], Array(17).fill({label: 'numbers', length: 1})]) {
    await assert.rejects(machine.run({memory: wanted}), /memory must be/);
    await assert.rejects(machine.trials({trials: [{}], memory: wanted}), /memory must be/);
  }
});
test('run and trials give the memory at the exit', async () => {
  const built = await build(LIST), wanted = [{label: 'numbers', length: 32}, {label: 'gone', length: 8}];
  const done = await machine.run({memory: wanted});
  assert.deepEqual([done.memory[0].address, words(done.memory[0].bytes), done.memory[1]], [at(built, 'numbers'), [7, 6, 12, 9], null]);
  assert.equal('memory' in await machine.run(), false);
  const set = (...bytes) => ({set: [{label: 'numbers', offset: 8, bytes}]}), moved = 0x200000;
  const results = await machine.trials({memory: wanted, trials: [{}, set(40, 1), {address: moved, ...set(50)}, {}]});
  assert.deepEqual(results.map(({changed, memory: [{bytes}]}) => [changed, words(bytes)[1]]), [[0, 6], [1, 297], [1, 51], [0, 6]]);
  assert.ok(results[2].memory[0].address > moved);
  // Never put where it would hurt: no label, no room, not the program's to change.
  const no = [{label: 'gone', bytes: [1]}, {label: 'numbers', offset: 30, bytes: [1, 2, 3]}, {label: 'numbers', offset: 32, bytes: [1]}, {label: 'fixed', bytes: [1]}, {label: '_start', bytes: [0]}, {label: 'numbers', bytes: []}];
  const [same] = await machine.trials({memory: wanted, trials: [{set: no}]});
  assert.deepEqual([same.changed, same.end, words(same.memory[0].bytes)], [0, {status: 0}, [7, 6, 12, 9]]);
  for (const bad of [{offset: -1, bytes: [1]}, {offset: 0.5, bytes: [1]}, {bytes: Array(4097).fill(1)}]) await assert.rejects(machine.trials({trials: [{set: [{label: 'numbers', ...bad}]}]}), /offset must be/);
  // On pages that nothing used yet, and with a name that the linker also uses.
  await build('.data\n.zero 20000\nend: .dword 1\n.zero 20000\n.globl _start\n.text\n_start: li a7, 93\necall\n');
  const far = await machine.trials({memory: [{label: 'end', length: 8}], trials: [{}, ...[{}, {address: moved}].map(trial => ({...trial, set: [{label: 'end', bytes: [9]}]}))]});
  assert.deepEqual(far.map(({changed, end, memory: [one]}) => [changed, end, words(one.bytes)]), [[0, {status: 0}, [1]], [1, {status: 0}, [9]], [1, {status: 0}, [9]]]);
  // A program that never asked to exit.
  await build('.globl _start\n_start: j _start\n.data\nnumbers: .dword 1\n');
  assert.deepEqual((await machine.run({limit: 50, memory: wanted})).memory, [null, null]);
  assert.deepEqual((await machine.trials({trials: [{}], maxSteps: 20, memory: wanted}))[0].memory, [null, null]);
  for (const name of ['run', 'trials']) {
    const cut = machine[name]({trials: [{}], memory: wanted});
    const timer = setTimeout(() => machine.stop(), 60);
    assert.deepEqual([await cut].flat()[0].memory, [null, null], name);
    clearTimeout(timer);      // or it may stop the next test's request
  }
});

// Several files: each one assembled, then joined. Messages, code and states name the file.
const MAIN = '.globl _start\n_start:\n  la a0, value\n  ld a0, 0(a0)\n  call twice\n  li a7, 93\n  ecall\n.data\nvalue: .dword 21\n';
const TWICE = '.globl twice\ntwice:\n  add a0, a0, a0\n  ret\n';
const files = (...list) => list.map(([name, text]) => ({name, text}));
test('build joins several files, and code and labels name each file', async () => {
  const built = await machine.build({files: files(['main.s', MAIN], ['twice.s', TWICE])});
  assert.ok(built.ok, built.stage + built.out);
  assert.deepEqual([...new Set(built.code.map(({file}) => file))], ['main.s', 'twice.s']);
  assert.deepEqual(built.code.filter(({file}) => file === 'twice.s').map(({line, text}) => [line, text]), [[3, 'add a0,a0,a0'], [4, 'jalr zero,0(ra)']]);
  assert.deepEqual(built.labels.map(({name}) => name), ['_start', 'twice', 'value']);
  assert.equal('objects' in built, false);
  const done = await machine.run();
  assert.deepEqual([done.end, done.regs[10], done.line, done.file], [{status: 42}, 42n, 0, null]);
  await machine.step({restart: true});
  let state;
  do state = await machine.step({}); while (state.file !== 'twice.s');
  assert.deepEqual([state.ran, state.ranFile, state.line, state.file], [5, 'main.s', 3, 'twice.s']);
  // With source alone nothing names a file, as before.
  const one = await build(wrap('li t0, 3'));
  assert.equal(one.code.some(row => 'file' in row), false);
  const step = await machine.step({restart: true});
  assert.equal('file' in step || 'ranFile' in step, false);
});
test('a missing name, two names alike and errors in two files are named with their file and line', async () => {
  const missing = await machine.build({files: files(['main.s', MAIN])});
  assert.deepEqual([missing.ok, missing.stage, missing.messages], [false, 'link', [{line: 5, file: 'main.s', kind: 'error', text: "undefined reference to `twice'"}]]);
  const twice = await machine.build({files: files(['main.s', MAIN], ['twice.s', TWICE], ['again.s', TWICE])});
  assert.deepEqual([twice.stage, twice.messages.map(({file, line}) => [file, line])], ['link', [['again.s', 3]]]);
  assert.match(twice.messages[0].text, /multiple definition of `twice'; twice\.o:.*twice\.s:3: first defined here/);
  const wrong = await machine.build({files: files(['main.s', MAIN.replace('ecall', 'ecal')], ['twice.s', TWICE.replace('ret', 'rett')])});
  assert.deepEqual([wrong.stage, wrong.messages.map(({file, line, kind}) => [file, line, kind])], ['assemble', [['main.s', 7, 'error'], ['twice.s', 4, 'error']]]);
  // The old form keeps its messages without a file.
  assert.deepEqual((await machine.build({source: MAIN})).messages, [{line: 5, kind: 'error', text: "undefined reference to `twice'"}]);
});
test('a linker script places the parts, and its faults are named', async () => {
  const script = 'SECTIONS {\n  . = 0x200000;\n  .text : { *(.text) }\n  . = 0x300000;\n  .data : { *(.data) }\n}\n';
  const built = await machine.build({files: files(['main.s', MAIN], ['twice.s', TWICE], ['place.ld', script])});
  assert.ok(built.ok, built.out);
  assert.deepEqual([built.code[0].address, built.labels.find(({name}) => name === 'value').address], [0x200000, 0x300000]);
  assert.deepEqual((await machine.run()).end, {status: 42});
  const bad = await machine.build({files: files(['main.s', MAIN], ['twice.s', TWICE], ['place.ld', 'SECTIONS {\n  .text : { *(.text) \n  oops\n}\n'])});
  assert.deepEqual([bad.stage, bad.messages.map(({file, kind}) => [file, kind])], ['link', [['place.ld', 'error']]]);
});
test('inspect lists the parts, names and relocations of each file, and the segments of the program', async () => {
  const built = await machine.build({files: files(['main.s', MAIN], ['twice.s', TWICE]), inspect: true});
  assert.deepEqual(built.objects.map(({name, type}) => [name, type]), [['main.o', 'relocatable'], ['twice.o', 'relocatable']]);
  const [main] = built.objects;
  assert.deepEqual(main.parts.map(({name, size}) => [name, size]), [['.text', 28], ['.data', 8], ['.bss', 0]]);
  assert.deepEqual(main.names.map(({name, section, global}) => [name, section, global]), [['value', '.data', false], ['_start', '.text', true], ['twice', '*UND*', true]]);
  assert.deepEqual(main.relocations.map(({section, offset, type, name}) => [section, offset, type, name]),
    [['.text', 0, 'R_RISCV_PCREL_HI20', 'value'], ['.text', 4, 'R_RISCV_PCREL_LO12_I', '.L0'], ['.text', 12, 'R_RISCV_CALL_PLT', 'twice']]);
  assert.deepEqual(main.segments, []);
  const {program} = built;
  assert.deepEqual([program.name, program.type, program.entry, program.relocations], ['program', 'executable', built.code[0].address, []]);
  assert.deepEqual(program.segments.filter(({type}) => type === 'LOAD').map(({flags}) => flags), ['rx', 'rw']);
  assert.ok(program.names.some(({name, section}) => name === 'twice' && section === '.text'));
});
test('files are checked before anything runs', async () => {
  const bad = [{files: []}, {files: files(['main.c', MAIN])}, {files: files(['../x.s', MAIN])}, {files: files(['a.s', MAIN], ['a.s', TWICE])},
    {files: files(['a.ld', 'x'])}, {files: files(['a.s', MAIN], ['a.ld', ''], ['b.ld', ''])}, {source: MAIN, files: files(['a.s', MAIN])}, {files: [{name: 'a.s'}]}, {}];
  for (const request of bad) await assert.rejects(machine.build(request), Error, JSON.stringify(request));
  const big = await machine.build({files: files(['a.s', 'x'.repeat(30000)], ['b.s', 'y'.repeat(30000)])});
  assert.deepEqual([big.ok, big.stage], [false, 'size']);
});
test('a state has the floating point registers, also at the exit', async () => {
  await build(wrap('li t0, 3', 'fcvt.d.l ft0, t0', 'fdiv.d ft1, ft0, ft0', 'li t1, 0', 'fcvt.d.l ft2, t1', 'fdiv.d ft3, ft0, ft2'));
  let state = await machine.step({restart: true});
  assert.deepEqual([state.fregs.length, state.fregs[0], state.fflags], [32, 0n, 0]);
  for (let n = 0; n < 6; n++) state = await machine.step({});
  const double = n => { const view = new DataView(new ArrayBuffer(8)); view.setBigUint64(0, n); return view.getFloat64(0); };
  assert.deepEqual([double(state.fregs[0]), double(state.fregs[1]), double(state.fregs[3]), state.fflags], [3, 1, Infinity, 8]);
  const done = await machine.run();
  assert.deepEqual([double(done.fregs[3]), done.fflags], [Infinity, 8]);
});
test('after review: a refused list, a crash, a script that Linux cannot load, a moved trial and other faults of ld', async () => {
  const two = files(['main.s', MAIN], ['twice.s', TWICE]);
  assert.ok((await machine.build({files: two})).ok);
  await assert.rejects(machine.build({files: files(['-x.s', MAIN])}), /not such a name/);
  await assert.rejects(machine.run(), /Build a program first/, 'a refused list clears the program');
  const crash = await machine.build({files: files(['main.s', MAIN], ['twice.s', TWICE.replace('add a0, a0, a0', 'ld a0, 0(zero)')])});
  assert.ok(crash.ok, crash.out);
  assert.deepEqual((await machine.run()).crash, {line: 3, file: 'twice.s', past: false, address: BigInt(crash.code.find(({file}) => file === 'twice.s').address), cause: 13, value: 0n}, 'a load page fault at address 0');
  const low = await machine.build({files: [...two, {name: 'place.ld', text: 'SECTIONS {\n  . = 0;\n  .text : { *(.text) }\n}\n'}]});
  assert.deepEqual([low.ok, low.stage, low.messages.map(({file, line}) => [file, line])], [false, 'link', [['place.ld', 0]]]);
  assert.match(low.messages[0].text, /^section \.text is at 0x0: a program must lie from 0x10000/);
  const overlap = await machine.build({files: [...two, {name: 'place.ld', text: 'SECTIONS {\n  .text 0x20000 : { *(.text) }\n  .data 0x20004 : { *(.data) }\n}\n'}]});
  assert.equal(overlap.stage, 'link');
  assert.ok(overlap.messages.length > 0 && overlap.messages.every(({file, line}) => file === null && line === 0), JSON.stringify(overlap.messages));
  assert.ok((await machine.build({files: two})).ok);
  const [moved] = await machine.trials({trials: [{address: 0x200000}]});
  assert.deepEqual([moved.end, moved.entry >= 0x200000], [{status: 42}, true]);
  assert.ok((await machine.build({files: [...two, {name: 'place.ld', text: 'SECTIONS {\n  . = 0x200000;\n  .text : { *(.text) }\n  .data : { *(.data) }\n}\n'}]})).ok);
  await assert.rejects(machine.trials({trials: [{address: 0x300000}]}), /linker script cannot be moved/);
  const listed = await machine.build({files: two, inspect: true});
  assert.equal(listed.objects[0].names.find(({name}) => name === 'twice').global, true);
});
test('after review: a program too large for the room has no file with source, and null without a script', async () => {
  const big = '.globl _start\n_start: li a7, 93\necall\n.bss\n.space 0x40000000\n';
  const one = await machine.build({source: big});
  assert.deepEqual([one.stage, one.messages.map(message => 'file' in message)], ['link', [false]]);
  const two = await machine.build({files: [{name: 'big.s', text: big}]});
  assert.deepEqual([two.stage, two.messages.at(-1).file, two.messages.at(-1).line], ['link', null, 0]);
});

// Vectors and Zbb ("Vectors and Zbb" in INTERFACE.md). The qemu comparison checks each instruction;
// these check what a page sees, and what Linux has to do for vectors.
const bytes = register => Array.from(register);
const dwords = (...numbers) => bytes(new Uint8Array(new BigUint64Array(numbers.map(BigInt)).buffer));
test('a vector program runs, steps and gives its vector registers, vl and vtype', async () => {
  const list = '.data\nx: .dword 1, 2, 3, 4, 5\n';
  await build('.option arch, +v\n' + wrap('la a1, x', 'li a0, 5', '1: vsetvli t0, a0, e64, m1, ta, ma', 'vle64.v v1, (a1)', 'vadd.vv v1, v1, v1', 'vse64.v v1, (a1)',
    'addi s1, s1, 1', 'slli t1, t0, 3', 'add a1, a1, t1', 'sub a0, a0, t0', 'bnez a0, 1b') + list);
  const done = await machine.run({memory: [{label: 'x', length: 40}]});
  assert.deepEqual([done.end, done.regs[9], done.vl, done.vtype, done.vregs.length, done.vregs[0].length], [{status: 0}, 3n, 1, 0xd8n, 32, 16]);
  assert.deepEqual(bytes(done.memory[0].bytes), dwords(2, 4, 6, 8, 10));
  assert.deepEqual(bytes(done.vregs[1]), dwords(10, 8));      // the place after vl keeps what it held
  let state = await machine.step({restart: true});
  while (state.ran !== 7) state = await machine.step({});
  assert.deepEqual([state.vl, bytes(state.vregs[1])], [2, dwords(1, 2)]);
});
test('vector registers are null until the program uses vectors, and none of another program shows', async () => {
  await build('.option arch, +v\n' + wrap('li a0, 2', 'vsetvli t0, a0, e64, m1, ta, ma', 'li t1, 77', 'vmv.v.x v3, t1'));
  assert.equal((await machine.run({})).vregs[3][0], 77);
  await build('.option arch, +v\n' + wrap('li s1, 1', 'li a0, 2', 'vsetvli t0, a0, e64, m1, ta, ma'));
  const first = await machine.step({restart: true});
  assert.deepEqual([first.vregs, first.vl, first.vtype], [null, null, null]);
  await machine.step({});
  const set = await machine.step({});
  assert.deepEqual([set.vl, set.vregs.every(register => register.every(byte => byte === 0))], [2, true]);
  await build(wrap('li s1, 1'));
  assert.equal((await machine.run({})).vregs, null);
});
test('a vector load and store that meet pages Linux has not given yet end right, with vstart 0', async () => {
  // That the elements before vstart are kept, the QEMU comparison checks with vstart written directly.
  // .bss pages come at their first use. The store and the load cross from one page into the next.
  await build('.option arch, +v\n' + wrap('la a0, room', 'li t1, 4096', 'add a0, a0, t1', 'addi a0, a0, -8', 'li a1, 4', 'vsetvli t0, a1, e64, m2, ta, ma',
    'vid.v v2', 'vse64.v v2, (a0)', 'vle64.v v4, (a0)', 'vmv.x.s s1, v5', 'csrr s2, vstart') + '.bss\n.balign 4096\nroom: .zero 12288\n');
  const done = await machine.run({});
  assert.deepEqual([done.end, done.regs[9], done.regs[18], bytes(done.vregs[4]).concat(bytes(done.vregs[5]))], [{status: 0}, 2n, 0n, dwords(0, 1, 2, 3)]);
});
test('a system call discards the vector registers, as Linux does on every RISC-V processor', async () => {
  // Linux fills them with ones and makes vtype illegal (riscv_v_vstate_discard), so a program sets vtype again after a call.
  await build('.option arch, +v\n' + wrap('li a0, 2', 'vsetvli t0, a0, e64, m1, ta, ma', 'li t1, -5', 'vmv.v.x v9, t1', 'la a0, time', 'li a1, 0', 'li a7, 101', 'ecall',
    'csrr s1, vtype', 'csrr s2, vl') + '.data\n.balign 8\ntime: .dword 0, 20000000\n');
  const done = await machine.run({limit: 3000});
  assert.deepEqual([done.end, done.regs[9], done.regs[18], done.vregs.every(register => register.every(byte => byte === 255))], [{status: 0}, 1n << 63n, 0n, true]);
});
test('two processes keep their own vector registers while Linux switches between them', async () => {
  // Both spin long enough for the timer to switch between them, with different numbers in v9. Each prints a capital
  // letter before its spin and a small one after it, so both capitals first show that the spins overlapped.
  // The child ends with 3 times its number, 18, and the parent adds 15 for its own.
  const say = register => ['li a0, 1', `mv a1, ${register}`, 'li a2, 1', 'li a7, 64', 'ecall'];
  await build('.option arch, +v\n.globl _start\n_start:\n' + [...FORK, 'mv s3, a0', 'la s5, letters', 'bnez s3, 3f', 'addi s5, s5, 2', '3:', ...say('s5'),
    'li a1, 2', 'vsetvli t0, a1, e64, m1, ta, ma', 'seqz t1, s3', 'addi t1, t1, 5', 'vmv.v.x v9, t1',
    'li t2, 3000000', '1: addi t2, t2, -1', 'bnez t2, 1b', 'vredsum.vs v10, v9, v9', 'vmv.x.s s4, v10', 'addi s6, s5, 1', ...say('s6'), 'bnez s3, 2f', 'mv a0, s4', 'li a7, 93', 'ecall',
    '2: li a0, -1', 'la a1, status', 'li a2, 0', 'li a3, 0', 'li a7, 260', 'ecall', 'lw t3, status', 'srli t3, t3, 8', 'add a0, t3, s4', 'li a7, 93', 'ecall'].join('\n') +
    '\n.data\n.balign 8\nstatus: .dword 0\nletters: .ascii "PpCc"\n');
  const done = await machine.run({limit: 30000});
  assert.deepEqual(done.end, {status: 33});
  assert.match(done.out, /^(PC|CP)(pc|cp)$/, 'the spins did not overlap, so this checked no switch');
});
test('illegal vector encodings stop the program with signal 4', async () => {
  // Some are written as their number, because the assembler refuses them. Such a word has no source line,
  // so for those the check is that the vsetvli before it ran (t0 holds 16) and the word stopped the program.
  // A program never sees vectors off: Linux turns them on at the first vector instruction or CSR.
  const cases = {
    'vadd.vv v1, v2, v4 with groups of 2 (v1 is not the start of a group)': ['vsetvli t0, x0, e8, m2, ta, ma', 'vadd.vv v1, v2, v4'],
    'vadd.vv v0, v8, v16, v0.t (a masked result in v0)': ['vsetvli t0, x0, e8, m1, ta, ma', '.4byte 0x00880057'],
    'vrsub.vv, which does not exist': ['vsetvli t0, x0, e8, m1, ta, ma', '.4byte 0x0e8800d7'],
    'vsub.vi, which does not exist': ['vsetvli t0, x0, e8, m1, ta, ma', '.4byte 0x0a82b0d7'],
    'vadd.vv with vtype illegal': ['li a1, -1', 'slli a1, a1, 63', 'vsetvl t0, x0, a1', 'vadd.vv v1, v2, v3'],
    'vmseq.vv v9, v8, v16 with groups of 2 (the mask inside a source group)': ['vsetvli t0, x0, e8, m2, ta, ma', 'vmseq.vv v9, v8, v16'],
    'vredsum.vs with vstart above 0': ['vsetvli t0, x0, e8, m1, ta, ma', 'csrwi vstart, 1', 'vredsum.vs v1, v2, v3'],
  };
  for (const [name, lines] of Object.entries(cases)) {
    await build('.option arch, +v\n' + wrap(...lines));
    const ended = await machine.run({}), raw = lines.at(-1).startsWith('.4byte');
    assert.deepEqual([ended.end, raw ? ended.regs[5] : ended.crash.line], [{signal: 4}, raw ? 16n : 3 + lines.length], name);
  }
});
test('Zbb works, and a vector instruction that the processor lacks stops the program with signal 4', async () => {
  await build('.option arch, +zbb\n' + wrap('li t0, 182', 'cpop s1, t0', 'clz s2, t0', 'ctz s3, t0', 'li t1, 5', 'li t2, -3', 'max s4, t1, t2', 'rev8 s5, t0'));
  const done = await machine.run({});
  assert.deepEqual([done.regs[9], done.regs[18], done.regs[19], done.regs[20], done.regs[21]], [5n, 56n, 1n, 5n, 0xb600000000000000n]);
  for (const line of ['vfadd.vv v1, v2, v3', 'vluxei64.v v1, (a0), v2', 'vlseg2e64.v v2, (a0)', 'vdiv.vv v1, v2, v3']) {
    await build('.option arch, +v\n' + wrap('la a0, x', 'li a1, 2', 'vsetvli t0, a1, e64, m1, ta, ma', line) + '.data\nx: .zero 64\n');
    const ended = await machine.run({});
    assert.deepEqual([ended.end, ended.crash.line], [{signal: 4}, 7], line);
  }
});

// A program without Linux: machine 'bare'. INTERFACE.md, "Without Linux".
const SCRIPT = {name: 'link.ld', text: 'SECTIONS\n{\n  . = 0x80000000;\n  .text : { *(.text) }\n  .data : { *(.data) }\n  .bss : { *(.bss) }\n  . = ALIGN(16) + 0x1000;\n  stack_top = .;\n}\n'};
const OFF = ['li t0, 0x100000', 'li t1, 0x5555', 'sw t1, 0(t0)'];
const bare = async (lines, data = '') => {
  const built = await machine.build({files: [{name: 'main.s', text: ['.text', '.globl _start', '_start:', ...lines, ''].join('\n') + data}, SCRIPT], machine: 'bare'});
  assert.ok(built.ok, built.out);
  return built;
};
// Sends the text at a0, waiting for the serial port when wait is true.
const send = wait => ['li t0, 0x10000000', 'next:', 'lbu t1, 0(a0)', 'beqz t1, done',
  ...(wait ? ['wait:', 'lbu t2, 5(t0)', 'andi t2, t2, 0x20', 'beqz t2, wait'] : []), 'sb t1, 0(t0)', 'addi a0, a0, 1', 'j next', 'done:'];
test('INTERFACE.md lists what the engine needs from a Bare', () => {
  const used = [...new Set([...read('runtime/js/engine.mjs').matchAll(/\bbare\.(\w+)/g)].map(found => found[1]))].sort();
  assert.deepEqual(table(doc, '## Another emulator without Linux').sort(), used);
});
test('without Linux: a program that waits for the serial port prints all, and one that does not loses bytes', async () => {
  await bare(['la a0, text', ...send(true), ...OFF], '.data\ntext: .string "Hello, board\\n"\n');
  const done = await machine.run({});
  assert.deepEqual([done.out, done.end, done.exited, done.line, done.csrs.mtvec], ['Hello, board\n', {status: 0}, true, 0, 0n]);
  await bare(['la a0, text', ...send(false), ...OFF], '.data\ntext: .string "Hello, board\\n"\n');
  assert.equal((await machine.run({})).out, 'H\n');
  // With the FIFO on, 16 bytes wait.
  await bare(['li t0, 0x10000000', 'li t1, 1', 'sb t1, 2(t0)', 'la a0, text', ...send(false), ...OFF], '.data\ntext: .string "Hello, board\\n"\n');
  assert.equal((await machine.run({})).out, 'Hello, board\n');
});
test('without Linux: the test device gives a status, and a reset', async () => {
  await bare(['li t0, 0x100000', 'li t1, (7 << 16) | 0x3333', 'sw t1, 0(t0)']);
  assert.deepEqual((await machine.run({})).end, {status: 7});
  await bare(['li t0, 0x100000', 'li t1, 0x7777', 'sw t1, 0(t0)']);
  assert.deepEqual((await machine.run({})).end, {reset: true});
});
test('without Linux: a timer interrupt comes at the instruction where it is due, and mret goes back', async () => {
  // The loop counts in s3 until the handler has run once. mtime goes up by 1 every 16 instructions.
  const built = await bare(['la t0, handler', 'csrw mtvec, t0', 'li s0, 0x2004000', 'li s1, 0x200bff8', 'ld t0, 0(s1)', 'addi t0, t0, 100', 'sd t0, 0(s0)',
    'li t0, 0x80', 'csrw mie, t0', 'csrsi mstatus, 8', 'loop:', 'addi s3, s3, 1', 'beqz s2, loop', ...OFF,
    'handler:', 'ld s6, 0(s1)', 'csrr s4, mepc', 'csrr s5, mcause', 'li s2, 1', 'ld s7, 0(s0)', 'li t0, -1', 'sd t0, 0(s0)', 'mret']);
  const runs = [await machine.run({}), await machine.run({})];
  const [done] = runs, loop = done.regs[20];
  assert.deepEqual(runs.map(one => one.regs[19]), [done.regs[19], done.regs[19]]);
  // The handler's first instruction sees mtime at mtimecmp: the interrupt came in the tick where it was due.
  assert.equal(done.regs[22], done.regs[23]);
  assert.equal(done.regs[21], 0x8000000000000007n);
  assert.ok([0, 4].includes(Number(loop - BigInt(built.code.find(({line}) => line === 15).address))), 'mepc is in the loop');
  // Step to the interrupt: that step runs no instruction, and goes to the handler.
  let state = await machine.step({restart: true});
  while (!state.trap && state.live) state = await machine.step({});
  assert.deepEqual([state.trap, state.line, state.changed], [{cause: 7, interrupt: true}, 21, []]);
  // Vectored: the timer's interrupt goes to mtvec + 4 × 7.
  await bare(['la t0, table', 'ori t0, t0, 1', 'csrw mtvec, t0', 'li s0, 0x2004000', 'li s1, 0x200bff8', 'ld t0, 0(s1)', 'addi t0, t0, 20', 'sd t0, 0(s0)',
    'li t0, 0x80', 'csrw mie, t0', 'csrsi mstatus, 8', 'j .', '.balign 4', 'table:', '.rept 7', 'j wrong', '.endr', 'j timer', 'wrong:', 'li a0, 2', 'j end', 'timer:', 'li a0, 1', 'end:', 'csrr s1, mtvec', ...OFF]);
  const vectored = await machine.run({});
  assert.deepEqual([vectored.regs[10], vectored.regs[9] & 3n], [1n, 1n]);
  assert.ok(built.code.some(({address, line}) => BigInt(address) === state.csrs.mepc && [15, 16].includes(line)), 'mepc is an instruction of the loop');
});
test('without Linux: a wfi waits for the timer, or for ever', async () => {
  await bare(['li s0, 0x2004000', 'li s1, 0x200bff8', 'li t0, 50000', 'sd t0, 0(s0)', 'li t0, 0x80', 'csrw mie, t0', 'wfi', 'ld s2, 0(s1)', ...OFF]);
  const woken = await machine.run({});
  assert.ok(woken.regs[18] >= 50000n && woken.regs[18] < 50010n, String(woken.regs[18]));
  assert.ok(woken.steps < 30, String(woken.steps));
  await bare(['wfi', ...OFF]);
  assert.deepEqual((await machine.run({})).end, {halted: true});
});
test('without Linux: the serial port sends its last bytes also when the program ends another way', async () => {
  await bare(['la a0, text', ...send(true), 'j .'], '.data\ntext: .string "AB\\n"\n');
  assert.deepEqual([(await machine.run({limit: 300})).out, (await machine.trials({trials: [{}], maxSteps: 5000}))[0].out], ['AB\n', 'AB\n']);
  await bare(['la a0, text', ...send(true), '.word 0'], '.data\ntext: .string "AB"\n');
  assert.equal((await machine.run({})).out, 'AB');
  const running = machine.run({limit: 20000});
  await new Promise(done => setTimeout(done, 10));
  machine.stop();
  await running;
});
test('without Linux: a part with AT is loaded there, and a program may set mtime', async () => {
  // .data runs at 0x80080000 but is kept at 0x80040000, as in flash: the start code copies it.
  const files = [{name: 'main.s', text: ['.text', '.globl _start', '_start:', 'la t0, kept', 'la t1, data_start', 'ld t2, 0(t0)', 'sd t2, 0(t1)', 'la t1, value', 'ld s1, 0(t1)',
    'li t0, 0x200bff8', 'li t1, 7000', 'sd t1, 0(t0)', 'ld s2, 0(t0)', ...OFF, '.data', 'value: .dword 42', ''].join('\n')},
    {name: 'link.ld', text: 'SECTIONS\n{\n  . = 0x80000000;\n  .text : { *(.text) }\n  kept = 0x80040000;\n  . = 0x80080000;\n  data_start = .;\n  .data : AT(0x80040000) { *(.data) }\n}\n'}];
  assert.ok((await machine.build({files, machine: 'bare'})).ok);
  const done = await machine.run({});
  assert.equal(done.regs[9], 42n);
  assert.ok(done.regs[18] >= 7000n && done.regs[18] < 7002n, String(done.regs[18]));
  files[1].text = files[1].text.replace('AT(0x80040000)', 'AT(0x10000)');
  const outside = await machine.build({files, machine: 'bare'});
  assert.deepEqual([outside.ok, outside.stage], [false, 'link']);
  assert.match(outside.messages[0].text, /is loaded at 0x10000/);
});
test('without Linux: an interrupt with no handler says so', async () => {
  await bare(['li s0, 0x2004000', 'li t0, 100', 'sd t0, 0(s0)', 'li t0, 0x80', 'csrw mie, t0', 'csrsi mstatus, 8', 'j .']);
  const done = await machine.run({});
  assert.deepEqual([done.end, done.crash.cause, done.crash.interrupt, done.crash.past, done.crash.line], [{fault: 7, interrupt: true}, 7, true, false, 10]);
});
test('without Linux: a fault without a handler says where, and what', async () => {
  await bare(['li t0, 5', 'ld t1, 0(x0)', ...OFF]);
  const load = await machine.run({});
  assert.deepEqual([load.end, load.crash.line, load.crash.cause, load.crash.value, load.exited], [{fault: 5}, 5, 5, 0n, false]);
  await bare(['li a0, 3', 'ecall', ...OFF]);
  assert.deepEqual([(await machine.run({})).crash.cause, (await machine.run({})).crash.line], [11, 5]);
  // A handler that is there runs.
  await bare(['la t0, handler', 'csrw mtvec, t0', 'ld t1, 0(x0)', 'j .', 'handler:', 'csrr s1, mcause', ...OFF]);
  const handled = await machine.run({});
  assert.deepEqual([handled.end, handled.regs[9]], [{status: 0}, 5n]);
});
test('without Linux: memory that the file does not fill holds left-over bytes, and a trial with start changes them', async () => {
  await bare(['la t0, room', 'ld s1, 0(t0)', 'la sp, stack_top', ...OFF], '.bss\nroom: .zero 8\n');
  const [one, again, other] = await machine.trials({trials: [{}, {}, {start: 9}]});
  assert.deepEqual([one.end, one.regs[9] === again.regs[9], one.regs[9] === other.regs[9], one.regs[9] !== 0n], [{status: 0}, true, false, true]);
  const first = await machine.step({restart: true}), memory = machine.read({address: first.pc, length: 8});
  assert.equal(memory.bytes.length, 8);
  assert.equal(machine.read({address: 0x10000000, length: 1}).bytes.length, 0);
  // Every register, sp too, gets another number with start.
  await bare(['mv s1, sp', ...OFF]);
  assert.notEqual((await machine.trials({trials: [{start: 3}]}))[0].regs[9], 0n);
});
test('without Linux: trials with set and changes, and the limits on steps', async () => {
  await bare(['la t0, n', 'ld s1, 0(t0)', 'li s2, 4', 'add s3, s1, s2', ...OFF], '.data\nn: .dword 10\n');
  const [set, changed, few] = await machine.trials({trials: [{set: [{label: 'n', bytes: [20]}]}, {changes: [{register: 's2', from: 4, to: 6}]}, {}], memory: [{label: 'n', length: 8}]});
  assert.deepEqual([set.regs[19], set.changed, changed.regs[19], changed.changed], [24n, 1, 16n, 1]);
  assert.equal(set.memory[0].bytes[0], 20);
  await bare(['j _start']);
  const [endless] = await machine.trials({trials: [{}], maxSteps: 5000});
  assert.deepEqual([endless.end, endless.regs], [{steps: 5000}, null]);
  await assert.rejects(machine.trials({trials: [{address: 0x20000}]}), /cannot be moved/);
  await assert.rejects(machine.open({}), /no typed input/);
});
test('without Linux: Stop ends a program that never ends, and Linux works as before', async () => {
  await bare(['j _start']);
  const running = machine.run({limit: 20000});
  await new Promise(done => setTimeout(done, 300));
  assert.deepEqual(machine.stop(), {stopped: true});
  assert.deepEqual((await running).end, {stopped: true});
  assert.deepEqual((await machine.run({limit: 300})).end, {timeout: true});
  await build(wrap('li t0, 3'));
  assert.deepEqual((await machine.run({})).end, {status: 0});
});
test('without Linux: a part outside the memory fails at link', async () => {
  const built = await machine.build({files: [{name: 'main.s', text: '.globl _start\n_start:\n nop\n'}, {name: 'x.ld', text: 'SECTIONS { . = 0x10000; .text : { *(.text) } }\n'}], machine: 'bare'});
  assert.deepEqual([built.ok, built.stage, built.messages[0].file], [false, 'link', 'x.ld']);
  assert.match(built.messages[0].text, /without Linux must lie from 0x80000000 up to 0x80100000/);
  const plain = await machine.build({source: '.globl _start\n_start:\n li a0, 0x100000\n li a1, 0x5555\n sw a1, 0(a0)\n', machine: 'bare'});
  assert.ok(plain.ok && plain.code[0].address >= 0x80000000, plain.out);
  assert.deepEqual((await machine.run({})).end, {status: 0});
  await assert.rejects(machine.build({source: 'nop\n', machine: 'arm'}), /machine must be/);
});
test('pico2: builds for 32 bits, gives the image, and does not run here', async () => {
  const text = '.globl _start\n_start:\n li t0, 0xd0000000\n li t1, 1 << 25\n sw t1, 0x38(t0)\n sh1add t2, t1, t1\n j _start\n.data\nn: .word 5\n';
  const script = {name: 'pico.ld', text: 'SECTIONS\n{\n  . = 0x10000000;\n  .text : { *(.text) }\n  . = 0x20000000;\n  .data : AT(ADDR(.text) + SIZEOF(.text)) { *(.data) }\n}\n'};
  const built = await machine.build({files: [{name: 'blink.s', text}, script], machine: 'pico2'});
  assert.ok(built.ok, built.out);
  const [code, data] = built.image.segments;
  assert.deepEqual([code.name, code.address, code.load, data.name, data.address, data.load, [...data.bytes]],
    ['.text', 0x10000000, 0x10000000, '.data', 0x20000000, 0x10000000 + code.bytes.length, [5, 0, 0, 0]]);
  assert.equal(built.labels.find(({name}) => name === 'n').address, 0x20000000);
  assert.equal(built.image.entry, 0x10000000);
  assert.match(built.code.at(-1).text, /^c\.j /);
  await assert.rejects(machine.run({}), /runs on the board/);
  const plain = await machine.build({source: '.globl _start\n_start:\n nop\n', machine: 'pico2'});
  assert.deepEqual([plain.ok, plain.image.entry, plain.code[0].address], [true, 0x10000000, 0x10000000]);
  const outside = await machine.build({files: [{name: 'blink.s', text}, {name: 'x.ld', text: 'SECTIONS { . = 0x80000000; .text : { *(.text) } }\n'}], machine: 'pico2'});
  assert.match(outside.messages[0].text, /for the Pico 2 must lie from 0x10000000 up to 0x10400000 or from 0x20000000 up to 0x20082000/);
  // Just over 512 KB fails at size at once, without a long list from objdump. A large .bss is no image, and builds.
  for (const bytes of [600000, 1500000]) {
    const begin = performance.now(), large = await machine.build({source: `.globl _start\n_start:\n nop\n.section .rodata\n.zero ${bytes}\n`, machine: 'pico2'});
    assert.deepEqual([large.ok, large.stage], [false, 'size']);
    assert.ok(performance.now() - begin < 8000, String(performance.now() - begin));
  }
  assert.ok((await machine.build({source: '.globl _start\n_start:\n nop\n.bss\n.zero 300000\n', machine: 'pico2', files: undefined})).ok);
  const huge = await machine.build({source: '.globl _start\n_start:\n nop\n.section .rodata\n.zero 3000000\n', machine: 'pico2'});
  assert.deepEqual([huge.ok, huge.stage], [false, 'size']);
  const wide = await machine.build({source: '.globl _start\n_start:\n ld t0, 0(t1)\n', machine: 'pico2'});
  assert.deepEqual([wide.ok, wide.stage], [false, 'assemble']);
});

// Threads: two threads that take turns, in an order that the page chooses.
const COUNTER = (body) => `.data\ncount: .dword 0\n.text\n.globl _start\n_start:\n la t0, count\n${body}\n li a0, 0\n li a7, 93\n ecall\n`;
const PLAIN = COUNTER(' ld t1, 0(t0)\n addi t1, t1, 1\n sd t1, 0(t0)');
const RETRY = COUNTER('again:\n lr.d t1, (t0)\n addi t1, t1, 1\n sc.d t2, t1, (t0)\n bnez t2, again');
const AMO = COUNTER(' li t1, 1\n amoadd.d t2, t1, (t0)');
const word = bytes => new DataView(bytes.buffer, bytes.byteOffset).getBigUint64(0, true);
const TWO = [{}, {entry: '_start'}];
const counts = async (trials) => (await machine.trials({trials, memory: [{label: 'count', length: 8}]})).map(({end, memory}) => [end, word(memory[0].bytes)]);
test('two threads share memory: in turns of one instruction one update is lost, one after the other none is', async () => {
  await build(PLAIN);
  assert.deepEqual(await counts([{threads: TWO}, {threads: TWO, turn: 20}, {threads: TWO, order: [0, 0, 1, 1, 1, 1, 0, 0]}]),
    [[{status: 0}, 1n], [{status: 0}, 2n], [{status: 0}, 1n]]);
  let state = await machine.step({thread: 1, threads: TWO, restart: true});
  assert.deepEqual([state.thread, state.ran, state.threads.map(one => one.line), state.threads[0].regs[2] - state.threads[1].regs[2]], [1, 6, [6, 6], 0x10000n]);
  for (const n of [0, 0, 0, 1, 1]) state = await machine.step({thread: n});
  assert.deepEqual([state.ran, state.line, state.threads.map(one => [one.line, one.regs[6]])], [7, 8, [[8, 0n], [8, 0n]]], 'both loaded 0');
  assert.equal(word(memory(at(machine.built, 'count'), 8)), 0n, 'nothing stored yet');
});
test('an sc fails after another thread wrote there, so a retry loop and an amoadd lose nothing in any order', async () => {
  await build(RETRY);
  const orders = [{threads: TWO}, {threads: TWO, turn: 2}, {threads: TWO, turn: 3}, {threads: TWO, order: [0, 0, 0, 1, 1, 1, 0, 0, 1, 1, 1]}];
  assert.deepEqual(await counts(orders), orders.map(() => [{status: 0}, 2n]));
  let state = await machine.step({thread: 0, threads: TWO, restart: true});
  for (const n of [0, 0, 1, 1, 1]) state = await machine.step({thread: n});
  const count = BigInt(at(machine.built, 'count'));
  assert.deepEqual(state.threads.map(one => one.reserved), [count, count]);
  for (const n of [0, 0]) state = await machine.step({thread: n});
  assert.deepEqual([state.threads[0].regs[7], state.threads.map(one => one.reserved)], [0n, [null, null]], 'thread 0 stored, and thread 1 lost its reservation');
  for (const n of [1, 1]) state = await machine.step({thread: n});
  assert.equal(state.threads[1].regs[7], 1n, 'so the sc of thread 1 failed');
  await build(AMO);
  assert.deepEqual(await counts(orders), orders.map(() => [{status: 0}, 2n]));
});
test('a thread that asks to exit ends alone, the last one ends the program, and exit_group ends all', async () => {
  await build(PLAIN);
  let state = await machine.step({thread: 0, threads: TWO, restart: true});
  for (let n = 0; n < 7; n++) state = await machine.step({thread: 0});
  assert.deepEqual([state.exited, state.live, state.threads.map(one => [one.live, one.end])], [true, true, [[false, {status: 0}], [true, null]]]);
  state = await machine.step({thread: 0});
  assert.deepEqual([state.ran, state.changed], [0, []]);
  for (let n = 0; n < 8; n++) state = await machine.step({thread: 1});
  assert.deepEqual([state.live, state.end, state.exited, state.threads[1].end], [false, {status: 0}, true, {status: 0}]);
  await build('.globl _start\n_start:\n li a0, 3\n li a7, 94\n ecall\n.globl other\nother:\n j other\n');
  const [trial] = await machine.trials({trials: [{threads: [{}, {entry: 'other'}]}]});
  assert.deepEqual([trial.end, trial.threads.map(one => one.end)], [{status: 3}, [{status: 3}, null]]);
});
test('a thread starts at its label with its own registers, and wrong threads are refused', async () => {
  await build('.globl _start\n_start:\n addi a1, a0, 10\n li a7, 93\n ecall\n.globl two\ntwo:\n addi a1, a0, 20\n addi sp, sp, -16\n sd a1, 8(sp)\n ld a2, 8(sp)\n li a7, 93\n ecall\n');
  const [trial] = await machine.trials({trials: [{threads: [{regs: {a0: 1}}, {entry: 'two', regs: {a0: 2}}], turn: 10}]});
  assert.deepEqual([trial.end, trial.threads.map(one => [one.end, one.regs && [one.regs[11], one.regs[12]]])], [{status: 1}, [[{status: 1}, [11n, 0n]], [{status: 2}, [22n, 22n]]]], 'the program ends with the status of thread 0');
  for (const [threads, words] of [[[{}, {entry: 'nowhere'}], /no such label/], [[{}, {}], /needs an entry/], [[{regs: {sp: 4}}], /other than zero and sp/],
    [[{}, {}, {}, {}, {}], /1 to 4/], [[], /1 to 4/]]) await assert.rejects(machine.step({thread: 0, threads, restart: true}), words);
  await assert.rejects(machine.step({thread: 3, threads: TWO.map(one => ({...one, entry: one.entry && 'two'})), restart: true}), /no thread 3/);
  await assert.rejects(machine.trials({trials: [{threads: [{}], order: [7]}]}), /Each turn/);
  await assert.rejects(machine.step({thread: 0, drain: 0, threads: [{}], restart: true}), /stores: "wait"/);
});
const MESSAGE = (fence = '') => `.data\ndata: .dword 0\nflag: .dword 0\n.text\n.globl _start\n_start:\n la t0, data\n li t1, 42\n sd t1, 0(t0)\n${fence} li t1, 1\n sd t1, 8(t0)\n ld a2, 0(t0)\n li a0, 0\n li a7, 93\n ecall\n.globl reader\nreader:\n la t0, data\n ld a1, 8(t0)\n ld a2, 0(t0)\n li a0, 0\n li a7, 93\n ecall\n`;
const READER = [{}, {entry: 'reader'}];
test('stores that wait: another thread can see the flag before the data, unless a fence keeps the order', async () => {
  await build(MESSAGE());
  let state = await machine.step({thread: 0, threads: READER, stores: 'wait', restart: true});
  for (let n = 0; n < 5; n++) state = await machine.step({thread: 0});
  const data = BigInt(at(machine.built, 'data'));
  assert.deepEqual(state.threads[0].waiting.map(({address, bytes}) => [address, word(bytes)]), [[data, 42n], [data + 8n, 1n]]);
  assert.equal(word(memory(Number(data), 8)), 0n, 'memory has neither store');
  state = await machine.step({thread: 0});
  assert.equal(state.regs[12], 42n, 'a thread sees its own stores at once');
  state = await machine.step({thread: 0, drain: 1});
  assert.deepEqual([state.ran, state.threads[0].waiting.length], [0, 1]);
  for (let n = 0; n < 4; n++) state = await machine.step({thread: 1});
  assert.deepEqual([state.threads[1].regs[11], state.threads[1].regs[12]], [1n, 0n], 'the reader saw the flag and not the data');
  const late = {threads: READER, stores: 'wait', order: [0, 0, 0, 0, 0, 0, {drain: 0, index: 1}, 1, 1, 1, 1]};
  const reads = async () => (await machine.trials({trials: [late, {...late, stores: 'memory'}]})).map(({threads}) => [threads[1].regs[11], threads[1].regs[12]]);
  assert.deepEqual(await reads(), [[1n, 0n], [1n, 42n]]);
  await build(MESSAGE(' fence w, w\n'));
  late.order = [0, 0, 0, 0, 0, 0, 0, 0, {drain: 0, index: 0}, 1, 1, 1, 1];
  assert.deepEqual(await reads(), [[1n, 42n], [1n, 42n]], 'the fence sent the data first');
});
test('of two waiting stores to the same bytes the older reaches memory first, and an exit sends them all', async () => {
  await build('.data\nx: .dword 0\n.text\n.globl _start\n_start:\n la t0, x\n li t1, 1\n sd t1, 0(t0)\n li t1, 2\n sd t1, 0(t0)\n li a0, 0\n li a7, 93\n ecall\n');
  let state = await machine.step({thread: 0, threads: [{}], stores: 'wait', restart: true});
  for (let n = 0; n < 5; n++) state = await machine.step({thread: 0});
  state = await machine.step({thread: 0, drain: 1});
  assert.deepEqual([state.threads[0].waiting.length, word(memory(at(machine.built, 'x'), 8))], [0, 2n]);
  const [trial] = await machine.trials({trials: [{threads: [{}], stores: 'wait'}], memory: [{label: 'x', length: 8}]});
  assert.equal(word(trial.memory[0].bytes), 2n);
});
test('translate walks the three levels of Sv39 to the real memory of an address, as the processor does', async () => {
  const built = await build(LIST);
  assert.equal(machine.translate({address: at(built, 'numbers')}).satp, null, 'no paused program');
  await machine.step({restart: true});
  const page = machine.translate({address: at(built, 'numbers'), map: true});
  assert.deepEqual([page.mode, page.walk.map(({level}) => level), page.pageSize, page.fault], ['Sv39', [2, 1, 0], 4096, undefined]);
  assert.deepEqual(page.walk[2].flags.filter(flag => 'RUV'.includes(flag)), ['V', 'R', 'U']);
  assert.equal(page.walk[0].table, page.root);
  for (const [i, row] of page.walk.entries()) {
    assert.equal(row.index, Number(BigInt(at(built, 'numbers')) >> BigInt(12 + 9 * row.level) & 511n));
    assert.equal(row.entryAddress, row.table + BigInt(row.index) * 8n);
    assert.equal(word(machine.vm.physical(row.entryAddress, 8)), row.entry);
    if (i < 2) assert.equal(page.walk[i + 1].table, (row.entry >> 10n) << 12n);
  }
  assert.deepEqual(machine.vm.physical(page.physical, 32), memory(at(built, 'numbers'), 32), 'the real memory holds the numbers');
  const code = machine.translate({address: at(built, '_start')});
  assert.ok(code.walk[2].flags.includes('X') && !code.walk[2].flags.includes('W'));
  assert.deepEqual([machine.translate({address: 0x1000}).fault, machine.translate({address: 2 ** 40}).fault, machine.translate({address: at(built, 'room') + 8192}).fault], ['missing', 'address', 'missing']);
  assert.equal(machine.translate({address: at(built, 'room') + 8192, map: true}).fault, undefined);
});
test('a step lists its traps: a system call, a page fault that Linux mends, and the one that ends a program', async () => {
  await build('.data\nx: .dword 0\n.bss\n.align 12\nroom: .zero 8192\n.text\n.globl _start\n_start:\n la t0, room\n li t1, 4096\n add t0, t0, t1\n sd t1, 0(t0)\n csrr t2, sstatus\n li a7, 93\n ecall\n');
  let state = await machine.step({restart: true});
  for (let n = 0; n < 3; n++) state = await machine.step();
  assert.deepEqual(state.traps, []);
  state = await machine.step();
  assert.deepEqual([state.ran, state.traps.map(({cause, interrupt}) => [cause, interrupt]), state.traps[0].value], [12, [[15, false]], BigInt(at(machine.built, 'room') + 4096)], 'a store page fault, mended');
  state = await machine.step();
  assert.deepEqual([state.end, state.crash.line, state.crash.cause, state.traps.map(({cause}) => cause)], [{signal: 4}, 13, 2, [2]]);
  const ended = await machine.run({});
  assert.deepEqual([ended.crash.line, ended.crash.cause], [13, 2]);
  await build(wrap('li t0, 1'));
  state = await machine.step({restart: true});
  for (let n = 0; n < 3; n++) state = await machine.step();
  assert.deepEqual(state.traps.map(({cause}) => cause), [8]);
});
test('after review: a crash at the first instruction names its own cause, not the page fault before it', async () => {
  for (const [line, want] of [['ld a0, 0(zero)', [13, 0n]], ['ebreak', [3]]]) {
    await build(`.globl _start\n_start:\n ${line}\n`);
    const {crash} = await machine.run({});
    assert.deepEqual([crash.cause, ...want.length > 1 ? [crash.value] : []], want, line);
  }
});
test('after review: a drain sends every older store that shares bytes, also through another one', async () => {
  await build('.data\nx: .dword 0\n.text\n.globl _start\n_start:\n la t0, x\n li t1, 0x11\n sw t1, 0(t0)\n li t1, 0x2222222222\n sd t1, 0(t0)\n li t1, 0x44\n sw t1, 4(t0)\n ld a1, 0(t0)\n li a0, 0\n li a7, 93\n ecall\n');
  let state = await machine.step({thread: 0, threads: [{}], stores: 'wait', restart: true});
  while (state.threads[0].waiting.length < 3) state = await machine.step({thread: 0});
  state = await machine.step({thread: 0, drain: 2});
  assert.deepEqual([state.threads[0].waiting.length, word(memory(at(machine.built, 'x'), 8))], [0, 0x4422222222n]);
  state = await machine.step({thread: 0});
  assert.equal(state.regs[11], 0x4422222222n);
});
test('after review: BigInt registers, a set-up kept from step to step, a moved trial, and a vector store', async () => {
  await build(PLAIN);
  let state = await machine.step({thread: 0, threads: [{regs: {a0: 5n}}, {entry: '_start', regs: {a1: 2n ** 63n}}], restart: true});
  assert.deepEqual([state.threads[0].regs[10], state.threads[1].regs[11]], [5n, 2n ** 63n]);
  state = await machine.step({thread: 1, restart: true});
  assert.deepEqual([state.ran, state.threads[1].regs[11]], [6, 2n ** 63n], 'restart keeps the threads');
  for (let n = 0; n < 8; n++) state = await machine.step({thread: 0});
  for (let n = 0; n < 7; n++) state = await machine.step({thread: 1});
  assert.equal(state.live, false);
  state = await machine.step({thread: 0});
  assert.deepEqual([state.live, state.ran], [true, 6], 'a step after the end begins again');
  const [moved] = await machine.trials({trials: [{address: 0x200000, threads: TWO, turn: 20}], memory: [{label: 'count', length: 8}]});
  assert.deepEqual([moved.end, word(moved.memory[0].bytes)], [{status: 0}, 2n]);
  await build('.option arch, +v\n' + RETRY.replace('.globl other', '') + '.globl vector\nvector:\n la t0, count\n li t1, 1\n vsetvli t2, t1, e64\n vmv.v.i v1, 7\n vse64.v v1, (t0)\n li a7, 93\n ecall\n');
  const [trial] = await machine.trials({trials: [{threads: [{}, {entry: 'vector'}], order: [0, 0, 0, 1, 1, 1, 1, 1, 1]}], memory: [{label: 'count', length: 8}]});
  assert.equal(word(trial.memory[0].bytes), 8n, 'the sc failed after the vector store, and the retry added to 7');
  assert.deepEqual(Object.values(machine.translate({address: 4096})).slice(1).every(value => value === null), true);
});
test('after review: a program without Linux refuses threads, in a step and in a trial, and has no page tables', async () => {
  await bare(['j .', 'two:', 'j .']);
  for (const trial of [{threads: [{}]}, {order: [0]}, {stores: 'wait'}, {turn: 2}]) await assert.rejects(machine.trials({trials: [trial]}), /no threads/);
  for (const data of [{thread: 0}, {stores: 'wait'}, {threads: [{}]}, {drain: 0}]) await assert.rejects(machine.step(data), /no threads/);
  await assert.rejects(async () => machine.translate({address: 0x80000000}), /no page tables/);
});
