// SPDX-License-Identifier: MIT
// Ported from offline/offline.test.mjs of snowch-labs/runtime-linux (MIT), its pull request 16.
// frame.mjs and sw.js with a fake cache, fetch and worker. No browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {createHash} from 'node:crypto';
import * as frame from '../runtime/js/frame.mjs';
import {download, isScript, network} from '../runtime/js/download.mjs';

const BASE = 'https://example.test/runtime-riscv/v0.1.0-rc.1/';
const VERSION = 'v0.1.0-rc.1';
const sha = (b) => createHash('sha256').update(b).digest('hex');
const MODULES = Object.fromEntries(frame.START_MODULES.map((name) => [name, 'module ' + name]));
const FILES = {...MODULES, 'engine.mjs': 'engine', 'rvemu.wasm': 'wasm', 'machine.json': '{}', 'machine.gz': 'state'.repeat(100), 'index.html': '<p>notices',
  'licences/MIT': 'mit', 'SHA256SUMS': 'sums', 'frame.html': '<p>frame', 'frame.mjs': 'frame module'};
const COUNT = Object.keys(FILES).length;
// The notice and licence rows, which the worker keeps before any other file.
const NOTICES = ['index.html', 'licences/MIT', 'SHA256SUMS'];
const kindOf = (path) => path.startsWith('licences/') ? 'licence' : NOTICES.includes(path) ? 'notice' : 'runtime';
const manifestOf = (files) => ({runtime: 'runtime-riscv', version: VERSION,
  files: Object.entries(files).map(([path, text]) => ({path, size: Buffer.byteLength(text), sha256: sha(text),
    kind: kindOf(path)}))});
const TOTAL = Object.values(FILES).reduce((n, t) => n + Buffer.byteLength(t), 0);
const bytes = (value) => new TextEncoder().encode(JSON.stringify(value));

class FakeCache {
  constructor(room = Infinity) { this.map = new Map(); this.room = room; }
  async put(url, response) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (!this.map.has(url) && this.map.size >= this.room) throw new DOMException('full', 'QuotaExceededError');
    this.map.set(url, bytes);
  }
  async match(url) { const b = this.map.get(url); return b ? new Response(b.slice()) : undefined; }
  async keys() { return [...this.map.keys()].map((url) => ({url})); }
}

class FakeCaches {
  constructor() { this.all = new Map(); }
  async open(name) { if (!this.all.has(name)) this.all.set(name, new FakeCache()); return this.all.get(name); }
  async keys() { return [...this.all.keys()]; }
  async delete(name) { return this.all.delete(name); }
}

// A site that serves FILES under BASE, the manifest and status.json, and
// records every request. answers: path -> list of statuses to give first.
function site({files = FILES, status = {versions: {[VERSION]: {state: 'hosted'}}}, answers = {}, sets} = {}) {
  const log = [];
  const manifest = bytes({...manifestOf(files), ...(sets ? {sets} : {})});
  const fetcher = async (url, init = {}) => {
    log.push({url, header: init.headers?.[frame.SAVE_HEADER], cache: init.cache});
    const path = url.startsWith(BASE) ? url.slice(BASE.length) : url;
    const queued = answers[path];
    if (queued?.length) {
      const code = queued.shift();
      if (code === 'throw') throw TypeError('network');
      return new Response('busy', {status: code, headers: code === 429 ? {'retry-after': '1'} : {}});
    }
    if (url === new URL('../status.json', BASE).href)
      return status === null ? new Response('', {status: 404}) : new Response(JSON.stringify(status));
    if (path === frame.MANIFEST) return new Response(manifest, {headers: {'content-type': 'application/json'}});
    if (path in files) return new Response(files[path]);
    return new Response('', {status: 404});
  };
  return {fetcher, log, manifest};
}

function env(over = {}) {
  const s = over.site ?? site();
  const caches = new FakeCaches();
  let launched = 0, closed = 0, launch;
  const events = [], asked = [], hanging = [];
  // The machine: "hang" never answers, until it breaks.
  const machine = {times: {load: 1, restore: 2}, close: () => { closed++; },
    ask: async (name, data) => {
      asked.push([name, data]);
      return data?.limit === 'hang' ? new Promise((_, no) => hanging.push(no)) : over.ask?.(name, data) ?? {name, data};
    }};
  const t = {s, caches, events, asked, offline: false, get launched() { return launched; }, get closed() { return closed; },
    get launch() { return launch; },
    // As launch() in frame.mjs: the request that was under way hears of it first.
    fail: (e) => { for (const no of hanging.splice(0)) no(e); launch.onCrash(e); }};
  t.env = {
    base: BASE, version: VERSION, runtime: 'runtime-riscv', caches, fetcher: s.fetcher,
    activated: () => over.activated ?? true, storage: {persist: async () => false,
      estimate: async () => ({usage: 1, quota: 2}), persisted: async () => false},
    emit: (e) => events.push(e), offline: () => t.offline,
    launch: async (options) => {
      launched++;
      launch = options;
      if (over.launchError) throw over.launchError;
      return machine;
    },
  };
  return t;
}

const noSleep = async () => {};

test('the manifest is checked before anything is saved', () => {
  const good = manifestOf(FILES);
  assert.equal(frame.readManifest(bytes(good), VERSION).files.length, COUNT);
  for (const bad of [{...good, version: 'v0.1.0'}, {...good, files: []},
    {...good, files: [{path: '../x', size: 1, sha256: '0'.repeat(64), kind: 'runtime'}]},
    {...good, files: [{path: '/x', size: 1, sha256: '0'.repeat(64), kind: 'runtime'}]},
    {...good, files: [{path: frame.MANIFEST, size: 1, sha256: '0'.repeat(64), kind: 'runtime'}]},
    {...good, files: [good.files[0], good.files[0]]},
    {...good, files: [{path: 'x', size: '1', sha256: '0'.repeat(64), kind: 'runtime'}]},
    {...good, files: [{path: 'x', size: 1, sha256: '0'.repeat(64)}]},
    {...good, files: [{path: 'x', size: 1, sha256: '0'.repeat(64), kind: 'source'}]}])
    assert.throws(() => frame.readManifest(bytes(bad), VERSION), /Unexpected offline manifest/);
});

test('save checks decoded bytes, keeps the manifest and reuses what verifies', async () => {
  const {caches, env: e, s} = env();
  const commands = frame.commands(e);
  assert.deepEqual(await commands.hello(), {runtime: 'runtime-riscv', version: VERSION, base: BASE, saved: 'none',
    kept: {files: 0, bytes: 0}, storage: true, keep: true, sets: {}, features: ['assembly', 'console', 'interrupt', 'network', 'memory', 'files', 'floats', 'vectors', 'bare', 'threads', 'pages', 'traps']});
  const first = await commands.save({});
  assert.equal(first.complete, true);
  assert.equal(first.fetched, COUNT);
  const cache = caches.all.get(frame.cacheName(BASE));
  assert.ok(cache.map.has(BASE + frame.MANIFEST));
  assert.equal(cache.map.has(new URL('../status.json', BASE).href), false, 'status.json is never stored');
  assert.ok(s.log.filter((r) => r.url.startsWith(BASE)).every((r) => r.header === '1' && r.cache === 'no-store'));
  assert.equal((await commands.hello()).saved, 'complete');
  assert.deepEqual((await commands.hello()).kept, {files: COUNT, bytes: TOTAL});
  assert.equal((await commands.verify()).complete, true);
  // Damage one file and remove another: a repair fetches only those two.
  cache.map.set(BASE + 'engine.mjs', new TextEncoder().encode('ENGINE'));
  cache.map.delete(BASE + 'licences/MIT');
  const checked = await commands.verify();
  assert.deepEqual([checked.damaged, checked.missing], [['engine.mjs'], ['licences/MIT']]);
  assert.equal((await commands.hello()).saved, 'partial');
  const repair = await commands.save({});
  assert.deepEqual([repair.reused, repair.fetched, repair.replaced, repair.complete], [COUNT - 2, 2, 1, true]);
});

test('a file that does not match its digest is not stored', async () => {
  const s = site();
  const manifest = manifestOf({...FILES, 'engine.mjs': 'other'});
  const cache = new FakeCache();
  const result = await frame.save({base: BASE, manifestBytes: bytes(manifest), manifest, cache, fetcher: s.fetcher,
    sleep: noSleep});
  assert.equal(result.complete, false);
  assert.match(result.errors[0], /Checksum mismatch engine.mjs/);
  assert.equal(cache.map.has(BASE + 'engine.mjs'), false);
});

