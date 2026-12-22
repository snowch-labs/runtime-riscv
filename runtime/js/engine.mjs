// SPDX-License-Identifier: MIT
// What a lesson can ask of the machine: build a program, run it, step it, and
// try it with changed register values. No page code here. Tests use it in Node.
import {VM, REG, Stopped} from './vm.mjs';

const EXIT_CALLS = [93n, 94n];      // exit and exit_group
const MAX_SOURCE = 48 * 1024;
const now = () => performance.now();
// A limit in milliseconds. Anything unusable (not a number, endless, negative) counts as not given.
const usable = (limit, normal) => Number.isFinite(limit) && limit >= 0 ? limit : normal;
const hash = async bytes => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), n => n.toString(16).padStart(2, '0')).join('');

export class Engine {
  // files: {factory, options, info, wasm(), packed()}. packed() gives the saved machine, compressed or not.
  constructor(files) { this.files = files; this.busy = false; }

  async start() {
    const begin = now();
    const [wasm, packed] = await Promise.all([this.files.wasm(), this.files.packed()]);
    await this.check(wasm, packed);
    this.packed = packed;
    this.vm = await VM.create(this.files.factory, {...this.files.options, wasmBinary: wasm});
    const loaded = now();
    await this.restore();
    return {load: loaded - begin, restore: now() - loaded};
  }

