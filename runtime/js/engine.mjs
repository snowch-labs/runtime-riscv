// SPDX-License-Identifier: MIT
// What a lesson can ask of the machine: build a program, run it, type into it, step
// it, and try it with changed register values. No page code here. Tests use it in Node.
import {VM, Bare, BARE_RAM, BARE_SIZE, REG, Stopped, OUTPUT_LIMIT} from './vm.mjs';

const EXIT_CALLS = [93n, 94n];      // exit and exit_group
const MAX_SOURCE = 48 * 1024;        // bytes of all source files together
const MAX_FILES = 16;
const LOWEST = 0x10000, HIGHEST = 0x40000000;   // where Linux in this machine can load a program
// Where a program runs, and how it is built for that place:
//   linux  a program for Linux in this machine;
//   bare   a program for a machine without Linux, which the page runs too (see vm.mjs);
//   pico2  a program for the RISC-V cores of a Raspberry Pi Pico 2. The page builds it, and a board runs it.
// as and ld: the tools' options; at: where every part must lie; start: where ld puts the code without a script.
const MACHINES = {
  linux: {as: '-march=rv64g -mabi=lp64d', ld: '', at: [[LOWEST, HIGHEST]]},
  bare: {as: '-march=rv64g -mabi=lp64d', ld: '--no-warn-rwx-segments', at: [[BARE_RAM, BARE_RAM + BARE_SIZE]], start: BARE_RAM, runs: true},
  // Its Hazard3 cores also have Zcmp, which this assembler does not know. Flash of 4 MB and SRAM of 520 KB.
  pico2: {as: '-march=rv32imac_zicsr_zifencei_zba_zbb_zbs_zbkb_zcb -mabi=ilp32', ld: '-m elf32lriscv --no-warn-rwx-segments',
    at: [[0x10000000, 0x10400000], [0x20000000, 0x20082000]], start: 0x10000000},
};
const BARE_SLICE = 100000;                        // instructions of a bare program between looks at the clock
const MAX_IMAGE = 512 * 1024;                     // bytes that a program for another machine may put in memory
// A file name: letters, digits, _ and -, then .s for assembly or .ld for the one linker script.
const FILE_NAME = /^[A-Za-z_][\w-]{0,40}\.(s|ld)$/;
const MAX_LINE = 1000;              // bytes in one typed line
const MAX_READ = 4096;              // bytes of memory in one answer
const MAX_RANGES = 16;              // ranges of memory in one request
const MAX_ORDER = 100000;           // turns in one trial's order
const DRAIN_FIRST = ['amo', 'lr', 'sc', 'fence', 'vector', 'call'];   // these send a thread's waiting stores to memory first
const TURN = 400;                   // how long open, type and more wait before they say "run"
const now = () => performance.now();
// A limit in milliseconds. Anything unusable (not a number, endless, negative) counts as not given.
const usable = (limit, normal) => Number.isFinite(limit) && limit >= 0 ? limit : normal;
// Typed text as one line: nothing after a line end, no control characters but a tab.
export function cleanLine(text) {
  const bytes = new TextEncoder().encode(String(text).replace(/[\r\n][^]*$/, '').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ''));
  let end = Math.min(bytes.length, MAX_LINE);
  while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;       // do not cut a character in two
  return new TextDecoder().decode(bytes.subarray(0, end));
}
export const hash = async bytes => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), n => n.toString(16).padStart(2, '0')).join('');

export class Engine {
  // files: {factory, options, info, wasm(), packed()}. packed() gives the saved machine, compressed or not.
  constructor(files) { this.files = files; this.busy = this.early = this.loaded = false; }

  async start() {
    const begin = now();
    const [wasm, packed] = await Promise.all([this.files.wasm(), this.files.packed()]);
    await this.sameVersion(wasm, packed);
    this.packed = packed; this.wasm = wasm;
    this.vm = await VM.create(this.files.factory, {...this.files.options, wasmBinary: wasm});
    const loaded = now();
    await this.restore();
    return {load: loaded - begin, restore: now() - loaded};
  }

  // The saved machine only fits the emulator it was made with. A cache can mix two versions.
  async sameVersion(wasm, packed) {
    if (!globalThis.crypto?.subtle) return;          // browsers have it on https and localhost only
    const {info} = this.files;
    if (await hash(wasm) !== info.emulator || await hash(packed) !== (gzipped(packed) ? info.downloadSha256 : info.sha256))
      throw Error('The runtime\'s files are from different versions. Clear the saved files and load it again.');
  }

  // End the request that is running, if there is one. Its own reply then says "stopped".
  // The worker calls this at once, outside the queue.
  stop() {
    if (!this.busy) return {stopped: false};
    this.vm.halt = true;
    return {stopped: true};
  }

  // Ctrl+C. It goes to the program that open() started, which may handle it and go on.
  // Any other request that is running just ends, as with stop().
  async interrupt({turnMs} = {}) {
    if (this.busy && !this.session) return {interrupted: this.stop().stopped, ended: true};
    if (this.pending) {
      const answer = await this.feedStep(() => this.vm.interrupt(), true);
      return {interrupted: true, ended: !answer.live, answer};
    }
    if (!this.session) return {interrupted: false, ended: true};
    const answer = await this.turn(turnMs, session => { this.vm.interrupt(); session.asked = false; session.interrupted = true; });
    return {interrupted: true, ended: !this.session, answer};
  }
  // Whether a request must not wait for the one before it.
  urgent(name) { return name === 'stop' || name === 'interrupt' && this.busy && !this.session; }
  // Something waits behind the turn that is running: let that turn answer now, not after its turnMs.
  hurry() { if (this.driving) this.vm.hurry = true; }

  // Do one request so that stop() can end it. The program that was running is lost, so
  // the machine is restored and the learner's program is built again. After a stopped
  // build there is no program: the old one is not what the learner asked for.
  // early: the page stopped this request while it waited. Then nothing of it runs. The worker sets it for each request.
  async work(job, ended, {keep = true} = {}) {
    if (this.working) return job();                    // part of a request that is already here
    const built = keep ? this.built : null;
    this.working = this.busy = true; this.vm.halt = this.early;
    try { if (this.early) { this.unload(); throw new Stopped(); } return await job(); }
    catch (error) {
      if (!this.vm.halt) throw error;
      this.vm.halt = false;
      const reply = ended();
      // A bare program runs in its own machine. Linux was not touched.
      if (built?.machine === 'bare') this.busy = false; else await this.finish(built);
      return reply;
    } finally { this.working = this.busy = false; this.vm.halt = false; }
  }
  // The answer is known. "stop" has nothing left to end while the machine gets ready again.
  async finish(built) { this.busy = false; await this.recover(built); }
  async recover(built = this.built) { await this.restore(); if (built) await this.build({source: built.source, files: built.files, machine: built.machine}); }
  needsProgram() {
    if (!this.built) throw Error('Build a program first. The last build failed or was stopped, or there was none.');
    if (!MACHINES[this.built.machine].runs && this.built.machine !== 'linux') throw Error('A program for the Pico 2 runs on the board. The page can build it, but not run it.');
  }

  // Go back to the saved machine. Also used when a program will not stop.
  async restore() {
    let stream = new Response(this.packed).body;
    // A server may already have undone the compression.
    if (gzipped(this.packed)) stream = stream.pipeThrough(new DecompressionStream('gzip'));
    await this.vm.restore(stream, this.files.info.size);
    this.built = this.session = this.pending = null;
  }

