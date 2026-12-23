// SPDX-License-Identifier: MIT
// node --test tests/worker.test.mjs: the worker's queue and Stop, with the real machine. Needs out/runtime.
import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import './machine.mjs';                                  // what rvemu.mjs needs in Node

// The files side by side, as on the site. The worker then runs here in place of a worker of its own.
const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-')), at = name => fileURLToPath(new URL('../' + name, import.meta.url));
after(() => fs.rmSync(folder, {recursive: true}));
for (const from of ['runtime/js', 'out/runtime']) for (const name of fs.readdirSync(at(from))) if (/\.(mjs|wasm|json|gz)$/.test(name)) fs.copyFileSync(at(`${from}/${name}`), path.join(folder, name));
fs.writeFileSync(path.join(folder, 'package.json'), '{"type": "module"}');
globalThis.fetch = async url => new Response(fs.readFileSync(fileURLToPath(url)));
globalThis.WorkerGlobalScope = class {}; globalThis.onmessage = null;
const replies = new Map();
globalThis.postMessage = data => { if ('reply' in data || 'error' in data) replies.get(data.id)(data); };
const load = name => import(pathToFileURL(path.join(folder, name)).href);
await load('worker.mjs');

// A page's message. Each is a task of its own, in the order they were sent.
let last = 0;
const post = (deliver, name, data) => new Promise((yes, no) => {
  const id = ++last;
  replies.set(id, ({reply, error}) => error === undefined ? yes(reply) : no(Error(error)));
  deliver(() => globalThis.onmessage({data: {id, name, data}}));
});
const send = (name, data) => post(setImmediate, name, data);
const together = (...messages) => messages.map(([name, data]) => post(now => now(), name, data));
const wait = ms => new Promise(done => setTimeout(done, ms));
const FOREVER = '.globl _start\n_start: j _start\n', SHORT = '.globl _start\n_start: li a0, 7\nli a7, 93\necall\n';
const STOPPED = {stopped: true}, YES = {interrupted: true, ended: true}, NO = {interrupted: false, ended: true};
const build = async source => assert.equal((await send('build', {source})).ok, true);
// Each time the machine is put back, which is how it gets ready after a request that was cut off.
const {VM} = await load('vm.mjs'), put = VM.prototype.restore;
let waiting = [];
VM.prototype.restore = function (...args) { for (const done of waiting.splice(0)) done(); return put.apply(this, args); };
const nextRestore = () => new Promise(done => { waiting.push(done); });
// Cut a run off, and come back when the machine is getting ready again.
async function cutOff(name = 'run', data) {
  const ready = nextRestore(), cut = send(name, data);
  await wait(50);
  assert.deepEqual(await send('interrupt'), YES);
  await ready;
  return cut;
}

