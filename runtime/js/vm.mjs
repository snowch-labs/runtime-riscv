// SPDX-License-Identifier: MIT
// The page's side of the machine: talk to the helper inside Linux, and step a
// program from outside it. All machine state is in WebAssembly memory, so a
// saved machine is a copy of that memory.
export const REG = ['zero','ra','sp','gp','tp','t0','t1','t2','s0','s1','a0','a1','a2','a3','a4','a5','a6','a7',
  's2','s3','s4','s5','s6','s7','s8','s9','s10','s11','t3','t4','t5','t6'];
const SLICE = 2_000_000;           // instructions between looks at the clock
const BACK = 2, BREAK = 4, CALLS = 8;   // the emulator's ways to stop a program (rv_dbg.h)
const A0 = 10 * 8, A7 = 17 * 8;    // where two registers are, in bytes
const TURN = 30;                   // milliseconds of work before the page's messages get a turn
export const OUTPUT_LIMIT = 65536;

const pause = () => new Promise(done => {
  const {port1, port2} = new MessageChannel();
  port1.onmessage = () => { port1.close(); done(); };
  port2.postMessage(0);
});

// The page asked to stop. Everything that waits for the machine throws this.
export class Stopped extends Error { constructor() { super('Stopped.'); } }
const token = () => Array.from(crypto.getRandomValues(new Uint32Array(2)), n => n.toString(16).padStart(8, '0')).join('');

// What both machines can say about their one processor.
class Core {
  pc() { return this.M.HEAPU64[this.M._rv_pc() >> 3]; }
  regs() { const at = this.M._rv_regs() >> 3; return Array.from(this.M.HEAPU64.subarray(at, at + 32)); }
  reg(i) { return this.M.HEAPU64[(this.M._rv_regs() >> 3) + i]; }
  fregs() { const at = this.M._rv_fregs() >> 3; return Array.from(this.M.HEAPU64.subarray(at, at + 32)); }
  fflags() { return this.M._rv_fflags(); }
  // The vector registers v0 to v31, each as its bytes, with vl and vtype. Null while vectors are
  // off (mstatus.VS is 0): the program has not used a vector instruction yet, and what the
  // registers hold is not its own.
  vectors() {
    const csr = this.M._rv_vcsrs() >> 3, [vl, vtype, , vlenb, , vs] = this.M.HEAPU64.subarray(csr, csr + 6);
    if (!vs) return {vregs: null, vl: null, vtype: null};
    const at = this.M._rv_vregs(), size = Number(vlenb);
    return {vregs: Array.from({length: 32}, (_, i) => this.M.HEAPU8.slice(at + i * size, at + (i + 1) * size)), vl: Number(vl), vtype};
  }
  setReg(i, value) { if (i) this.M.HEAPU64[(this.M._rv_regs() >> 3) + i] = BigInt.asUintN(64, BigInt(value)); }
  put(bytes) {
    const at = this.M._malloc(bytes.length || 1);
    if (!at) throw Error('Out of memory in the emulator.');
    this.M.HEAPU8.set(bytes, at);
    return at;
  }
}

export class VM extends Core {
  static async create(factory, options = {}) {
    const vm = new VM();
    vm.fresh();
    vm.log = ''; vm.halt = vm.hurry = false; vm.turn = performance.now();
    vm.M = await factory({onconsole: bytes => vm.console(bytes), print: s => { vm.log += s + '\n'; }, printErr: s => { vm.log += s + '\n'; }, ...options});
    return vm;
  }

  fresh() { this.buffer = ''; this.frames = []; this.inRun = false; this.live = this.away = this.reading = false; this.out = ''; this.cut = false; this.room = OUTPUT_LIMIT; this.mark = '\x01E'; }

