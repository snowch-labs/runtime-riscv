// SPDX-License-Identifier: MIT
// Runs the machine away from the page, so the page stays quick. One request at a
// time, except "stop" and some interrupts, which do not wait for the others.
import {Engine} from './engine.mjs';

// The requests a page may make. INTERFACE.md describes them.
export const REQUESTS = ['start', 'build', 'run', 'step', 'trials', 'open', 'type', 'more', 'end', 'close', 'check', 'interrupt', 'stop', 'restore', 'exec'];
const base = new URL('.', import.meta.url);
let engine, starting;

async function get(name, progress) {
  const reply = await fetch(new URL(name, base));
  if (!reply.ok) throw Error(`${name} did not load (${reply.status}).`);
  if (!progress || !reply.body) return new Uint8Array(await reply.arrayBuffer());
  const reader = reply.body.getReader(), parts = [];
  let size = 0;
  for (;;) {
    const {done, value} = await reader.read();
    if (done) break;
    parts.push(value); size += value.length; progress(size);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const part of parts) { all.set(part, at); at += part.length; }
  return all;
}

export async function handle(name, data, progress = () => {}) {
  if (!REQUESTS.includes(name)) throw Error(`There is no request "${name}".`);
  if (name === 'start') {
    starting ??= (async () => {
      const [{default: factory}, info] = await Promise.all([
        import(new URL('rvemu.mjs', base)), get('machine.json').then(bytes => JSON.parse(new TextDecoder().decode(bytes)))]);
      const made = new Engine({factory, options: {locateFile: file => new URL(file, base).href}, info,
        wasm: () => get('rvemu.wasm'), packed: () => get('machine.gz', size => progress(size / info.download))});
      const times = await made.start();
      engine = made;
      return times;
    })();
    try { return await starting; } catch (error) { starting = undefined; throw error; }
  }
  if (name === 'stop') return engine?.stop() ?? {stopped: false};
  if (name === 'interrupt' && !engine) return {interrupted: false, ended: true};    // still starting
  await handle('start', null, progress);
  return engine[name](data ?? {});
}

if (typeof WorkerGlobalScope !== 'undefined') {
  let chain = Promise.resolve();
  onmessage = ({data: {id, name, data}}) => {
    if (name === 'interrupt') engine?.hurry();
    if (name === 'stop' || (engine ? engine.urgent(name) : name === 'interrupt')) { handle(name, data).then(reply => postMessage({id, reply})); return; }
    chain = chain.then(async () => {
      try { postMessage({id, reply: await handle(name, data, part => postMessage({id, part}))}); }
      catch (error) { postMessage({id, error: String(error?.message ?? error)}); }
    });
  };
}
