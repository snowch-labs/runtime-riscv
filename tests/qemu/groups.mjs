// SPDX-License-Identifier: MIT
// What is compared with QEMU. To add a group, add an entry here and update the
// table in README.md (a test checks that they agree). A group gives lists of
// cases; each case is a few lines of assembly that end with the instruction under
// test. A case may use any register but sp, which it may read and not change.
// Optional for a group: data (more lines for the data section), area (how many
// 8-byte words of memory to compare, see frame.mjs) and far (landing places).
import {FAR} from './frame.mjs';
const hex = value => '0x' + BigInt.asUintN(64, BigInt(value)).toString(16);

// The same numbers on every run, so a failure can be repeated. The generator is
// "mulberry32", which is in the public domain.
export function random(seed) {
  let a = seed >>> 0;
  const next = () => { a = a + 0x6d2b79f5 >>> 0; let t = Math.imul(a ^ a >>> 15, a | 1); t ^= t + Math.imul(t ^ t >>> 7, t | 61); return (t ^ t >>> 14) >>> 0; };
  const below = n => next() % n;
  return {below, pick: list => list[below(list.length)], word: () => BigInt(next()) << 32n | BigInt(next())};
}

const INTS = [0n, 1n, -1n, 2n, -2n, 7n, -7n, 31n, 32n, 63n, 64n, 0x7fffffffn, 0x80000000n, 0xffffffffn, 0x100000000n, -0x80000000n, -0x80000001n,
  0x7fffffffffffffffn, -0x8000000000000000n, 0x0123456789abcdefn, 0xdeadbeefcafebaben, 0x5555555555555555n];
const IMMEDIATES = [0, 1, -1, 7, 255, -256, 1365, 2047, -2048];
const F64 = [0n, 1n << 63n, 0x3ff0000000000000n, 0xbff0000000000000n, 0x3ff8000000000000n, 0x3fb999999999999an, 0x3fe0000000000000n, 0x4004000000000000n, 0xc00c000000000000n,
  1n, 0x000fffffffffffffn, 0x8010000000000000n, 0x7fefffffffffffffn, 0xffefffffffffffffn, 0x7ff0000000000000n, 0xfff0000000000000n, 0x7ff8000000000000n, 0xfff8000000001234n, 0x7ff0000000000001n,
  0x41dfffffffe00000n, 0x41e0000000000000n, 0xc1e0000000200000n, 0x43e0000000000000n, 0xc3e0000000000000n, 0x43f0000000000000n, 0x3690000000000000n, 0x47efffffffffffffn];
const BOX = 0xffffffff00000000n;
const F32 = [...[0n, 0x80000000n, 0x3f800000n, 0xbf800000n, 0x3fc00000n, 0x3dcccccdn, 0x3f000000n, 0x40200000n, 0xc0600000n, 1n, 0x007fffffn, 0x80800000n, 0x7f7fffffn, 0xff7fffffn,
  0x7f800000n, 0xff800000n, 0x7fc00000n, 0xffc01234n, 0x7f800001n, 0x4effffffn, 0x4f000000n, 0xcf000001n, 0x5f000000n, 0xdf000000n, 0x5f800000n].map(v => BOX | v),
  0x3f800000n, 0x4000000000000000n];   // the last two are not boxed
const ROUND = ['rne', 'rtz', 'rdn', 'rup', 'rmm'];
const REGS = Array.from({length: 32}, (_, i) => 'x' + i).filter(name => name !== 'x2');
const FREGS = Array.from({length: 32}, (_, i) => 'f' + i);

const li = (register, value) => `  li ${register}, ${hex(value)}`;
const lf = (register, value) => `  li t0, ${hex(value)}\n  fmv.d.x ${register}, t0`;
const pairs = (list, make) => list.flatMap((a, i) => list.map((b, j) => make(a, b, i * list.length + j)));
const both = op => pairs(INTS, (a, b) => ({name: `${op} ${hex(a)}, ${hex(b)}`, code: `${li('a0', a)}\n${li('a1', b)}\n  ${op} a2, a0, a1`}));
const immediate = (op, list) => INTS.flatMap(a => list.map(n => ({name: `${op} ${hex(a)}, ${n}`, code: `${li('a0', a)}\n  ${op} a2, a0, ${n}`})));
// Results that land in a source register, or in x0.
const reuse = ops => ops.flatMap(op => ['a0, a0, a1', 'a1, a0, a1', 'a0, a0, a0', 'x0, a0, a1', 'a2, x0, a1', 'a2, a0, x0']
  .map(use => ({name: `${op} ${use}`, code: `${li('a0', -77n)}\n${li('a1', 13n)}\n  ${op} ${use}`})));

const ADD = ['add', 'sub', 'addw', 'subw'], LOGIC = ['and', 'or', 'xor', 'sll', 'srl', 'sra', 'slt', 'sltu', 'sllw', 'srlw', 'sraw'];
const MUL = ['mul', 'mulh', 'mulhu', 'mulhsu', 'div', 'divu', 'rem', 'remu', 'mulw', 'divw', 'divuw', 'remw', 'remuw'];
const LOGIC_I = ['andi', 'ori', 'xori', 'slti', 'sltiu'], SHIFT_I = ['slli', 'srli', 'srai'], SHIFT_W = ['slliw', 'srliw', 'sraiw'];

