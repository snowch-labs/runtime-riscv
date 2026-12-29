// SPDX-License-Identifier: MIT
// The served runtime in headless Chromium, through its frame, as a course uses it.
// Everything is answered on 127.0.0.1, gzipped where the browser accepts it, as Pages does.
//
//   cd tests/browser && npm ci
//   CHROMIUM=/usr/bin/google-chrome node tests/browser/check.mjs SITE
//
// SITE holds runtime-riscv/<version>/, as tools/release/make.py writes it:
//
//   runtime/build.sh && runtime/tools/collect-source.sh own
//   python3 -B tools/release/make.py folder out/runtime out/source VERSION COMMIT MADE    # SITE is MADE/site
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {gzipSync} from 'node:zlib';
import playwright from 'playwright';
import {site} from '../../runtime/tools/site.mjs';

const TYPES = {'.html': 'text/html; charset=utf-8', '.mjs': 'text/javascript', '.js': 'text/javascript', '.json': 'application/json', '.wasm': 'application/wasm'};
const START = ['worker.mjs', 'engine.mjs', 'vm.mjs', 'download.mjs', 'rvemu.mjs', 'rvemu.wasm', 'machine.json', 'machine.gz'];
const EXIT = 'li a7, 93\necall\n';
const PROGRAM = '.globl _start\n_start:\nli a0, 40\naddi a0, a0, 2\n' + EXIT;
const FOREVER = '.globl _start\n_start: j _start\n';
// Prints each line that it reads.
const ECHO = '.globl _start\n_start:\n1: li a0, 0\nla a1, room\nli a2, 64\nli a7, 63\necall\nblez a0, 2f\nmv a2, a0\nli a0, 1\n' +
  'la a1, room\nli a7, 64\necall\nj 1b\n2: li a0, 0\n' + EXIT + '.bss\nroom: .zero 64\n';

function serve(root) {
  const state = {online: true, log: [], status: 'hosted', bad: {}, held: []};
  const server = http.createServer((req, res) => {
    if (!state.online) return req.socket.destroy();
    const name = decodeURIComponent(new URL(req.url, 'http://local').pathname), file = path.basename(name);
    // The names in this version's folder. Chrome also asks for /favicon.ico, which is not ours.
    const inside = `/${site.folder}${site.version}/`;
    if (name !== '/favicon.ico') state.log.push(name.startsWith(inside) ? name.slice(inside.length) : name);
    let body;
    if (name === `/${site.folder}status.json`) {
      const entry = state.status === 'withdrawn' ? {state: 'suspended', withdrawn: true, notice: 'Withdrawn in a test.'} : {state: 'hosted'};
      body = Buffer.from(JSON.stringify({runtime: site.runtime, versions: {[site.version]: entry}}));
    } else {
      const bad = state.bad[file]?.shift();
      if (bad === 'silent') return state.held.push(res);
      // As a Wi-Fi network's sign-in page: status 200, but not the file. Or the first half of it.
      if (bad === 'page') return res.writeHead(200, {'Content-Type': 'text/html', 'Cache-Control': 'max-age=600'}).end('<!doctype html><title>Sign in</title>');
      if (bad === 'half') { const all = fs.readFileSync(path.join(root, name)); return res.writeHead(200, {'Content-Type': TYPES[path.extname(name)] ?? 'application/octet-stream', 'Cache-Control': 'max-age=600'}).end(all.subarray(0, all.length >> 1)); }
      if (bad) return res.writeHead(bad).end();
      const at = path.join(root, name);
      if (!at.startsWith(root + path.sep) || !fs.existsSync(at) || !fs.statSync(at).isFile()) return res.writeHead(404).end();
      body = fs.readFileSync(at);
    }
    const headers = {'Content-Type': TYPES[path.extname(name)] ?? 'application/octet-stream', 'Cache-Control': 'max-age=600'};
    if (!name.endsWith('.gz') && /\bgzip\b/.test(req.headers['accept-encoding'] ?? '')) { body = gzipSync(body); headers['Content-Encoding'] = 'gzip'; }
    res.writeHead(200, {...headers, 'Content-Length': body.length}).end(body);
  });
  return new Promise(done => server.listen(0, '127.0.0.1', () => done({server, state, port: server.address().port})));
}

