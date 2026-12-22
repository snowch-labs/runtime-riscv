// SPDX-License-Identifier: MIT
// What is compared with QEMU. To add a group, add an entry here and update the
// table in README.md (a test checks that they agree). A group gives lists of
// cases; each case is a few lines of assembly that end with the instruction under
// test. A case may use any register but sp, which it may read and not change.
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
function memory() {
  const list = [], size = {b: 1, h: 2, w: 4, d: 8};
  for (const op of ['lb', 'lbu', 'lh', 'lhu', 'lw', 'lwu', 'ld']) for (let at = 0; at < 32; at += size[op[1]])
    for (const back of [0, 24]) list.push({name: `${op} ${at}`, code: `  la a0, bytes+${back}\n  ${op} a1, ${at - back}(a0)`});
  for (const op of ['sb', 'sh', 'sw', 'sd']) for (let at = 0; at < 16; at += size[op[1]]) for (const value of [0x0123456789abcdefn, -1n])
    list.push({name: `${op} ${at}`, code: `  la a0, scratch+32\n${li('a1', value)}\n  sd x0, 0(a0)\n  sd x0, 8(a0)\n  ${op} a1, ${at}(a0)\n  ld a2, 0(a0)\n  ld a3, 8(a0)`});
  for (const [load, store, step] of [['flw', 'fsw', 4], ['fld', 'fsd', 8]]) for (let at = 0; at < 32; at += step)
    list.push({name: `${load} and ${store} ${at}`, code: `  la a0, bytes\n  ${load} fa0, ${at}(a0)\n  la a1, scratch\n  ${store} fa0, 8(a1)\n  ld a2, 8(a1)`});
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
  return list;
}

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

export const GROUPS = [
  {name: 'integer-add', covers: 'add, sub, addi, lui, auipc and their 32-bit forms', cases: () => [...ADD.flatMap(both), ...immediate('addi', IMMEDIATES), ...immediate('addiw', IMMEDIATES), ...reuse(ADD),
    ...[0, 1, 0x7ffff, 0x80000, 0xfffff].flatMap(n => [{name: `lui ${n}`, code: `  lui a0, ${n}`}, {name: `auipc ${n}`, code: `  auipc a0, ${n}`}])]},
  {name: 'integer-logic', covers: 'and, or, xor, shifts, slt, their immediate and 32-bit forms', cases: () => [...LOGIC.flatMap(both), ...LOGIC_I.flatMap(op => immediate(op, IMMEDIATES)),
    ...SHIFT_I.flatMap(op => immediate(op, [0, 1, 31, 32, 63])), ...SHIFT_W.flatMap(op => immediate(op, [0, 1, 15, 31])), ...reuse(LOGIC)]},
  {name: 'memory', covers: 'loads and stores of 1, 2, 4 and 8 bytes at aligned addresses, flw, fld, fsw, fsd', data: MEMORY, cases: memory},
  {name: 'branches', covers: 'the six branches, jal, jalr', cases: branches},
  {name: 'multiply', covers: 'M: multiply, divide and remainder, with division by zero and overflow', cases: () => [...MUL.flatMap(both), ...reuse(MUL)]},
  {name: 'single', covers: 'F: arithmetic, fused, square root, sign, min, max, compare, classify, all rounding modes and flags', cases: () => single('s')},
  {name: 'double', covers: 'D: the same for double precision', cases: () => single('d')},
  {name: 'convert', covers: 'every conversion and move between integer, single and double', cases: convert},
  {name: 'float-status', covers: 'reads and writes of fcsr, frm and fflags', cases: status},
  {name: 'mixed-integer', covers: 'random mixtures of the integer and M instructions over all registers', cases: () => [1, 2, 3, 4, 5, 6].flatMap(seed => mixedInteger(seed, LONG))},
  {name: 'mixed-float', covers: 'random mixtures of the F and D instructions over all registers', cases: () => [1, 2, 3, 4, 5, 6].flatMap(seed => mixedFloat(seed, LONG))},
];
const LONG = 600;                  // frame.mjs splits groups into programs of this many cases

// Not compared today. The README says so too.
export const NOT_COMPARED = [
  {name: 'compressed', why: '16-bit instructions (C). Linux and the tools use them. Lesson programs do not.'},
  {name: 'atomics', why: 'lr, sc and amo instructions (A).'},
  {name: 'paging', why: 'address translation, page faults, privilege modes and interrupts. QEMU user mode has none of these, so they need QEMU system mode.'},
  {name: 'misaligned', why: 'loads and stores at addresses that are not a multiple of their size.'},
  {name: 'counters', why: 'cycle, time and instret. Their values differ between machines by design.'},
];
