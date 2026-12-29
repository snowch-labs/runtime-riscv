// SPDX-License-Identifier: MIT
// Runs the machine away from the page, so the page stays quick. One request at a
// time, except "stop" and some interrupts, which do not wait for the others.
import {Engine, hash} from './engine.mjs';
import {download, network} from './download.mjs';

// The requests a page may make. INTERFACE.md describes them.
export const REQUESTS = ['start', 'build', 'run', 'step', 'trials', 'open', 'type', 'more', 'end', 'close', 'check', 'read', 'translate', 'interrupt', 'stop', 'restore', 'exec'];
// Those that run something, so that "stop" and "interrupt" can end them.
const WORK = ['build', 'run', 'step', 'trials', 'open', 'check', 'exec'];
const base = new URL('.', import.meta.url);
let engine, starting;

// Import one module. A browser gives an import no time limit, and its error names no cause.
async function load(file, limit = 30000) {
  const url = new URL(file, base).href;
  let timer;
  const late = new Promise((_, no) => { timer = setTimeout(no, limit, TypeError('no data')); });
  try { return await Promise.race([import(url), late]); }
  // A SyntaxError: the file was cut off, or is something else.
  catch (error) { throw error instanceof TypeError || error instanceof SyntaxError ? Object.assign(Error(`${url} ${error.message}`), {network: true, wrong: error instanceof SyntaxError, url}) : error; }
  finally { clearTimeout(timer); }
}

// Whether bytes that came are the file. "network" is the answer when they are not: a sign-in
// page, or half a file, says nothing about the machine. machine.json knows the others' SHA-256,
// and the frame sends that of machine.json: {info}.
const parse = buffer => { try { return JSON.parse(new TextDecoder().decode(buffer)); } catch { return null; } };
const isInfo = buffer => { const info = parse(buffer); return [info?.emulator, info?.sha256, info?.downloadSha256].every(text => /^[0-9a-f]{64}$/.test(text)); };
const matches = (...names) => async (buffer, info) => !globalThis.crypto?.subtle || names.map(name => info[name]).includes(await hash(buffer));

// tell: {part(from 0 to 1), network({state, path}), ended(): whether it was stopped before it began}
export async function handle(name, data, tell = {}) {
  if (!REQUESTS.includes(name)) throw Error(`There is no request "${name}".`);
  if (name === 'start') {
    starting ??= (async () => {
      const late = network(event => tell.network?.(event));
      const get = async (file, check, onProgress) => new Uint8Array(
        (await download(new URL(file, base).href, {check, onProgress, onState: late(file)})).buffer);
      const [{default: factory}, info] = await Promise.all([
        load('rvemu.mjs'), get('machine.json', async buffer => isInfo(buffer) && (!data?.info || !globalThis.crypto?.subtle || await hash(buffer) === data.info)).then(parse)]);
      const is = (...names) => buffer => matches(...names)(buffer, info);
      const made = new Engine({factory, options: {locateFile: file => new URL(file, base).href}, info,
        // A server may already have undone the compression.
        wasm: () => get('rvemu.wasm', is('emulator')), packed: () => get('machine.gz', is('downloadSha256', 'sha256'), size => tell.part?.(size / info.download))});
      const times = await made.start();
      engine = made;
      return times;
    })();
    try { return await starting; } catch (error) { starting = undefined; throw error; }
  }
  if (name === 'stop') return engine?.stop() ?? {stopped: false};
  if (name === 'interrupt' && !engine) return {interrupted: false, ended: true};    // still starting
  await handle('start', null, tell);
  engine.early = tell.ended?.() === true;
  return engine[name](data ?? {});
}

// What a page learns of a failure: the text, and for some a code. "network": a file did
// not come. "crash": the machine itself broke, so only a new worker helps.
export function failure(error) {
  const text = String(error?.message ?? error);
  if (error?.network) return {error: text, code: 'network', path: error.url.slice(base.href.length), ...(error.wrong && {wrong: true})};
  if (error instanceof WebAssembly.RuntimeError) return {error: text, code: 'crash'};
  return {error: text};
}

if (typeof WorkerGlobalScope !== 'undefined') {
  let chain = Promise.resolve();
  let left = [];                         // requests that the engine does not have yet
  onmessage = ({data: {id, name, data}}) => {
    if (name === 'interrupt') engine?.hurry();
    if (name === 'stop' || name === 'interrupt') {
      // Nothing runs at this moment: the machine starts, or gets ready again after the request
      // before. The first request that waits for that is the one to end, however often the page asks.
      const next = !engine?.busy && left.find(mine => WORK.includes(mine.name));
      if (next) { next.ended = true; postMessage({id, reply: name === 'stop' ? {stopped: true} : {interrupted: true, ended: true}}); return; }
    }
    if (name === 'stop' || (engine ? engine.urgent(name) : name === 'interrupt')) { handle(name, data).then(reply => postMessage({id, reply})); return; }
    const mine = {name, ended: false}, begins = () => { left = left.filter(other => other !== mine); return mine.ended; };
    left.push(mine);
    chain = chain.then(async () => {
      try { postMessage({id, reply: await handle(name, data, {ended: begins, part: part => postMessage({id, part}), network: event => postMessage({event: 'network', ...event})})}); }
      catch (error) { begins(); postMessage({id, ...failure(error)}); }
    });
  };
  postMessage({event: 'ready'});
}