const MEMORY = '.balign 16\nbytes: .dword 0x8070605040302010, 0xf1e2d3c4b5a69788, 0x00ff7f8001fe807f, 0x7fffffff80000000\nscratch: .zero 64\n';
const AREA = 640;                  // 5,120 bytes: every address that a store near the middle can reach
function memory() {
  const list = [], size = {b: 1, h: 2, w: 4, d: 8};
  for (const op of ['lb', 'lbu', 'lh', 'lhu', 'lw', 'lwu', 'ld']) for (let at = 0; at < 32; at += size[op[1]])
    for (const back of [0, 24]) list.push({name: `${op} ${at}`, code: `  la a0, bytes+${back}\n  ${op} a1, ${at - back}(a0)`});
  for (const op of ['sb', 'sh', 'sw', 'sd']) for (let at = 0; at < 16; at += size[op[1]]) for (const value of [0x0123456789abcdefn, -1n])
    list.push({name: `${op} ${at}`, code: `  la a0, scratch+32\n${li('a1', value)}\n  sd x0, 0(a0)\n  sd x0, 8(a0)\n  ${op} a1, ${at}(a0)\n  ld a2, 0(a0)\n  ld a3, 8(a0)`});
  for (const [load, store, step] of [['flw', 'fsw', 4], ['fld', 'fsd', 8]]) for (let at = 0; at < 32; at += step)
    list.push({name: `${load} and ${store} ${at}`, code: `  la a0, bytes\n  ${load} fa0, ${at}(a0)\n  la a1, scratch\n  ${store} fa0, 8(a1)\n  ld a2, 8(a1)`});
  // Every kind of offset, up and down, in a larger area.
  for (const op of ['sb', 'sh', 'sw', 'sd', 'fsw', 'fsd']) { const step = size[op.at(-1)] ?? 8;
    for (const at of [-2048, -1024, -520, -256, -128, -64, -32, -16, -8, -step, step, 24, 40, 72, 136, 264, 520, 1032, 2040, 2048 - step])
      list.push({name: `${op} ${at}`, code: `  la a0, middle\n${li('a1', BigInt(at + 5000) * 0x0123456789abcdefn)}\n${op[0] === 'f' ? `  fmv.d.x fa1, a1\n  ${op} fa1` : `  ${op} a1`}, ${at}(a0)`}); }
  for (const op of ['lb', 'lbu', 'lh', 'lhu', 'lw', 'lwu', 'ld', 'flw', 'fld']) for (const at of [-2048, -1024, -512, -256, -128, -64, -32, 32, 64, 128, 256, 512, 1024, 2040])
    list.push({name: `${op} ${at}`, code: `  la a0, middle\n  ${op} ${op[0] === 'f' ? 'fa1' : 'a1'}, ${at}(a0)`});
  list.push({name: 'store below through a register above', code: '  la a0, middle+1024\n  li a1, -7\n  sd a1, -1536(a0)'}, {name: 'store x0', code: '  la a0, middle\n  sd x0, 96(a0)'});
  list.push({name: 'load into the base register', code: '  la a0, bytes\n  ld a0, 8(a0)'}, {name: 'load into x0', code: '  la a0, bytes\n  ld x0, 8(a0)'});
  return list;
}
function branches() {
  const list = [];
  for (const op of ['beq', 'bne', 'blt', 'bge', 'bltu', 'bgeu']) list.push(...pairs(INTS.slice(0, 20).filter((_, i) => i % 2 === 0 || i > 14), (a, b) =>
    ({name: `${op} ${hex(a)}, ${hex(b)}`, code: `${li('a0', a)}\n${li('a1', b)}\n  li a2, 1\n  ${op} a0, a1, 1f\n  li a2, 2\n1:`})));
  list.push(
    {name: 'a loop: a branch back', code: '  li a0, 9\n  li a1, 0\n1: add a1, a1, a0\n  addi a0, a0, -1\n  bnez a0, 1b'},
    {name: 'jal forward', code: '  li a2, 1\n  jal a0, 1f\n  li a2, 2\n1:'},
    {name: 'jal back', code: '  li a2, 0\n  j 2f\n1: addi a2, a2, 5\n  j 3f\n2: jal a0, 1b\n3:'},
    {name: 'jal without a link', code: '  jal x0, 1f\n  li a2, 2\n1:'},
    {name: 'jalr', code: '  la a1, 1f\n  jalr a0, 0(a1)\n  li a2, 2\n1:'},
    {name: 'jalr with an offset', code: '  la a1, 1f-12\n  jalr a0, 12(a1)\n  li a2, 2\n1:'},
    {name: 'jalr clears the lowest bit', code: '  la a1, 1f\n  jalr a0, 1(a1)\n  li a2, 2\n1:'},
    {name: 'jalr into its own base', code: '  la a1, 1f\n  jalr a1, 0(a1)\n  li a2, 2\n1:'},
    {name: 'call and return', code: '  la a1, 1f\n  j 2f\n1: li a2, 7\n  ret\n2: jalr a1'});
  // Distances. A branch reaches 4 KB, jal 1 MB, jalr 2 KB from its register.
  const skip = n => `  .fill ${n}, 4, 0x13\n`;     // n times "nop"
  const forward = (jump, n) => ({name: `${jump} forward over ${n} instructions`, code: `  li a0, -5\n  li a1, 5\n  li a2, 1\n  ${jump}, 1f\n  li a2, 2\n${skip(n)}1:`});
  const back = (jump, n) => ({name: `${jump} back over ${n} instructions`, code: `  li a0, -5\n  li a1, 5\n  li a2, 1\n  j 2f\n1: addi a2, a2, 5\n  j 3f\n${skip(n)}2: ${jump}, 1b\n  li a2, 2\n3:`});
  for (const n of [1, 2, 3, 6, 14, 30, 62, 126, 254, 510, 1021]) list.push(forward('bne a0, a1', n), back('bne a0, a1', n), forward('jal a3', n), back('jal a3', n));
  for (const jump of ['blt a0, a1', 'bge a1, a0', 'bltu a1, a0', 'bgeu a0, a1', 'beq a0, a0']) list.push(forward(jump, 1021), back(jump, 1021));
  list.push({name: 'a far branch that is not taken', code: `  li a2, 1\n  bne x0, x0, 1f\n  li a2, 2\n  j 1f\n${skip(900)}1:`});
  for (const [place] of FAR) for (const jump of ['jal a3,', 'call']) list.push({name: `${jump} ${place}`, code: `  la s11, 1f\n  li a2, 0\n  ${jump} ${place}\n  li a2, 99\n1:`});
  for (const at of [-2048, -1024, -500, -256, -128, -64, -32, -16, -8, -4, 4, 8, 16, 32, 64, 128, 256, 1024, 2044])
    list.push({name: `jalr ${at}`, code: `  la a1, 1f\n  addi a1, a1, ${-at / 2}\n  addi a1, a1, ${-at / 2}\n  jalr a0, ${at}(a1)\n  li a2, 2\n1:`});
  return list;
}