  // source: one file. files: a list of {name, text}. inspect: also list what is in each object file and the program.
  // machine: 'bare' for a program that runs without Linux. See "Without Linux" in INTERFACE.md.
  async build({source, files, inspect = false, machine = 'linux'} = {}) {
    let input;
    // A refused list is a failed build too: the old program is not what was asked for.
    try {
      if (!Object.hasOwn(MACHINES, machine)) throw Error(`machine must be ${Object.keys(MACHINES).join(', ')}.`);
      input = sources({source, files});
    } catch (error) { this.built = this.session = this.pending = null; throw error; }
    input.machine = machine;
    return this.work(() => this.doBuild(input, inspect === true), () => ({ok: false, stage: 'stopped', messages: [], out: ''}), {keep: false});
  }
  async doBuild(input, inspect) {
    this.built = this.session = this.pending = this.setup = null;
    const {list, single} = input, said = text => messages(text, single);
    if (list.reduce((sum, {text}) => sum + new TextEncoder().encode(text).length, 0) > MAX_SOURCE) return {ok: false, stage: 'size', messages: [], out: ''};
    const begin = now();
    try { await this.vm.abandon(); } catch { await this.restore(); }
    try {
      for (const {name, text} of list) await this.vm.write(name, text.endsWith('\n') ? text : text + '\n');
      // Each file of assembly on its own, as a real build does. Every file's errors are shown.
      let out = '', failed = false;
      for (const {name} of list.filter(isAssembly)) {
        const as = await this.vm.run(`as -g ${MACHINES[input.machine].as} -mno-relax -o ${object(name)} ${name}`);
        if (full(as)) return {ok: false, stage: 'memory', messages: [], out: out + as.out, ms: now() - begin};
        out += as.out; failed ||= as.status !== 0;
      }
      if (failed) return {ok: false, stage: 'assemble', messages: said(out), out, ms: now() - begin};
      const target = MACHINES[input.machine], own = input.machine !== 'linux';
      const {ld, ...place} = await this.link('program', input, target.ld + (target.start && input.list.every(isAssembly) ? ` -Ttext=0x${target.start.toString(16)}` : '')), {code, labels} = place;
      if (full(ld)) return {ok: false, stage: 'memory', messages: [], out: out + ld.out, ms: now() - begin};
      // A program of some MB does not fit in the machine's own disk.
      if (ld.status && /No space left on device/.test(ld.out)) return {ok: false, stage: 'size', messages: [], out: out + ld.out, ms: now() - begin};
      if (ld.status) return {ok: false, stage: 'link', messages: said(ld.out), out: out + ld.out, ms: now() - begin};
      // A linker script can put a part where Linux cannot load a program, or outside the memory of the machine without it.
      const outside = place.parts.find(({address, size}) => size > 0 && !target.at.some(([low, high]) => address >= low && address + size <= high));
      if (outside) {
        const where = target.at.map(([low, high]) => `from 0x${low.toString(16)} up to 0x${high.toString(16)}`).join(' or ');
        const text = `section ${outside.name} is at 0x${outside.address.toString(16)}: a program ${{linux: '', bare: 'without Linux ', pico2: 'for the Pico 2 '}[input.machine]}must lie ${where}`;
        return {ok: false, stage: 'link', messages: [{line: 0, ...(input.single ? {} : {file: input.list.find(one => !isAssembly(one))?.name ?? null}), kind: 'error', text}], out: out + ld.out + text + '\n', ms: now() - begin};
      }
      const bytes = own ? await this.image(place.parts) : undefined;
      // The image must be small, and where the file puts a part (AT in a script) inside the machine's memory too.
      if (bytes && bytes.segments.reduce((sum, part) => sum + part.bytes.length, 0) > MAX_IMAGE) return {ok: false, stage: 'size', messages: [], out: out + ld.out, ms: now() - begin};
      const misplaced = bytes?.segments.find(({load, bytes: part}) => !target.at.some(([low, high]) => load >= low && load + part.length <= high));
      if (misplaced) {
        const text = `section ${misplaced.name} is loaded at 0x${misplaced.load.toString(16)}: a program ${{bare: 'without Linux ', pico2: 'for the Pico 2 '}[input.machine]}must be loaded ${target.at.map(([low, high]) => `from 0x${low.toString(16)} up to 0x${high.toString(16)}`).join(' or ')}`;
        return {ok: false, stage: 'link', messages: [{line: 0, ...(input.single ? {} : {file: input.list.find(one => !isAssembly(one))?.name ?? null}), kind: 'error', text}], out: out + ld.out + text + '\n', ms: now() - begin};
      }
      this.built = {...input.request, machine: input.machine, ...place, ...(bytes && {image: bytes})};
      const objects = inspect ? await this.inspect(input) : undefined;
      return {ok: true, messages: said(out + ld.out), out: out + ld.out, ms: now() - begin,
        code: Array.from(code, ([address, {line, file, word, text}]) => ({address, line, ...(single ? {} : {file}), word, text})), labels,
        ...(input.machine === 'pico2' && {image: bytes}),
        ...(objects && {objects, program: objects.pop()})};
    } catch (error) {
      await this.restore();
      throw error;
    }
  }

  // Make a program from the object files, and list its instructions, its labels and its parts.
  // A file that ends in .ld is the linker script.
  async link(file, {list, single}, options = '') {
    const script = list.find(one => !isAssembly(one));
    const ld = await this.vm.run(`ld --no-relax --require-defined=_start ${script ? `-T ${script.name} ` : ''}${options} -o ${file} ${list.filter(isAssembly).map(({name}) => object(name)).join(' ')}`);
    if (ld.status) return {ld};
    const dump = await this.vm.run(`objdump -h -t -d -l -M no-aliases ${file}`, {room: 1 << 23});      // 100 bytes for each instruction
    return dump.status ? {ld: dump} : {ld, code: instructions(dump.out, single), ...layout(dump.out, list.filter(isAssembly).map(({text}) => text).join('\n'))};
  }

  // What the tools that list a file show: for each object file its parts, names and the places that the
  // linker fills in, and last the program with its parts, names and segments. Parts for debuggers are left out.
  async inspect({list}) {
    const found = [];
    for (const name of [...list.filter(isAssembly).map(({name}) => object(name)), 'program']) {
      const dump = await this.vm.run(`objdump -f -h -t -r -p ${name}`, {room: 1 << 22});
      if (dump.status) throw Error(`objdump could not read ${name}: ${dump.out}`);
      found.push({name, ...listing(dump.out)});
    }
    return found;
  }

  // The bytes that a bare program's file puts in memory, and its first instruction.
  async image(parts) {
    // The parts that the file fills must be small, or objdump's list of them takes long. A larger program fails at size after this.
    if (parts.filter(({filled}) => filled).reduce((sum, part) => sum + part.size, 0) > MAX_IMAGE) return {entry: 0, segments: [{name: '', address: 0, load: 0, bytes: new Uint8Array(MAX_IMAGE + 1)}]};
    const dump = await this.vm.run('objdump -f -h -s program', {room: 1 << 23});
    if (dump.status || this.vm.cut) throw Error(`objdump could not read the program: ${dump.out.slice(0, 200)}`);
    return image(dump.out, parts);
  }

  line(pc) { return this.code?.get(Number(pc))?.line ?? 0; }
  // The line and, when the program was built from files, its file.
  where(pc, key = 'line') {
    const at = this.code?.get(Number(pc));
    return this.built?.files ? {[key]: at?.line ?? 0, [key === 'line' ? 'file' : key + 'File']: at?.file ?? null} : {[key]: at?.line ?? 0};
  }
  // The floating point registers, as 64-bit patterns, and the flags of fcsr; the vector registers, vl and vtype.
  floats() { return {fregs: this.vm.fregs(), fflags: this.vm.fflags(), ...this.vm.vectors()}; }
  atExit() {
    return this.code.get(Number(this.vm.pc()))?.ecall && EXIT_CALLS.includes(this.vm.reg(17));
  }

  // Get the program to its first instruction. A program that was still there ends.
  async load({file = 'program', ...place} = {}) {
    this.session = this.pending = this.team = null; this.loaded = false; this.steps = 0;
    try { await this.vm.abandon(); } catch { await this.recover(); }
    const stop = await this.vm.debug('./' + file);
    if (stop.kind !== 'stop') { await this.restore(); throw Error('The program did not start. It may need more memory than this machine has.'); }
    this.place = place.code ? place : this.built;
    this.code = this.place.code;
    this.loaded = true;
  }

  // Until a program is loaded, what the console said last is not its output, and nothing of
  // the program before belongs in its state.
  unload() { this.loaded = false; this.last = this.lastFloats = null; this.steps = this.ran = 0; }
  output() { return this.loaded ? this.vm.text() : ''; }
  state(extra = {}) {
    const {vm} = this;
    const over = this.lastFloats ?? {fregs: null, fflags: null, vregs: null, vl: null, vtype: null};
    return {live: vm.live, ...this.where(vm.live ? vm.pc() : null), pc: vm.live ? vm.pc() : null, regs: vm.live ? vm.regs() : this.last,
      ...(vm.live ? this.floats() : over), out: this.output(), cut: this.loaded && vm.cut, end: vm.live ? null : vm.end, steps: this.steps, ...extra};
  }

  // Run to the end. Registers are read when the program asks to exit.
  // memory: what to read then, a list of {label, length}.
  async run({limit, memory} = {}) {
    this.needsProgram();
    const wanted = asked(memory);
    this.last = this.lastFloats = null;
    if (this.isBare()) return this.work(() => this.bareRun(usable(limit, 5000), wanted), () => this.bareEnded({exited: false, ...nothing(wanted)}));
    return this.work(() => this.doRun(usable(limit, 5000), wanted), () => this.ended({exited: false, ...nothing(wanted)}));
  }
  // What the page gets when "stop" ended a program.
  ended(extra) { this.vm.live = false; return this.state({...extra, end: {stopped: true}}); }

  async doRun(limit, wanted) {
    await this.load();
    const session = this.begin({limit, end: true, wanted});
    await this.drive(session);
    return this.result(session);
  }

  // Up to `length` bytes of the paused program's memory: fewer when there is no more, and null
  // without a paused program. The program does not notice it.
  read({address, length} = {}) {
    const at = typeof address === 'bigint' ? Number(address) : address;
    if (!Number.isSafeInteger(at) && typeof address !== 'bigint' || at < 0) throw Error('address must be a whole number, 0 or more.');
    if (!(Number.isInteger(length) && length > 0 && length <= MAX_READ)) throw Error(`length must be from 1 to ${MAX_READ}.`);
    if (this.isBare()) return {address, bytes: this.bare?.live && this.bareFor === this.built ? this.bare.read(at, length) : null};
    return {address, bytes: this.built && this.vm.paused && !this.session ? this.peek(at, length) : null};
  }
  peek(at, length) {
    const {vm} = this, end = at + length, bytes = new Uint8Array(length);
    let n = 0;
    while (at + n < end) {
      let more = vm.read(at + n, end - at - n);
      // A page of the program's file that it did not use yet. Linux puts it there now.
      if (!more.length && this.place.parts.some(part => at + n >= part.address && at + n < part.address + part.size)) more = vm.read(at + n, 1, {map: true});
      if (!more.length) break;
      bytes.set(more, n); n += more.length;
    }
    return bytes.slice(0, n);
  }
  // The ranges that a page asked for, by label: the learner may have changed or removed it.
  kept(wanted, read = (at, length) => this.peek(at, length)) {
    return wanted?.map(({label, length}) => {
      const at = this.place.labels.find(({name}) => name === label)?.address;
      return at === undefined ? null : {address: at, bytes: read(at, length)};
    });
  }

