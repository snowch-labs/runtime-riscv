// SPDX-License-Identifier: MIT
// node tests/qemu/bare.mjs
// Programs without Linux (machine 'bare'): each runs on this runtime and on QEMU's virt machine
// (qemu-system-riscv64 -M virt -bios none), and prints what it found on the serial port. The
// output and the status must be the same. Each program waits for the serial port before each byte,
// because this one takes time and QEMU's does not. Memory that the file does not fill is not
// compared: QEMU's loader clears it, and this machine does not, on purpose.
import {execFileSync, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {open} from '../machine.mjs';

const QEMU = process.env.QEMU_SYSTEM ?? 'qemu-system-riscv64', X = process.env.CROSS ?? 'riscv64-linux-gnu-';
console.log(execFileSync(QEMU, ['--version']).toString().split('\n')[0]);
const SCRIPT = 'SECTIONS\n{\n  . = 0x80000000;\n  .text : { *(.text) }\n  .data : { *(.data) }\n  .bss : { *(.bss) }\n  . = ALIGN(16) + 0x4000;\n  stack_top = .;\n}\n';
// put: the byte in a0. hex: a0 as 16 digits and a line end. off: the test device, with the status in a0.
// QEMU turns off a little after the store, so off waits there. This machine stops at the store.
const LIBRARY = `
put:
    li t0, 0x10000000
1:  lbu t1, 5(t0)
    andi t1, t1, 0x20
    beqz t1, 1b
    sb a0, 0(t0)
    ret
hex:
    addi sp, sp, -32
    sd ra, 0(sp)
    sd s0, 8(sp)
    sd s1, 16(sp)
    mv s0, a0
    li s1, 60
2:  srl a0, s0, s1
    andi a0, a0, 15
    addi a0, a0, '0'
    li t2, '9'
    ble a0, t2, 3f
    addi a0, a0, 'a' - '9' - 1
3:  call put
    addi s1, s1, -4
    bgez s1, 2b
    li a0, '\\n'
    call put
    ld ra, 0(sp)
    ld s0, 8(sp)
    ld s1, 16(sp)
    addi sp, sp, 32
    ret
text:
    addi sp, sp, -16
    sd ra, 0(sp)
    sd s0, 8(sp)
    mv s0, a0
4:  lbu a0, 0(s0)
    beqz a0, 5f
    call put
    addi s0, s0, 1
    j 4b
5:  ld ra, 0(sp)
    ld s0, 8(sp)
    addi sp, sp, 16
    ret
off:
    li t0, 0x100000
    beqz a0, 6f
    slli a0, a0, 16
    li t1, 0x3333
    or t1, t1, a0
    sw t1, 0(t0)
    j 7f
6:  li t1, 0x5555
    sw t1, 0(t0)
7:  j 7b
`;
// Each case: lines after the stack is set, ending with a status in a0 and "call off". "handler" may follow.
const CASES = {
  hello: {body: ['la a0, words', 'call text', 'li a0, 0', 'call off'], data: 'words: .string "Hello without Linux\\n"'},
  arithmetic: {body: ['li s2, 0x123456789', 'slli s3, s2, 7', 'sub s4, s3, s2', 'mul s5, s4, s4', 'mv a0, s5', 'call hex', 'divu a0, s5, s2', 'call hex', 'li a0, 0', 'call off']},
  scratch: {body: ['li t0, 0x5a5a', 'csrw mscratch, t0', 'csrrs a0, mscratch, 3', 'call hex', 'csrr a0, mscratch', 'call hex', 'csrr a0, mhartid', 'call hex', 'li a0, 0', 'call off']},
  ecall: {body: ['la t0, handler', 'csrw mtvec, t0', 'li a7, 9', 'ecall', 'la a0, back', 'call text', 'li a0, 0', 'call off'],
    handler: ['csrr a0, mcause', 'call hex', 'csrr a0, mtval', 'call hex', 'csrr t0, mepc', 'addi t0, t0, 4', 'csrw mepc, t0', 'mret'], data: 'back: .string "back\\n"'},
  'load fault': {body: ['la t0, handler', 'csrw mtvec, t0', 'li t1, 0x8', 'ld t2, 0(t1)', 'li a0, 0', 'call off'],
    handler: ['csrr a0, mcause', 'call hex', 'csrr a0, mtval', 'call hex', 'li a0, 3', 'call off']},
  'store fault': {body: ['la t0, handler', 'csrw mtvec, t0', 'li t1, 0x9000000', 'sw t1, 0(t1)', 'li a0, 0', 'call off'],
    handler: ['csrr a0, mcause', 'call hex', 'csrr a0, mtval', 'call hex', 'li a0, 4', 'call off']},
  illegal: {body: ['la t0, handler', 'csrw mtvec, t0', '.word 0xffffffff', 'li a0, 0', 'call off'],
    handler: ['csrr a0, mcause', 'call hex', 'csrr a0, mepc', 'la t0, _start', 'sub a0, a0, t0', 'call hex', 'li a0, 2', 'call off']},
  'fetch fault': {body: ['la t0, handler', 'csrw mtvec, t0', 'li t1, 0x9000000', 'jr t1'],
    handler: ['csrr a0, mcause', 'call hex', 'csrr a0, mtval', 'call hex', 'li a0, 6', 'call off']},
  timer: {body: ['la t0, handler', 'csrw mtvec, t0', 'li s0, 0x2004000', 'li s1, 0x200bff8', 'ld t0, 0(s1)', 'addi t0, t0, 2000', 'sd t0, 0(s0)',
    'li t0, 0x80', 'csrw mie, t0', 'csrsi mstatus, 8', 'li s2, 0', '7: wfi', 'li t1, 3', 'blt s2, t1, 7b', 'csrci mstatus, 8', 'mv a0, s2', 'call hex', 'csrr a0, mcause', 'call hex', 'li a0, 0', 'call off'],
    handler: ['addi s2, s2, 1', 'ld t0, 0(s1)', 'addi t0, t0, 2000', 'sd t0, 0(s0)', 'mret']},
  'timer status': {body: ['li s0, 0x2004000', 'li t0, -1', 'sd t0, 0(s0)', 'csrr a0, mip', 'call hex', 'sd x0, 0(s0)', '8: csrr a0, mip', 'beqz a0, 8b', 'call hex',
    'li t0, 0x80', 'csrw mie, t0', 'wfi', 'csrr a0, mepc', 'call hex', 'li a0, 0', 'call off']},
  status: {body: ['li a0, 5', 'call off']},
};
const source = ({body, handler = [], data}) => ['.text', '.globl _start', '_start:', '    la sp, stack_top', ...body.map(line => '    ' + line), ...(handler.length ? ['handler:', ...handler.map(line => '    ' + line)] : []), LIBRARY,
  ...(data ? ['.data', data] : []), ''].join('\n');

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'bare-')), at = name => path.join(folder, name);
fs.writeFileSync(at('link.ld'), SCRIPT);
const machine = await open();
let failed = 0;
for (const [name, given] of Object.entries(CASES)) {
  const text = source(given);
  fs.writeFileSync(at('main.s'), text);
  execFileSync(X + 'as', ['-march=rv64g', '-mabi=lp64d', '-mno-relax', '-o', at('main.o'), at('main.s')]);
  execFileSync(X + 'ld', ['--no-relax', '--no-warn-rwx-segments', '-T', at('link.ld'), '-o', at('main'), at('main.o')]);
  const qemu = spawnSync(QEMU, ['-M', 'virt', '-bios', 'none', '-nographic', '-monitor', 'none', '-serial', 'stdio', '-kernel', at('main')], {timeout: 20000});
  const built = await machine.build({files: [{name: 'main.s', text}, {name: 'link.ld', text: SCRIPT}], machine: 'bare'});
  if (!built.ok) { console.log(`${name}: does not build here\n${built.out}`); failed++; continue; }
  const ran = await machine.run({limit: 20000});
  const mine = {out: ran.out.slice(0, 400), status: ran.end.status ?? JSON.stringify(ran.end)}, theirs = {out: qemu.stdout.toString().slice(0, 400), status: qemu.status ?? qemu.signal};
  const same = mine.out === theirs.out && mine.status === theirs.status;
  if (!same) failed++;
  console.log(`${same ? 'same' : 'DIFFERENT'}: ${name}${same ? '' : `\n  here: ${JSON.stringify(mine)}\n  QEMU: ${JSON.stringify(theirs)}`}`);
}
fs.rmSync(folder, {recursive: true, force: true});
console.log(failed ? `${failed} of ${Object.keys(CASES).length} differ` : `all ${Object.keys(CASES).length} the same`);
process.exit(failed ? 1 : 0);