// Atomic instructions, one hart. Only what the manual fixes: for example, an SC may
// or may not succeed after a store to the same place, so that is not here.
// An interrupt between lr and sc may also make the sc fail. The programs are short, so
// that is very unlikely here. If one lone sc case ever differs once, look at that first.
function atomics() {
  const list = [], at = place => `  la a0, middle${place}`;
  for (const w of ['w', 'd']) {
    const lr = `lr.${w}`, sc = `sc.${w}`;
    for (const value of [-1n, 0x80000000n, 0x0123456789abcdefn]) list.push({name: `${lr} then ${sc}`, code: `${at('')}\n${li('a1', value)}\n  ${lr} a2, (a0)\n  ${sc} a3, a1, (a0)`});
    list.push({name: `${lr} alone`, code: `${at('+8')}\n  ${lr} a2, (a0)`},
      {name: `${sc} without a reservation`, code: `${at('')}\n  ${sc} x0, x0, (a0)\n  li a1, 77\n  ${sc} a3, a1, (a0)`},
      {name: `a second ${sc} fails`, code: `${at('')}\n  li a1, 5\n  li a4, 6\n  ${lr} a2, (a0)\n  ${sc} a3, a1, (a0)\n  ${sc} a5, a4, (a0)`},
      {name: `${sc} elsewhere fails and ends the reservation`, code: `${at('')}\n  la a6, middle+1024\n  li a1, 7\n  li a4, 8\n  ${lr} a2, (a0)\n  ${sc} a3, a1, (a6)\n  ${sc} a5, a4, (a0)`},
      {name: `a new ${lr} moves the reservation`, code: `${at('')}\n  la a6, middle+1024\n  li a1, 9\n  ${lr} a2, (a0)\n  ${lr} a3, (a6)\n  ${sc} a4, a1, (a6)`},
      {name: `${lr} and ${sc} with every order bit`, code: `${at('+16')}\n  li a1, 11\n  ${lr}.aqrl a2, (a0)\n  ${sc}.aqrl a3, a1, (a0)`},
      {name: `a loop with ${lr} and ${sc}`, code: `${at('-16')}\n  li a5, 10\n1: ${lr} a2, (a0)\n  add a2, a2, a5\n  ${sc} a3, a2, (a0)\n  bnez a3, 1b\n  addi a5, a5, -1\n  bnez a5, 1b`});
    for (const op of ['amoswap', 'amoadd', 'amoxor', 'amoand', 'amoor', 'amomin', 'amomax', 'amominu', 'amomaxu']) {
      const full = `${op}.${w}`;
      list.push(...pairs(INTS.filter((_, i) => i % 2 === 0 || i > 11), (a, b) => ({name: `${full} ${hex(a)}, ${hex(b)}`, code: `${at('+32')}\n${li('a1', a)}\n${li('a2', b)}\n  sd a1, 0(a0)\n  ${full} a3, a2, (a0)`})),
        ...['.aq', '.rl', '.aqrl'].map(order => ({name: full + order, code: `${at('-32')}\n  li a2, 3\n  ${full}${order} a3, a2, (a0)`})),
        {name: `${full} into x0`, code: `${at('')}\n  li a2, 3\n  ${full} x0, a2, (a0)`}, {name: `${full} into its own base`, code: `${at('')}\n  li a2, 3\n  ${full} a0, a2, (a0)`}, {name: `${full} into its own source`, code: `${at('')}\n  li a2, 3\n  ${full} a2, a2, (a0)`},
        ...(w === 'w' ? [{name: `${full} at the upper half`, code: `${at('+4')}\n  li a2, -3\n  ${full} a3, a2, (a0)`}] : []));
    }
  }
  return list;
}
// Every reserved field of fence and fence.i, set in turn. The manual says to ignore them.
const fences = () => ['fence', 'fence rw, w', 'fence.tso', 'fence.i', ...[7, 8, 15, 19, 28, 31].map(bit => `.word 0x${((0x0ff0000f | 1 << bit) >>> 0).toString(16)}`), ...[7, 11, 15, 19, 20, 24, 28, 30].map(bit => `.word 0x${(0x100f | 1 << bit).toString(16)}`)]
  .map(code => ({name: code, code: `  li a0, 1\n  ${code}\n  addi a0, a0, 1`}));

// Floating point. Flags are cleared before each case. The rounding mode changes from case to case; "dyn" takes it from frm.
const mode = i => i % 6 < 5 ? {before: '', suffix: ', ' + ROUND[i % 6]} : {before: `  li t1, ${Math.floor(i / 6) % 5}\n  fsrm t1\n`, suffix: ''};
const VALUES = {s: F32, d: F64};
const fp2 = (op, kind, rounded, integer) => pairs(VALUES[kind], (a, b, i) => { const m = rounded ? mode(i + Math.floor(i / VALUES[kind].length)) : {before: '', suffix: ''};
  return {name: `${op}.${kind} ${hex(a)}, ${hex(b)}${m.suffix || ' ' + m.before.trim().replace(/\s+/g, ' ')}`, code: `${lf('fa0', a)}\n${lf('fa1', b)}\n  fscsr x0\n${m.before}  ${op}.${kind} ${integer ? 'a0' : 'fa2'}, fa0, fa1${m.suffix}`}; });
const fp1 = (op, kind, to = 'fa2') => VALUES[kind].flatMap(a => [0, 1, 2, 3, 4, 5, 11, 17, 23, 29].map(i => { const m = mode(i);
  return {name: `${op} ${hex(a)}${m.suffix}`, code: `${lf('fa0', a)}\n  fscsr x0\n${m.before}  ${op} ${to}, fa0${m.suffix}`}; }));
const plain1 = (op, kind, to) => VALUES[kind].map(a => ({name: `${op} ${hex(a)}`, code: `${lf('fa0', a)}\n  fscsr x0\n  ${op} ${to}, fa0`}));
const fromInt = (op, rounded) => [...INTS, 16777217n, -33554435n, 9007199254740993n, -9007199254740995n].flatMap(a => (rounded ? [0, 1, 2, 3, 4, 5, 11, 17, 23, 29] : [-1]).map(i => { const m = i < 0 ? {before: '', suffix: ''} : mode(i);
  return {name: `${op} ${hex(a)}${m.suffix}`, code: `${li('a0', a)}\n  fscsr x0\n${m.before}  ${op} fa2, a0${m.suffix}`}; }));
const fused = kind => { const r = random(kind === 's' ? 11 : 12); return ['fmadd', 'fmsub', 'fnmadd', 'fnmsub'].flatMap(op => Array.from({length: 350}, (_, i) => { const [a, b, c] = [0, 0, 0].map(() => r.pick(VALUES[kind])), m = mode(i);
  return {name: `${op}.${kind} ${hex(a)}, ${hex(b)}, ${hex(c)}${m.suffix}`, code: `${lf('fa0', a)}\n${lf('fa1', b)}\n${lf('fa2', c)}\n  fscsr x0\n${m.before}  ${op}.${kind} fa3, fa0, fa1, fa2${m.suffix}`}; })); };
const single = kind => [...['fadd', 'fsub', 'fmul', 'fdiv'].flatMap(op => fp2(op, kind, true)), ...['fsgnj', 'fsgnjn', 'fsgnjx', 'fmin', 'fmax'].flatMap(op => fp2(op, kind)),
  ...['feq', 'flt', 'fle'].flatMap(op => fp2(op, kind, false, true)), ...fp1(`fsqrt.${kind}`, kind), ...plain1(`fclass.${kind}`, kind, 'a0'), ...fused(kind)];