  // A run of the loaded program. lines: what to type, one for each time it waits. end: then
  // end its input. used: how long it has run, in milliseconds, waiting for a line left out.
  begin({limit, lines = [], end = false, maxOutput = Infinity, wanted}) {
    return {limit, wanted, memory: null, lines: [...lines], end, maxOutput, used: 0, typed: [], turns: [], said: 0, letters: new TextDecoder(),
      calling: false, begun: false, asked: false, interrupted: false, exited: false, regs: null};
  }

  // Let the program run until it needs a line that is not there (wait), its turn is over
  // (run), or it ended (exit, time, output). It stops at every system call, so one wait
  // after another can each be short: the limit counts over all of them.
  async drive(session, turn = Infinity) {
    this.driving = true;
    try { return await this.driveOn(session, turn); } finally { this.driving = this.vm.hurry = false; }
  }
  async driveOn(session, turn) {
    const {vm} = this, start = now(), before = session.used;
    const spent = () => session.used = before + now() - start;
    const left = () => Math.max(1, Math.min(session.limit - spent(), turn - (now() - start)));
    for (;;) {
      if (session.asked) {
        if (!session.lines.length && !session.end) return 'wait';
        session.turns.push(vm.out.length);
        if (session.lines.length) { const line = session.lines.shift(); session.typed.push(line); vm.input(line + '\n'); }
        else { session.end = false; vm.endInput(); }
        session.asked = false;
      }
      const state = session.begun ? await vm.follow(left()) :
        session.calling ? await vm.step(left()) : await vm.resume(left(), {calls: true});
      session.begun = state === 'waiting' || state === 'running';
      if (state === 'ended') { spent(); return vm.end.lost ? 'time' : 'exit'; }
      session.asked = state === 'waiting';
      if (state === 'stopped') {
        // Registers are read when the program asks to exit.
        session.calling = !session.calling;
        if (session.calling && EXIT_CALLS.includes(vm.reg(17))) { session.regs = vm.regs(); session.floats = this.floats(); session.memory = this.kept(session.wanted); session.exited = true; continue; }
      }
      if (vm.out.length >= session.maxOutput) return 'output';
      if (session.asked) continue;
      if (spent() >= session.limit) return 'time';
      if (now() - start >= turn || vm.hurry) return 'run';
      await vm.breathe();
    }
  }

  // The reply for a run that is over. Gets the machine ready again after one that did not end by itself.
  async result(session) {
    const {vm} = this, lost = vm.live || vm.end.lost;
    this.session = null; this.last = session.regs; this.lastFloats = session.floats ?? null;
    if (lost) vm.live = false;
    const result = this.state({exited: session.exited, ms: Math.round(session.used), ...(session.memory ? {memory: session.memory} : nothing(session.wanted))});
    if (lost) { result.end = {timeout: true}; await this.finish(); return result; }
    // It crashed: step a second run to find where. Running out of memory is not a crash.
    if (vm.end.signal && !vm.end.memory && !session.interrupted) Object.assign(result, await this.findCrash(session.typed));
    return result;
  }

  // Type the same lines again, and step until the program stops.
  async findCrash(typed) {
    await this.load();
    const {vm} = this, lines = [...typed], begin = now();
    for (let n = 0; n < 200000 && vm.live; n++) {
      if (n % 256 === 0) await vm.breathe();
      if (now() - begin > 5000) break;
      const pc = vm.pc(), regs = vm.regs();
      const state = await this.stepWith(lines, 1000);
      if (state === 'running' || state === 'waiting') break;
      if (state === 'ended') return {crash: {...this.where(pc), past: !this.code.has(Number(pc)), address: pc, ...cause(vm.traps())}, regs};
    }
    try { await vm.abandon(); } catch { await this.recover(); }
    return {};
  }
  // One instruction. When it waits for a line, type the next one, or end the input. A program
  // that waits even then reads from something else in place of its input. That can last for ever.
  async stepWith(lines, limit) { return this.feedAll(await this.vm.step(limit), lines, limit); }
  async feedAll(state, lines, limit) {
    for (let more = true; state === 'waiting' && more; state = await this.vm.follow(limit)) {
      more = lines.length > 0;
      if (more) this.vm.input(lines.shift() + '\n'); else this.vm.endInput();
      await this.vm.breathe();
    }
    return state;
  }

  // Start the built program so that the page can type into it. The time it waits for a line
  // does not count. This and type, more, end and close give an answer:
  // {state, status, ms, out}, with out only what is new, and more when the program is over.
  async open({seconds = 10, turnMs} = {}) {
    this.needsProgram();
    this.noInput();
    return this.work(async () => {
      await this.load();
      this.session = this.begin({limit: usable(seconds * 1000, 10000), maxOutput: OUTPUT_LIMIT});
      return this.answer(this.session, await this.drive(this.session, usable(turnMs, TURN)));
    }, () => this.cut());
  }
  // The answer when "stop" ended the program.
  cut() {
    const {session} = this;
    this.session = null; this.vm.live = false;
    return {state: 'stop', status: 137, ms: Math.round(session?.used ?? 0), out: session ? this.news(session) : ''};
  }
  news(session) {
    const text = this.vm.out.slice(session.said);
    session.said = this.vm.out.length;
    return session.letters.decode(Uint8Array.from(text, c => c.charCodeAt(0)), {stream: true});
  }
  async answer(session, state) {
    const answer = {state, status: 0, ms: Math.round(session.used), out: this.news(session)};
    if (state === 'wait' || state === 'run') return answer;
    const {end, regs, exited, crash} = await this.result(session);
    return {...answer, status: state === 'exit' ? end.status ?? 128 + end.signal : 137, regs, exited, ...(crash && {crash}), ...(end.memory && {memory: true})};
  }
  // Do something to the program that open() started, then listen to it for a while.
  async turn(turnMs, first) {
    const {session} = this;
    if (!session) return {state: 'gone', status: 0, ms: 0, out: ''};
    return this.work(async () => {
      first(session);
      return this.answer(session, await this.drive(session, usable(turnMs, TURN)));
    }, () => this.cut());
  }
  // One line and Enter. A program that is not reading yet gets it when it does.
  // While a step waits for a line, the reply is the state after that step.
  async type({line = '', turnMs} = {}) {
    const text = cleanLine(line);
    if (this.pending) return this.feedStep(() => this.vm.input(text + '\n'));
    return this.turn(turnMs, session => session.lines.push(text));
  }
  // End the input, as Ctrl+D does.
  async end({turnMs} = {}) {
    if (this.pending) return this.feedStep(() => this.vm.endInput());
    return this.turn(turnMs, session => { session.end = true; });
  }
  async more({turnMs} = {}) { return this.turn(turnMs, () => {}); }
  // End the program. It stays built.
  async close() {
    const {session} = this;
    if (!session && !this.pending) return {state: 'gone', status: 0, ms: 0, out: ''};
    return this.work(async () => {
      try { await this.vm.abandon(); } catch { await this.recover(); }
      this.pending = null;
      return this.cut();
    }, () => this.cut());
  }

  // Run the program once for each set of lines, {lines, end}. Each line is typed when the
  // program waits for it, never before, so turns says what it printed before each one.
  async check({sets, seconds = 10, outputMax = 4096}) {
    this.needsProgram();
    this.noInput();
    const results = [];
    const rest = state => { while (results.length < sets.length) { results.push({state, status: 0, ms: 0, out: '', err: '', turns: ['']}); state = 'skip'; } return results; };
    return this.work(async () => {
      for (const {lines = [], end = false} of sets) {
        await this.load();
        const session = this.begin({limit: usable(seconds * 1000, 10000), lines: lines.map(cleanLine), end, maxOutput: outputMax});
        let state = await this.drive(session);
        const raw = this.vm.out, marks = [0, ...session.turns, raw.length];
        const text = part => new TextDecoder().decode(Uint8Array.from(part, c => c.charCodeAt(0)));
        const turns = marks.slice(1).map((mark, i) => text(raw.slice(marks[i], mark)));
        const waited = state === 'wait';               // it asks for more than the set gives
        if (waited) { try { await this.vm.abandon(); } catch { await this.recover(); } }
        const done = waited ? {status: 137, regs: null, exited: false} : await this.answer(session, state);
        results.push({state, status: done.status, ms: Math.round(session.used), out: text(raw), err: '', turns,
          regs: done.regs, exited: done.exited, ...(done.crash && {crash: done.crash}), ...(done.memory && {memory: true})});
        if (state === 'time') break;                    // one loop that never ends is enough
      }
      return rest('skip');
    }, () => rest('stop'));
  }