test('a request that was stopped and then failed with the start is forgotten', async () => {
  const works = globalThis.fetch;
  globalThis.fetch = async () => new Response('', {status: 404});
  try {
    const [built, answer] = together(['build', {source: SHORT}], ['interrupt']);
    await assert.rejects(built);
    assert.deepEqual(await answer, YES);
    assert.deepEqual(await send('interrupt'), NO);
  } finally { globalThis.fetch = works; }
});
test('Stop ends the first request while the machine still starts', async () => {
  const built = send('build', {source: SHORT});
  assert.deepEqual(await send('interrupt'), YES);
  assert.equal((await built).stage, 'stopped');
  await assert.rejects(send('run'), /Build a program first/);
  await build(SHORT);
  assert.deepEqual((await send('run')).end, {status: 7});
});
test('Stop right after a request ends it', async () => {
  await build(FOREVER);
  for (const name of ['interrupt', 'stop']) for (let i = 0; i < 8; i++) {
    const run = send('run', {limit: 3000});
    if (i) await wait(i * 4);
    assert.deepEqual(await send(name), name === 'stop' ? STOPPED : YES);
    assert.deepEqual((await run).end, STOPPED, `${name} ${i}`);
  }
});
test('Stop ends a request that waits while the machine gets ready again', async () => {
  await build(FOREVER);
  for (const name of ['interrupt', 'stop']) {
    const ready = nextRestore(), before = cutOff();
    await ready;
    const run = send('run', {limit: 3000});
    assert.deepEqual(await send(name), name === 'stop' ? STOPPED : YES);
    const {end, out} = await run;
    assert.deepEqual([(await before).end, end, out], [STOPPED, STOPPED, ''], name);
  }
  // Others that run something, and the program is still there afterwards.
  for (const [name, data, ended] of [['trials', {trials: [{}]}, list => list[0].end], ['step', {}, state => state.end], ['open', {}, ({state}) => state], ['check', {sets: [{}]}, ([{state}]) => state]]) {
    const ready = nextRestore(), before = cutOff();
    await ready;
    const request = send(name, data);
    assert.deepEqual(await send('interrupt'), YES);
    assert.deepEqual(ended(await request), ['open', 'check'].includes(name) ? 'stop' : STOPPED, name);
    await before;
  }
});
test('a repeated Stop never ends the next run', async () => {
  // A page that waits for each reply, and asks for Stop until it comes.
  await build('.globl _start\n_start: li t0, 20000000\n1: addi t0, t0, -1\nbnez t0, 1b\nli a0, 7\nli a7, 93\necall\n');
  for (let i = 0; i < 6; i++) {
    let over = false;
    const run = send('run').finally(() => { over = true; }), asked = [];
    await wait(i * 7);
    while (!over) { asked.push(send('interrupt')); await wait(i % 3); }
    assert.deepEqual((await run).end, STOPPED);
    assert.deepEqual((await send('run')).end, {status: 7}, `after ${asked.length}`);
    await Promise.all(asked);
  }
  // Two requests wait. Stop means the first of them, however often it is asked.
  const ready = nextRestore(), before = cutOff();
  await ready;
  const first = send('run'), second = send('run');
  assert.deepEqual(await Promise.all([send('interrupt'), send('interrupt'), send('stop')]), [YES, YES, STOPPED]);
  assert.deepEqual([(await before).end, (await first).end, (await second).end], [STOPPED, STOPPED, {status: 7}]);
});
test('Stop ends the request that runs, and not one behind it', async () => {
  await build(FOREVER);
  const first = send('run', {limit: 3000}), second = send('run', {limit: 200});
  await wait(60);
  assert.deepEqual(await send('interrupt'), YES);
  assert.deepEqual([(await first).end, (await second).end], [STOPPED, {timeout: true}]);
  // One that runs nothing, in front, is not the one that is meant.
  const ready = nextRestore(), before = cutOff();
  await ready;
  const more = send('more').catch(() => 'refused'), run = send('run', {limit: 3000});
  assert.deepEqual(await send('interrupt'), YES);
  assert.deepEqual((await run).end, STOPPED);
  await Promise.all([before, more]);
});
test('a Stop that comes before its request ends nothing, and says so', async () => {
  await build(SHORT);
  const early = send('interrupt'), run = send('run');
  assert.deepEqual([await early, (await run).end], [NO, {status: 7}]);
  assert.deepEqual(await send('stop'), {stopped: false});
});
test('a Stop for a request that fails by itself is not kept for the next one', async () => {
  const ready = nextRestore(), before = cutOff('build', {source: '.globl _start\n_start:\n' + 'addi t0, t0, 1\n'.repeat(3000)});
  await ready;
  const run = assert.rejects(send('run'), /Build a program first/);
  assert.deepEqual(await send('interrupt'), YES);
  await run;
  assert.equal((await before).stage, 'stopped');
  await build(SHORT);
  assert.deepEqual((await send('run')).end, {status: 7});
});
test('a request that was stopped before its program began says nothing of the one before', async () => {
  // It prints more than is kept, and asks to exit with a register that is not 0.
  const loud = '.globl _start\n_start: li s1, 80\n1: li a0, 1\nla a1, room\nli a2, 1024\nli a7, 64\necall\naddi s1, s1, -1\nbnez s1, 1b\n' +
    'li a0, 7\nli a7, 93\necall\n.bss\nroom: .zero 1024\n';
  const debug = VM.prototype.debug;
  let loads = 0, loading;
  VM.prototype.debug = async function (...args) { loads++; if (loading) { loading(); this.turn = -Infinity; await this.breathe(); } return debug.apply(this, args); };
  try {
    for (const [name, data] of [['run'], ['step', {restart: true}], ['trials', {trials: [{}]}]]) for (const when of ['loading', 'waiting', 'waiting after a step']) {
      await build(loud);
      await send('step');
      const full = await send('run');
      assert.deepEqual([full.end, full.cut, full.regs[10]], [{status: 7}, true, 7n]);
      if (when === 'waiting after a step') assert.equal((await send('step')).steps, 1);
      let reply;
      if (when !== 'loading') {
        // Both messages are there before the machine takes the first. The program is not even loaded.
        loads = 0;
        const [request, answer] = together([name, data], ['interrupt']);
        assert.deepEqual(await answer, YES);
        reply = await request;
        assert.equal(loads, 0, name);
      } else {
        // Stop comes while the program is being loaded.
        let answer;
        loading = () => { loading = null; [answer] = together(['interrupt']); };
        reply = await send(name, data);
        assert.deepEqual(await answer, YES);
      }
      reply = [reply].flat()[0];
      assert.deepEqual([reply.end, reply.out, reply.cut ?? false, reply.regs, reply.steps, reply.ran ?? 0], [STOPPED, '', false, null, 0, 0], `${name} ${when}`);
    }
  } finally { VM.prototype.debug = debug; }
});