test('a save keeps every notice first, then the manifest, and nothing more if a notice fails', async () => {
  // The order of the puts: every notice and licence row, the manifest, then the rest.
  const order = [];
  const cache = new FakeCache();
  const put = cache.put.bind(cache);
  cache.put = async (url, response) => { order.push(url.slice(BASE.length)); return put(url, response); };
  const manifest = manifestOf(FILES);
  const result = await frame.save({base: BASE, manifestBytes: bytes(manifest), manifest, cache,
    fetcher: site().fetcher, sleep: noSleep});
  assert.equal(result.complete, true);
  assert.deepEqual(order.slice(0, NOTICES.length).sort(), [...NOTICES].sort());
  assert.equal(order[NOTICES.length], frame.MANIFEST);
  assert.equal(order.length, COUNT + 1);
  // A licence file that cannot be saved: no binary and no manifest are saved.
  const broken = new FakeCache();
  const failing = await frame.save({base: BASE, manifestBytes: bytes(manifest), manifest, cache: broken,
    fetcher: site({answers: {'licences/MIT': [404]}}).fetcher, sleep: noSleep});
  assert.equal(failing.complete, false);
  assert.match(failing.errors[0], /licences\/MIT 404/);
  assert.deepEqual([...broken.map.keys()].map((u) => u.slice(BASE.length)).sort(),
    NOTICES.filter((n) => n !== 'licences/MIT').sort());
});

test('503 and network errors are retried, 429 backs off', async () => {
  const s = site({answers: {'machine.gz': [503, 'throw', 503], 'index.html': [429]}});
  const waits = [];
  const manifest = manifestOf(FILES);
  const result = await frame.save({base: BASE, manifestBytes: bytes(manifest), manifest, cache: new FakeCache(),
    fetcher: s.fetcher, sleep: async (ms) => { waits.push(ms); }});
  assert.equal(result.complete, true);
  assert.equal(result.retries, 4);
  assert.ok(waits.includes(5000), 'a 429 waits at least 5 s');
  const failing = site({answers: {'machine.gz': [503, 503, 503, 503, 503, 503]}});
  const again = await frame.save({base: BASE, manifestBytes: bytes(manifest), manifest, cache: new FakeCache(),
    fetcher: failing.fetcher, sleep: noSleep});
  assert.equal(again.complete, false);
  const gone = site({answers: {'machine.gz': [404]}});
  const missing = await frame.save({base: BASE, manifestBytes: bytes(manifest), manifest, cache: new FakeCache(),
    fetcher: gone.fetcher, sleep: noSleep});
  assert.match(missing.errors[0], /machine.gz 404/);
});

test('saving needs the learner and a hosted version', async () => {
  await assert.rejects(frame.commands(env({activated: false}).env).save({}), {code: 'needs-user-action'});
  await assert.rejects(frame.commands(env({activated: false}).env).remove(), {code: 'needs-user-action'});
  assert.equal((await frame.commands(env({activated: false}).env).save({}, null, true)).complete, true);
  for (const status of [null, {versions: {}}, {versions: {[VERSION]: {state: 'retired', superseded: true}}},
    {versions: {[VERSION]: {state: 'suspended', recorded: true}}},
    {versions: {[VERSION]: {state: 'hosted', withdrawn: true, notice: 'x'}}}]) {
    const {env: e, s} = env({site: site({status})});
    await assert.rejects(frame.commands(e).save({}), {code: 'not-hosted'});
    assert.equal(s.log.some((r) => r.url.startsWith(BASE)), false, 'nothing of the version is fetched');
  }
});

test('status decides whether a saved copy starts', async () => {
  assert.deepEqual(frame.judge(null), {start: true, state: 'unknown'});
  assert.deepEqual(frame.judge({state: 'hosted'}), {start: true, state: 'hosted'});
  assert.deepEqual(frame.judge({state: 'retired', superseded: true, reason: 'Newer.'}),
    {start: true, state: 'retired', update: true});
  assert.deepEqual(frame.judge({state: 'suspended', withdrawn: true, notice: 'Rights.'}),
    {start: false, state: 'suspended', withdrawn: true, notice: 'Rights.', update: true});
  assert.deepEqual(frame.judge({state: 'suspended', reason: 'Source check failed.', correction: 'Fixed link.',
    source: 'https://example.org/s'}), {start: true, state: 'suspended', warn: true, notice: 'Source check failed.',
    update: true, correction: 'Fixed link.', source: 'https://example.org/s'});
  // A withdrawn version's saved copy does not start; offline it does.
  const t = env();
  const commands = frame.commands(t.env);
  await commands.save({});
  const withdrawn = {versions: {[VERSION]: {state: 'suspended', withdrawn: true, notice: 'Withdrawn for a rights reason.'}}};
  const blocked = frame.commands({...t.env, fetcher: site({status: withdrawn}).fetcher});
  await assert.rejects(blocked.start(), {code: 'withdrawn', message: 'Withdrawn for a rights reason.'});
  assert.equal(t.launched, 0);
  const offline = frame.commands({...t.env, fetcher: async () => { throw TypeError('offline'); }});
  const started = await offline.start();
  assert.deepEqual([started.restored, started.saved, started.status.state], [true, 'complete', 'unknown']);
  assert.equal(started.checked.files, frame.START_FILES.length);
  assert.deepEqual(await offline.run({limit: 5}), {name: 'run', data: {limit: 5}});
  assert.deepEqual(await offline.stop(), {stopped: true});
  await assert.rejects(offline.run({}), {code: 'not-started'});
});

test('a saved copy with any changed file of the machine does not start', async () => {
  for (const name of frame.START_FILES) {
    const t = env();
    await frame.commands(t.env).save({});
    const cache = t.caches.all.get(frame.cacheName(BASE));
    cache.map.set(BASE + name, new TextEncoder().encode('changed by another page'));
    await assert.rejects(frame.commands(t.env).start(), {code: 'damaged', detail: {damaged: [name]}});
    assert.equal(t.launched, 0);
    // A missing file is fetched from the network.
    cache.map.delete(BASE + name);
    assert.equal((await frame.commands(t.env).start()).saved, 'partial');
    assert.equal(t.launched, 1);
  }
});

test('a start without a saved copy does not read status.json', async () => {
  const t = env();
  const started = await frame.commands(t.env).start();
  assert.deepEqual([started.saved, started.status], ['none', null]);
  assert.deepEqual(t.s.log.map((r) => r.url), [BASE + frame.MANIFEST], 'only the list of the files');
});

test('the port answers with the result, a code or progress', async () => {
  const sent = [];
  const port = {postMessage: (m) => sent.push(m)};
  frame.serve(port, {async ok(args, progress) { progress(1, 2); return args.x; },
    async no() { const e = Error('nope'); e.code = 'x'; throw e; }});
  await port.onmessage({data: {id: 1, cmd: 'ok', args: {x: 5}}});
  await port.onmessage({data: {id: 2, cmd: 'no'}});
  await port.onmessage({data: {id: 3, cmd: 'constructor'}});
  assert.deepEqual(sent, [{id: 1, progress: [1, 2]}, {id: 1, ok: true, result: 5},
    {id: 2, ok: false, code: 'x', error: 'nope', detail: null}, {id: 3, ok: false, code: 'unknown', error: 'Unknown command'}]);
});

// A response as a same-origin fetch gives it: type 'basic', also when cloned.
function basic(body, init) {
  const response = new Response(body, init);
  Object.defineProperty(response, 'type', {value: 'basic'});
  const clone = response.clone.bind(response);
  response.clone = () => {
    const c = clone();
    Object.defineProperty(c, 'type', {value: 'basic'});
    Object.defineProperty(c, 'redirected', {value: response.redirected});
    return c;
  };
  return response;
}