  // Run a finished RV64 Linux program (the bytes of an ELF file) and give its output. The comparison with QEMU uses it.
  async exec({file, limit}) {
    return this.work(() => this.doExec(file, usable(limit, 5000)), () => ({out: this.vm.text(), end: {stopped: true}}));
  }
  async doExec(file, limit) {
    try { await this.vm.abandon(); } catch { await this.restore(); }
    this.built = this.session = this.pending = null;
    await this.vm.write('program', file);
    try { return {out: (await this.vm.run('./program', {limit})).out, end: this.vm.end}; }
    catch (error) { if (error instanceof Stopped) throw error; await this.restore(); return {out: '', end: {timeout: true}}; }
  }

  // Step one instruction. The first call loads the program. When the instruction waits for
  // a line, the state says so (waiting), and type() or end() finishes the step.
  async step({restart = false, thread, threads, stores, drain} = {}) {
    this.needsProgram();
    if (this.isBare() && (thread !== undefined || threads !== undefined || stores !== undefined || drain !== undefined)) throw Error('A program without Linux has no threads.');
    if (this.isBare()) return this.work(() => this.bareStep(restart), () => this.bareEnded({ran: this.ran ?? 0, exited: false, changed: []}));
    const shared = thread !== undefined || threads !== undefined || drain !== undefined;
    return this.work(() => shared ? this.threadStep({restart, thread, threads, stores, drain}) : this.doStep(restart),
      () => this.ended({ran: this.ran ?? 0, exited: false, changed: []}));
  }
  async doStep(restart) {
    if (this.pending && !restart) return this.stepWaits();
    if (restart || !this.vm.live || this.session || this.team) { this.unload(); await this.load(); }
    const {vm} = this, pc = vm.pc(), before = vm.regs(), floats = this.floats(), ran = this.ran = this.line(pc), exited = this.atExit();
    this.pending = {pc, before, floats, ran, exited};
    return this.endStep(await vm.step(5000));
  }
  // While it waits, Linux has the registers. Show them as they were before the step.
  stepWaits() {
    const {pc, before, floats, ran} = this.pending;
    return {...this.state({...this.where(pc, 'ran'), exited: false, changed: []}), ...this.where(pc), pc, regs: before, ...floats, waiting: true};
  }
  async feedStep(feed, interrupted = false) {
    return this.work(async () => { this.pending.interrupted = interrupted; feed(); return this.endStep(await this.vm.follow(5000)); },
      () => this.ended({ran: this.ran ?? 0, exited: false, changed: []}));
  }
  async endStep(result) {
    if (result === 'waiting') return this.stepWaits();
    const {vm} = this, {pc, before, floats, ran, exited, interrupted} = this.pending, at = this.where(pc, 'ran');
    this.pending = null;
    this.steps++;
    if (result !== 'stopped') { this.last = before; this.lastFloats = floats; }
    if (result === 'running' || vm.end?.lost && !vm.live) { vm.live = false; const state = this.state({...at, end: {timeout: true}}); await this.finish(); return state; }
    const after = this.state().regs, traps = vm.traps();
    return this.state({...at, exited, changed: REG.map((_, i) => i).filter(i => after[i] !== before[i]), traps,
      ...(vm.live || exited || !vm.end.signal || vm.end.memory || interrupted ? {} : {crash: {...this.where(pc), past: !this.code.has(Number(pc)), address: pc, ...cause(traps)}})});
  }

  // Run the built program several times under changed conditions. Each trial:
  //   start: a number. Fill the registers with other values before the first
  //          instruction, as Linux may leave them.
  //   changes: a list of {register, from, to}. The first time that register holds
  //          "from", put "to" there. Without "register": the first register that does.
  //   address: where the program goes in memory.
  //   lines: what to type, one line each time the program waits. Then its input ends.
  //   set: a list of {label, offset, bytes}. Puts these bytes in memory before the first instruction.
  // memory: as in run(), for every trial.
  // The caller compares the registers at the exit request with what they should be.
  async trials({trials, limit, maxSteps = 300000, memory}) {
    this.needsProgram();
    const results = [], wanted = asked(memory);
    if (this.isBare()) return this.work(() => this.bareTrials(results, trials, usable(limit, 3000), maxSteps, wanted),
      () => [...results, {regs: null, changed: 0, steps: 0, out: this.bare?.text() ?? '', end: {stopped: true}, ...nothing(wanted)}]);
    return this.work(async () => {
      try { return await this.doTrials(results, trials, usable(limit, 3000), maxSteps, wanted); }
      catch (error) {
        // A trial that cannot be done leaves no program behind: the next step begins the learner's own.
        if (!(error instanceof Stopped)) try { await this.vm.abandon(); } catch { await this.recover(); }
        throw error;
      }
    },
      () => [...results, {regs: null, changed: 0, steps: 0, out: this.output(), end: {stopped: true}, ...nothing(wanted)}]);
  }
  // Not done, and not counted, when the label is not there or has not so much room, or when the program may not change it.
  put({label, offset = 0, bytes}, bare = false) {
    const at = this.place.labels.find(({name}) => name === label), data = Uint8Array.from(bytes);
    if (!Number.isInteger(offset) || offset < 0 || data.length > MAX_READ) throw Error(`offset must be a whole number, 0 or more, and bytes at most ${MAX_READ}.`);
    if (!at || !data.length || offset + data.length > at.size || this.place.parts.find(({name}) => name === at.section).fixed) return false;
    return (bare ? this.bare.poke(at.address + offset, data) : this.vm.poke(at.address + offset, data)) === data.length;
  }
  async doTrials(results, trials, limit, maxSteps, wanted) {
    for (const trial of trials) {
      const built = this.built;
      let program;
      if (trial.address !== undefined) {
        // Linked again, at another place. Everything else about it stays the same.
        try { await this.vm.abandon(); } catch { await this.recover(); }
        const address = Number(trial.address);
        if (built.files?.some(one => !isAssembly(one))) throw Error('A program with a linker script cannot be moved: the script places it.');
        if (!Number.isInteger(address) || address % 4096 || address < 0x10000 || address >= 0x40000000) throw Error('address must be a multiple of 4096, from 0x10000 to 0x3ffff000.');
        const {ld, ...place} = await this.link('moved', sources(built), '-Ttext-segment=0x' + address.toString(16));
        if (ld.status) throw Error('The program cannot go there: ' + ld.out);
        program = {file: 'moved', ...place};
      }
      await this.load(program);
      const {vm} = this, begin = now();
      if (trial.start !== undefined) for (let i = 1; i < 32; i++) if (i !== 2) vm.setReg(i, trial.start + i * 37);
      const lines = (trial.lines ?? []).map(cleanLine), entry = vm.pc();
      const todo = (trial.changes ?? []).map(({register, from, to}) => {
        const index = register === undefined ? 0 : REG.indexOf(register);
        if (register !== undefined && index < 1) throw Error(`There is no register "${register}" to change.`);
        return {index, from: BigInt.asUintN(64, BigInt(from)), to};
      });
      let regs = null, memory = nothing(wanted), changed = (trial.set ?? []).filter(one => this.put(one)).length, steps = 0;
      if (trial.threads !== undefined) {
        if (todo.length || trial.lines?.length) throw Error('A trial with threads cannot have changes or lines.');
        const result = await this.threadTrial(trial, {entry, changed, limit, maxSteps, wanted, begin});
        results.push(result);
        if (result.end.steps) { try { await vm.abandon(); } catch { await this.recover(built); } }
        else if (result.end.timeout) await this.recover(built);
        continue;
      }
      while (vm.live && steps < maxSteps) {
        if (this.atExit()) { regs = vm.regs(); if (wanted) memory = {memory: this.kept(wanted)}; await vm.resume(1000); break; }
        const quick = vm.stepNow();
        if (!quick) {
          const left = Math.max(1, limit - (now() - begin)), state = await this.feedAll(await vm.follow(left), lines, left);
          if (state === 'running' || state === 'waiting') break;
        }
        steps++;
        if (!vm.live) break;
        for (let n = 0; n < todo.length; n++) {
          const {index, from, to} = todo[n];
          let found = index && vm.reg(index) === from ? index : 0;
          if (!index) for (let i = 1; i < 32 && !found; i++) if (i !== 2 && vm.reg(i) === from) found = i;
          if (found) { vm.setReg(found, to); changed++; todo.splice(n--, 1); }
        }
        if (!quick || steps % 256 === 0) { await vm.breathe(); if (now() - begin > limit) break; }
      }
      const result = {regs, changed, steps, entry, out: vm.text(),
        end: !vm.live && !vm.end.lost ? vm.end : steps >= maxSteps ? {steps} : {timeout: true}, ...memory};
      results.push(result);
      if (result.end.steps) { try { await vm.abandon(); } catch { await this.recover(built); } }
      else if (result.end.timeout) await this.recover(built);
    }
    return results;
  }

