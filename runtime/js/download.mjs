// SPDX-License-Identifier: MIT
// Fetch one file with time limits and retries. The frame and the machine's worker both use this.
// Ported from offline/frame.mjs of snowch-labs/runtime-linux (MIT), its pull request 16. New here: onState.

// How long a download may go without a byte before it is tried again, and how long in
// all, over its tries. A file that keeps moving is never cut off, however slow it is.
export const STALL_MS = 15000, QUIET_MS = 60000;
// How long without a byte before the page hears that a file is late.
export const LATE_MS = 5000;
// The answers worth another try: the server may be busy or being changed.
const AGAIN = [408, 429, 500, 502, 503, 504];

export const wait = ms => new Promise(done => setTimeout(done, ms));
export const isOffline = () => globalThis.navigator?.onLine === false;

// One try at a file: its answer and all its bytes. Fails after stallMs without a byte,
// before the answer or half way through the body.
async function attempt(url, init, fetcher, stallMs, moved) {
  const controller = new AbortController();
  let timer, stop;
  const stalled = new Promise((_, reject) => { stop = reject; });
  stalled.catch(() => {});
  const alive = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      stop(Object.assign(Error('no data for ' + stallMs / 1000 + ' seconds'), {stalled: true}));
      controller.abort();
    }, stallMs);
  };
  alive();
  try {
    const response = await Promise.race([fetcher(url, {...init, signal: controller.signal}), stalled]);
    if (!response.ok) {
      response.body?.cancel().catch(() => {});
      return {response};
    }
    const parts = [];
    let size = 0;
    const reader = response.body?.getReader();
    while (reader) {
      alive();
      const {value, done} = await Promise.race([reader.read(), stalled]);
      if (done) break;
      parts.push(value);
      size += value.length;
      moved(size);
    }
    const bytes = new Uint8Array(size);
    let at = 0;
    for (const part of parts) { bytes.set(part, at); at += part.length; }
    return {response, buffer: bytes.buffer};
  } finally {
    clearTimeout(timer);
  }
}

// Fetch one file and read all of it. Tries again when the server is busy, the connection
// breaks or nothing arrives for stallMs, and backs off on a 429. Gives up after `tries`,
// after quietMs without a byte, or after a second try while the device says it is offline.
// Resolves to {response, buffer}. The failure has network: true, the url, and what the last
// try met: status, stalled, or neither when the network could not be reached.
//   onProgress(size)  the bytes so far
//   onState(state)    'waiting' after lateMs without a byte or when a try failed, then 'ok'
export async function download(url, {fetcher = fetch, init = {}, sleep = wait, tries = 6, stallMs = STALL_MS,
  quietMs = QUIET_MS, lateMs = LATE_MS, onRetry, onProgress, onState, now = Date.now, offline = isOffline} = {}) {
  let late = false, timer;
  const say = is => { if (is !== late) { late = is; onState?.(is ? 'waiting' : 'ok'); } };
  const moving = () => { say(false); clearTimeout(timer); if (onState) timer = setTimeout(say, lateMs, true); };
  // Only bytes past the furthest point so far count as moving, so a file that is cut off
  // at the same place each time does not go on for ever.
  let last = now(), furthest = 0;
  moving();
  try {
    for (let n = 1; ; n++) {
      let got, error;
      try {
        // Another try goes past the browser's HTTP cache: Chrome makes it wait for a
        // stalled one there, and a cache may hold a cut-off file.
        got = await attempt(url, n > 1 && !init.cache ? {...init, cache: 'reload'} : init, fetcher, stallMs, size => {
          if (size > furthest) { furthest = size; last = now(); moving(); onProgress?.(size); }
        });
      } catch (e) { error = e; }
      if (got?.buffer) { say(false); return got; }
      const status = got?.response.status;
      if (n >= tries || now() - last >= quietMs || (status && !AGAIN.includes(status)) || (n > 1 && offline())) {
        throw Object.assign(Error(url + ' ' + (status ?? String(error?.message || error))),
          {network: true, status, stalled: error?.stalled === true, url});
      }
      say(true);
      onRetry?.(status ?? 'network');
      const after = Number(got?.response.headers.get('retry-after'));
      await sleep(status === 429 ? Math.min(Math.max(after > 0 ? after * 1000 : 0, 5000 * n), quietMs) :
        Math.min(500 * 2 ** (n - 1), 8000));
    }
  } finally { clearTimeout(timer); }
}

// One state for several downloads: 'waiting' while any of them is late.
export function network(emit) {
  const late = new Set();
  return path => state => {
    const before = late.size;
    if (state === 'waiting') late.add(path); else late.delete(path);
    if (!before !== !late.size) emit({state, path});
  };
}