// Load sw.js as a classic worker script into a fake worker scope.
// net(url, init) answers the network; it gets the files of FILES by default.
// httpCache: what the browser's HTTP cache holds (cache: 'force-cache').
// The worker's own waits run a thousand times faster.
function worker({caches = new FakeCaches(), files = FILES, net, onLine = true, httpCache = ['frame.html', 'frame.mjs', 'download.mjs'], calm = true} = {}) {
  const listeners = {};
  const toNetwork = [], posted = [], waits = [], fromHttpCache = [];
  const manifest = bytes(manifestOf(files));
  const network = net ?? (async (url) => {
    const path = url.slice(BASE.length);
    if (path === frame.MANIFEST) return basic(manifest);
    return path in files ? basic(files[path]) : basic('', {status: 404});
  });
  const scope = {
    location: new URL('sw.js', BASE),
    addEventListener: (type, fn) => { listeners[type] = fn; },
    navigator: {onLine},
    clients: {claim: async () => 'claimed', get: async (id) => ({postMessage: (m) => posted.push({id, m})})},
    caches: {open: (n) => caches.open(n),
      match: async (url, {cacheName}) => caches.all.has(cacheName) ? caches.all.get(cacheName).match(url) : undefined},
  };
  scope.self = scope;
  vm.runInNewContext(fs.readFileSync(new URL('../runtime/js/sw.js', import.meta.url), 'utf8'), {
    ...scope, URL, Response, TextDecoder, Blob, AbortController, clearTimeout, crypto: globalThis.crypto,
    setTimeout: (fn, ms) => setTimeout(fn, ms / 1000),
    fetch: async (input, init = {}) => {
      const url = typeof input === 'string' ? input : input.url;
      if (init.cache === 'force-cache') {
        const path = url.slice(BASE.length);
        if (httpCache.includes(path)) {
          fromHttpCache.push(url);
          return basic(files[path]);
        }
      }
      toNetwork.push(url);
      return network(url, init);
    },
  });
  const settle = async () => { while (waits.length) await waits.shift(); };
  async function request(url, {method = 'GET', headers = {}, clientId = 'frame', destination = ''} = {}) {
    let answered = null;
    const asked = new Request(url, {method, headers});
    Object.defineProperty(asked, 'destination', {value: destination});
    listeners.fetch({request: asked, clientId,
      respondWith: (p) => { answered = p; }, waitUntil: (p) => waits.push(p)});
    if (!answered) return 'not handled';
    try {
      return await (await answered).text();
    } finally {
      await settle();
    }
  }
  const cache = () => caches.all.get(frame.cacheName(BASE));
  // The frame's word that nothing starts or runs.
  const rest = () => listeners.message({data: {type: 'runtime-calm'}});
  if (calm) rest();
  return {listeners, rest, request, toNetwork, fromHttpCache, posted, caches, cache};
}

test('the worker answers from the cache in its scope and nothing else', async () => {
  const caches = new FakeCaches();
  const saved = await caches.open(frame.cacheName(BASE));
  await saved.put(BASE + 'engine.mjs', new Response('saved engine'));
  await saved.put(BASE + 'index.html', new Response('saved notices'));
  const w = worker({caches});
  assert.equal(await w.request(BASE + 'engine.mjs'), 'saved engine');
  assert.equal(await w.request(BASE), 'saved notices', 'the folder address is the notices page');
  assert.equal(await w.request(BASE + 'engine.mjs?x=1'), 'saved engine');
  assert.equal(await w.request(new URL('../status.json', BASE).href), 'not handled');
  assert.equal(await w.request('https://example.test/runtime-riscv/v0.2.0-rc.2/engine.mjs'), 'not handled');
  assert.equal(await w.request(BASE + 'engine.mjs', {headers: {[frame.SAVE_HEADER]: '1'}}), 'not handled');
  assert.equal(await w.request(BASE + 'engine.mjs', {method: 'POST'}), 'not handled');
  assert.deepEqual(w.toNetwork, []);
  let waited;
  w.listeners.activate({waitUntil: (p) => { waited = p; }});
  assert.equal(await waited, 'claimed');
  assert.equal(w.listeners.install, undefined, 'nothing is fetched at install');
});

test('the worker keeps what the runtime fetches when it matches the manifest', async () => {
  const w = worker();
  assert.equal(await w.request(BASE + 'worker.mjs'), 'module worker.mjs');
  const cache = w.cache();
  // The manifest and every notice and licence row first, then the file, then
  // the frame's files from the HTTP cache.
  assert.deepEqual([...cache.map.keys()].sort(), [frame.MANIFEST, 'worker.mjs', 'frame.html', 'frame.mjs', 'download.mjs',
    ...NOTICES].map((n) => BASE + n).sort());
  assert.deepEqual(w.toNetwork.sort(), [frame.MANIFEST, 'worker.mjs', ...NOTICES].map((n) => BASE + n).sort(),
    'only the start\'s own file, the manifest and the notices came from the network');
  assert.deepEqual(w.fromHttpCache.sort(), [BASE + 'download.mjs', BASE + 'frame.html', BASE + 'frame.mjs']);
  // A second request is answered from the cache, with no network.
  const before = w.toNetwork.length;
  assert.equal(await w.request(BASE + 'worker.mjs'), 'module worker.mjs');
  assert.equal(w.toNetwork.length, before);
  // A query, or a file not in the manifest, is passed on and not kept.
  await w.request(BASE + 'engine.mjs?x=1');
  await w.request(BASE + 'other.bin');
  assert.equal(cache.map.has(BASE + 'engine.mjs'), false);
  assert.equal(cache.map.has(BASE + 'other.bin'), false);
});

test('a first visit fetches the notices only when the frame is calm, and then keeps them first', async () => {
  const w = worker({calm: false});
  const first = w.request(BASE + 'worker.mjs'), second = w.request(BASE + 'engine.mjs');
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.deepEqual(w.toNetwork.sort(), [BASE + 'engine.mjs', BASE + 'worker.mjs'], 'only what the start asked for');
  assert.equal(w.cache(), undefined);
  w.rest();
  await Promise.all([first, second]);
  const kept = [...w.cache().map.keys()].map((url) => url.slice(BASE.length));
  const files = ['worker.mjs', 'engine.mjs'].map((n) => kept.indexOf(n));
  assert.ok(files.every((at) => at > kept.indexOf(frame.MANIFEST)), kept.join());
  assert.ok(NOTICES.every((n) => kept.includes(n) && kept.indexOf(n) < kept.indexOf(frame.MANIFEST)), kept.join());
  // A frame that never says so: the worker does not wait for ever.
  const silent = worker({calm: false});
  await silent.request(BASE + 'worker.mjs');
  assert.ok(silent.cache().map.has(BASE + 'worker.mjs'));
  // Turned off while the files were held: nothing is kept.
  const caches = new FakeCaches();
  const off = worker({caches, calm: false});
  const held = off.request(BASE + 'worker.mjs');
  await new Promise((resolve) => setTimeout(resolve, 20));
  await frame.commands({...env().env, caches}).keep({on: false});
  off.rest();
  await held;
  assert.equal(off.cache(), undefined);
  assert.equal(off.toNetwork.length, 1);
});

test('the frame says it is calm after the start and the first build, not between them', async (t) => {
  let calm = 0;
  const e = env();
  const commands = frame.commands({...e.env, calm: () => calm++});
  t.mock.timers.enable({apis: ['setTimeout']});
  await commands.start();
  t.mock.timers.tick(frame.CALM_MS - 1);
  assert.equal(calm, 0);
  const run = commands.run({limit: 'hang'});
  t.mock.timers.tick(frame.CALM_MS * 10);
  assert.equal(calm, 0, 'a build is under way');
  e.fail(Error('boom'));
  await Promise.resolve();
  t.mock.timers.runAll();
  t.mock.timers.reset();
  await assert.rejects(run);
  const again = env();
  const more = frame.commands({...again.env, calm: () => calm++});
  await more.start();
  await more.run({});
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(calm, 0);
});

test('the worker keeps nothing that differs, and nothing when keeping is off', async () => {
  const changed = worker({net: async (url) => url.endsWith(frame.MANIFEST)
    ? basic(bytes(manifestOf(FILES))) : basic('changed')});
  assert.equal(await changed.request(BASE + 'worker.mjs'), 'changed', 'the page still gets the network answer');
  assert.deepEqual([...changed.cache().map.keys()], [], 'the manifest goes in only after every notice');
  const moved = worker({net: async (url) => {
    if (url.endsWith(frame.MANIFEST)) return basic(bytes(manifestOf(FILES)));
    const r = basic(FILES['worker.mjs']);
    Object.defineProperty(r, 'redirected', {value: true});
    return r;
  }});
  await moved.request(BASE + 'worker.mjs');
  assert.equal(moved.cache().map.has(BASE + 'worker.mjs'), false, 'a redirected answer is not kept');
  // The same size, other bytes: only the SHA-256 check tells them apart.
  const same = 'X'.repeat(Buffer.byteLength(FILES['worker.mjs']));
  const swapped = worker({net: async (url) => url.endsWith(frame.MANIFEST)
    ? basic(bytes(manifestOf(FILES))) : basic(url.endsWith('worker.mjs') ? same : FILES[url.slice(BASE.length)])});
  assert.equal(await swapped.request(BASE + 'worker.mjs'), same);
  assert.equal(swapped.cache().map.has(BASE + 'worker.mjs'), false, 'a same-size answer with other bytes is not kept');
  assert.ok(swapped.cache().map.has(BASE + 'licences/MIT'), 'the notices were kept, so only the digest refused it');
  const opaque = worker({net: async (url) => url.endsWith(frame.MANIFEST)
    ? basic(bytes(manifestOf(FILES))) : new Response(FILES['worker.mjs'])});
  await opaque.request(BASE + 'worker.mjs');
  assert.equal(opaque.cache().map.has(BASE + 'worker.mjs'), false, 'only a basic answer is kept');
  // Keeping off: no cache is made at all.
  const caches = new FakeCaches();
  await frame.commands({...env().env, caches}).keep({on: false});
  const off = worker({caches});
  assert.equal(await off.request(BASE + 'worker.mjs'), 'module worker.mjs');
  assert.equal(off.cache(), undefined);
  assert.equal(off.toNetwork.includes(BASE + frame.MANIFEST), false);
});