const convert = () => [...['s', 'd'].flatMap(kind => ['w', 'wu', 'l', 'lu'].flatMap(to => [...fp1(`fcvt.${to}.${kind}`, kind, 'a0'), ...fromInt(`fcvt.${kind}.${to}`, kind === 's' || to[0] === 'l')])),
  ...fp1('fcvt.s.d', 'd'), ...plain1('fcvt.d.s', 's', 'fa2'), ...plain1('fmv.x.w', 's', 'a0'), ...plain1('fmv.x.w', 'd', 'a0'), ...plain1('fmv.x.d', 'd', 'a0'), ...fromInt('fmv.w.x'), ...fromInt('fmv.d.x')];
const status = () => ['fcsr', 'frm', 'fflags'].flatMap(name => [0, 1, 4, 31].flatMap(old => [
  ...['csrrw', 'csrrs', 'csrrc'].flatMap(op => [0, 2, 31, 64, 159].filter(v => name !== 'frm' || (v & 7) < 5).map(v => ({name: `${op} ${name} ${old}, ${v}`, code: `  li t1, ${old}\n  fscsr t1\n  li a1, ${v}\n  ${op} a0, ${name}, a1`}))),
  ...['csrrwi', 'csrrsi', 'csrrci'].flatMap(op => [0, 3, 16].map(v => ({name: `${op} ${name} ${old}, ${v}`, code: `  li t1, ${old}\n  fscsr t1\n  ${op} a0, ${name}, ${v}`})))]));

// Long mixtures over all registers. Each instruction is one case, so the first difference names it.
function mixedInteger(seed, count) {
  const r = random(seed);
  return Array.from({length: count}, () => {
    const d = r.pick(REGS), a = r.pick(REGS), b = r.pick(REGS), kind = r.below(6);
    const code = kind === 0 ? `li ${d}, ${hex(r.word())}` : kind === 1 ? `${r.pick(['addi', 'addiw', ...LOGIC_I])} ${d}, ${a}, ${r.below(4096) - 2048}` :
      kind === 2 ? `${r.pick(SHIFT_I)} ${d}, ${a}, ${r.below(64)}` : kind === 3 ? `${r.pick(SHIFT_W)} ${d}, ${a}, ${r.below(32)}` : `${r.pick([...ADD, ...LOGIC, ...MUL])} ${d}, ${a}, ${b}`;
    return {name: code, code: '  ' + code};
  });
}
function mixedFloat(seed, count) {
  const r = random(seed);
  return Array.from({length: count}, () => {
    const [d, a, b, c] = [0, 0, 0, 0].map(() => r.pick(FREGS)), x = r.pick(REGS.filter(name => name !== 'x5' && name !== 'x0')), k = r.pick(['s', 'd']), round = r.pick(ROUND), kind = r.below(9);
    const code = kind === 0 ? lf(d, r.pick(VALUES[k])).trim() : kind === 1 ? lf(d, k === 's' ? BOX | r.word() & 0xffffffffn : r.word()).trim() :
      kind < 5 ? `${r.pick(['fadd', 'fsub', 'fmul', 'fdiv'])}.${k} ${d}, ${a}, ${b}, ${round}` : kind === 5 ? `${r.pick(['fmadd', 'fmsub', 'fnmadd', 'fnmsub'])}.${k} ${d}, ${a}, ${b}, ${c}, ${round}` :
      kind === 6 ? `${r.pick(['fsgnj', 'fsgnjn', 'fsgnjx', 'fmin', 'fmax'])}.${k} ${d}, ${a}, ${b}` : kind === 7 ? r.pick([`fcvt.s.d ${d}, ${a}, ${round}`, `fcvt.d.s ${d}, ${a}`, `fsqrt.${k} ${d}, ${a}, ${round}`]) :
      r.pick([`fcvt.l.${k} ${x}, ${a}, ${round}`, `fcvt.${k}.l ${d}, ${x}, ${round}`, `feq.${k} ${x}, ${a}, ${b}`, `flt.${k} ${x}, ${a}, ${b}`, `fclass.${k} ${x}, ${a}`]);
    return {name: code.replace(/\s+/g, ' '), code: '  ' + code};
  });
}