  // A program without Linux (machine: 'bare') runs in a machine of its own, made at its first run.
  isBare() { return this.built?.machine === 'bare'; }
  noInput() { if (this.isBare()) throw Error('A program without Linux takes no typed input. Use run, step or trials.'); }
  async bareLoad(seed = 1) {
    this.session = this.pending = null; this.steps = 0; this.ran = 0;
    this.bare ??= await Bare.create(this.files.factory, {...this.files.options, wasmBinary: this.wasm});
    this.bare.load(this.built.image, seed);
    this.place = this.bareFor = this.built; this.code = this.built.code;
  }
  bareState(extra = {}) {
    const {bare} = this, live = bare.live, {instructions, code, ...csrs} = bare.csrs();
    return {live, ...this.where(live ? bare.pc() : null), pc: live ? bare.pc() : null, regs: bare.regs(), fregs: bare.fregs(), fflags: bare.fflags(),
      ...bare.vectors(), csrs, out: bare.text(), cut: bare.cut, end: live ? null : bare.end, steps: this.steps, ...extra};
  }
  bareEnded(extra) { if (this.bare?.live) this.bare.done(); return this.bare ? {...this.bareState(extra), end: {stopped: true}} : {...extra, end: {stopped: true}}; }
  // Where a fault without a handler happened: mepc. mcause and mtval say what it was.
  bareCrash() {
    // An interrupt with no handler stops the machine at the instruction that it came before: that one did not run past.
    const {mepc, mcause, mtval} = this.bare.csrs(), interrupt = mcause >> 63n === 1n;
    return {crash: {...this.where(mepc), past: !interrupt && !this.code.has(Number(mepc)), address: mepc, cause: Number(mcause & 0xffn), ...(interrupt && {interrupt: true}), value: mtval}};
  }
  async bareRun(limit, wanted) {
    await this.bareLoad();
    const {bare} = this, begin = now();
    for (;;) {
      bare.run(BARE_SLICE);
      if (!bare.live) break;
      if (now() - begin > limit) { bare.done(); bare.end = {timeout: true}; break; }
      await this.vm.breathe();
    }
    this.steps = Number(bare.csrs().instructions);
    const exited = bare.end.status !== undefined;
    return this.bareState({exited, ms: Math.round(now() - begin), ...(bare.end.fault !== undefined && this.bareCrash()),
      ...(wanted && {memory: exited ? this.kept(wanted, (at, length) => bare.read(at, length)) : nothing(wanted).memory})});
  }
  async bareStep(restart) {
    if (restart || !this.bare?.live || this.bareFor !== this.built) await this.bareLoad();
    const {bare} = this, pc = bare.pc(), before = bare.regs(), traps = bare.traps(), at = this.where(pc, 'ran');
    this.ran = at.ran;
    bare.run(1);
    this.steps++;
    const after = bare.regs(), {mcause} = bare.csrs(), took = bare.traps() !== traps;
    return this.bareState({...at, exited: bare.end?.status !== undefined, changed: REG.map((_, i) => i).filter(i => after[i] !== before[i]),
      ...(took && {trap: {cause: Number(mcause & 0xffn), interrupt: mcause >> 63n === 1n}}), ...(bare.end?.fault !== undefined && this.bareCrash())});
  }
  async bareTrials(results, trials, limit, maxSteps, wanted) {
    for (const trial of trials) {
      if (trial.address !== undefined) throw Error('A program without Linux cannot be moved: its linker script places it.');
      if (trial.lines?.length) throw Error('A program without Linux takes no typed lines.');
      if (['threads', 'order', 'turn', 'stores'].some(name => trial[name] !== undefined)) throw Error('A program without Linux has no threads.');
      await this.bareLoad(trial.start ?? 1);
      const {bare} = this, begin = now(), entry = bare.pc();
      // Every register, sp too: such a program sets its own.
      if (trial.start !== undefined) for (let i = 1; i < 32; i++) bare.setReg(i, trial.start + i * 37);
      const todo = (trial.changes ?? []).map(({register, from, to}) => {
        const index = register === undefined ? 0 : REG.indexOf(register);
        if (register !== undefined && index < 1) throw Error(`There is no register "${register}" to change.`);
        return {index, from: BigInt.asUintN(64, BigInt(from)), to};
      });
      let changed = (trial.set ?? []).filter(one => this.put(one, true)).length, steps = 0, turns = 0;
      while (bare.live && steps < maxSteps) {
        if (todo.length) {
          bare.run(1);
          for (let n = 0; n < todo.length; n++) {
            const {index, from, to} = todo[n];
            let found = index && bare.reg(index) === from ? index : 0;
            if (!index) for (let i = 1; i < 32 && !found; i++) if (bare.reg(i) === from) found = i;
            if (found) { bare.setReg(found, to); changed++; todo.splice(n--, 1); }
          }
        } else bare.run(Math.min(BARE_SLICE, maxSteps - steps));
        steps = Number(bare.csrs().instructions);
        if (!todo.length || ++turns % 256 === 0) { await this.vm.breathe(); if (now() - begin > limit) break; }
      }
      const exited = !bare.live && bare.end.status !== undefined, end = !bare.live ? bare.end : steps >= maxSteps ? {steps} : {timeout: true};
      if (bare.live) bare.done();
      results.push({regs: exited ? bare.regs() : null, changed, steps, entry, out: bare.text(), end,
        ...(wanted && {memory: exited ? this.kept(wanted, (at, length) => bare.read(at, length)) : nothing(wanted).memory})});
    }
    return results;
  }