test('a full device drops the copy, never the answer', async () => {
  const caches = new FakeCaches();
  caches.all.set(frame.cacheName(BASE), new FakeCache(1));
  const w = worker({caches});
  assert.equal(await w.request(BASE + 'worker.mjs'), 'module worker.mjs');
  // The notices are fetched side by side, so any of them can be the first.
  const kept = [...w.cache().map.keys()].map((url) => url.slice(BASE.length));
  assert.equal(kept.length, 1);
  assert.ok(NOTICES.includes(kept[0]), `one notice fitted; nothing else was kept: ${kept}`);
});

test('a cache removed while the worker lives gets its notices again before any other file', async () => {
  const w = worker();
  await w.request(BASE + 'worker.mjs');
  assert.ok(w.cache().map.has(BASE + 'licences/MIT'));
  // Remove while Linux runs, or another page deletes the cache: the same
  // worker then sees the next file the guest reads.
  await w.caches.delete(frame.cacheName(BASE));
  await w.request(BASE + 'engine.mjs');
  const after = [...w.cache().map.keys()].map((u) => u.slice(BASE.length)).sort();
  assert.ok(after.includes('engine.mjs'), 'keeping goes on');
  for (const name of [...NOTICES, frame.MANIFEST]) assert.ok(after.includes(name), name + ' is kept again first');
  // The notices are kept once, not once for each file that arrives together.
  await w.caches.delete(frame.cacheName(BASE));
  const before = w.toNetwork.length;
  await Promise.all(['machine.gz', 'vm.mjs', 'rvemu.mjs'].map((n) => w.request(BASE + n)));
  assert.equal(w.toNetwork.length - before, 3 + NOTICES.length, 'three files and the notices, once');
  assert.ok(['machine.gz', 'vm.mjs', 'rvemu.mjs', ...NOTICES, frame.MANIFEST]
    .every((n) => w.cache().map.has(BASE + n)));
  // A cache that lost only its manifest is treated the same way.
  w.cache().map.delete(BASE + frame.MANIFEST);
  w.cache().map.delete(BASE + 'licences/MIT');
  await w.request(BASE + 'machine.json');
  assert.ok(['machine.json', 'licences/MIT', frame.MANIFEST].every((n) => w.cache().map.has(BASE + n)));
});

test('a file is never kept without its notices, even when the cache goes while the notices are kept', async () => {
  // The cache is removed while the notices are being fetched: the file that
  // waited for them goes into the new cache only once it holds them too.
  const caches = new FakeCaches();
  let removeOnce = true;
  const manifest = bytes(manifestOf(FILES));
  const w = worker({caches, net: async (url) => {
    const path = url.slice(BASE.length);
    if (path === 'licences/MIT' && removeOnce) { removeOnce = false; await caches.delete(frame.cacheName(BASE)); }
    return path === frame.MANIFEST ? basic(manifest) : basic(FILES[path]);
  }});
  await w.request(BASE + 'worker.mjs');
  await w.request(BASE + 'engine.mjs');
  const held = new Set([...w.cache().map.keys()].map((u) => u.slice(BASE.length)));
  for (const name of ['worker.mjs', 'engine.mjs']) {
    if (held.has(name)) assert.ok([...NOTICES, frame.MANIFEST].every((n) => held.has(n)), name + ' without notices');
  }
  assert.ok(held.has('engine.mjs'), 'keeping goes on');
});

test('the worker keeps nothing more until every notice is kept', async () => {
  let broken = true;
  const manifest = bytes(manifestOf(FILES));
  const w = worker({net: async (url) => {
    const path = url.slice(BASE.length);
    if (path === frame.MANIFEST) return basic(manifest);
    if (path === 'licences/MIT' && broken) return basic('changed licence');
    return basic(FILES[path]);
  }});
  assert.equal(await w.request(BASE + 'worker.mjs'), 'module worker.mjs');
  const kept = [...w.cache().map.keys()];
  assert.equal(kept.includes(BASE + 'worker.mjs'), false, 'no binary is kept without its notices');
  assert.equal(kept.includes(BASE + 'licences/MIT'), false);
  broken = false;
  await w.request(BASE + 'engine.mjs');
  assert.ok(w.cache().map.has(BASE + 'engine.mjs'), 'keeping goes on once every notice is kept');
  assert.ok(w.cache().map.has(BASE + 'licences/MIT'));
  const offline = worker({caches: w.caches, net: async () => { throw TypeError('Failed to fetch'); }});
  await assert.rejects(offline.request(BASE + 'machine.gz'), TypeError);
  assert.equal(await offline.request(BASE + 'index.html'), FILES['index.html'], 'the notices are there offline');
});

test('usage reports what is kept, the totals and other versions', async () => {
  const t = env();
  const commands = frame.commands(t.env);
  const first = await commands.usage();
  assert.deepEqual({...first, sets: undefined}, {version: VERSION, saved: 'none', kept: {files: 0, bytes: 0},
    total: {files: COUNT, bytes: TOTAL}, keep: true, sets: undefined, chosen: null, others: []});
  assert.deepEqual(first.sets.core, {title: 'Everything', files: COUNT, bytes: TOTAL, kept: {files: 0, bytes: 0},
    saved: false});
  // Files kept from a visit: kept, but not saved.
  const w = worker({caches: t.caches});
  await w.request(BASE + 'worker.mjs');
  const kept = await commands.usage();
  assert.equal(kept.saved, 'none');
  assert.equal(kept.kept.files, 3 + NOTICES.length + 1);
  assert.equal((await commands.hello()).saved, 'none', 'a copy kept from visits is never saved');
  const old = 'https://example.test/runtime-riscv/v0.1.0/';
  const cache = await t.caches.open(frame.cacheName(old));
  await cache.put(old + 'x', new Response('x'));
  // Another runtime's versions are not this runtime's to list or remove.
  await t.caches.open(frame.cacheName('https://example.test/runtime-other/v0.3.0/'));
  await t.caches.open(frame.SETTINGS);
  assert.deepEqual((await commands.usage()).others, [{version: 'v0.1.0', base: old, files: 1, bytes: null}]);
});

test('a save can resume only after the learner asked for one', async () => {
  const t = env({activated: false});
  const commands = frame.commands(t.env);
  await assert.rejects(commands.save({resume: true}), {code: 'needs-user-action'});
  const first = await commands.save({}, null, true);
  assert.equal(first.resumed, false);
  const again = await commands.save({resume: true});
  assert.deepEqual([again.resumed, again.complete, again.reused], [true, true, COUNT]);
  await assert.rejects(commands.save({}), {code: 'needs-user-action'}, 'a save without resume still needs the learner');
});

test('a save stops at the first quota error', async () => {
  const t = env();
  t.caches.all.set(frame.cacheName(BASE), new FakeCache(3));
  const result = await frame.commands(t.env).save({});
  assert.equal(result.code, 'quota');
  assert.equal(result.complete, false);
  assert.ok(result.fetched + result.errorCount < COUNT, 'it does not try every file');
});