  // The saved machine only fits the emulator it was made with. A cache can mix two versions.
  async check(wasm, packed) {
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

  // Do one request so that stop() can end it. The program that was running is lost, so
  // the machine is restored and the learner's program is built again. After a stopped
  // build there is no program: the old one is not what the learner asked for.
  async work(job, ended, {keep = true} = {}) {
    if (this.working) return job();                    // part of a request that is already here
    const built = keep ? this.built : null;
    this.working = this.busy = true; this.vm.halt = false;
    try { return await job(); }
    catch (error) {
      if (!this.vm.halt) throw error;
      this.vm.halt = false;
      const reply = ended();
      await this.finish(built);
      return reply;
    } finally { this.working = this.busy = false; this.vm.halt = false; }
  }
  // The answer is known. "stop" has nothing left to end while the machine gets ready again.
  async finish(built) { this.busy = false; await this.recover(built); }
  async recover(built = this.built) { await this.restore(); if (built) await this.build(built); }
  needsProgram() { if (!this.built) throw Error('Build a program first. The last build failed or was stopped, or there was none.'); }

  // Go back to the saved machine. Also used when a program will not stop.
  async restore() {
    let stream = new Response(this.packed).body;
    // A server may already have undone the compression.
    if (gzipped(this.packed)) stream = stream.pipeThrough(new DecompressionStream('gzip'));
    await this.vm.restore(stream, this.files.info.size);
    this.built = null;
  }

  async build({source}) {
    return this.work(() => this.doBuild(source), () => ({ok: false, stage: 'stopped', messages: [], out: ''}), {keep: false});
  }
  async doBuild(source) {
    this.built = null;
    if (new TextEncoder().encode(source).length > MAX_SOURCE) return {ok: false, stage: 'size', messages: [], out: ''};
    const begin = now();
    try { await this.vm.abandon(); } catch { await this.restore(); }
    try {
      await this.vm.write('program.s', source.endsWith('\n') ? source : source + '\n');
      const as = await this.vm.run('as -g -march=rv64g -mabi=lp64d -mno-relax -o program.o program.s');
      if (as.status) return {ok: false, stage: 'assemble', messages: messages(as.out), out: as.out, ms: now() - begin};
      const ld = await this.vm.run('ld --no-relax --require-defined=_start -o program program.o');
      if (ld.status) return {ok: false, stage: 'link', messages: messages(ld.out), out: ld.out, ms: now() - begin};
      const dump = await this.vm.run('objdump -d -l -M no-aliases program');
      this.built = {source, code: instructions(dump.out)};
      return {ok: true, messages: messages(as.out), out: as.out + ld.out, ms: now() - begin};
    } catch (error) {
      await this.restore();
      throw error;
    }
  }

  line(pc) { return this.built?.code.get(Number(pc))?.line ?? 0; }
  atExit() {
    return this.built.code.get(Number(this.vm.pc()))?.ecall && EXIT_CALLS.includes(this.vm.reg(17));
  }

  async load() {
    try { await this.vm.abandon(); } catch { await this.recover(); }
    const stop = await this.vm.debug('./program');
    if (stop.kind !== 'stop') { await this.restore(); throw Error('The program did not start.'); }
    this.steps = 0;
  }

  state(extra = {}) {
    const {vm} = this;
    return {live: vm.live, line: vm.live ? this.line(vm.pc()) : 0, regs: vm.live ? vm.regs() : this.last,
      out: vm.text(), cut: vm.cut, end: vm.live ? null : vm.end, steps: this.steps, ...extra};
  }

  // Run to the end. Registers are read when the program asks to exit.
  async run({limit} = {}) {
    this.needsProgram();
    this.last = null;
    return this.work(() => this.doRun(usable(limit, 5000)), () => this.ended({exited: false}));
  }
  // What the page gets when "stop" ended a program.
  ended(extra) { this.vm.live = false; return this.state({...extra, end: {stopped: true}}); }

  // The program stops at every system call, so one wait after another can each be
  // short. The limit counts from the start of the program over all of them.
  async doRun(limit) {
    await this.load();
    const {vm} = this, begin = now(), left = () => Math.max(1, limit - (now() - begin));
    this.last = null;
    let exited = false, state = 'stopped';
    while (state === 'stopped') {
      state = await vm.resume(left(), {calls: true});
      if (state !== 'stopped') break;
      if (EXIT_CALLS.includes(vm.reg(17))) { this.last = vm.regs(); exited = true; }
      else if (now() - begin > limit) { vm.finished({kind: 'timeout'}); break; }
      await vm.breathe();
      state = await vm.step(left());
    }
    const result = this.state({exited, ms: now() - begin});
    if (vm.end.lost) { result.end = {timeout: true}; await this.finish(); return result; }
    // It crashed: step a second run to find where.
    if (vm.end.signal) Object.assign(result, await this.findCrash());
    return result;
  }

  async findCrash() {
    await this.load();
    const {vm} = this;
    for (let n = 0; n < 200000 && vm.live; n++) {
      if (n % 256 === 0) await vm.breathe();
      const pc = vm.pc(), regs = vm.regs();
      if (await vm.step(1000) !== 'stopped') return {crash: {line: this.line(pc), past: !this.built.code.has(Number(pc)), address: pc}, regs};
    }
    try { await vm.abandon(); } catch { await this.restore(); }
    return {};
  }

  // Run a finished RV64 Linux program (the bytes of an ELF file) and give its output. The comparison with QEMU uses it.
  async exec({file, limit}) {
    return this.work(() => this.doExec(file, usable(limit, 5000)), () => ({out: this.vm.text(), end: {stopped: true}}));
  }
  async doExec(file, limit) {
    try { await this.vm.abandon(); } catch { await this.restore(); }
    this.built = null;
    await this.vm.write('program', file);
    try { return {out: (await this.vm.run('./program', {limit})).out, end: this.vm.end}; }
    catch (error) { if (error instanceof Stopped) throw error; await this.restore(); return {out: '', end: {timeout: true}}; }
  }

  // Step one instruction. The first call loads the program.
  async step({restart = false} = {}) {
    this.needsProgram();
    return this.work(() => this.doStep(restart), () => this.ended({ran: this.ran ?? 0, exited: false, changed: []}));
  }
  async doStep(restart) {
    if (restart || !this.vm.live) { await this.load(); this.last = null; }
    const {vm} = this, pc = vm.pc(), before = vm.regs(), ran = this.ran = this.line(pc), exited = this.atExit();
    const result = await vm.step(5000);
    this.steps++;
    if (result !== 'stopped') this.last = before;
    if (vm.end?.lost && !vm.live) { const state = this.state({ran, end: {timeout: true}}); await this.finish(); return state; }
    const after = this.state().regs;
    return this.state({ran, exited, changed: REG.map((_, i) => i).filter(i => after[i] !== before[i]),
      ...(vm.live || exited || !vm.end.signal ? {} : {crash: {line: ran, past: !this.built.code.has(Number(pc)), address: pc}})});
  }

  // Run the built program several times under changed conditions. Each trial:
  //   start: a number. Fill the registers with other values before the first
  //          instruction, as Linux may leave them.
  //   change: {register, from, to}. Each time that register becomes "from", put
  //          "to" there. {any: true, from, to}: only the first time any register does.
  // The caller compares the registers at the exit request with what they should be.
  async trials({trials, limit, maxSteps = 300000}) {
    this.needsProgram();
    const results = [];
    return this.work(() => this.doTrials(results, trials, usable(limit, 3000), maxSteps),
      () => [...results, {regs: null, changed: 0, steps: 0, out: this.vm.text(), end: {stopped: true}}]);
  }
  async doTrials(results, trials, limit, maxSteps) {
    for (const trial of trials) {
      await this.load();
      const {vm} = this, begin = now();
      if (trial.start !== undefined) for (let i = 1; i < 32; i++) if (i !== 2) vm.setReg(i, trial.start + i * 37);
      const {change} = trial;
      const index = change && !change.any ? REG.indexOf(change.register) : -1;
      const from = change && BigInt.asUintN(64, BigInt(change.from));
      let regs = null, changed = 0, steps = 0;
      while (vm.live && steps < maxSteps) {
        if (this.atExit()) { regs = vm.regs(); await vm.resume(1000); break; }
        if (!vm.stepNow() && vm.live) await vm.settle(limit);
        steps++;
        if (!vm.live) break;
        if (index > 0) { if (vm.reg(index) === from) { vm.setReg(index, change.to); changed++; } }
        else if (change && !changed) {
          for (let i = 1; i < 32; i++) if (i !== 2 && vm.reg(i) === from) { vm.setReg(i, change.to); changed++; break; }
        }
        if (steps % 256 === 0) { await vm.breathe(); if (now() - begin > limit) break; }
      }
      const result = {regs, changed, steps, out: vm.text(), end: vm.live ? {timeout: true} : vm.end.lost ? {timeout: true} : vm.end};
      results.push(result);
      if (result.end.timeout) await this.recover();
    }
    return results;
  }
}

const gzipped = bytes => bytes[0] === 0x1f && bytes[1] === 0x8b;

// GNU as and ld name the file and, for as, the line.
export function messages(text) {
  const list = [];
  for (const line of text.split('\n')) {
    const at = /^(?:\/work\/)?program\.s:(\d+): (?:(Error|Warning|Fatal error): )?(.*)$/.exec(line);
    if (at) { list.push({line: Number(at[1]), kind: (at[2] ?? 'Error').toLowerCase(), text: at[3]}); continue; }
    const link = /program\.s:(\d+):\(\.\w+\+0x[0-9a-f]+\): (.*)$/.exec(line);
    if (link) list.push({line: Number(link[1]), kind: 'error', text: link[2]});
  }
  return list;
}

// Each instruction's address, source line and whether it is a system call.
export function instructions(text) {
  const code = new Map();
  let line = 0;
  for (const row of text.split('\n')) {
    const source = /program\.s:(\d+)/.exec(row);
    if (source) { line = Number(source[1]); continue; }
    const at = /^\s*([0-9a-f]+):\s+[0-9a-f]+\s+(\S+)/.exec(row);
    if (at) code.set(parseInt(at[1], 16), {line, ecall: at[2] === 'ecall'});
  }
  return code;
}