// In the frame's page: connect once, then ask() sends a command and gives its answer.
function connect() {
  const channel = new MessageChannel(), replies = new Map();
  let id = 0;
  window.events = []; window.steps = [];
  channel.port1.onmessage = ({data}) => {
    if (data.event) return events.push(data);
    if (data.progress) return steps.push(data.progress);
    replies.get(data.id)?.(data);
  };
  // A BigInt becomes text: registers cannot be sent to the test otherwise.
  const plain = value => JSON.parse(JSON.stringify(value, (_, x) => typeof x === 'bigint' ? String(x) : x));
  window.ask = (cmd, args) => new Promise(done => { replies.set(++id, reply => done(plain(reply))); channel.port1.postMessage({id, cmd, args}); });
  return new Promise(done => {
    replies.set(0, done);
    window.postMessage({type: 'connect'}, location.origin, [channel.port2]);
  });
}

if (!process.argv[2]) throw Error('usage: check.mjs SITE');
const root = path.resolve(process.argv[2]);
const manifest = JSON.parse(fs.readFileSync(path.join(root, site.folder, site.version, 'offline-manifest.json')));
const papers = manifest.files.filter(file => file.kind !== 'runtime').map(file => file.path);
const {server, state, port} = await serve(root);
const base = `http://127.0.0.1:${port}/${site.folder}${site.version}/`;
const browser = await playwright.chromium.launch({executablePath: process.env.CHROMIUM, args: ['--no-sandbox']});

let context, page;
const fresh = async () => { await context?.close(); context = await browser.newContext(); };
async function visit() {
  await page?.close().catch(() => {});
  page = await context.newPage();
  page.on('pageerror', error => { throw error; });
  await page.goto(base + 'frame.html');
  await page.evaluate(connect);
}
const raw = (cmd, args) => page.evaluate(([cmd, args]) => ask(cmd, args), [cmd, args]);
async function ask(cmd, args) {
  const reply = await raw(cmd, args);
  assert.equal(reply.ok, true, cmd + ': ' + JSON.stringify(reply));
  return reply.result;
}
const events = () => page.evaluate(() => events.splice(0));
async function works() {
  assert.equal((await ask('build', {source: PROGRAM})).ok, true);
  const end = await ask('run');
  assert.deepEqual([end.end, end.regs[10]], [{status: 42}, '42']);
}
// Wait until the service worker has kept what the start used.
async function settled(want) {
  for (let i = 0; i < 100; i++) {
    const {kept} = await ask('usage');
    if (kept.files >= want) return kept;
    await page.waitForTimeout(200);
  }
  throw Error('The start\'s files were not kept');
}