test('a removal during a save ends it, and the result says so', async () => {
  // In this page: at the first file after the notices, and at the last one.
  for (const at of [NOTICES.length + 1, COUNT]) {
    const t = env(), commands = frame.commands(t.env);
    let removed;
    const result = await commands.save({}, (done) => { if (done === at) removed = commands.remove(); }, true);
    assert.equal((await removed).removed, true);
    assert.deepEqual([result.complete, result.code], [false, 'removed']);
    assert.equal((await commands.hello()).saved, 'none');
    if (at < COUNT) assert.ok(result.fetched < COUNT, 'no more files are fetched');
  }
  // In another page, which this one does not hear of.
  const t = env(), commands = frame.commands(t.env);
  const result = await commands.save({}, (done) => { if (done === COUNT) t.caches.delete(frame.cacheName(BASE)); }, true);
  assert.deepEqual([result.complete, result.code], [false, 'removed']);
  assert.equal((await commands.save({}, null, true)).complete, true);
});

test('keep turns keeping off for every version, and removing files keeps the setting', async () => {
  const t = env();
  const commands = frame.commands(t.env);
  await assert.rejects(commands.keep({}), {code: 'bad-request'});
  assert.deepEqual(await commands.keep({on: false}), {keep: false});
  assert.equal((await commands.hello()).keep, false);
  const next = frame.commands({...t.env, base: 'https://example.test/runtime-riscv/v0.2.0-rc.2/', version: 'v0.2.0-rc.2'});
  assert.equal((await next.hello()).keep, false);
  await commands.save({});
  await commands.remove();
  assert.equal((await commands.hello()).keep, false);
  await commands.keep({on: true});
  assert.equal((await commands.hello()).keep, true);
  // Only the learner changes the setting, as with remove.
  const unasked = frame.commands({...t.env, activated: () => false});
  await assert.rejects(unasked.keep({on: false}), {code: 'needs-user-action'});
  await assert.rejects(unasked.keep({on: true}), {code: 'needs-user-action'});
  assert.equal((await commands.hello()).keep, true);
});

test('remove takes another version only on the learner\'s request', async () => {
  const t = env();
  const old = 'https://example.test/runtime-riscv/v0.1.0/';
  await t.caches.open(frame.cacheName(old));
  await t.caches.open(frame.cacheName(BASE));
  await assert.rejects(frame.commands({...t.env, activated: () => false}).remove({version: 'v0.1.0'}),
    {code: 'needs-user-action'});
  const commands = frame.commands(t.env);
  await assert.rejects(commands.remove({version: '../x'}), {code: 'bad-version'});
  assert.deepEqual(await commands.remove({version: 'v0.1.0'}), {removed: true});
  assert.deepEqual(await t.caches.keys(), [frame.cacheName(BASE)]);
});

test('a crash after the start ends the request and tells the course in plain words', async () => {
  const t = env();
  const commands = frame.commands(t.env);
  await commands.start();
  assert.equal((await commands.status()).memory, null);
  const hanging = commands.run({limit: 'hang'});
  await new Promise((resolve) => setTimeout(resolve, 5));
  t.fail(Error('memory access out of bounds'));
  assert.equal(t.closed, 1, 'the machine ends at once');
  const message = 'Linux stopped unexpectedly (memory access out of bounds). Start Linux again.';
  await assert.rejects(hanging, {code: 'crash', message});
  assert.deepEqual(t.events, [{event: 'crash', code: 'crash', error: message, detail: {cause: 'memory access out of bounds'}}]);
  await assert.rejects(commands.run({}), {code: 'not-started'});
  // A second failure report after the stop is ignored, and Linux can start again.
  t.fail(Error('late'));
  assert.equal(t.events.length, 1);
  await commands.start();
  assert.deepEqual([t.launched, (await commands.run({})).name], [2, 'run']);
});

test('a file that never came gives its own reason, never a crash or a build error', async () => {
  const lost = Object.assign(Error('machine.gz 404'), {code: 'network', path: 'machine.gz'});
  const t = env({launchError: lost});
  await assert.rejects(frame.commands(t.env).start(), {code: 'network', message: /did not deliver one of its files \(machine.gz\)/});
  assert.deepEqual(t.events.map((e) => [e.event, e.code, e.detail.missing]), [['crash', 'network', ['machine.gz']]]);
  const away = env({launchError: lost});
  away.offline = true;
  await assert.rejects(frame.commands(away.env).start(), {code: 'offline-missing', message: /not on this device \(machine.gz\)/});
  assert.equal(away.events[0].code, 'offline-missing');
  // A start that failed can be tried again.
  const {launch} = env().env;
  await frame.commands({...t.env, launch}).start();
});
test('two starts at once start one machine', async () => {
  const t = env();
  const commands = frame.commands(t.env);
  await Promise.all([commands.start(), commands.start()]);
  assert.equal(t.launched, 1);
  assert.equal((await commands.start()).already, true);
});

test('the frame waits for its worker, but not for ever', async () => {
  assert.equal(await frame.controlled({controller: {}}), true);
  const listeners = {};
  const container = {controller: null, addEventListener: (type, fn) => { listeners[type] = fn; }};
  const waiting = frame.controlled(container, 1000);
  listeners.controllerchange();
  assert.equal(await waiting, true);
  assert.equal(await frame.controlled({controller: null, addEventListener() {}}, 10), false);
});

test('kept files of a version withdrawn for a rights reason do not start, as a saved copy', async () => {
  const t = env();
  const w = worker({caches: t.caches});
  await w.request(BASE + 'worker.mjs');
  assert.equal((await frame.commands(t.env).hello()).saved, 'none');
  const withdrawn = {versions: {[VERSION]: {state: 'suspended', withdrawn: true, notice: 'Withdrawn for a rights reason.'}}};
  await assert.rejects(frame.commands({...t.env, fetcher: site({status: withdrawn}).fetcher}).start(),
    {code: 'withdrawn', message: 'Withdrawn for a rights reason.'});
  assert.equal(t.launched, 0);
  const warned = {versions: {[VERSION]: {state: 'suspended', reason: 'Source check failed.'}}};
  const started = await frame.commands({...t.env, fetcher: site({status: warned}).fetcher}).start();
  assert.deepEqual([started.status.warn, started.status.notice], [true, 'Source check failed.']);
});

test('kept files without a manifest beside them get the same checks before a start', async () => {
  // A cache that holds files but lost its manifest, as when an older worker
  // kept into a cache removed while it lived.
  const t = env();
  const w = worker({caches: t.caches});
  await w.request(BASE + 'worker.mjs');
  const cache = t.caches.all.get(frame.cacheName(BASE));
  cache.map.delete(BASE + frame.MANIFEST);
  const withdrawn = {versions: {[VERSION]: {state: 'suspended', withdrawn: true, notice: 'Withdrawn for a rights reason.'}}};
  const blocked = site({status: withdrawn});
  await assert.rejects(frame.commands({...t.env, fetcher: blocked.fetcher}).start(),
    {code: 'withdrawn', message: 'Withdrawn for a rights reason.'});
  assert.equal(t.launched, 0);
  assert.ok(blocked.log.some((r) => r.url === new URL('../status.json', BASE).href), 'status.json was read');
  // A changed start module is found against the site's manifest.
  cache.map.set(BASE + 'worker.mjs', new TextEncoder().encode('changed by another page'));
  await assert.rejects(frame.commands(t.env).start(), {code: 'damaged', detail: {damaged: ['worker.mjs']}});
  // Offline there is nothing to check the files against, so they do not start.
  const offline = frame.commands({...t.env, fetcher: async () => { throw TypeError('offline'); }});
  await assert.rejects(offline.start(), {code: 'damaged', detail: {damaged: [frame.MANIFEST]}});
  assert.equal(t.launched, 0);
  // Put right, the same files start, checked.
  cache.map.set(BASE + 'worker.mjs', new TextEncoder().encode(FILES['worker.mjs']));
  const started = await frame.commands(t.env).start();
  assert.deepEqual([started.status.state, started.checked.files], ['hosted', frame.START_FILES.length]);
});