  // Start Linux from the boot loader. Only the build does this; the page restores.
  boot({firmware, kernel, initrd, cmdline, ram}) {
    const files = [firmware, kernel, initrd].map(bytes => [this.put(bytes), bytes.length]);
    this.M._rv_init(...files.flat(), this.put(new TextEncoder().encode(cmdline + '\0')), ram);
    // The files are now in the machine's memory. Clear these copies so they do not end up in the saved machine.
    for (const [at, size] of files) { this.M.HEAPU8.fill(0, at, at + size); this.M._free(at); }
  }

  // Console bytes: frames from the helper (\x01 letter value \n), and program output between B and E.
  // While a program runs, only an E with this run's token counts. Anything else is its output.
  console(bytes) {
    let text = '';
    for (const byte of bytes) text += String.fromCharCode(byte);
    this.buffer += text;
    for (;;) {
      const at = this.buffer.indexOf('\x01');
      const plain = at < 0 ? this.buffer : this.buffer.slice(0, at);
      if (this.inRun) {
        if (this.out.length + plain.length > this.room) this.cut = true;
        this.out = (this.out + plain).slice(0, this.room);
      } else this.log = (this.log + plain).slice(-20000);
      if (at < 0) { this.buffer = ''; return; }
      this.buffer = this.buffer.slice(at);
      if (this.inRun) {
        if (this.buffer.length < this.mark.length && this.mark.startsWith(this.buffer)) return;
        if (!this.buffer.startsWith(this.mark)) { if (this.out.length < this.room) this.out += '\x01'; else this.cut = true; this.buffer = this.buffer.slice(1); continue; }
        const end = this.buffer.indexOf('\n');
        if (end < 0) return;
        this.frames.push({kind: 'E', value: this.buffer.slice(this.mark.length, end)});
        this.inRun = false;
        this.buffer = this.buffer.slice(end + 1);
        continue;
      }
      if (this.buffer.length < 2) return;
      const kind = this.buffer[1];
      if (kind === 'B') { this.inRun = true; this.out = ''; this.cut = false; this.buffer = this.buffer.slice(2); continue; }
      if (!'GRW'.includes(kind)) { this.buffer = this.buffer.slice(1); continue; }
      const end = this.buffer.indexOf('\n');
      if (end < 0) return;
      this.frames.push({kind, value: this.buffer.slice(2, end)});
      this.buffer = this.buffer.slice(end + 1);
    }
  }
  // Send a command for the helper, with a new token.
  command(letter, text) {
    const word = token();
    this.mark = `\x01E${word} `;
    this.send(`${letter} ${word} ${text}\n`);
  }

  // Let the page's messages in now and then, and give up if one of them was "stop".
  // Every loop that can last must call this: a program can come back to us so often
  // that until() never has to wait.
  async breathe() {
    const now = performance.now();
    if (now - this.turn > TURN) { await pause(); this.turn = performance.now(); }
    if (this.halt) throw new Stopped();
  }

  // Program output as text. The console carries bytes; learners' text is UTF-8.
  text() { return new TextDecoder().decode(Uint8Array.from(this.out, c => c.charCodeAt(0))); }

  send(data) {
    const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
    const at = this.put(bytes);
    for (let n = 0; n < bytes.length;) {
      n += this.M._rv_input(at + n, bytes.length - n);
      if (n < bytes.length) this.M._rv_tick(SLICE, 1);
    }
    this.M._free(at);
  }

  // Run until a frame of a wanted kind, a debugger stop, or the time limit. The limit
  // is for this wait only: a caller that waits many times must keep its own time.
  async until(kinds, limit = 20000) {
    const start = performance.now();
    for (;;) {
      const at = this.frames.findIndex(frame => kinds.includes(frame.kind));
      if (at >= 0) return this.frames.splice(0, at + 1).pop();
      // Time jumps over a sleep. It stands still while the program waits for a line.
      const state = this.M._rv_tick(SLICE, this.reading ? 0 : 1);
      if (state === 2) return {kind: 'stop'};
      if (state === 1 && !this.frames.length) return {kind: 'idle'};
      if (this.hurry || performance.now() - start > limit) return {kind: 'timeout'};
      await this.breathe();
    }
  }