const steps = {
  async 'a first visit builds first, then keeps the notices, then the files'() {
    await fresh(); await visit();
    const hello = await ask('hello');
    assert.deepEqual([hello.runtime, hello.version, hello.saved, hello.features], [site.runtime, site.version, 'none', ['assembly', 'console', 'interrupt', 'network', 'memory', 'files', 'floats', 'vectors', 'bare', 'threads', 'pages', 'traps']]);
    assert.equal((await raw('run')).code, 'not-started');
    const began = Date.now();
    const start = await ask('start');
    await works();
    console.log(`    from start to the first result: ${Date.now() - began} ms; ${JSON.stringify(start.times)}`);
    const parts = await page.evaluate(() => steps);
    assert.ok(parts.length > 1 && parts.at(-1)[0] === 100, JSON.stringify(parts));
    // Nothing but the machine's own files was asked for up to here.
    assert.deepEqual([...new Set(state.log)].filter(name => ![...START, 'frame.html', 'frame.mjs', 'sw.js', 'offline-manifest.json'].includes(name)), []);
    assert.deepEqual(await page.evaluate(() => caches.keys()), []);
    await settled(manifest.files.length - 1);           // all but sw.js, which only a save keeps
    const order = await page.evaluate(async () => (await (await caches.open((await caches.keys())[0])).keys()).map(r => r.url));
    const kept = order.map(url => url.slice(base.length)), sealed = kept.indexOf('offline-manifest.json');
    assert.deepEqual(kept.slice(0, sealed).sort(), [...papers].sort());
    for (const name of START) assert.ok(kept.indexOf(name) > sealed, name);
    assert.deepEqual(await events(), []);
  },
  async 'a second visit asks the server for no file of the runtime'() {
    state.log.length = 0;
    await visit();
    const start = await ask('start');
    assert.deepEqual([start.saved, start.status.state, start.checked.files], ['none', 'hosted', START.length]);
    await works();
    assert.deepEqual(state.log.filter(name => manifest.files.some(file => file.path === name) && name !== 'sw.js'), []);
  },
  async 'kept files start with no network'() {
    state.online = false;
    await visit(); await ask('start'); await works();
    assert.deepEqual(await events(), []);
    state.online = true;
  },
  async 'the memory of a paused program'() {
    const {labels: [, list]} = await ask('build', {source: '.globl _start\n_start: nop\n' + EXIT + '.data\nlist: .dword 7, 5\n'});
    await ask('step');
    const {bytes} = await ask('read', {address: list.address, length: list.size});
    assert.deepEqual([list.name, Object.values(bytes)], ['list', [7, 0, 0, 0, 0, 0, 0, 0, 5, 0, 0, 0, 0, 0, 0, 0]]);
    const {memory} = await ask('run', {memory: [{label: 'list', length: 1}, {label: 'none', length: 1}]});
    assert.deepEqual([Object.values(memory[0].bytes), memory[1]], [[7], null]);
  },
  async 'a program without Linux runs in a machine of its own, and Linux still works'() {
    const source = '.globl _start\n_start:\n li t0, 0x10000000\n li t1, 79\n sb t1, 0(t0)\n' +
      '1: lbu t2, 5(t0)\n andi t2, t2, 0x20\n beqz t2, 1b\n li t1, 75\n sb t1, 0(t0)\n li t0, 0x100000\n li t1, 0x5555\n sw t1, 0(t0)\n';
    const built = await ask('build', {source, machine: 'bare'});
    assert.ok(built.ok && built.code[0].address >= 0x80000000, built.out);
    const done = await ask('run');
    assert.deepEqual([done.out, done.end, 'mtime' in done.csrs], ['OK', {status: 0}, true]);
    assert.equal((await ask('step')).ran, 3);
    await ask('build', {source: '.globl _start\n_start: nop\n' + EXIT});
    assert.deepEqual((await ask('run')).end, {status: 0});
  },
  async 'typing, Ctrl+C and Stop'() {
    await visit(); await ask('start');
    await ask('build', {source: ECHO});
    assert.equal((await ask('open')).state, 'wait');
    assert.deepEqual([(await ask('type', {line: 'hello'}))].map(a => [a.state, a.out]), [['wait', 'hello\n']]);
    const ended = await ask('interrupt');
    assert.deepEqual([ended.interrupted, ended.ended, ended.answer.status], [true, true, 130]);
    const checked = await ask('check', {sets: [{lines: ['a', 'b'], end: true}]});
    assert.deepEqual(checked.map(a => [a.state, a.out]), [['exit', 'a\nb\n']]);
    // An endless program: Ctrl+C ends the run and keeps the program.
    await ask('build', {source: FOREVER});
    const endless = () => page.evaluate(() => { const run = ask('run', {limit: 60000}); return new Promise(done => setTimeout(done, 500)).then(() => { window.running = run; }); });
    await endless();
    assert.equal((await ask('interrupt')).interrupted, true);
    const cut = await page.evaluate(() => running);
    assert.deepEqual([cut.ok, cut.result.end], [true, {stopped: true}]);
    assert.ok((await ask('step')).live);
    // Stop ends the machine. The next start is a new one.
    await endless();
    assert.deepEqual(await ask('stop'), {stopped: true});
    assert.equal((await page.evaluate(() => running)).error, 'Stopped');
    assert.equal((await raw('step')).code, 'not-started');
    await ask('start'); await works();
    assert.equal((await raw('run', {script: 'ls'})).code, 'bad-request');
    assert.deepEqual(await events(), []);
  },
  async 'the button in the frame saves every file'() {
    await visit();
    await page.click('#save');
    await page.waitForFunction(() => /every file checked/.test(document.getElementById('state').textContent), null, {timeout: 60000});
    const hello = await ask('hello');
    assert.deepEqual([hello.saved, hello.kept.files, hello.sets], ['complete', manifest.files.length, {core: true}]);
    assert.equal((await ask('verify')).complete, true);
  },
  async 'a damaged copy does not start'() {
    await page.evaluate(async () => {
      const cache = await caches.open((await caches.keys()).find(name => name.startsWith('runtime http'))), url = new URL('machine.gz', location).href;
      const bytes = new Uint8Array(await (await cache.match(url)).arrayBuffer());
      bytes[1000] ^= 1;
      await cache.put(url, new Response(bytes));
    });
    await visit();
    const reply = await raw('start');
    assert.deepEqual([reply.code, reply.detail.damaged], ['damaged', ['machine.gz']]);
    await page.click('#save');
    await page.waitForFunction(() => /every file checked/.test(document.getElementById('state').textContent), null, {timeout: 60000});
    await ask('start'); await works();
  },
  async 'a withdrawn version does not start from kept files'() {
    state.status = 'withdrawn';
    await visit();
    const reply = await raw('start');
    assert.deepEqual([reply.code, reply.error], ['withdrawn', 'Withdrawn in a test.']);
    state.status = 'hosted';
  },
  async 'a file that is not there, and a new try'() {
    for (const name of ['vm.mjs', 'rvemu.wasm', 'machine.gz']) {
      await fresh(); await visit();
      state.bad[name] = [404];
      const reply = await raw('start');
      assert.deepEqual([name, reply.code, reply.detail.missing], [name, 'network', [name]]);
      assert.match(reply.error, /The network did not deliver one of its files/);
      assert.deepEqual((await events()).filter(e => e.event === 'crash').map(e => e.code), ['network']);
      await ask('start'); await works();
    }
  },
  async 'a file that goes silent is fetched again, and the page hears of it'() {
    await fresh(); await visit();
    state.bad['machine.gz'] = ['silent', 503];
    await ask('start'); await works();
    assert.deepEqual((await events()).map(e => [e.event, e.state, e.path]), [['network', 'waiting', 'machine.gz'], ['network', 'ok', 'machine.gz']]);
  },
  async 'something else in place of a file'() {
    for (const name of ['engine.mjs', 'rvemu.mjs', 'machine.json', 'rvemu.wasm', 'machine.gz']) for (const bad of ['page', 'half']) {
      // Once: it is fetched again, and nothing else shows. Twice: the network is to blame, and nothing wrong is kept.
      await fresh(); await visit();
      state.bad[name] = [bad];
      await ask('start'); await works();
      assert.deepEqual((await events()).filter(e => e.event === 'crash'), [], name);
      await fresh(); await visit();
      state.bad[name] = [bad, bad];
      const reply = await raw('start');
      assert.deepEqual([name, reply.code, reply.detail?.missing], [name, 'network', [name]], JSON.stringify(reply));
      assert.match(reply.error, /sign-in page/);
      await ask('start'); await works();
    }
  },
  async 'a browser that refuses storage, or has no service worker'() {
    for (const [storage, worker] of [[true, false], [false, true], [true, true]]) {
      await fresh();
      await context.addInitScript(([storage, worker]) => {
        const refuse = () => { throw new DOMException('Access is denied', 'SecurityError'); };
        if (storage) for (const name of ['keys', 'open', 'match', 'has', 'delete']) CacheStorage.prototype[name] = async () => refuse();
        if (worker) delete Navigator.prototype.serviceWorker;
      }, [storage, worker]);
      await visit();
      const hello = await ask('hello');
      assert.deepEqual([hello.saved, hello.storage], ['none', !storage]);
      await ask('start'); await works();
      assert.deepEqual(await events(), []);
      if (storage) {
        assert.match(await page.textContent('#state'), /^This browser does not let this page save files/);
        await page.click('#save');
        await page.waitForFunction(() => /does not let this page save/.test(document.getElementById('state').textContent));
      }
    }
  },
  async 'Stop during a start, and a new start'() {
    for (const name of ['vm.mjs', 'machine.gz']) {
      await fresh(); await visit();
      state.bad[name] = ['silent'];
      await page.evaluate(() => { window.early = ask('start'); });
      while (state.bad[name].length) await page.waitForTimeout(50);
      const began = Date.now();
      assert.deepEqual(await ask('stop'), {stopped: true});
      const reply = await page.evaluate(() => early);
      assert.deepEqual([reply.ok, reply.error], [false, 'Stopped']);
      assert.ok(Date.now() - began < 2000);
      assert.deepEqual(await ask('stop'), {stopped: false});
      assert.equal((await raw('run')).code, 'not-started');
      await ask('start'); await works();
      assert.deepEqual((await events()).filter(e => e.event === 'crash'), []);
    }
  },
  async 'no network at the start'() {
    await fresh(); await visit();
    await page.waitForFunction(() => navigator.serviceWorker.controller);
    state.online = false;
    await context.setOffline(true);
    const reply = await raw('start');
    assert.equal(reply.code, 'offline-missing', JSON.stringify(reply));
    await context.setOffline(false);
    state.online = true;
    await ask('start'); await works();
  },
};

let failed = 0;
try {
  for (const [name, step] of Object.entries(steps)) {
    const began = Date.now();
    try { await step(); console.log(`ok   ${name} (${((Date.now() - began) / 1000).toFixed(1)} s)`); }
    catch (error) { failed++; console.log(`FAIL ${name}\n${error.stack}`); state.online = true; state.status = 'hosted'; state.bad = {}; }
  }
} finally {
  await browser.close();
  for (const res of state.held) res.destroy();
  server.closeAllConnections(); server.close();
}
console.log(failed ? `${failed} failed` : 'All of it works.');
process.exitCode = failed ? 1 : 0;