  // Threads (the end of this file). The set-up: threads, a list of {entry, regs}, and stores, 'memory' or 'wait'.
  team_(threads, stores = 'memory') {
    if (stores !== 'memory' && stores !== 'wait') throw Error('stores must be "memory" or "wait".');
    const list = plan(threads, this.place.labels);
    // Let Linux give each page that the program may change before the first step, as a first store would.
    // So no thread's first store there traps into Linux, which would end every reservation.
    for (const {address, size, fixed} of this.place.parts) if (!fixed) for (let page = address & ~4095; page < address + size; page += 4096) {
      const at = Math.max(page, address), byte = this.peek(at, 1);
      if (byte.length) this.vm.poke(at, byte);
    }
    return new Threads(this.vm, list, {wait: stores === 'wait', readable: (address, size) => this.peek(Number(address), size)});
  }
  // One instruction of one thread, or with drain one of its waiting stores to memory.
  async threadStep({restart, thread = 0, threads, stores, drain}) {
    // Without threads (or stores) the set-up of the last steps holds, also to begin again.
    const setup = {threads: threads ?? this.setup?.threads, stores: stores ?? (threads === undefined ? this.setup?.stores : undefined) ?? 'memory'};
    if (setup.threads === undefined) throw Error('Give threads, a list of {entry, regs}, with the first step.');
    plan(setup.threads, this.built.labels);
    const key = JSON.stringify([setup.threads, setup.stores], (_, value) => typeof value === 'bigint' ? String(value) : value);
    if (restart || !this.team || !this.vm.live || this.session || this.pending || key !== this.team.key) {
      this.unload(); await this.load();
      this.team = this.team_(setup.threads, setup.stores); this.team.key = key; this.setup = setup;
    }
    const team = this.team, one = team.list[thread];
    if (!one) throw Error(`There is no thread ${thread}.`);
    if (drain !== undefined) {
      if (!team.wait) throw Error('Stores reach memory at once here. drain needs stores: "wait".');
      team.drain(thread, drain);
      return this.teamState(thread, {ran: 0, changed: []});
    }
    if (!one.live || !this.vm.live) return this.teamState(thread, {ran: 0, changed: []});
    const {before, pc, result, exited} = await this.teamStep(thread, 5000);
    if (result === 'ended-thread') return this.teamState(thread, {...this.where(pc, 'ran'), changed: [], exited: true});
    const {vm} = this, at = this.where(pc, 'ran');
    this.steps++;
    if (result !== 'stopped') { this.last = before; this.lastFloats = this.floatsNow ?? null; }
    if (result === 'running' || result === 'waiting' || vm.end?.lost && !vm.live) {
      vm.live = false; const state = this.teamState(thread, {...at, end: {timeout: true}}); await this.finish(); return state;
    }
    const after = vm.live ? vm.regs() : this.last, traps = vm.traps();
    return this.teamState(thread, {...at, exited, changed: REG.map((_, i) => i).filter(i => after[i] !== before[i]), traps,
      ...(vm.live || exited || !vm.end.signal || vm.end.memory ? {} : {crash: {...this.where(pc), past: !this.code.has(Number(pc)), address: pc, ...cause(traps)}})});
  }
  // Thread n runs one instruction. A thread that asks to exit while others go on just ends: Linux ends only
  // that thread. The last one's exit ends the program. Input is empty: a read gets the end of the input.
  async teamStep(n, limit) {
    const {vm, team} = this, one = team.list[n];
    team.load(n);
    const pc = vm.pc(), before = vm.regs(), at = this.code.get(Number(pc)), op = at ? decode(at.word, before) : {kind: 'other'};
    this.floatsNow = this.floats();
    if (op.kind === 'call' && before[17] === EXIT && team.alive > 1) {
      if (team.wait) team.drainAll(n);
      Object.assign(one, {live: false, end: {status: Number(before[10] & 0xffn)}, regs: before, pc, fregs: vm.fregs(), res: NONE});
      one.steps++;
      return {before, pc, result: 'ended-thread', exited: true};
    }
    if (team.wait && DRAIN_FIRST.includes(op.kind)) team.drainAll(n);
    const exited = this.atExit();
    if (exited && team.wait) team.drainAll(n);
    const buffered = team.wait && op.kind === 'store' ? op : null, held = vm.reservation();
    const under = team.wait && (one.buffer.length || buffered) ? team.cover(n, buffered) : null;
    if (exited) {
      this.exitRegs = one.regs = before; this.exitMemory = this.kept(this.wantedNow);
      // Linux reports the status of the first thread when the others end the program with exit later.
      if (before[17] === EXIT) { one.end = {status: Number(before[10] & 0xffn)}; if (n && team.list[0].end) vm.setReg(10, team.list[0].end.status); }
    }
    let result = vm.stepNow() ? 'stopped' : await this.feedAll(await vm.follow(limit), [], limit);
    one.steps++;
    if (result === 'stopped' && vm.live) {
      if (buffered) {
        const bytes = this.peek(Number(buffered.address), buffered.size);
        if (bytes.length === buffered.size && under?.at(-1)?.bytes?.length === buffered.size) one.buffer.push({address: buffered.address, bytes});
        else team.wrote(n, buffered.address, buffered.size);
      }
      if (under) team.uncover(under);
      if (!team.wait && op.kind === 'store' || op.kind === 'amo' || op.kind === 'sc' && held === op.address) team.wrote(n, op.address, op.size);
      // The page does not work out where a vector store writes: it ends the reservation of every other thread.
      if (op.kind === 'vector') team.wrote(n, 0n, 2n ** 64n);
    }
    if (!vm.live) team.list.forEach(other => { other.live = false; });
    if (!vm.live && one.end === null && vm.end && !vm.end.lost) one.end = vm.end;
    return {before, pc, result, exited};
  }
  // Every thread, as it is now: live, line, pc, regs, end ({status} when it asked to exit), reserved (the
  // address of its reservation, or null) and waiting (its stores that have not reached memory).
  teamThreads() {
    const {team, vm} = this;
    return team.list.map((one, n) => {
      const now = team.saved(n), live = one.live && vm.live;
      return {live, ...this.where(live ? now.pc : null), pc: live ? now.pc : null, regs: now.regs, end: one.end, steps: one.steps,
        reserved: live && now.res !== NONE ? now.res : null, waiting: one.buffer.map(({address, bytes}) => ({address, bytes: Uint8Array.from(bytes)}))};
    });
  }
  teamState(thread, extra) {
    const threads = this.teamThreads(), mine = threads[thread], {vm} = this;
    const state = this.state(extra);
    if (vm.live) Object.assign(state, {line: mine.line, pc: mine.pc, regs: mine.regs, fregs: this.team.saved(thread).fregs, ...(this.built.files ? {file: mine.file} : {})});
    return {...state, thread, threads};
  }
  // A trial with threads. order: a list, each a thread's number (one instruction of it) or {drain: n, index}
  // (one of its waiting stores reaches memory). After it the live threads take turns, turn instructions each.
  async threadTrial(trial, {entry, changed, limit, maxSteps, wanted, begin}) {
    const {vm} = this, order = trial.order ?? [], turn = trial.turn ?? 1;
    if (!Array.isArray(order) || order.length > MAX_ORDER) throw Error(`order must be a list of at most ${MAX_ORDER} turns.`);
    if (!Number.isInteger(turn) || turn < 1) throw Error('turn must be a whole number, 1 or more.');
    this.team = this.team_(trial.threads, trial.stores);
    const team = this.team;
    for (const one of order) if (!(Number.isInteger(one) ? team.list[one] : Number.isInteger(one?.drain) && team.list[one.drain]))
      throw Error('Each turn in order is the number of a thread, or {drain: n, index}.');
    this.exitRegs = null; this.exitMemory = null; this.wantedNow = wanted;
    let steps = 0, k = 0, next = 0, left = 0;
    while (vm.live && steps < maxSteps) {
      let n;
      if (k < order.length) {
        const one = order[k++];
        if (!Number.isInteger(one)) { if (team.wait && one.drain !== undefined && team.list[one.drain].buffer.length > (one.index ?? 0)) team.drain(one.drain, one.index ?? 0); continue; }
        n = one;
        if (!team.list[n].live) continue;
      } else {
        if (!left || !team.list[next].live) {
          if (left) next = (next + 1) % team.list.length;
          while (!team.list[next].live) next = (next + 1) % team.list.length;
          left = turn;
        }
        n = next;
        if (!--left) { left = 0; next = (next + 1) % team.list.length; }
      }
      const {result} = await this.teamStep(n, Math.max(1, limit - (now() - begin)));
      steps++;
      if (result === 'running' || result === 'waiting') break;
      if (steps % 256 === 0) { await vm.breathe(); if (now() - begin > limit) break; }
    }
    const threads = team.list.map(({end, regs, steps}) => ({end, regs: end?.status !== undefined ? regs : null, steps}));
    const result = {regs: this.exitRegs, changed, steps, entry, out: vm.text(), threads,
      end: !vm.live && !vm.end.lost ? vm.end : steps >= maxSteps ? {steps} : {timeout: true}, ...(wanted ? {memory: this.exitMemory ?? nothing(wanted).memory} : {})};
    this.team = null;
    return result;
  }

  // How the processor turns address into a real one, read from the page tables that Linux made for the paused
  // program. walk: each level's table, index, the entry's real address and the entry. map: let Linux put the
  // page there first, as it does at a program's first use (only inside the program's parts).
  translate({address, map = false} = {}) {
    const va = typeof address === 'bigint' ? BigInt.asUintN(64, address) : Number.isSafeInteger(address) && address >= 0 ? BigInt(address) : null;
    if (va === null) throw Error('address must be a whole number, 0 or more.');
    if (this.isBare()) throw Error('A program without Linux has no page tables: its addresses are real.');
    if (!(this.built && this.vm.paused && !this.session)) return {address, satp: null, mode: null, root: null, walk: null, physical: null, pageSize: null, fault: null};
    const {vm} = this, at = Number(va);
    if (map && this.place.parts.some(part => at >= part.address && at < part.address + part.size)) this.peek(at, 1);
    const satp = vm.satp(), levels = {8n: 3, 9n: 4, 10n: 5}[satp >> 60n];
    const mode = levels ? 'Sv' + (12 + 9 * levels) : 'bare';
    if (!levels) return {address, satp, mode, walk: [], physical: va};
    const bits = BigInt(12 + 9 * levels), top = va >> (bits - 1n);
    const base = {address, satp, mode, root: (satp & PPN) << 12n};
    if (top !== 0n && top !== (1n << (65n - bits)) - 1n) return {...base, walk: [], physical: null, fault: 'address'};
    let table = base.root;
    const walk = [];
    for (let level = levels - 1; level >= 0; level--) {
      const index = va >> BigInt(12 + 9 * level) & 511n, entryAddress = table + index * 8n, bytes = vm.physical(entryAddress, 8);
      const entry = bytes.length === 8 ? new DataView(bytes.buffer).getBigUint64(0, true) : null;
      walk.push({level, table, index: Number(index), entryAddress, entry, flags: entry === null ? [] : FLAGS.filter((_, i) => entry >> BigInt(i) & 1n)});
      if (entry === null || !(entry & 1n)) return {...base, walk, physical: null, fault: 'missing'};
      const ppn = entry >> 10n & PPN;
      if (entry & 0xen) {
        const size = 1n << BigInt(12 + 9 * level);
        // Write without read is reserved, and a large page must start at a multiple of its size: both trap.
        if ((entry & 6n) === 4n || ((ppn << 12n) & (size - 1n))) return {...base, walk, physical: null, fault: 'reserved'};
        return {...base, walk, physical: (ppn << 12n) & ~(size - 1n) | va & (size - 1n), pageSize: Number(size)};
      }
      table = ppn << 12n;
    }
    return {...base, walk, physical: null, fault: 'missing'};
  }
}

// Whether a tool ran out of memory: Linux ended it, or it got none and said so.
const full = tool => tool.memory || tool.status > 0 && /^\S+: out of memory allocating /m.test(tool.out);
const gzipped = bytes => bytes[0] === 0x1f && bytes[1] === 0x8b;