  async write(path, data) {
    const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
    this.send(`W ${path} ${bytes.length}\n`);
    this.send(bytes);
    const reply = await this.until('W');
    if (reply.kind !== 'W') throw Error('The machine did not take the file.');
  }

  // room: how much output to keep.
  async run(command, {shell = false, limit, room = OUTPUT_LIMIT} = {}) {
    this.room = room;
    this.command(shell ? 'S' : 'X', command);
    const reply = await this.until('E', limit);
    if (reply.kind !== 'E') throw Error(`${command.split(' ')[0]} did not finish (${reply.kind}).`);
    this.finished(reply);
    return {status: this.end.status ?? 128 + this.end.signal, out: this.text(), memory: this.end.memory};
  }

  // Load a program and stop at its first instruction.
  async debug(path) {
    this.M._rv_watch(0); this.M._rv_dbg(0, 0);
    this.room = OUTPUT_LIMIT;
    this.command('D', path);
    const reply = await this.until('G');
    if (reply.kind !== 'G') throw Error('The program did not load.');
    this.entry = parseInt(reply.value, 16);
    this.breakpoints([this.entry]);
    this.send('g');
    const stop = await this.until('E');
    if (stop.kind !== 'stop') { this.M._rv_dbg(0, 0); return stop; }
    this.M._rv_watch(1); this.M._rv_dbg(0, 0);
    this.live = true;
    // Linux leaves old values in the registers when a program starts. Clear all
    // but sp, so a learner always starts from the same place.
    for (let i = 1; i < 32; i++) if (i !== 2) this.setReg(i, 0);
    return stop;
  }

  breakpoints(list) {
    const at = this.M._rv_bps() >> 3;
    list.forEach((address, i) => { this.M.HEAPU64[at + i] = BigInt(address); });
    this.M._rv_dbg(BREAK, list.length);
  }

  finished(reply) {
    this.live = this.away = false;
    if (reply.kind !== 'E') { this.end = {lost: reply.kind}; return 'ended'; }
    // 's' and a number: a signal ended the program. Otherwise its exit status. Then 'm' if
    // Linux ran out of memory, and ended the program or something that it started.
    const [how, memory] = reply.value.split(' ');
    this.end = {...(how[0] === 's' ? {signal: Number(how.slice(1))} : {status: Number(how)}), ...(memory && {memory: true})};
    return 'ended';
  }

  // step(), resume() and follow() say how far the program came:
  //   stopped   it is at its next instruction
  //   waiting   it is reading, and there is no input for it. Call input() or endInput(), then follow()
  //   running   the time is over and it is not. follow() goes on with it
  //   ended     see this.end
  // One instruction.
  stepNow() {                                                  // the usual case, without waiting
    if (!this.live) return false;
    // Is this read or readv (calls 63 and 65) from input 0? Only looked at when the program does not come back.
    const at = this.M._rv_regs(), memory = this.M.HEAPU8, call = memory[at + A7];
    this.reading = (call === 63 || call === 65) && !memory[at + A7 + 1] && !memory[at + A0] && !memory[at + A0 + 1];
    return this.M._rv_step() === 0;
  }
  async step(limit) {
    if (!this.live) return 'ended';
    return this.stepNow() ? 'stopped' : this.follow(limit);
  }

  // Run on to the program's next system call (when asked for), its end or the time limit.
  async resume(limit, {calls = false} = {}) {
    if (!this.live) return 'ended';
    this.reading = false;
    this.M._rv_dbg(calls ? CALLS : 0, 0);
    return this.follow(limit);
  }

  // Go on with what stepNow(), step() or resume() began.
  async follow(limit) {
    if (!this.live) return 'ended';
    const reply = await this.until('E', limit);
    this.away = reply.kind === 'timeout' || reply.kind === 'idle' && this.reading;
    if (this.away) return reply.kind === 'idle' ? 'waiting' : 'running';
    this.M._rv_dbg(0, 0);
    if (reply.kind !== 'stop') return this.finished(reply);
    return 'stopped';
  }