test('a save can hold core alone, then add an add-on set', async () => {
  const files = {...FILES, 'c-dev/0.bin': 'core block', 'c-dev/1.bin': 'gdb block', 'c-dev/2.bin': 'other block'};
  const sets = {core: {title: 'Core'}, gdb: {title: 'GDB and Python 3.11', files: ['c-dev/1.bin']},
    other: {title: 'Other', files: ['c-dev/2.bin']}};
  const t = env({site: site({files, sets})});
  const commands = frame.commands(t.env);
  await assert.rejects(commands.save({sets: ['nope']}), {code: 'bad-request'});
  const core = await commands.save({sets: []});
  assert.deepEqual([core.complete, core.files, core.sets], [true, Object.keys(files).length - 2, []]);
  const hello = await commands.hello();
  assert.deepEqual([hello.saved, hello.sets], ['complete', {core: true, gdb: false, other: false}]);
  const usage = await commands.usage();
  assert.deepEqual(usage.sets.gdb, {title: 'GDB and Python 3.11', files: 1, bytes: 9, kept: {files: 0, bytes: 0},
    saved: false});
  assert.deepEqual(usage.chosen, []);
  const gdb = await commands.save({sets: ['gdb']});
  assert.deepEqual([gdb.fetched, gdb.reused, gdb.sets], [1, Object.keys(files).length - 2, ['gdb']]);
  assert.deepEqual((await commands.hello()).sets, {core: true, gdb: true, other: false});
  const resumed = await frame.commands({...t.env, activated: () => false}).save({resume: true});
  assert.deepEqual([resumed.resumed, resumed.sets, resumed.fetched], [true, ['gdb'], 0]);
  await assert.rejects(frame.commands({...t.env, activated: () => false}).save({sets: ['other'], resume: true}),
    {code: 'needs-user-action'}, 'a resume never adds a set');
  const checked = await commands.verify();
  assert.deepEqual([checked.complete, checked.files], [true, Object.keys(files).length - 1]);
});

test('the manifest\'s sets are checked', () => {
  const good = manifestOf(FILES);
  const ok = {...good, sets: {core: {title: 'Core'}, gdb: {title: 'GDB', files: ['engine.mjs']}}};
  assert.ok(frame.readManifest(bytes(ok), VERSION));
  // The release writes keys sorted, so core need not come first.
  assert.ok(frame.readManifest(bytes({...good, sets: {a: {title: 'A', files: []}, core: {title: 'Core'}}}), VERSION));
  for (const sets of [{gdb: {title: 'GDB', files: []}}, {core: {title: 'Core', files: []}},
    {core: {title: 'Core'}, gdb: {title: 'GDB', files: ['nope']}}, {core: {title: 'Core'}, Bad: {title: 'x', files: []}}])
    assert.throws(() => frame.readManifest(bytes({...good, sets}), VERSION), /Unexpected offline manifest sets/);
});

// A body that gives its parts and then ends, breaks or goes silent.
function body(parts, end = 'close', gapMs = 0) {
  return new Response(new ReadableStream({async start(c) {
    for (const part of parts) {
      if (gapMs) await new Promise((resolve) => setTimeout(resolve, gapMs));
      c.enqueue(new TextEncoder().encode(part));
    }
    if (end === 'close') c.close();
    if (end === 'break') c.error(TypeError('connection lost'));
  }}));
}
const text = (buffer) => new TextDecoder().decode(buffer);
const bodyless = (status) => new Response('', {status});
const never = () => new Promise(() => {});

test('a download that fails, breaks, stalls half way or never answers is tried again', async () => {
  const answers = {
    fails: () => { throw TypeError('network'); },
    busy: () => new Response('', {status: 503}),
    gateway: () => new Response('', {status: 502}),
    breaks: () => body(['ha'], 'break'),
    stalls: () => body(['ha'], 'silent'),
    'never answers': never,
  };
  for (const [name, bad] of Object.entries(answers)) {
    let calls = 0;
    const got = await download('u', {sleep: noSleep, stallMs: 30,
      fetcher: async () => ++calls < 3 ? bad() : new Response('whole')});
    assert.deepEqual([name, text(got.buffer), calls], [name, 'whole', 3]);
    calls = 0;
    await assert.rejects(download('u', {sleep: noSleep, stallMs: 30, tries: 4,
      fetcher: async () => { calls++; return bad(); }}), (e) => e.url === 'u' &&
      e.stalled === ['stalls', 'never answers'].includes(name));
    assert.deepEqual([name, calls], [name, 4]);
  }
  let calls = 0;
  await assert.rejects(download('u', {fetcher: async () => { calls++; return new Response('', {status: 404}); }}),
    {status: 404});
  assert.equal(calls, 1, 'a missing file is not asked for again');
  const modes = [];
  const again = async (url, init) => { modes.push(init.cache); return modes.length < 2 ? bodyless(503) : new Response('x'); };
  await download('u', {sleep: noSleep, fetcher: again});
  assert.deepEqual(modes, [undefined, 'reload'], 'a second try goes past the HTTP cache');
  calls = 0;
  await assert.rejects(download('u', {sleep: noSleep, offline: () => true,
    fetcher: async () => { calls++; throw TypeError('network'); }}));
  assert.equal(calls, 2, 'a device that is offline gets its answer soon');
});

test('something else in place of a file is fetched once more, and then it is the network', async () => {
  const page = '<!doctype html><title>Sign in</title>', check = async (b) => text(b) === 'whole';
  const get = async (...given) => {
    const modes = [];
    const result = await download('u', {sleep: noSleep, check, fetcher: async (_, init) => { modes.push(init.cache); return new Response(given[modes.length - 1]); }})
      .then((got) => text(got.buffer), (e) => [e.network, e.wrong, e.url]);
    return [result, modes];
  };
  assert.deepEqual(await get(page, 'whole'), ['whole', [undefined, 'reload']]);
  assert.deepEqual(await get('who', page, 'whole'), [[true, true, 'u'], [undefined, 'reload']]);
  const bytes = (s) => new TextEncoder().encode(s).buffer;
  assert.deepEqual([page, '\ufeff\n <html>', '// a module', ''].map((s) => isScript(bytes(s))), [false, false, true, true]);
  const s = site({files: {...FILES, 'vm.mjs': page}});
  const failure = await frame.launch(BASE, {onNetwork() {}, onCrash() {}}, {fetcher: s.fetcher, sleep: noSleep}).catch((e) => e);
  assert.deepEqual([failure.code, failure.path, failure.wrong], ['network', 'vm.mjs', true]);
  assert.match(frame.crashed(failure).error, /something else.*\(vm\.mjs\).*sign in/);
  assert.equal(frame.crashed(failure, true).code, 'offline-missing');
});

test('stop during a start ends it, and a new start does not wait for the old one', async () => {
  const t = env(), late = [], launch = t.env.launch;
  t.env.launch = (options) => new Promise((yes) => late.push(async () => yes(await launch(options))));
  const commands = frame.commands(t.env);
  const first = commands.start();
  while (!late.length) await new Promise((done) => setTimeout(done, 1));
  assert.deepEqual(await commands.stop(), {stopped: true});
  await assert.rejects(first, /^Error: Stopped$/);
  assert.deepEqual(await commands.stop(), {stopped: false});
  const second = commands.start();
  while (late.length < 2) await new Promise((done) => setTimeout(done, 1));
  await late[0]();                                     // the old machine comes after all: it is closed
  await new Promise((done) => setTimeout(done, 5));
  assert.deepEqual([t.closed, t.events], [1, []]);
  await assert.rejects(async () => commands.run(), {code: 'not-started'});
  await late[1]();
  assert.equal((await second).restored, true);
  assert.deepEqual([t.closed, t.events], [1, []]);
  await commands.run();
});

test('on a first visit each file is checked against the manifest, and a wrong one is not used', async () => {
  const on = {onNetwork() {}, onCrash() {}}, given = manifestOf(FILES), info = given.files.find((f) => f.path === 'machine.json').sha256;
  for (const name of frame.START_MODULES) {
    // Half a script is a script too. Only the manifest tells. The next try goes past the browser's cache.
    const bad = {...FILES, [name]: FILES[name].slice(0, 5)}, tries = [], sent = [];
    const good = site(), stale = site({files: bad});
    const fetcher = (url, init) => { if (url === BASE + name) tries.push(init.cache); return (init.cache === 'reload' ? good : stale).fetcher(url, init); };
    const w = fakeWorker((m, reply) => { sent.push(m.data); started(m, reply); });
    await frame.launch(BASE, {...on, manifest: Promise.resolve(given)}, {fetcher, sleep: noSleep, create: w.create});
    assert.deepEqual([tries, sent], [[undefined, 'reload'], [{info}]]);
    await assert.rejects(frame.launch(BASE, {...on, manifest: given}, {fetcher: stale.fetcher, sleep: noSleep}), {code: 'network', path: name, wrong: true});
  }
  // No manifest, or one that is late: the start goes on, and still notices a web page.
  for (const make of [() => undefined, () => null, async () => { throw Error('gone'); }, never]) {
    const manifest = make();
    const w = fakeWorker(started);
    assert.ok(await frame.launch(BASE, {...on, manifest}, {fetcher: site().fetcher, sleep: noSleep, manifestMs: 5, create: w.create}));
    const page = site({files: {...FILES, 'vm.mjs': ' <html>'}});
    await assert.rejects(frame.launch(BASE, {...on, manifest: null}, {fetcher: page.fetcher, sleep: noSleep, manifestMs: 5}), {path: 'vm.mjs', wrong: true});
  }
  // The frame hands the manifest over: its own copy when it has one, else the site's.
  const t = env(), commands = frame.commands(t.env);
  await commands.start();
  assert.equal((await t.launch.manifest).files.length, COUNT);
});