// The request's files, checked: {list, single, request}. With source alone there is one file, program.s,
// and no reply names a file.
export function sources({source, files}) {
  if (files === undefined) {
    if (typeof source !== 'string') throw Error('Give source, a text, or files, a list of {name, text}.');
    return {list: [{name: 'program.s', text: source}], single: true, request: {source}};
  }
  if (source !== undefined) throw Error('Give source or files, not both.');
  if (!Array.isArray(files) || !files.length || files.length > MAX_FILES) throw Error(`files must be a list of 1 to ${MAX_FILES} {name, text}.`);
  const list = files.map(({name, text} = {}) => {
    if (typeof name !== 'string' || !FILE_NAME.test(name) || typeof text !== 'string')
      throw Error(`Each file needs a name, such as main.s or link.ld, and a text. "${name}" is not such a name.`);
    return {name, text};
  });
  if (new Set(list.map(({name}) => object(name))).size < list.length) throw Error('Two files have the same name.');
  if (!list.some(isAssembly)) throw Error('files needs at least one file of assembly, ending in .s.');
  if (list.filter(one => !isAssembly(one)).length > 1) throw Error('files can have only one linker script, ending in .ld.');
  return {list, single: false, request: {files: list}};
}
const isAssembly = ({name}) => name.endsWith('.s');
// objdump -f -h -s: the start address, and the bytes of each part that the file fills, at its address (and at
// load, where a board keeps it until the program copies it there: the address in the script's AT). Only the parts of the program.
export function image(text, parts) {
  const entry = /^start address 0x([0-9a-f]+)$/m.exec(text), segments = [];
  const loads = Object.fromEntries([...text.matchAll(/^ *\d+ (\S+) +[0-9a-f]+ +[0-9a-f]+ +([0-9a-f]+) /gm)].map(([, name, lma]) => [name, parseInt(lma, 16)]));
  for (const [, name, body] of text.matchAll(/^Contents of section (\S+):\n((?: [0-9a-f]+ .*(?:\n|$))*)/gm)) {
    if (!parts.some(part => part.name === name)) continue;
    let address, bytes = [];
    for (const [, at, hex] of body.matchAll(/^ ([0-9a-f]+) (.{35})/gm)) {
      address ??= parseInt(at, 16);
      bytes.push(...(hex.replace(/ /g, '').match(/../g) ?? []).map(pair => parseInt(pair, 16)));
    }
    if (address !== undefined) segments.push({name, address, load: loads[name] ?? address, bytes: Uint8Array.from(bytes)});
  }
  return {entry: entry ? parseInt(entry[1], 16) : 0, segments};
}
const object = name => name.replace(/\.s$/, '.o');