// 16-bit instructions. c() switches them on for one line only. After an odd number of them, the
// 32-bit instructions that follow start at an address that is not a multiple of 4: that is tested too.
const c = line => `  .option rvc\n  ${line}\n  .option norvc`;
const SMALL = ['x8', 'x9', 'x10', 'x11', 'x12', 'x13', 'x14', 'x15'];      // the registers most of them can name
const steps = (from, to, by) => Array.from({length: Math.floor((to - from) / by) + 1}, (_, i) => from + i * by);
const SPREAD = [1n, -1n, 0x7fffffffn, 0x80000000n, 0x7fffffffffffffffn, 0x0123456789abcdefn];
function compressed() {
  const list = [], add = (name, code) => list.push({name, code});
  for (const n of steps(-32, 31, 1)) {
    add(`c.li ${n}`, c(`c.li a0, ${n}`));
    for (const a of [5n, -0x80000000n, 0x7ffffffffffffff0n]) {
      if (n) add(`c.addi ${hex(a)}, ${n}`, `${li('a0', a)}\n${c(`c.addi a0, ${n}`)}`);
      add(`c.addiw ${hex(a)}, ${n}`, `${li('a7', a)}\n${c(`c.addiw a7, ${n}`)}`);
      add(`c.andi ${hex(a)}, ${n}`, `${li('a5', a)}\n${c(`c.andi a5, ${n}`)}`);
    }
  }
  for (const n of [...steps(1, 31, 1), ...steps(0xfffe0, 0xfffff, 1)]) add(`c.lui ${n}`, c(`c.lui a1, ${n}`));
  for (const n of steps(1, 63, 1)) for (const a of [-0x7edcba9876543211n, 0x7edcba9876543210n]) for (const op of ['c.slli', 'c.srli', 'c.srai'])
    add(`${op} ${hex(a)}, ${n}`, `${li('a2', a)}\n${c(`${op} a2, ${n}`)}`);
  for (const op of ['c.sub', 'c.xor', 'c.or', 'c.and', 'c.subw', 'c.addw', 'c.mv', 'c.add']) {
    list.push(...pairs(SPREAD, (a, b) => ({name: `${op} ${hex(a)}, ${hex(b)}`, code: `${li('s0', a)}\n${li('a5', b)}\n${c(`${op} s0, a5`)}`})));
    for (const reg of SMALL) add(`${op} ${reg}, a3`, `${li(reg, 0x55n)}\n${li('a3', -9n)}\n${c(`${op} ${reg}, a3`)}`);
  }
  for (const reg of REGS.filter(name => name !== 'x0')) {
    const other = reg === 'x31' ? 'x30' : 'x31';
    add(`c.mv ${reg}, ${other}`, `${li(other, 0x1234567n)}\n${c(`c.mv ${reg}, ${other}`)}`);
    add(`c.add ${other}, ${reg}`, `${li(reg, 0x1234567n)}\n${c(`c.add ${other}, ${reg}`)}`);
    add(`c.li ${reg}`, c(`c.li ${reg}, -3`));
    add(`c.jr ${reg}`, `  la ${reg}, 1f\n${c(`c.jr ${reg}`)}\n  li a2, 2\n1:`);
    add(`c.jalr ${reg}`, `  la ${reg}, 1f\n${c(`c.jalr ${reg}`)}\n  li a2, 2\n1:`);
  }
  // Hints: they name x0, or shift by 0, and must do nothing.
  for (const [name, half] of [['c.nop', 0x0001], ['c.nop 5', 0x0015], ['c.addi a0, 0', 0x0501], ['c.li x0, 3', 0x400d], ['c.lui x0, 1', 0x6005], ['c.mv x0, a0', 0x802a], ['c.add x0, a0', 0x902a], ['c.slli a0, 0', 0x0502]])
    add('hint: ' + name, `  li a0, 77\n  .half ${half}`);
  // Loads and stores, at every offset.
  for (const [op, by, reg] of [['w', 4, 'a4'], ['d', 8, 'a4'], ['fd', 8, 'fa4']]) {
    const load = op === 'fd' ? 'c.fld' : 'c.l' + op, store = op === 'fd' ? 'c.fsd' : 'c.s' + op, value = op === 'fd' ? lf(reg, 0x0123456789abcdefn) : li(reg, 0x0123456789abcdefn);
    for (const n of steps(0, 31 * by, by)) {
      add(`${load} ${n}`, `  la a1, middle\n${c(`${load} ${reg}, ${n}(a1)`)}`);
      add(`${store} ${n}`, `  la a1, middle\n${value}\n${c(`${store} ${reg}, ${n}(a1)`)}`);
    }
    // sp points into the area for one instruction, and then back.
    const wide = op === 'fd' ? 'fs11' : 's11', put = op === 'fd' ? lf(wide, 0x76543210fedcba98n) : li(wide, 0x76543210fedcba98n);
    for (const n of steps(0, 63 * by, by)) {
      add(`${load}sp ${n}`, `  mv a0, sp\n  la sp, middle\n${c(`${load}sp ${wide}, ${n}(sp)`)}\n  mv sp, a0`);
      add(`${store}sp ${n}`, `${put}\n  mv a0, sp\n  la sp, middle\n${c(`${store}sp ${wide}, ${n}(sp)`)}\n  mv sp, a0`);
    }
  }
  for (const n of steps(4, 1020, 4)) add(`c.addi4spn ${n}`, c(`c.addi4spn a3, sp, ${n}`));
  for (const n of steps(-512, 496, 16)) if (n) add(`c.addi16sp ${n}`, `  mv a0, sp\n${c(`c.addi16sp sp, ${n}`)}\n  mv a1, sp\n  mv sp, a0`);
  // Jumps and branches, near and as far as they reach: 2 KB for c.j, 256 bytes for the branches.
  const skip = n => `  .option rvc\n  .fill ${n}, 2, 0x0001\n  .option norvc\n`;    // n times c.nop
  for (const [jump, value, sizes] of [['c.j', 0, [0, 1, 2, 5, 15, 31, 63, 127, 255, 511, 1000, 1021]], ...['c.beqz a0,', 'c.bnez a0,'].flatMap(op => [0, 1, 1 << 31].map(v => [op, v, [0, 1, 2, 5, 15, 31, 63, 100, 125]]))])
    for (const n of sizes) {
      add(`${jump} forward over ${n}, a0 = ${value}`, `  li a0, ${value}\n  li a2, 1\n${c(`${jump} 1f`)}\n${skip(n)}  .option rvc\n  c.li a2, 2\n  .option norvc\n1:`);
      add(`${jump} back over ${n}, a0 = ${value}`, `  li a0, ${value}\n  li a2, 1\n  j 2f\n1: li a2, 5\n  j 3f\n${skip(Math.max(0, n - 4))}2:\n${c(`${jump} 1b`)}\n3:`);
    }
  // A 32-bit instruction in two halves, on both sides of a page boundary.
  for (const code of ['li a0, 1365', 'ld a1, 0(sp)', 'jal a2, 1f'])
    add(`${code} across a page boundary`, `  li a0, 0\n  j 2f\n  .balign 4096\n  .fill 2046, 2, 0x0001\n  .option rvc\n2: c.li a5, 3\n  .option norvc\n  ${code}\n  addi a0, a0, 1\n1:`);
  return list;
}
// Random 16-bit and 32-bit integer instructions in one stream.
function mixedCompressed(seed, count) {
  const r = random(seed), any = REGS.filter(name => name !== 'x0'), nonzero = (from, to) => { let n; do n = from + r.below(to - from + 1); while (!n); return n; };
  return Array.from({length: count}, () => {
    const d = r.pick(any), s = r.pick(any), small = r.pick(SMALL), other = r.pick(SMALL), kind = r.below(8);
    const line = kind === 0 ? `li ${d}, ${hex(r.word())}` : kind === 1 ? `${r.pick([...ADD, ...LOGIC, ...MUL])} ${d}, ${s}, ${r.pick(any)}` : '';
    if (line) return {name: line, code: '  ' + line};
    const half = kind === 2 ? `c.addi ${d}, ${nonzero(-32, 31)}` : kind === 3 ? `c.addiw ${d}, ${r.below(64) - 32}` : kind === 4 ? `c.andi ${small}, ${r.below(64) - 32}` :
      kind === 5 ? `${r.pick(['c.mv', 'c.add'])} ${d}, ${s}` : kind === 6 ? (r.below(2) ? `c.slli ${d}, ${nonzero(1, 63)}` : `${r.pick(['c.srli', 'c.srai'])} ${small}, ${nonzero(1, 63)}`) :
      `${r.pick(['c.sub', 'c.xor', 'c.or', 'c.and', 'c.subw', 'c.addw'])} ${small}, ${other}`;
    return {name: half, code: c(half)};
  });
}
// Loads and stores at addresses that are not a multiple of their size: in the middle of the
// area, and across each kind of boundary there, a page's included. lr, sc and amo must fail
// at such an address, so they are not here.
function misaligned() {
  const list = [], sizes = {h: 2, w: 4, d: 8};
  const page = '  la a0, area+4096\n  lui a1, 0xfffff\n  and a0, a0, a1';       // the page boundary in the area
  for (const [where, base] of [['', '  la a0, middle'], [' at a page boundary', page]]) for (const at of steps(-9, 9, 1)) {
    for (const op of ['lh', 'lhu', 'lw', 'lwu', 'ld']) if (at % sizes[op[1]]) list.push({name: `${op} ${at}${where}`, code: `${base}\n  ${op} a2, ${at}(a0)`});
    for (const op of ['sh', 'sw', 'sd']) if (at % sizes[op[1]]) for (const value of [0x0123456789abcdefn, -2n])
      list.push({name: `${op} ${at}${where}`, code: `${base}\n${li('a2', value)}\n  ${op} a2, ${at}(a0)`});
    for (const [load, store, size] of [['flw', 'fsw', 4], ['fld', 'fsd', 8]]) if (at % size)
      list.push({name: `${load} ${at}${where}`, code: `${base}\n  ${load} fa2, ${at}(a0)`}, {name: `${store} ${at}${where}`, code: `${base}\n${lf('fa2', 0x8899aabbccddeeffn)}\n  ${store} fa2, ${at}(a0)`});
  }
  return list;
}