test('Linux starts when the browser refuses storage, and the page hears why nothing is saved', async () => {
  const refuse = async () => { throw new DOMException('Access is denied', 'SecurityError'); };
  for (const caches of [{keys: refuse, open: refuse, delete: refuse, match: refuse}, undefined]) {
    const t = env(), commands = frame.commands({...t.env, caches});
    const hello = await commands.hello();
    assert.deepEqual([hello.saved, hello.storage, hello.keep], ['none', false, true]);
    const start = await commands.start();
    assert.deepEqual([start.restored, start.saved, start.storage, t.launched, t.events], [true, 'none', false, 1, []]);
    await commands.run();
    assert.deepEqual((await commands.usage()).others, []);
    assert.deepEqual(await commands.verify(), {saved: 'none'});
    assert.deepEqual(await commands.remove(), {removed: false});
    await assert.rejects(commands.save({}, null, true), {code: 'no-storage', message: /nothing was saved/});
    await assert.rejects(commands.keep({on: false}), {code: 'no-storage'});
  }
  assert.equal(await frame.workerReady(undefined), false, 'no service worker at all');
  // A browser's own error has a number for a code. The page gets a name.
  const sent = [];
  const port = {postMessage: (m) => sent.push(m)};
  frame.serve(port, {no: refuse});
  await port.onmessage({data: {id: 1, cmd: 'no'}});
  assert.equal(sent[0].code, 'failed');
  // The service worker goes to the network.
  const w = worker({caches: {open: refuse, all: {has: () => { throw new DOMException('no', 'SecurityError'); }}}});
  assert.equal(await w.request(BASE + 'worker.mjs'), FILES['worker.mjs']);
});

test('only the page that embeds the frame, from the same origin, may connect', () => {
  const parent = {}, origin = 'https://example.test', good = {origin, source: parent, data: {type: 'connect'}, ports: [{}]};
  assert.equal(frame.mayConnect(good, origin, parent), true);
  for (const bad of [{origin: 'https://other.test'}, {origin: 'null'}, {source: {}}, {source: null}, {data: {type: 'hello'}}, {data: null}, {ports: []}])
    assert.equal(frame.mayConnect({...good, ...bad}, origin, parent), false, JSON.stringify(bad));
});

test('keeping turned off after the notices are kept keeps no other file', async () => {
  const w = worker();
  await w.request(BASE + 'worker.mjs');
  assert.ok(w.cache().map.has(BASE + frame.MANIFEST));
  await frame.commands({...env().env, caches: w.caches}).keep({on: false});
  const before = [...w.cache().map.keys()];
  assert.equal(await w.request(BASE + 'vm.mjs'), FILES['vm.mjs']);
  assert.deepEqual([...w.cache().map.keys()], before);
  await frame.commands({...env().env, caches: w.caches}).keep({on: true});
  await w.request(BASE + 'vm.mjs');
  assert.ok(w.cache().map.has(BASE + 'vm.mjs'));
});

test('a stopped start ends its downloads and its worker', async () => {
  const over = new AbortController(), calls = [];
  const slow = frame.launch(BASE, {onNetwork() {}, onCrash() {}, signal: over.signal}, {sleep: noSleep,
    fetcher: (url, init) => new Promise((_, no) => { calls.push(url); init.signal.addEventListener('abort', () => no(Error('aborted'))); })});
  over.abort();
  await assert.rejects(slow);
  assert.equal(calls.length, frame.START_MODULES.length, 'no new tries');
  const later = new AbortController(), w = fakeWorker(() => {});
  frame.launch(BASE, {onNetwork() {}, onCrash() {}, signal: later.signal}, {fetcher: site().fetcher, create: w.create}).catch(() => {});
  while (!w.url) await new Promise((done) => setTimeout(done, 1));
  later.abort();
  assert.equal(w.ended, 1);
});

test('a slow download that keeps moving is never cut off', async () => {
  // 20 parts, 10 ms apart, with a limit of 60 ms without a byte and 80 ms in all without one.
  let calls = 0;
  const got = await download('u', {stallMs: 60, quietMs: 80,
    fetcher: async () => { calls++; return body(Array(20).fill('x'), 'close', 10); }});
  assert.deepEqual([text(got.buffer).length, calls], [20, 1]);
});

test('a download gives up after quietMs without a byte, also when tries are left', async () => {
  let now = 0, calls = 0;
  await assert.rejects(download('u', {now: () => now, sleep: async (ms) => { now += ms; }, tries: 100, quietMs: 20000,
    fetcher: async () => { calls++; now += 1000; throw TypeError('network'); }}));
  assert.ok(now >= 20000 && now < 32000, String(now));
  assert.ok(calls < 10);
  // A file cut off at the same place each time is not moving.
  now = calls = 0;
  await assert.rejects(download('u', {now: () => now, sleep: noSleep, tries: 100, quietMs: 20000,
    fetcher: async () => { calls++; now += 6000; return body(['half'], 'break'); }}));
  assert.ok(calls <= 5, String(calls));
});

test('a status.json that never answers does not hold up a start', async () => {
  const t = env();
  await frame.commands(t.env).keep({keep: true}).catch(() => {});
  const w = worker({caches: t.caches});
  await w.request(BASE + 'worker.mjs');
  const statusUrl = new URL('../status.json', BASE).href;
  const answers = [];
  const fetcher = (url, init) => url === statusUrl ? new Promise((resolve) => answers.push(resolve)) : t.s.fetcher(url, init);
  assert.deepEqual(await frame.readStatus(BASE, VERSION, fetcher, 20), {reachable: false, late: true, entry: null});
  assert.deepEqual(await frame.readStatus(BASE, VERSION, async () => body(['{"ver'], 'silent'), 20),
    {reachable: false, late: true, entry: null}, 'nor does one that stalls half way');
  answers.length = 0;
  const commands = frame.commands({...t.env, fetcher});
  const started = await commands.start();
  assert.equal(started.status.start, true);
  assert.equal(t.launched, 1);
  // The late answer still counts: a version withdrawn for a rights reason stops.
  assert.equal(answers.length, 2, 'the start goes on asking');
  answers[1](new Response(JSON.stringify({versions: {[VERSION]: {state: 'suspended', withdrawn: true, notice: 'Withdrawn.'}}})));
  const run = commands.run({limit: 'hang'});
  await assert.rejects(run, {code: 'withdrawn', message: 'Withdrawn.'});
  assert.deepEqual(t.events.map((e) => [e.event, e.code, e.error]), [['crash', 'withdrawn', 'Withdrawn.']]);
  assert.equal(t.closed, 1);
});

test('a save that was cut off before the manifest was kept can resume', async () => {
  const s = site({answers: {'licences/MIT': [404]}});
  const t = env({site: s});
  const commands = frame.commands(t.env);
  assert.equal((await commands.save({}, null, true)).complete, false);
  const cache = t.caches.all.get(frame.cacheName(BASE));
  assert.equal(cache.map.has(BASE + frame.MANIFEST), false, 'cut off before the manifest');
  // The next visit: the page sees a partial copy and resumes with no new press.
  const later = frame.commands({...t.env, activated: () => false});
  assert.equal((await later.hello()).saved, 'partial');
  const result = await later.save({resume: true});
  assert.deepEqual([result.complete, result.resumed], [true, true]);
  assert.equal((await later.hello()).saved, 'complete');
});

test('a save with no network says so, and not that the version is gone', async () => {
  const t = env();
  const commands = frame.commands({...t.env, fetcher: async () => { throw TypeError('offline'); }});
  await assert.rejects(commands.save({}, null, true), {code: 'network', message: /network did not answer/});
});

test('Linux starts without a worker that fails or never comes', async () => {
  const waits = [];
  const sleep = async (ms) => { waits.push(ms); };
  assert.equal(await frame.workerReady({register: async () => ({}), ready: Promise.resolve({})}), true);
  assert.equal(await frame.workerReady({register: async () => { throw TypeError('failed'); }}, {sleep}), false);
  assert.equal(waits.length, 2);
  assert.equal(await frame.workerReady({register: async () => ({}), ready: never()}, {ms: 20}), false);
});