  // For a program that is waiting or running. The helper passes these on.
  input(text) { const bytes = new TextEncoder().encode(text); this.send(`I${bytes.length}\n`); this.send(bytes); }
  endInput() { this.send('Z\n'); }
  interrupt() { this.send('C\n'); }

  // End the program.
  async abandon() {
    if (!this.live) return;
    // At an instruction: send it to address 0, and Linux stops it before it does anything
    // more. Inside a system call that does not work, so the helper ends it.
    if (this.away) this.send('K\n'); else this.M.HEAPU64[this.M._rv_pc() >> 3] = 0n;
    this.M._rv_dbg(0, 0);
    this.reading = false;
    const reply = await this.until('E', 2000);
    this.finished(reply);
    if (this.end.lost) throw Error('The program did not stop.');
  }

  setPc(value) { this.M.HEAPU64[this.M._rv_pc() >> 3] = BigInt.asUintN(64, BigInt(value)); }
  setFregs(list) { this.M.HEAPU64.set(list.map(value => BigInt.asUintN(64, BigInt(value))), this.M._rv_fregs() >> 3); }
  // The address that the last lr reserved, or all ones when nothing is reserved.
  reservation() { return this.M.HEAPU64[this.M._rv_res() >> 3]; }
  setReservation(value) { this.M.HEAPU64[this.M._rv_res() >> 3] = BigInt.asUintN(64, BigInt(value)); }
  // The traps of the last step: {cause, interrupt, value}, as the processor gave them to Linux.
  traps() {
    const at = this.M._rv_step_traps() >> 3, n = Number(this.M.HEAPU64[at]);
    return Array.from({length: n}, (_, i) => {
      const cause = this.M.HEAPU64[at + 1 + 2 * i];
      return {cause: Number(cause & 0xffffn), interrupt: cause >> 63n === 1n, value: this.M.HEAPU64[at + 2 + 2 * i]};
    });
  }
  // satp: how the processor turns the program's addresses into real ones.
  satp() { return this.M.HEAPU64[(this.M._rv_csrs() >> 3) + 9]; }
  // Real (physical) memory: fewer bytes where there is no memory.
  physical(address, size) {
    const at = this.M._malloc(size), n = this.M._rv_phys(Number(address), at, size);
    const bytes = this.M.HEAPU8.slice(at, at + Math.max(n, 0));
    this.M._free(at);
    return bytes;
  }
  // The program's memory, while it is paused at an instruction. map: Linux may still have to
  // put a page there, as it does at a program's first use. Only for an address that is known
  // to be the program's: at any other one Linux would end the program.
  get paused() { return this.live && !this.away; }
  read(address, size, {map = false} = {}) {
    const at = this.M._malloc(size), n = this.M._rv_mem(Number(address), at, size, 0, map ? 1 : 0);
    const bytes = this.M.HEAPU8.slice(at, at + Math.max(n, 0));
    this.M._free(at);
    return bytes;
  }
  // Gives how many bytes were written. The memory must be the program's to change.
  poke(address, bytes) {
    const at = this.put(bytes), n = this.M._rv_mem(Number(address), at, bytes.length, 1, 1);
    this.M._free(at);
    return Math.max(n, 0);
  }

  // The saved machine is the memory without the zeros at its end.
  save() { const heap = this.M.HEAPU8; let n = heap.length; while (n && !heap[n - 1]) n--; return heap.slice(0, n); }
  // Read chunk by chunk, so there are never two full copies. (Not "for await": Safari lacks it for streams.)
  async restore(stream, size) {
    const reader = stream.getReader();
    let at = 0;
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      if (at + value.length > size) throw Error('The saved machine has the wrong size.');
      this.M.HEAPU8.set(value, at); at += value.length;
    }
    if (at !== size) throw Error('The saved machine has the wrong size.');
    this.M.HEAPU8.fill(0, at);
    this.fresh();
  }
}