// Vectors (V, VLEN 128) and the bit operations of Zbb. A vector case ends with VSNAP: vl, vtype
// and vstart go to a5 to a7, and all 32 vector registers to the first 512 bytes of the area, so
// the checksum covers them. Each case first loads its sources from vdata.
const VSNAP = ['csrr a5, vstart', 'csrr a6, vl', 'csrr a7, vtype', 'la t6, area', 'vs8r.v v0, (t6)', 'addi t6, t6, 128', 'vs8r.v v8, (t6)',
  'addi t6, t6, 128', 'vs8r.v v16, (t6)', 'addi t6, t6, 128', 'vs8r.v v24, (t6)'].map(line => '  ' + line).join('\n');
const VFILL = ['vsetvli t0, x0, e64, m8, ta, ma', 'la t6, vdata', 'vle64.v v0, (t6)', 'addi t6, t6, 128', 'vle64.v v8, (t6)', 'addi t6, t6, 128',
  'vle64.v v16, (t6)', 'addi t6, t6, 128', 'vle64.v v24, (t6)'].map(line => '  ' + line).join('\n');
const VDATA = (() => { const r = random(99), pick = [0n, 1n, -1n, 0x7fn, 0x80n, 0x7fffn, 0x8000n, 0x7fffffffn, 0x80000000n, 0x7fffffffffffffffn, -0x8000000000000000n];
  // The first 16 bytes become v0, the mask: a fixed mix of ones and zeros, so a mask turns some elements off and leaves others on.
  const mask = [0x5a3c96e1c3a5f00fn, 0x0ff0a55a3cc39669n];
  return '.balign 16\nvdata:\n' + Array.from({length: 64}, (_, i) => `  .dword ${hex(i < 2 ? mask[i] : i % 5 === 0 ? r.pick(pick) : r.word())}`).join('\n') + '\n'; })();
const SEWS = [8, 16, 32, 64], LMULS = ['mf8', 'mf4', 'mf2', 'm1', 'm2', 'm4', 'm8'];
const vcase = (name, lines) => ({name, code: `${VFILL}\n${lines.map(line => '  ' + line).join('\n')}\n${VSNAP}`});
// The settings that a case runs with: every SEW and LMUL that the processor has (SEW <= LMUL * 128), and vl
// all or 3. With e8 and m8 vl is 128, so a mask is read in all its 128 bits.
const EIGHTHS = {mf8: 1, mf4: 2, mf2: 4, m1: 8, m2: 16, m4: 32, m8: 64};
const SETTINGS = SEWS.flatMap(sew => LMULS.filter(lmul => sew * 8 <= EIGHTHS[lmul] * 128).flatMap(lmul => [-1, 3].map(avl => ({sew, lmul, avl}))));
const vset = ({sew, lmul, avl}, policy = 'tu, mu') => avl < 0 ? `vsetvli t0, x0, e${sew}, ${lmul}, ${policy}` : `li t1, ${avl}\n  vsetvli t0, t1, e${sew}, ${lmul}, ${policy}`;
const label = ({sew, lmul, avl}) => `e${sew} ${lmul} vl ${avl < 0 ? 'max' : avl}`;

