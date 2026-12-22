// SPDX-License-Identifier: MIT
// What a lesson can ask of the machine: build a program, run it, step it, and
// try it with changed register values. No page code here. Tests use it in Node.
import {VM, REG} from './vm.mjs';

const EXIT_CALLS = [93n, 94n];      // exit and exit_group
const MAX_STOPS = 64;               // DBG_NBP in rv_dbg.h
const MAX_SOURCE = 48 * 1024;
const now = () => performance.now();

export class Engine {
  // files: {factory, options, info, packed()}. packed() gives the saved machine, compressed or not.
  constructor(files) { this.files = files; this.queue = Promise.resolve(); }

  async start() {
    const begin = now();
    const packed = await this.files.packed();
    this.packed = packed;
    this.vm = await VM.create(this.files.factory, this.files.options);
    const loaded = now();
    await this.restore();
    return {load: loaded - begin, restore: now() - loaded};
  }

  // Go back to the saved machine. Also used when a program will not stop.
  async restore() {
    let stream = new Response(this.packed).body;
    // A server may already have undone the compression.
    if (this.packed[0] === 0x1f && this.packed[1] === 0x8b) stream = stream.pipeThrough(new DecompressionStream('gzip'));
    await this.vm.restore(stream, this.files.info.size);
    this.built = null;
  }

  async build({source}) {
    if (new TextEncoder().encode(source).length > MAX_SOURCE) return {ok: false, stage: 'size', messages: [], out: ''};
    const begin = now();
    try { await this.vm.abandon(); } catch { await this.restore(); }
    this.built = null;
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
    try { await this.vm.abandon(); } catch { const {built} = this; await this.restore(); await this.build(built); }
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
  async run({limit = 5000} = {}) {
    const begin = now();
    await this.load();
    const {vm} = this;
    const calls = [...this.built.code].filter(([, item]) => item.ecall).map(([address]) => address).slice(0, MAX_STOPS);
    this.last = null;
    let exited = false, state = 'stopped';
    while (state === 'stopped') {
      state = await vm.resume(Math.max(1, limit - (now() - begin)), calls);
      if (state !== 'stopped') break;
      if (this.atExit()) { this.last = vm.regs(); exited = true; }
      state = await vm.step(Math.max(1, limit - (now() - begin)));
    }
    const result = this.state({exited, ms: now() - begin});
    if (vm.end.lost) { result.end = {timeout: true}; const {built} = this; await this.restore(); if (built) await this.build(built); return result; }
    // It crashed: step a second run to find where.
    if (vm.end.signal) Object.assign(result, await this.findCrash());
    return result;
  }

  async findCrash() {
    await this.load();
    const {vm} = this;
    for (let n = 0; n < 200000 && vm.live; n++) {
      const pc = vm.pc(), regs = vm.regs();
      if (await vm.step(1000) !== 'stopped') return {crash: {line: this.line(pc), past: !this.built.code.has(Number(pc)), address: pc}, regs};
    }
    try { await vm.abandon(); } catch { await this.restore(); }
    return {};
  }

  // Run a finished RV64 Linux program (the bytes of an ELF file) and give its output. The comparison with QEMU uses it.
  async exec({file, limit = 5000}) {
    try { await this.vm.abandon(); } catch { await this.restore(); }
    this.built = null;
    await this.vm.write('program', file);
    try { return {out: (await this.vm.run('./program', {limit})).out, end: this.vm.end}; }
    catch { await this.restore(); return {out: '', end: {timeout: true}}; }
  }

  // Step one instruction. The first call loads the program.
  async step({restart = false} = {}) {
    if (restart || !this.vm.live) { await this.load(); this.last = null; }
    const {vm} = this, pc = vm.pc(), before = vm.regs(), ran = this.line(pc), exited = this.atExit();
    const result = await vm.step(5000);
    this.steps++;
    if (result !== 'stopped') this.last = before;
    if (vm.end?.lost && !vm.live) { const {built} = this; const state = this.state({ran, end: {timeout: true}}); await this.restore(); await this.build(built); return state; }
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
  async trials({trials, limit = 3000, maxSteps = 300000}) {
    const results = [];
    for (const trial of trials) {
      const begin = now();
      await this.load();
      const {vm} = this;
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
        if (steps % 5000 === 0 && now() - begin > limit) break;
      }
      const result = {regs, changed, steps, out: vm.text(), end: vm.live ? {timeout: true} : vm.end.lost ? {timeout: true} : vm.end};
      results.push(result);
      if (result.end.timeout) { const {built} = this; await this.restore(); await this.build(built); }
    }
    return results;
  }
}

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