// A machine without firmware or Linux, in a second copy of the emulator. It has memory at
// 0x80000000, the CLINT, a 16550 serial port at 0x10000000 and the test device at 0x100000,
// as QEMU's virt machine has. A program starts at its entry, in machine mode, with every
// register 0. The memory that its file does not fill holds left-over bytes, as on a board that
// was just switched on: the seed chooses them, so a run can be done again.
export const BARE_RAM = 0x80000000, BARE_SIZE = 1 << 20;
const BARE_CSRS = ['mstatus', 'mie', 'mip', 'mtvec', 'mepc', 'mcause', 'mtval', 'mscratch', 'mtime', 'mtimecmp', 'instructions', 'code'];
export class Bare extends Core {
  static async create(factory, options = {}) {
    const bare = new Bare();
    bare.out = ''; bare.cut = false; bare.live = false; bare.end = null;
    bare.M = await factory({onconsole: bytes => bare.console(bytes), print: () => {}, printErr: () => {}, ...options});
    bare.M._rv_bare_init(BARE_SIZE >> 10);
    return bare;
  }
  // What the serial port sent.
  console(bytes) {
    for (const byte of bytes) { if (this.out.length < OUTPUT_LIMIT) this.out += String.fromCharCode(byte); else this.cut = true; }
  }
  text() { return new TextDecoder().decode(Uint8Array.from(this.out, c => c.charCodeAt(0))); }
  // image: {entry, segments: [{load, bytes}]}. Each part goes where the file says it is loaded, as QEMU's
  // loader puts it: for a part with AT in the script, that is not where the program uses it.
  load({entry, segments}, seed = 0) {
    const ram = this.M._rv_bare_ram(), words = new Uint32Array(this.M.HEAPU8.buffer, ram, BARE_SIZE / 4);
    let x = (seed ^ 0x9e3779b9) >>> 0 || 1;
    for (let i = 0; i < words.length; i++) { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; words[i] = x >>> 0; }
    for (const {load, bytes} of segments) this.M.HEAPU8.set(bytes, ram + load - BARE_RAM);
    this.M._rv_bare_reset(entry);
    this.out = ''; this.cut = false; this.live = true; this.end = null;
  }
  // Up to n instructions. Then live is false when the program is over, and end says how.
  run(n) {
    const code = this.M._rv_bare_run(n);
    if (!code) return;
    this.live = false;
    if (code === 1) { const how = this.M._rv_bare_ended(); this.end = how === 3 ? {reset: true} : {status: how === 2 ? Number(this.csrs().code) : 0}; }
    else {
      const {mcause} = this.csrs();
      this.end = code === 2 ? {halted: true} : {fault: Number(mcause & 0xffn), ...(mcause >> 63n && {interrupt: true})};
    }
  }
  // The run ends without the test device: what the serial port still holds goes out, as it would.
  done() { this.M._rv_bare_done(); this.live = false; }
  // How many traps were taken since the machine was made.
  traps() { return this.M._rv_bare_traps(); }
  csrs() {
    const at = this.M._rv_bare_csrs() >> 3, values = this.M.HEAPU64.subarray(at, at + BARE_CSRS.length);
    return Object.fromEntries(BARE_CSRS.map((name, i) => [name, values[i]]));
  }
  // Only the memory at 0x80000000 can be read or written: never a device.
  read(address, size) {
    const at = this.M._malloc(size), n = this.M._rv_bare_mem(Number(address), at, size, 0);
    const bytes = this.M.HEAPU8.slice(at, at + Math.max(n, 0));
    this.M._free(at);
    return bytes;
  }
  poke(address, bytes) {
    const at = this.put(bytes), n = this.M._rv_bare_mem(Number(address), at, bytes.length, 1);
    this.M._free(at);
    return Math.max(n, 0);
  }
}
