// SPDX-License-Identifier: MIT
// Turns a list of cases into one program that runs the same on any RV64 machine.
// After each case the program saves every register (x0 to x31, f0 to f31, fcsr)
// and reduces them to one checksum. A group that stores also has an area of memory,
// and all of it goes into the checksum, so a store to the wrong place shows. At the
// end the program prints the checksums, and all registers and memory of one chosen
// case. sp always holds the address of the save area.
const REGISTERS = [...Array.from({length: 32}, (_, i) => 'x' + i), ...Array.from({length: 32}, (_, i) => 'f' + i), 'fcsr'];
export const names = (area = 0) => [...REGISTERS, ...Array.from({length: area}, (_, i) => `memory ${8 * (i - area / 2)}`)];
export const LIMIT = 700;          // cases in one program: its output must stay under 64 KB

const each = (from, to, line) => Array.from({length: to - from}, (_, i) => line(i + from)).join('\n');

// Landing places for far jumps, in sections of their own: this far above and below
// the start of .text. jal reaches 1 MB. Code there returns through s11.
const BASE = 0x200000, UP = [0x40000, 0x60000, 0x81000, 0xa0000, 0xc3000, 0xf0000], DOWN = [0x1000, 0x8000, 0x21000, 0x40000, 0x83000, 0xc0000];
export const FAR = [...UP.map((n, i) => [`up${i}`, BASE + n]), ...DOWN.map((n, i) => [`down${i}`, BASE - n])];
export const LINK = ['-Ttext=0x' + BASE.toString(16), ...FAR.map(([name, address]) => `--section-start=.${name}=0x${address.toString(16)}`)];

// cases: [{name, code}]. data: more lines for the data section. area: how many
// 8-byte words of memory to compare. "middle" is the address of its middle.
export function program({cases, data = '', area = 0, far = false}) {
  if (cases.length > LIMIT) throw Error('Too many cases for one program.');
  return `.option norvc
.option norelax
.macro SNAP
  sd ra, 8(sp)
  jal ra, snap
  ld ra, 8(sp)
.endm
.text
.globl _start
_start:
  la sp, save
${area ? `  la t0, area                   # write to each page once. Otherwise the first store
  la t1, areaend                # faults, and an sc after a fault may fail
1: ld t2, 0(t0)
  sd t2, 0(t0)
  addi t0, t0, 8
  bltu t0, t1, 1b
` : ''}  la t0, first
${each(0, 32, i => `  fld f${i}, ${i * 8}(t0)`)}
  fscsr x0
${each(1, 32, i => i === 2 || i === 5 ? '' : `  ld x${i}, ${256 + i * 8}(t0)`)}
  ld t0, ${256 + 40}(t0)
${cases.map((item, i) => `# case ${i}: ${item.name}\n${item.code}\n  SNAP`).join('\n')}
  j finish

snap:
  sd x0, 0(sp)
  sd sp, 16(sp)
${each(3, 32, i => `  sd x${i}, ${i * 8}(sp)`)}
${each(0, 32, i => `  fsd f${i}, ${256 + i * 8}(sp)`)}
  frcsr t0
  sd t0, 512(sp)
  mv t0, sp
  la t1, areaend
  li t2, 0x243f6a8885a308d3
  li t4, 0x9e3779b97f4a7c15
1: ld t3, 0(t0)
  xor t2, t2, t3
  mul t2, t2, t4
  srli t3, t2, 29
  xor t2, t2, t3
  addi t0, t0, 8
  bltu t0, t1, 1b
  la t0, count
  ld t1, 0(t0)
  addi t3, t1, 1
  sd t3, 0(t0)
  la t3, sums
  slli t4, t1, 3
  add t3, t3, t4
  sd t2, 0(t3)
  li t5, DETAIL
  bne t1, t5, 3f
  la t0, detail
  mv t1, sp
  la t2, areaend
2: ld t3, 0(t1)
  sd t3, 0(t0)
  addi t0, t0, 8
  addi t1, t1, 8
  bltu t1, t2, 2b
3: ld t0, 40(sp)
  ld t1, 48(sp)
  ld t2, 56(sp)
${each(28, 32, i => `  ld x${i}, ${i * 8}(sp)`)}
  ret

finish:                         # print sums and detail as text, 16 hexadecimal digits a line
  la t0, count                  # but print nothing if a case was not counted: a store went
  ld t1, 0(t0)                  # astray. The comparison then reports the program as not finished
  li t2, ${cases.length}
  beq t1, t2, 6f
  li a0, 3
  li a7, 93
  ecall
6: la s0, sums
  la s1, text
  li s2, ${cases.length + 65 + area}
1: ld t0, 0(s0)
  li t1, 60
2: srl t2, t0, t1
  andi t2, t2, 15
  addi t2, t2, 48
  li t3, 58
  blt t2, t3, 3f
  addi t2, t2, 39
3: sb t2, 0(s1)
  addi s1, s1, 1
  addi t1, t1, -4
  bgez t1, 2b
  li t2, 10
  sb t2, 0(s1)
  addi s1, s1, 1
  addi s0, s0, 8
  addi s2, s2, -1
  bnez s2, 1b
  la s0, text
4: li a0, 1
  mv a1, s0
  sub a2, s1, s0
  li a7, 64
  ecall
  blez a0, 5f
  add s0, s0, a0
  bltu s0, s1, 4b
5: li a0, 0
  li a7, 93
  ecall

.data
.balign 16
first:
${each(0, 64, i => `  .dword ${i < 32 ? '0x3ff0' + (i * 0x1111 & 0xffff).toString(16).padStart(4, '0') + '00000000' : '0x' + (0x1357n * BigInt(i) * 0x100010001n & 0xffffffffffffffffn).toString(16)}`)}
${data}
.balign 16
save: .zero 520                 # the area must follow at once: the checksum runs over both
area:
${Array.from({length: area}, (_, i) => `  .dword 0x${(0x9e3779b97f4a7c15n * BigInt(i + 1) & 0xffffffffffffffffn).toString(16)}`).join('\n')}
areaend:
.set middle, area + ${area * 4}
${far ? FAR.map(([name], i) => `.section .${name}, "ax"\n${name}: addi a2, a2, ${i + 1}\n  jr s11`).join('\n') : ''}
.bss
.balign 16
count: .zero 8
sums: .zero ${cases.length * 8}
detail: .zero ${520 + area * 8}
text: .zero ${(cases.length + 65 + area) * 17}
`;
}

// The program's output: a checksum for each case, and the registers and memory of the chosen case.
export function results(text, count, area = 0) {
  const lines = text.split('\n').slice(0, -1);
  if (lines.length !== count + 65 + area || lines.some(line => !/^[0-9a-f]{16}$/.test(line))) return null;
  return {sums: lines.slice(0, count), detail: lines.slice(count)};
}