function vconfig() {
  const list = [];
  for (const sew of SEWS) for (const lmul of LMULS) for (const avl of [0, 1, 2, 3, 5, 8, 16, 17, 33, 200, -1]) for (const policy of ['ta, ma', 'tu, mu'])
    list.push(vcase(`vsetvli e${sew} ${lmul} ${policy} avl ${avl}`, [`li a0, ${avl}`, `vsetvli a1, a0, e${sew}, ${lmul}, ${policy}`]));
  for (const sew of SEWS) for (const lmul of LMULS) {
    list.push(vcase(`vsetvli x0 for the largest, e${sew} ${lmul}`, [`vsetvli a1, x0, e${sew}, ${lmul}, ta, ma`]));
    list.push(vcase(`vsetvli x0, x0 keeps vl, e${sew} ${lmul}`, ['li a0, 3', `vsetvli a1, a0, e${sew}, ${lmul}, ta, ma`, `vsetvli x0, x0, e${sew}, ${lmul}, tu, ma`]));
  }
  for (const uimm of [0, 1, 2, 3, 4, 7, 15, 16, 31]) for (const sew of SEWS) list.push(vcase(`vsetivli ${uimm} e${sew}`, [`vsetivli a1, ${uimm}, e${sew}, m1, ta, ma`]));
  for (const vtype of [0, 0x08, 0x10, 0x18, 0x19, 0x1a, 0x1b, 0x1d, 0x1e, 0x1f, 0xc0, 0xd8, 0x04, 0x20, 0x28, 0x38, 0x100, 0x8000000000000000n, 0x1d8])
    for (const avl of [5, -1]) list.push(vcase(`vsetvl vtype ${hex(vtype)} avl ${avl}`, [`li a0, ${avl}`, `li a2, ${hex(vtype)}`, 'vsetvl a1, a0, a2']));
  return list;
}
const VV = ['vadd', 'vsub', 'vminu', 'vmin', 'vmaxu', 'vmax', 'vand', 'vor', 'vxor', 'vsll', 'vsrl', 'vsra', 'vmseq', 'vmsne', 'vmsltu', 'vmslt', 'vmsleu', 'vmsle', 'vmul', 'vmulh', 'vmulhu'];
const VX = [...VV, 'vrsub', 'vmsgtu', 'vmsgt'];
const VI = ['vadd', 'vrsub', 'vand', 'vor', 'vxor', 'vsll', 'vsrl', 'vsra', 'vmseq', 'vmsne', 'vmsleu', 'vmsle', 'vmsgtu', 'vmsgt'];
const SHIFTS = ['vsll', 'vsrl', 'vsra'];
function varith() {
  const list = [], r = random(7);
  for (const set of SETTINGS) for (const masked of [false, true]) {
    const m = masked ? ', v0.t' : '', name = `${label(set)}${masked ? ' masked' : ''}`;
    for (const op of VV) list.push(vcase(`${op}.vv ${name}`, [vset(set), `${op}.vv v8, v16, v24${m}`]));
    for (const op of VX) list.push(vcase(`${op}.vx ${name}`, [li('a0', r.pick(INTS)).trim(), vset(set), `${op}.vx v8, v16, a0${m}`]));
    for (const op of VI) for (const n of SHIFTS.includes(op) ? [0, 1, 7, 31] : [0, 1, -1, 15, -16])
      list.push(vcase(`${op}.vi ${n} ${name}`, [vset(set), `${op}.vi v8, v16, ${n}${m}`]));
  }
  return list;
}
const RED = ['vredsum', 'vredand', 'vredor', 'vredxor', 'vredminu', 'vredmin', 'vredmaxu', 'vredmax'];
function vother() {
  const list = [];
  for (const set of SETTINGS) {
    const name = label(set);
    for (const masked of [false, true]) {
      const m = masked ? ', v0.t' : '';
      for (const op of RED) list.push(vcase(`${op}.vs ${name}${masked ? ' masked' : ''}`, [vset(set), `${op}.vs v8, v16, v24${m}`]));
      list.push(vcase(`vcpop.m ${name}${m}`, [vset(set), `vcpop.m a0, v16${m}`]), vcase(`vfirst.m ${name}${m}`, [vset(set), `vfirst.m a0, v16${m}`]));
      list.push(vcase(`vid.v ${name}${m}`, [vset(set), `vid.v v8${m}`]));
    }
    list.push(vcase(`vmv.x.s ${name}`, [vset(set), 'vmv.x.s a0, v16']), vcase(`vmv.s.x ${name}`, ['li a0, 0x123456789abcdef0', vset(set), 'vmv.s.x v8, a0']));
    for (const op of ['vmandn', 'vmand', 'vmor', 'vmxor', 'vmorn', 'vmnand', 'vmnor', 'vmxnor']) list.push(vcase(`${op}.mm ${name}`, [vset(set), `${op}.mm v8, v16, v24`]));
    list.push(vcase(`vmerge.vvm ${name}`, [vset(set), 'vmerge.vvm v8, v16, v24, v0']), vcase(`vmerge.vxm ${name}`, ['li a0, -3', vset(set), 'vmerge.vxm v8, v16, a0, v0']),
      vcase(`vmerge.vim ${name}`, [vset(set), 'vmerge.vim v8, v16, 9, v0']), vcase(`vmv.v.v ${name}`, [vset(set), 'vmv.v.v v8, v24']),
      vcase(`vmv.v.x ${name}`, ['li a0, -2', vset(set), 'vmv.v.x v8, a0']), vcase(`vmv.v.i ${name}`, [vset(set), 'vmv.v.i v8, -7']));
  }
  for (const n of [1, 2, 4, 8]) list.push(vcase(`vmv${n}r.v`, ['vsetvli t0, x0, e8, m1, ta, ma', `vmv${n}r.v v8, v16`]));
  // vstart above 0: the elements before it keep what they held. vsetvli sets vstart to 0, so it is written after.
  for (const [sew, start] of [[64, 1], [32, 2], [8, 5]])
    for (const op of [`vle${sew}.v v8, (a0)`, `vse${sew}.v v16, (a0)`, 'vadd.vv v8, v16, v24', 'vmv.v.x v8, a0', 'vid.v v8', 'vmerge.vvm v8, v16, v24, v0', 'vmv1r.v v8, v16', 'vmv2r.v v8, v16'])
      list.push(vcase(`vstart ${start}, e${sew}: ${op}`, ['la a0, middle', `vsetvli t0, x0, e${sew}, m2, ta, ma`, `csrwi vstart, ${start}`, op]));
  // The fixed-point CSRs: what one writes, the others show.
  for (const [csr, value] of [['vxrm', 3], ['vxrm', 1], ['vxsat', 1], ['vcsr', 7], ['vcsr', 2]])
    list.push(vcase(`csrw ${csr}, ${value}`, ['vsetvli t0, x0, e8, m1, ta, ma', `li a0, ${value}`, `csrw ${csr}, a0`, 'csrr a1, vxrm', 'csrr a2, vxsat', 'csrr a3, vcsr']));
  // A destination that is also a source.
  for (const op of ['vadd.vv v16, v16, v24', 'vsub.vv v24, v16, v24', 'vredsum.vs v16, v16, v16', 'vmslt.vv v16, v16, v24', 'vmul.vv v8, v8, v8'])
    list.push(vcase(op, ['vsetvli t0, x0, e32, m1, ta, ma', op]));
  return list;
}
function vmemory() {
  const list = [];
  for (const set of SETTINGS) for (const eew of SEWS) {
    // EMUL = EEW / SEW * LMUL must be from 1/8 to 8.
    const l8 = EIGHTHS[set.lmul], emul8 = eew * l8 / set.sew;
    if (emul8 < 1 || emul8 > 64) continue;
    const name = `${label(set)} eew ${eew}`;
    for (const masked of [false, true]) {
      const m = masked ? ', v0.t' : '';
      list.push(vcase(`vle${eew}.v ${name}${m}`, [vset(set), 'la a0, middle', `vle${eew}.v v8, (a0)${m}`]));
      list.push(vcase(`vse${eew}.v ${name}${m}`, [vset(set), 'la a0, middle', `vse${eew}.v v16, (a0)${m}`]));
      // Every element stays inside the half of the area above (or below) middle: 2560 bytes.
      const vl = Math.min(set.avl < 0 ? Infinity : set.avl, 128 * l8 / 8 / set.sew);
      for (const stride of [0, eew / 8, 2 * eew / 8, -eew / 8, 24].filter(stride => Math.abs(stride) * (vl - 1) + eew / 8 <= AREA * 4))
        list.push(vcase(`vlse${eew}.v ${name} stride ${stride}${m}`, [vset(set), 'la a0, middle', `li a1, ${stride}`, `vlse${eew}.v v8, (a0), a1${m}`]),
          vcase(`vsse${eew}.v ${name} stride ${stride}${m}`, [vset(set), 'la a0, middle', `li a1, ${stride}`, `vsse${eew}.v v16, (a0), a1${m}`]));
    }
  }
  for (const n of [1, 2, 4, 8]) {
    for (const eew of SEWS) list.push(vcase(`vl${n}re${eew}.v`, ['la a0, middle', `vl${n}re${eew}.v v8, (a0)`]));
    list.push(vcase(`vs${n}r.v`, ['la a0, middle', `vs${n}r.v v16, (a0)`]));
  }
  for (const avl of [1, 7, 8, 9, 100]) list.push(vcase(`vlm.v vl ${avl}`, [`li t1, ${avl}`, 'vsetvli t0, t1, e8, m1, ta, ma', 'la a0, middle', 'vlm.v v8, (a0)']),
    vcase(`vsm.v vl ${avl}`, [`li t1, ${avl}`, 'vsetvli t0, t1, e8, m1, ta, ma', 'la a0, middle', 'vsm.v v16, (a0)']));
  // The loop of a lesson: a list of any length, vl numbers in each round.
  for (const length of [0, 1, 2, 3, 5, 9]) list.push(vcase(`a loop over ${length} numbers`, ['la a0, middle', `li a1, ${length}`, 'la a2, vdata',
    '1: vsetvli t0, a1, e64, m1, ta, ma', 'vle64.v v1, (a2)', 'vadd.vv v1, v1, v1', 'vse64.v v1, (a0)', 'slli t1, t0, 3', 'add a0, a0, t1', 'add a2, a2, t1', 'sub a1, a1, t0', 'bnez a1, 1b']));
  return list;
}
const ZBB = ['andn', 'orn', 'xnor', 'min', 'minu', 'max', 'maxu', 'rol', 'ror', 'rolw', 'rorw'];
const ZBB_ONE = ['clz', 'ctz', 'cpop', 'clzw', 'ctzw', 'cpopw', 'sext.b', 'sext.h', 'zext.h', 'orc.b', 'rev8'];
const zbb = () => [...ZBB.flatMap(both), ...reuse(ZBB),
  ...ZBB_ONE.flatMap(op => [...INTS, 0x00ff00000000ff00n, 0x8000000000000001n, 0x10000n, 0x8000n, 0x80n].map(a => ({name: `${op} ${hex(a)}`, code: `${li('a0', a)}\n  ${op} a2, a0`}))),
  ...immediate('rori', [0, 1, 7, 31, 32, 63]), ...immediate('roriw', [0, 1, 15, 31])];