// GNU as and ld name the file and, for as, the line. single: leave the file's name out, as before files.
export function messages(text, single = true) {
  const list = [], add = (file, line, kind, words) => list.push({line, ...(single ? {} : {file}), kind, text: words});
  for (const line of text.split('\n')) {
    const at = /^(?:\/work\/)?([\w-]+\.s):(\d+): (?:(Error|Warning|Fatal error): )?(.*)$/.exec(line);
    if (at) { add(at[1], Number(at[2]), (at[3] ?? 'Error').toLowerCase(), at[4]); continue; }
    const link = /([\w-]+\.s):(\d+):\(\.\w+\+0x[0-9a-f]+\): (.*)$/.exec(line);
    if (link) { add(link[1], Number(link[2]), 'error', link[3]); continue; }
    // A fault in the linker script. ld gives line 0 when it cannot say which line.
    const script = /^ld:([\w-]+\.ld):(\d+): (.*)$/.exec(line);
    if (single) continue;
    if (script) { add(script[1], Number(script[2]), 'error', script[3]); continue; }
    // Any other fault of ld, such as parts that overlap or a name that no file gives: no file, line 0.
    const other = /^ld: (?!.*: in function `)(?:warning: )?(.*)$/.exec(line);
    if (other) add(null, 0, /^ld: warning: /.test(line) ? 'warning' : 'error', other[1]);
  }
  return list;
}

// Each instruction by its address: source line, the word in memory, the assembler's text for
// it, and whether it is a system call.
// The labels and the parts of a program, from objdump's lists. Its rows for symbols have letters before the
// section: d for the section itself and f for the file.
export function layout(text, source) {
  const parts = [...text.matchAll(/^ *\d+ (\S+) +([0-9a-f]+) +([0-9a-f]+) .*\n +(.*\bALLOC\b.*)$/gm)].filter(([, , , , kind]) => !kind.includes('THREAD_LOCAL'))      // that is only a pattern, and has no address
    .map(([, name, size, address, kind]) => ({name, address: parseInt(address, 16), size: parseInt(size, 16), fixed: kind.includes('READONLY'), filled: kind.includes('CONTENTS')}));
  const labels = [], own = new Set([...source.matchAll(/([\w.$]+)\s*(:?)/g)].filter(found => found[2]).map(found => found[1]));
  for (const [, address, kind, section, name] of text.matchAll(/^([0-9a-f]{8}|[0-9a-f]{16}) (.{7}) (\S+)\t[0-9a-f]+ (?:\.\w+ )?(\S+)$/gm)) {
    const part = parts.find(part => part.name === section);
    // The linker adds names of its own. A learner may use one of them, as "end:".
    if (!part || /[df]/.test(kind) || LINKER.test(name) && !own.has(name)) continue;
    labels.push({name, address: parseInt(address, 16), section});
  }
  labels.sort((a, b) => a.address - b.address);
  // Its size: up to the next one with a higher address, or to the end of its section.
  let next = Infinity;
  for (let n = labels.length; n--;) {
    const {address, section} = labels[n], part = parts.find(part => part.name === section);
    if (labels[n + 1]?.address > address) next = labels[n + 1].address;
    labels[n].size = Math.max(0, Math.min(next, part.address + part.size) - address);
  }
  return {labels, parts};
}
const PPN = (1n << 44n) - 1n;
const FLAGS = ['V', 'R', 'W', 'X', 'U', 'G', 'A', 'D'];
const LINKER = /^(__global_pointer\$|__SDATA_BEGIN__|__BSS_END__|__bss_start|__DATA_BEGIN__|_?_?_?e(data|text|nd))$/;
// What a page wants to know of the memory at the end. The bytes are null when the program never asked to exit.
function asked(memory) {
  if (memory === undefined) return;
  if (!Array.isArray(memory) || memory.length > MAX_RANGES || !memory.every(one => typeof one?.label === 'string' && Number.isInteger(one.length) && one.length > 0 && one.length <= MAX_READ))
    throw Error(`memory must be a list of at most ${MAX_RANGES} {label, length}, with a length from 1 to ${MAX_READ}.`);
  return memory;
}
// The cause of a crash: the last trap that was not a system call or an interrupt. One before it, such as a
// page fault at the first instruction, was mended by Linux.
const cause = traps => { const trap = traps.filter(({cause, interrupt}) => !interrupt && cause !== 8).at(-1); return trap ? {cause: trap.cause, value: trap.value} : {}; };
const nothing = wanted => wanted && {memory: wanted.map(() => null)};

export function instructions(text, single = true) {
  const code = new Map();
  let line = 0, file = null;
  for (const row of text.split('\n')) {
    const source = /^(?:\/work\/)?([\w-]+\.s):(\d+)/.exec(row);
    if (source) { file = source[1]; line = Number(source[2]); continue; }
    const at = /^\s*([0-9a-f]+):\s+([0-9a-f]+)\s+(\S.*)$/.exec(row);
    if (at) code.set(parseInt(at[1], 16), {line, ...(single ? {} : {file}), word: parseInt(at[2], 16), text: at[3].replace(/\s+#.*$/, '').trim().replace(/\s+/g, ' '), ecall: /^ecall\b/.test(at[3])});
  }
  return code;
}

// objdump -f -h -t -r -p of one file, without the parts for debuggers.
//   parts: name, size, address, offset in the file, align, flags (CONTENTS, ALLOC, CODE, ...)
//   names: name, value, section ('*UND*' when another file must give it), global, kind (the letters of objdump)
//   relocations: section, offset, type, name, addend: the places that the linker fills in
//   segments: what Linux loads: type, offset, address, fileSize, memorySize, flags (r, w, x)
//   entry: the address of the first instruction (0 in an object file); type: relocatable or executable
export function listing(text) {
  const kept = name => !/^\.debug_|^\.riscv\.attributes$/.test(name);
  const parts = [...text.matchAll(/^ *\d+ (\S+) +([0-9a-f]+) +([0-9a-f]+) +[0-9a-f]+ +([0-9a-f]+) +2\*\*(\d+)\n +(.*)$/gm)]
    .map(([, name, size, address, offset, align, flags]) => ({name, size: parseInt(size, 16), address: parseInt(address, 16), offset: parseInt(offset, 16), align: 2 ** Number(align), flags: flags.split(', ').map(flag => flag.trim())}))
    .filter(({name}) => kept(name));
  const names = [...text.matchAll(/^([0-9a-f]{8}|[0-9a-f]{16}) (.{7}) (\S+)\t[0-9a-f]+ (?:\.\w+ )?(\S+)$/gm)]
    .filter(([, , kind, section]) => !/[df]/.test(kind) && kept(section))
    .map(([, value, kind, section, name]) => ({name, value: parseInt(value, 16), section, global: /g/.test(kind) || section === '*UND*', kind: kind.replace(/\s+/g, '')}));
  const relocations = [];
  for (const [, section, rows] of text.matchAll(/^RELOCATION RECORDS FOR \[(\S+)\]:\n.*\n((?:(?:[0-9a-f]{8}|[0-9a-f]{16}) .*\n?)*)/gm)) {
    if (!kept(section)) continue;
    for (const [, offset, type, value] of rows.matchAll(/^([0-9a-f]{8}|[0-9a-f]{16}) (\S+) +(.*?) *$/gm)) {
      const [, name, sign, addend] = /^(.*?)(?:([+-])0x([0-9a-f]+))?$/.exec(value);
      relocations.push({section, offset: parseInt(offset, 16), type, name, addend: addend ? (sign === '-' ? -1 : 1) * parseInt(addend, 16) : 0});
    }
  }
  const segments = [...text.matchAll(/^ +(\S+) off +0x([0-9a-f]+) vaddr 0x([0-9a-f]+) paddr 0x[0-9a-f]+ align 2\*\*\d+\n +filesz 0x([0-9a-f]+) memsz 0x([0-9a-f]+) flags (\S+)$/gm)]
    .map(([, type, offset, address, fileSize, memorySize, flags]) => ({type: /^0x/.test(type) ? 'other' : type, offset: parseInt(offset, 16), address: parseInt(address, 16), fileSize: parseInt(fileSize, 16), memorySize: parseInt(memorySize, 16), flags: flags.replace(/-/g, '')}));
  const entry = /^start address 0x([0-9a-f]+)$/m.exec(text);
  return {type: /\bEXEC_P\b/.test(text) ? 'executable' : 'relocatable', entry: entry ? parseInt(entry[1], 16) : 0, parts, names, relocations, segments};
}

// Threads that take turns on the one processor, in an order that the page chooses. Each
// thread has its own registers, its own place in the program and its own reservation (lr),
// and all of them share the program's memory, as threads of one Linux process do. With
// stores: 'wait' each thread's stores also wait in a store buffer of its own, until the page
// lets one reach memory, or a fence, an atomic instruction, a system call or the thread's end
// sends them all. The emulator itself runs every instruction.

const MAX_THREADS = 4;
export const STACK_GAP = 0x10000n;              // bytes of stack between the threads' first sp
const NONE = (1n << 64n) - 1n;                  // no reservation: the emulator's own value, -1
const GRANULE = 8n;                             // bytes that one reservation covers, for the other threads
const EXIT = 93n;
const U64 = v => BigInt.asUintN(64, BigInt(v));
const sext = (v, bits) => (v << (32 - bits)) >> (32 - bits);

// What an instruction does to memory, from its 32 or 16 bits and the registers before it.
//   kind: store (plain, with address and size), amo, lr, sc, fence, vector (a vector store), call (ecall) or other
export function decode(word, regs) {
  const reg = i => regs[i], at = (base, offset) => U64(reg(base) + BigInt(offset));
  if ((word & 3) !== 3) {                                   // 16 bits
    const op = word & 3, f3 = word >> 13 & 7;
    if (op === 0 && f3 >= 5) {                              // c.fsd, c.sw, c.sd
      const rs1 = (word >> 7 & 7) + 8, size = f3 === 6 ? 4 : 8;
      const offset = f3 === 6 ? (word >> 10 & 7) << 3 | (word >> 6 & 1) << 2 | (word >> 5 & 1) << 6 : (word >> 10 & 7) << 3 | (word >> 5 & 3) << 6;
      return {kind: 'store', address: at(rs1, offset), size};
    }
    if (op === 2 && f3 >= 5) {                              // c.fsdsp, c.swsp, c.sdsp
      const size = f3 === 6 ? 4 : 8;
      const offset = f3 === 6 ? (word >> 9 & 15) << 2 | (word >> 7 & 3) << 6 : (word >> 10 & 7) << 3 | (word >> 7 & 7) << 6;
      return {kind: 'store', address: at(2, offset), size};
    }
    return {kind: 'other'};
  }
  const op = word & 0x7f, f3 = word >> 12 & 7, rs1 = word >> 15 & 31;
  const offset = sext((word >>> 25) << 5 | word >> 7 & 31, 12);
  if (op === 0x23 && f3 <= 3) return {kind: 'store', address: at(rs1, offset), size: 1 << f3};
  if (op === 0x27) return f3 >= 1 && f3 <= 4 ? {kind: 'store', address: at(rs1, offset), size: 1 << f3} : {kind: 'vector'};
  if (op === 0x2f && (f3 === 2 || f3 === 3)) {
    const f5 = word >>> 27, size = f3 === 2 ? 4 : 8, address = at(rs1, 0);
    return {kind: f5 === 2 ? 'lr' : f5 === 3 ? 'sc' : 'amo', address, size, rd: word >> 7 & 31};
  }
  if (op === 0x0f && f3 === 0) return {kind: 'fence'};
  if (word === 0x73) return {kind: 'call'};
  return {kind: 'other'};
}

// The request's threads, checked. Each is {entry, regs}: a label to start at (thread 0 starts
// at the program's first instruction if none is given), and numbers for some registers.
export function plan(threads, labels) {
  if (!Array.isArray(threads) || threads.length < 1 || threads.length > MAX_THREADS)
    throw Error(`threads must be a list of 1 to ${MAX_THREADS} {entry, regs}.`);
  return threads.map(({entry, regs = {}} = {}, n) => {
    let address = null;
    if (entry !== undefined) {
      address = labels.find(({name, section}) => name === entry && section === '.text')?.address;
      if (address === undefined) throw Error(`Thread ${n} starts at "${entry}", but the program has no such label among its instructions.`);
    } else if (n) throw Error(`Thread ${n} needs an entry: the label where it starts.`);
    if (typeof regs !== 'object' || regs === null) throw Error('regs must be an object, such as {a0: 1}.');
    const set = Object.entries(regs).map(([name, value]) => {
      const index = REG.indexOf(name);
      if (index < 1 || index === 2) throw Error(`A thread cannot start with "${name}" set: name a register other than zero and sp.`);
      return [index, U64(value)];
    });
    return {entry: entry ?? null, address, set};
  });
}

export class Threads {
  // vm: the machine, at the first instruction of a program that was just loaded. place: its labels and parts.
  // wait: whether stores wait in a store buffer.
  constructor(vm, list, {wait = false, readable}) {
    this.vm = vm; this.wait = wait; this.readable = readable;
    const regs = vm.regs(), sp = regs[2], entry = vm.pc(), fregs = vm.fregs();
    this.list = list.map(({address, set}, n) => {
      const own = n ? regs.map((value, i) => i === 2 ? (sp - STACK_GAP * BigInt(n)) & ~15n : 0n) : [...regs];
      for (const [index, value] of set) own[index] = value;
      return {pc: n ? U64(address) : address === null ? entry : U64(address), regs: own, fregs: n ? fregs.map(() => 0n) : [...fregs],
        res: NONE, live: true, end: null, buffer: [], steps: 0};
    });
    this.current = 0;
    this.load(0, true);
  }
  get alive() { return this.list.filter(one => one.live).length; }

  // Put a thread's registers in the processor.
  load(n, first = false) {
    if (n === this.current && !first) return;
    const {vm} = this;
    if (!first) { const old = this.list[this.current]; old.regs = vm.regs(); old.pc = vm.pc(); old.fregs = vm.fregs(); old.res = vm.reservation(); }
    const next = this.list[n];
    for (let i = 1; i < 32; i++) vm.setReg(i, next.regs[i]);
    vm.setPc(next.pc); vm.setFregs(next.fregs); vm.setReservation(next.res);
    this.current = n;
  }
  // The registers and place of each thread, as they are now.
  saved(n) {
    const one = this.list[n], here = n === this.current && one.live && this.vm.live;
    return {regs: here ? this.vm.regs() : one.regs, pc: here ? this.vm.pc() : one.pc, fregs: here ? this.vm.fregs() : one.fregs, res: here ? this.vm.reservation() : one.res};
  }

  // Bytes that reach memory: the other threads lose a reservation there.
  wrote(owner, address, size) {
    const end = address + BigInt(size);
    this.list.forEach((one, n) => {
      if (n === owner) return;
      const res = n === this.current ? this.vm.reservation() : one.res;
      if (res === NONE) return;
      const start = res & ~(GRANULE - 1n);
      if (address < start + GRANULE && end > start) { if (n === this.current) this.vm.setReservation(NONE); else one.res = NONE; }
    });
  }
  // One store from a thread's buffer reaches memory: the one at index, after any older one to the same bytes.
  drain(n, index = 0) {
    const {buffer} = this.list[n];
    if (!Number.isInteger(index) || index < 0 || index >= buffer.length) throw Error(`Thread ${n} has no waiting store ${index}.`);
    // The chosen store, and every older one that shares bytes with a store that goes: they go first, in order.
    const going = new Set([buffer[index]]);
    for (let i = index - 1; i >= 0; i--) if ([...going].some(one => overlap(one, buffer[i]))) going.add(buffer[i]);
    for (const one of buffer.filter(one => going.has(one))) {
      this.vm.poke(one.address, one.bytes);
      this.wrote(n, one.address, one.bytes.length);
      buffer.splice(buffer.indexOf(one), 1);
    }
  }
  drainAll(n) { while (this.list[n].buffer.length) this.drain(n, 0); }

  // The thread's own view of memory: its waiting stores over the memory that all share. Gives what to put back.
  cover(n, extra) {
    const {buffer} = this.list[n], ranges = [...buffer, ...extra ? [{address: extra.address, bytes: {length: extra.size}}] : []];
    const under = ranges.map(({address, bytes}) => ({address, bytes: this.readable(address, bytes.length)}));
    for (const {address, bytes} of buffer) this.vm.poke(address, bytes);
    return under;
  }
  uncover(under) { for (const {address, bytes} of under) if (bytes) this.vm.poke(address, bytes); }

}
const overlap = (a, b) => a.address < b.address + BigInt(b.bytes.length) && b.address < a.address + BigInt(a.bytes.length);