// A worker that answers as worker.mjs does. act(message, reply) decides what comes back.
function fakeWorker(act, {ready = true} = {}) {
  const made = {ended: 0};
  made.create = (url) => {
    made.url = url;
    const w = {terminate: () => { made.ended++; }, postMessage: (m) => queueMicrotask(() => act(m, (data) => w.onmessage({data})))};
    made.break = (message) => w.onerror({message});
    if (ready) setTimeout(() => w.onmessage({data: {event: 'ready'}}), 1);
    return w;
  };
  return made;
}
const started = (m, reply) => {
  if (m.name !== 'start') return;
  reply({event: 'network', state: 'waiting', path: 'machine.gz'});
  reply({id: m.id, part: 0.5});
  reply({event: 'network', state: 'ok', path: 'machine.gz'});
  reply({id: m.id, reply: {load: 3, restore: 4}});
};

test('the machine\'s modules are fetched with retries before its worker starts', async () => {
  const s = site({answers: {'engine.mjs': [503, 'throw']}});
  const events = [], steps = [], crashes = [];
  const on = {onNetwork: (e) => events.push(e), onCrash: (e) => crashes.push(e.message), progress: (...a) => steps.push(a)};
  const w = fakeWorker((m, reply) => {
    started(m, reply);
    if (m.name === 'run') reply({id: m.id, reply: {regs: [1n]}});
    if (m.name === 'step') reply({id: m.id, error: 'Build a program first.'});
    if (m.name === 'trials') reply({id: m.id, error: 'unreachable', code: 'crash'});
  });
  const machine = await frame.launch(BASE, on, {fetcher: s.fetcher, sleep: noSleep, create: w.create});
  assert.deepEqual([w.url, machine.times], [BASE + 'worker.mjs', {load: 3, restore: 4}]);
  assert.equal(s.log.filter((r) => r.url === BASE + 'engine.mjs').length, 3);
  assert.deepEqual(new Set(s.log.map((r) => r.url)), new Set(frame.START_MODULES.map((n) => BASE + n)));
  assert.ok(s.log.every((r) => r.header === undefined), 'the service worker answers and keeps them');
  assert.deepEqual(events, [{state: 'waiting', path: 'engine.mjs'}, {state: 'ok', path: 'engine.mjs'},
    {state: 'waiting', path: 'machine.gz'}, {state: 'ok', path: 'machine.gz'}]);
  assert.deepEqual(steps, [[50, 100]]);
  assert.deepEqual(await machine.ask('run'), {regs: [1n]});
  await assert.rejects(machine.ask('step'), /Build a program first/);
  assert.deepEqual([crashes, w.ended], [[], 0], 'an error in a request is not a crash');
  await assert.rejects(machine.ask('trials'), {code: 'crash'});
  assert.deepEqual([crashes, w.ended], [['unreachable'], 1]);
  await assert.rejects(machine.ask('run'), /unreachable/);
});
test('a worker that breaks later is a crash, and one that never loads is the network', async () => {
  const s = site(), crashes = [], on = {onNetwork() {}, onCrash: (e) => crashes.push(e.message)};
  const w = fakeWorker(started);
  const machine = await frame.launch(BASE, on, {fetcher: s.fetcher, create: w.create});
  const lost = machine.ask('run');
  w.break('out of memory');
  await assert.rejects(lost, /out of memory/);
  assert.deepEqual([crashes, w.ended], [['out of memory'], 1]);
  const down = {fetcher: async () => { throw TypeError('network'); }, sleep: noSleep};
  await assert.rejects(frame.launch(BASE, on, down), (e) => e.code === 'network' && frame.START_MODULES.includes(e.path));
  const silent = fakeWorker(started, {ready: false});
  await assert.rejects(frame.launch(BASE, on, {fetcher: s.fetcher, create: silent.create, loadMs: 20}), {code: 'network', path: 'worker.mjs'});
  assert.equal(silent.ended, 1);
  const missing = fakeWorker((m, reply) => reply({id: m.id, error: 'machine.gz 404', code: 'network', path: 'machine.gz'}));
  await assert.rejects(frame.launch(BASE, on, {fetcher: s.fetcher, create: missing.create}), {code: 'network', path: 'machine.gz'});
  assert.deepEqual([crashes.length, missing.ended], [1, 1]);
});

test('the page hears that a file is late, and that files come again', async () => {
  const events = [];
  const late = network((e) => events.push(e.state));
  let calls = 0;
  await Promise.all([
    download('a', {onState: late('a'), lateMs: 10, stallMs: 40, sleep: noSleep,
      fetcher: async () => ++calls < 2 ? never() : new Response('x')}),
    download('b', {onState: late('b'), lateMs: 20, fetcher: async () => body(['1'], 'close', 30)})]);
  assert.deepEqual(events, ['waiting', 'ok'], 'one word for several files');
  events.length = 0;
  await download('c', {onState: late('c'), lateMs: 30, fetcher: async () => body(['1', '2', '3', '4', '5'], 'close', 10)});
  assert.deepEqual(events, [], 'a slow file that moves is not late');
});

test('the worker keeps the frame on a first visit, also when the HTTP cache does not hand it over', async () => {
  const w = worker({httpCache: ['frame.mjs', 'download.mjs']});
  await w.request(BASE + 'worker.mjs');
  assert.ok(w.cache().map.has(BASE + 'frame.html'));
  assert.ok(w.cache().map.has(BASE + 'frame.mjs'));
  assert.deepEqual(w.toNetwork.filter((u) => u.includes('/frame.')), [BASE + 'frame.html']);
});

test('the worker tries a script and its notices again, and lets the page\'s other requests stream through', async () => {
  const left = {'worker.mjs': [503, 'throw', 'silent'], 'licences/MIT': [503], 'machine.json': [503]};
  const calls = {};
  const net = async (input, init) => {
    const path = (typeof input === 'string' ? input : input.url).slice(BASE.length);
    calls[path] = (calls[path] ?? 0) + 1;
    const bad = left[path]?.shift();
    if (bad === 'throw') throw TypeError('network');
    if (bad === 'silent') return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
    if (bad) return basic('', {status: bad});
    return path === frame.MANIFEST ? basic(bytes(manifestOf(FILES))) : path in FILES ? basic(FILES[path]) : basic('', {status: 404});
  };
  const w = worker({net});
  assert.equal(await w.request(BASE + 'worker.mjs', {destination: 'script'}), 'module worker.mjs');
  assert.equal(calls['worker.mjs'], 4);
  assert.equal(calls['licences/MIT'], 2);
  assert.ok(w.cache().map.has(BASE + 'worker.mjs'), 'and keeps the script');
  await w.request(BASE + 'machine.json');
  assert.equal(calls['machine.json'], 1);
  const down = worker({net: async () => { throw TypeError('network'); }, onLine: false});
  await assert.rejects(down.request(BASE + 'worker.mjs', {destination: 'script'}), /network/);
  assert.equal(down.toNetwork.filter((u) => u.endsWith('/worker.mjs')).length, 2);
});

test('the network\'s state goes to the page', async () => {
  const t = env();
  await frame.commands(t.env).start();
  t.launch.onNetwork({state: 'waiting', path: 'machine.gz'});
  t.launch.onNetwork({state: 'ok', path: 'machine.gz'});
  assert.deepEqual(t.events, [{event: 'network', state: 'waiting', path: 'machine.gz'}, {event: 'network', state: 'ok', path: 'machine.gz'}]);
});

test('the machine\'s requests go to the machine as they are, and nothing else does', async () => {
  const t = env();
  const commands = frame.commands(t.env);
  await assert.rejects(async () => commands.open({}), {code: 'not-started'});
  assert.deepEqual(await commands.interrupt(), {interrupted: false, ended: true}, 'before a start');
  await commands.start();
  const names = ['build', 'run', 'step', 'trials', 'open', 'type', 'more', 'end', 'close', 'check', 'read', 'interrupt'];
  for (const name of names) assert.deepEqual(await commands[name]({x: name}), {name, data: {x: name}});
  assert.deepEqual(t.asked.map(([name]) => name), names);
  await assert.rejects(async () => commands.run({script: 'ls'}), {code: 'bad-request', message: /does not run shell scripts/});
  // Tools and tests of the worker itself. A course has no use for them.
  for (const name of ['exec', 'restore']) assert.equal(commands[name], undefined);
  // Every one of them is described, and the worker knows it.
  const text = fs.readFileSync(new URL('../runtime/js/INTERFACE.md', import.meta.url), 'utf8');
  for (const name of names) assert.ok(text.includes('| `' + name + '` |'), name);
});