export const GROUPS = [
  {name: 'integer-add', covers: 'add, sub, addi, lui, auipc and their 32-bit forms', cases: () => [...ADD.flatMap(both), ...immediate('addi', IMMEDIATES), ...immediate('addiw', IMMEDIATES), ...reuse(ADD),
    ...[...[0, 1, 0x7ffff, 0x80000, 0xfffff], ...Array.from({length: 20}, (_, i) => 1 << i), ...Array.from({length: 20}, (_, i) => 0xfffff ^ 1 << i), 0x12345, 0xabcde, 0x55555, 0xaaaaa].flatMap(n => [{name: `lui ${n}`, code: `  lui a0, ${n}`}, {name: `auipc ${n}`, code: `  auipc a0, ${n}`}])]},
  {name: 'integer-logic', covers: 'and, or, xor, shifts, slt, their immediate and 32-bit forms', cases: () => [...LOGIC.flatMap(both), ...LOGIC_I.flatMap(op => immediate(op, IMMEDIATES)),
    ...SHIFT_I.flatMap(op => immediate(op, [0, 1, 31, 32, 63])), ...SHIFT_W.flatMap(op => immediate(op, [0, 1, 15, 31])), ...reuse(LOGIC)]},
  {name: 'memory', covers: 'loads and stores of 1, 2, 4 and 8 bytes at aligned addresses, flw, fld, fsw, fsd, offsets from -2048 to 2047', data: MEMORY, area: AREA, cases: memory},
  {name: 'branches', covers: 'the six branches, jal, jalr, near and far', far: true, cases: branches},
  {name: 'atomics', covers: 'A: lr, sc and the nine amo instructions', area: AREA, cases: atomics},
  {name: 'fence', covers: 'fence and fence.i, with reserved fields set', cases: fences},
  {name: 'multiply', covers: 'M: multiply, divide and remainder, with division by zero and overflow', cases: () => [...MUL.flatMap(both), ...reuse(MUL)]},
  {name: 'single', covers: 'F: arithmetic, fused, square root, sign, min, max, compare, classify, all rounding modes and flags', cases: () => single('s')},
  {name: 'double', covers: 'D: the same for double precision', cases: () => single('d')},
  {name: 'convert', covers: 'every conversion and move between integer, single and double', cases: convert},
  {name: 'float-status', covers: 'reads and writes of fcsr, frm and fflags', cases: status},
  {name: 'compressed', covers: 'C: every 16-bit instruction but c.ebreak, with every offset and immediate, jumps and branches over a choice of distances, hints, and 32-bit instructions between them', area: AREA, cases: compressed},
  {name: 'misaligned', covers: 'loads and stores of 2, 4 and 8 bytes, floating point ones too, at every address that is not a multiple of their size, across a page boundary too', area: AREA, cases: misaligned},
  {name: 'mixed-integer', covers: 'random mixtures of the integer and M instructions over all registers', cases: () => [1, 2, 3, 4, 5, 6].flatMap(seed => mixedInteger(seed, LONG))},
  {name: 'mixed-compressed', covers: 'random mixtures of 16-bit and 32-bit integer instructions', cases: () => [1, 2, 3, 4, 5, 6].flatMap(seed => mixedCompressed(seed, LONG))},
  {name: 'mixed-float', covers: 'random mixtures of the F and D instructions over all registers', cases: () => [1, 2, 3, 4, 5, 6].flatMap(seed => mixedFloat(seed, LONG))},
  {name: 'zbb', covers: 'Zbb: andn, orn, xnor, min, max, rotations, clz, ctz, cpop, their 32-bit forms, sext, zext.h, orc.b and rev8', cpu: true, cases: zbb},
  {name: 'vector-config', covers: 'V: vsetvli, vsetivli and vsetvl for every SEW and LMUL, lengths, policies and illegal settings', cpu: true, data: VDATA, area: AREA, cases: vconfig},
  {name: 'vector-arith', covers: 'V: the integer instructions, .vv, .vx and .vi, with and without a mask, SEW 8 to 64, LMUL 1/2 to 2', cpu: true, data: VDATA, area: AREA, cases: varith},
  {name: 'vector-other', covers: 'V: reductions, moves, merges, vid, vcpop, vfirst, mask logic and whole-register moves', cpu: true, data: VDATA, area: AREA, cases: vother},
  {name: 'vector-memory', covers: 'V: unit-stride, strided, mask and whole-register loads and stores, with and without a mask, and a loop over a list', cpu: true, data: VDATA, area: AREA, cases: vmemory},
];
const LONG = 600;                  // frame.mjs splits groups into programs of this many cases

// Not compared today. The README says so too.
export const NOT_COMPARED = [
  {name: 'paging', why: 'address translation, page faults, privilege modes and interrupts. QEMU user mode has none of these, so they need QEMU system mode.'},
  {name: 'counters', why: 'cycle, time and instret. Their values differ between machines by design.'},
];
