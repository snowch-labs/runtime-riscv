# The engine's interface

A lesson talks to the machine only through these requests. It never sees the
emulator, Linux or the saved machine. Another emulator can take the place of
TinyEMU by answering the same requests. `tests/engine.test.mjs` checks that this
page and the code agree.

| File | Knows about |
|---|---|
| `frame.html`, `frame.mjs` | The page that a course puts in an `iframe`. It starts the worker, saves files and passes requests on. See "The frame" |
| `sw.js` | Keeps files in the browser, so that the next visit needs no network |
| `download.mjs` | Fetches one file, with time limits and new tries |
| `worker.mjs` | The address of the runtime's files. It passes requests to the engine, one at a time, and `stop` at once. |
| `engine.mjs` | Programs, source lines and registers. Not the emulator. |
| `vm.mjs` | TinyEMU and the saved machine. See "Another emulator". |

## Messages

This is between the frame and `worker.mjs`. A course uses "The frame" below.

The frame starts `worker.mjs` as a module worker. When its modules are there it sends
`{event: 'ready'}`. A request is `{id, name, data}`. The worker answers `{id, reply}` or
`{id, error}`, where `error` is a text. A `code` beside it is `network`, with the `path`
of the file that did not come and `wrong: true` when something else came in its place, or `crash`: the machine itself broke, and only a new
worker helps. While the machine loads the worker also sends `{id, part}`, from 0 to 1,
and `{event: 'network', state, path}` when a file is late. The first request starts the
machine if `start` was not sent.

Requests wait for the one before them. `stop` does not wait, and `interrupt` does not
when it ends a request (below).

## Requests

| Name | Data | Reply |
|---|---|---|
| `start` | none | `load`, `restore`: times in milliseconds |
| `build` | `source`, or `files` (see "Several files"); `inspect`; `machine`: `linux` if not given, `bare` or `pico2` (see "Without Linux") | `ok`, `out`, `messages`, `code`, `labels`, and `objects` and `program` with `inspect`, and `image` for `pico2`; when it fails, `stage` in place of `code` and `labels`: `assemble`, `link`, `size`, `memory` or `stopped` |
| `run` | `limit` in milliseconds, 5000 if not given; `memory` | a state, with `memory` if asked |
| `step` | `restart`: true to begin again; `thread`, `threads`, `stores` and `drain` (see "Threads") | a state, after one instruction |
| `trials` | `trials`; `limit` in milliseconds, 3000 if not given; `maxSteps`, 300,000 if not given; `memory` | a list of `regs`, `out`, `end`, `changed`, `steps`, `entry`, and `memory` if asked, one for each trial; `threads` for a trial with threads |
| `open` | `seconds`, 10 if not given; `turnMs` | an answer. Starts the program so that the page can type into it |
| `type` | `line`, `turnMs` | an answer. Types one line and Enter |
| `more` | `turnMs` | an answer. Lets a program go on whose last answer was `run` |
| `end` | `turnMs` | an answer. Ends the input, as Ctrl+D does |
| `close` | none | an answer. Ends the program |
| `check` | `sets`, a list of `{lines, end}`; `seconds`; `outputMax` | a list of answers, one for each set |
| `read` | `address`; `length`, 1 to 4096 | `address`, `bytes`. Memory of a paused program |
| `translate` | `address`; `map` | `address`, `satp`, `mode`, `root`, `walk`, `physical`, `pageSize`, `fault`. How the processor finds the real memory of a paused program's address. See "Page tables" |
| `interrupt` | `turnMs` | `interrupted`, `ended`, and `answer` for a program that `open` started. Ctrl+C |
| `stop` | none | `stopped`: whether there was a request to end |
| `restore` | none | nothing. Puts the machine back as it was when it started |
| `exec` | `file`: the bytes of an RV64 Linux program, `limit` | `out`, `end`. For tests |

`messages` is a list of `line`, `kind` and `text`, in the assembler's or linker's
own words, and `file` when the program was built from `files`. One message is the runtime's own:
a program that lies outside 0x10000 to 0x40000000 fails at `link` with "section ... is at ...". A program for another
`machine` has other limits: see "Without Linux".

`code` is a list of the real instructions in the built program, in order: `address`,
`line` in the source (and `file`, when the program was built from `files`), `word` (its 32 bits, as a number) and `text`. A short form such as
`li` or `la` can be two of them, with the same `line`. A step does one.

`run`, `step`, `trials`, `open` and `check` need a program that was built. After a failed or
stopped build they answer with an error, and the page must ask for a new build.

## Time and Stop

`limit` counts real time from the program's first instruction, over the whole
run. Getting the machine ready again after a program was cut off takes longer:
the reply can come up to about a second after the limit, and later on a busy
computer. A `limit` that is not a number, or is negative or endless, counts as not
given: there is always a limit.

After a crash, `run` runs the program again step by step to find the line. That is
outside the limit, and takes at most 5 seconds more. `stop` ends the search too.

`stop` ends the request that is running, whatever it is. That request then gives
its own reply, in which `end` is `{stopped: true}` (for `build`, `stage` is
`stopped`). The built program is kept, so `run` and `step` work again at once. After a
stopped `build` there is no program, because the old one is not what was asked for.
Requests behind it still run. If nothing was running, `stopped` is false.

**When Stop comes at the very start.** These rules hold for `stop` and for `interrupt`:

- A Stop that comes after the request ends it, also while the program is only being
  loaded. Nothing of it may have run then, and `out` is empty.
- After a request that was cut off, the machine gets ready again, which takes up to about a
  second. A Stop in that time, or while the machine starts, ends the first `build`, `run`,
  `step`, `trials`, `open` or `check` that waits already. (The frame takes none of these
  before `start` has answered.)
- **A Stop that comes before the request ends nothing.** The answer then says so: `stopped`
  or `interrupted` is false. So a page must remember that Stop was pressed, and look
  before it sends each request of the same task: after `build`, and before `run`.
- A page may send Stop again until the reply is there. Messages keep their order. So when
  the page waits for the reply before it sends the next request, no Stop reaches that one.

## Typed input

`open` starts the built program and answers when it waits for a line, when it ends,
or after `turnMs` (400 milliseconds if not given). There is one such program at a
time. Starting anything else ends it. An answer has these fields:

| Field | Meaning |
|---|---|
| `state` | see below |
| `status` | its exit status, or 128 and the number of the signal that ended it |
| `ms` | how long it has run. Time it waited for a line is not in it |
| `out` | what it printed since the last answer |
| `regs`, `exited`, `crash` | when it is over: as in a state |
| `memory` | true when Linux ran out of memory. See "Too much memory" |

| `state` | The program |
|---|---|
| `wait` | waits for a line. Send `type` or `end` |
| `run` | still runs. Send `more` |
| `exit` | ended |
| `time` | was ended: it ran for `seconds` |
| `output` | was ended: it printed 64 KB |
| `stop` | was ended by `close` or `stop` |
| `gone` | is not there |

- **The clock stands still while the program waits,** and between two requests. Only
  time that it runs counts towards `seconds`.
- A line is at most 1000 bytes. Control characters are left out, and so is everything
  after a line end. The program gets one line for each time it waits, as from a
  terminal. A line that comes early is kept until then.
- What the learner types is not in `out`. The page shows it.
- `wait` means that the program itself is in a `read` or `readv` of input 0 that has
  nothing to give. A child process that reads is not noticed: the program then runs
  into its limit.
- While a child process or a thread is busy, the state is `run` and the time counts, even
  if the program itself waits. A child that sleeps then sleeps on until the next line.
- `run` and `trials` never wait: the input has ended before they begin. A trial can
  have `lines` of its own.
- A `step` that reads waits too. Its state has `waiting: true`, with the registers from
  before the step. `type` or `end` finishes the step and gives its state.

`interrupt` sends Ctrl+C (`SIGINT`) to the program that `open` started. Most programs
end, with status 130. One that handles the signal goes on, and `close` ends it. Any
other request that is running just ends, as with `stop`. The answer always comes: the
turn that runs ends at once, and the program then has `turnMs` to react. A step that
waits has 5 seconds. A step that Ctrl+C ended has no `crash`.

`check` runs the program once for each set and types each line when the program waits
for it. Its answers have all the output in `out`, and in `turns` the output before each
line. `err` is always empty: error messages are in `out`, in their place. A program that
asks for more than the set gives has the state `wait`. After one that ran out of time,
the rest are `skip`.

### Beside `runtime-linux`

The names, states and rules above are those of the frame of `runtime-linux` v0.2.0-rc.3.
That version is not released, so a detail can still change. The differences:

| | `runtime-linux` | Here |
|---|---|---|
| `run` | runs a shell script | runs the built program |
| `open`, `check` | need `directory` and `program` | use the program from `build` |
| Extra in an answer | nothing | `regs`, `exited`, `crash` and `memory` when the program is over |
| `output` | after 48 KB | after 64 KB |
| `err` in `check` | error messages | always empty: they are in `out` |
| Between two requests | a program that runs goes on, and its time counts | the program stands still |
| `interrupt` during `run` | the reply has `interrupted: true` and a `status` | the reply has `end: {stopped: true}` |
| `interrupt` during `check` | that set has `stop`, the rest `skip` | the same |
| `force` in `interrupt` | `false` ends nothing | not there |
| `run` with a `script` | runs it | the code `bad-request` |
| `tinycc` in `hello` | how to call TinyCC | not there |
| `memory` in `status` | how much the machine uses | always `null` |
| `missing` files after the start | a program can need a file that is not there | cannot happen: `start` gets every file |
| `usage.others` | versions of every runtime on the site | versions of this runtime |

## The frame

A course embeds `frame.html` of the version it uses. The frame tells the course
`{type: 'runtime-frame-ready', version}`. The course sends `{type: 'connect'}` with one end
of a `MessageChannel`. After that it sends `{id, cmd, args}` and gets
`{id, ok: true, result}` or `{id, ok: false, code, error, detail}`. `error` is a sentence
for the learner. Course and frame must have the same origin.

| Command | What it does |
|---|---|
| `hello` | `runtime`, `version`, `saved`, `kept`, `storage`, `keep`, `sets` and `features` |
| `start` | Starts the machine. Sends `{id, progress: [n, 100]}`. Gives `saved`, `kept`, `storage`, `status`, `checked` and `times` |
| `build`, `run`, `step`, `trials`, `open`, `type`, `more`, `end`, `close`, `check`, `read`, `translate`, `interrupt` | The requests above, with the same data and replies. They need a `start` first |
| `stop` | Ends the machine, or a start that is not done. The program is gone, and saved files stay. A request that ran, `start` too, fails with `Stopped`. To end only what runs, use `interrupt` |
| `status`, `usage`, `estimate` | What the site says of this version; what is kept; how much room there is |
| `save`, `verify`, `remove`, `keep` | Save for offline use, check the copy, remove it, turn keeping on or off. All but `verify` need a click by the learner |

`features` is `assembly`, `console`, `interrupt`, `network`, `memory`, `files`, `floats`, `vectors`, `bare`, `threads`, `pages` and `traps`. **Look there before using a
command,** and ignore fields that you do not know: a later version can have more of both.

`start` gets every file of the machine, about 3.4 MB. After it nothing needs the network.
It checks each file against `offline-manifest.json`: a kept or saved one before the start, and
one from the network when it comes. A wrong one is fetched once more, past the browser's cache.
If the manifest does not come, the start goes on, and only a web page in place of a file is
noticed. Nothing checks the frame's own three files, `frame.html`, `frame.mjs` and `download.mjs`,
before they run.

When the browser refuses storage or has no service worker, as some settings and private windows
do, `start` works from the network and nothing is kept. `storage: false` says that the browser
refuses it.

| Code | Meaning |
|---|---|
| `network` | a file did not come, after several tries, or twice something else came in its place, such as the sign-in page of a Wi-Fi network. Try again |
| `offline-missing` | the same, and the device says it is offline |
| `damaged` | a saved file has other bytes. Save again to repair it |
| `withdrawn` | this version may not be used any more |
| `crash` | the machine broke. `start` makes a new one |
| `not-started` | no `start` yet, or the machine has ended |
| `bad-request`, `bad-version`, `unknown` | the page asked for something that is not there |
| `needs-user-action`, `not-hosted`, `no-storage`, `quota`, `removed` | why nothing was saved, or not everything. `no-storage`: the browser lets this page save nothing. The last two are in the result of `save`: the device is full, or the copy was removed meanwhile |
| `failed` | the text says why. A request that the engine refused has this code |

**None of these is a build error.** A program that does not assemble gives `ok: true`, with
`ok: false` in the `result`.

Two events come without an `id`: `{event: 'network', state, path}`, where `state` is
`waiting` when nothing came for 5 seconds or a try failed, and later `ok`; and
`{event: 'crash', code, error, detail}` when a start failed or the machine ended by itself.

A first visit does not fetch the notices before the first build. The worker holds the
files until nothing has run for 3 seconds. Then it keeps every notice and licence, and
only then any other file.

## A state

| Field | Meaning |
|---|---|
| `live` | the program has more to run |
| `line`, `pc` | the source line that runs next, or 0; its address, or `null` |
| `file` | the file of `line`, or `null`. Only for a program built from `files` |
| `ran` | the line that just ran (`step` only) |
| `ranFile` | the file of `ran`. Only for a program built from `files` |
| `waiting` | the step waits for a line (`step` only) |
| `regs` | 32 numbers, `x0` to `x31`, as unsigned 64-bit BigInt. When the program is over: their values when it asked to exit, or `null` if it never did |
| `fregs`, `fflags` | the floating point registers `f0` to `f31` as their 64 bits, unsigned BigInt, and the flags of `fcsr` as a number. A single precision value is in the low 32 bits, with the upper 32 bits all 1. When the program is over: as `regs`, or `null` |
| `vregs`, `vl`, `vtype` | the vector registers `v0` to `v31`, each a `Uint8Array` of its 16 bytes, lowest first; `vl` as a number; `vtype` as an unsigned BigInt. All three are `null` until the program has used a vector instruction. When the program is over: as `regs`, or `null`. See "Vectors and Zbb" |
| `changed` | the numbers of the registers that the step changed (`step` only) |
| `csrs` | a program without Linux only: `mstatus`, `mie`, `mip`, `mtvec`, `mepc`, `mcause`, `mtval`, `mscratch`, `mtime` and `mtimecmp`, each an unsigned BigInt. See "Without Linux" |
| `trap` | a program without Linux only, and only when the step took a trap: `cause`, the low bits of `mcause`, and `interrupt`. A step that takes an interrupt runs no instruction: it goes to the handler |
| `thread`, `threads` | the thread that ran, and every thread: see "Threads" (`step` with threads only) |
| `out`, `cut` | what the program printed; whether it was too long to keep |
| `end` | `null` while it runs, then `{status}`, `{signal}`, `{timeout: true}` or `{stopped: true}`. With `memory: true` beside the first two when Linux ran out of memory. A program without Linux has no `signal`, and can also end with `{halted: true}`, `{fault}` or `{reset: true}` |
| `memory` | the memory when it asked to exit (`run` only, and only if asked) |
| `exited` | it asked to exit, and did not crash |
| `crash` | after a crash: `line` (and `file`), `past` (it ran past its last instruction), `address`, and `cause` and `value` of the trap that ended it: with Linux see "Traps", without Linux `mcause` and `mtval` |
| `traps` | what the step made the processor give to Linux (`step` only, with Linux): a list of `{cause, interrupt, value}`. See "Traps" |

Every register but `sp` is 0 when a program starts. Linux leaves old values
there; the runtime clears them.

## Memory

Look for `memory` in `features` first. v0.1.0-rc.1 does not have it.

`labels` in the reply to `build` is a list in the order of the addresses: `name`, `address`,
`size` and `section`, such as `.data`, `.rodata`, `.bss` or `.text`.

- `size` is the number of bytes up to the next higher address that has a label, or up to the end of
  the section. So `numbers: .dword 7, 5, 12, 9` has 32. Two labels at one address have the same
  size. Room that `.align` leaves after a label counts too.
- A name that `.equ` sets to a number is not there, but one that it sets to an address is a
  label too: `.equ second, numbers + 8` makes the `size` of `numbers` 8.
- Labels that start with `.L` or are only a digit are not there, nor the linker's own names. Nor are
  names in quotation marks with a space in them: their bytes count for the label before.

`read` gives `length` bytes from `address`, a number or a BigInt, so a register works as it is.

- `bytes` is a `Uint8Array`. It is shorter than `length` when the program has no memory after it,
  and empty when it has none at `address`. A part of the stack that the program did not use
  yet can be missing too. The labels' memory is there from the first step on.
- `bytes` is `null` when no program is paused: before the first step, after the program ended,
  while a step waits for a line, after `open`, `run` or a trial, also one that was refused, and after a
  build that failed. That is no error. Keep
  what the page showed last.
- The program does not notice a read, also not one at a wrong address. There is one exception: when a
  program took a page of its own `.data` or `.bss` away (`munmap`, or `mprotect` without access), a
  read there, or `memory` in `run` and `trials`, ends it with signal 11. The next request works again.

`memory` in `run` and `trials` is a list of at most 16 `{label, length}`. The reply then has a
list `memory` in the same order: `{address, bytes}`, as they were when the program asked to
exit. An entry is `null` when there is no such label, and all are when the program never asked to
exit. It goes by label because a trial can move the program.

## Too much memory

The machine has 32 MB, and a program can use about half of it. When there is no more, Linux
ends the program with signal 9, or a process that it started. The reply then has
`memory: true`, and no `crash`. The page says it, for example: "Your program used more
memory than this machine has, so Linux ended it." Linux's own message is not in the output.

A program that is too large to start gives an error. When the assembler or the linker runs
out of memory, `build` has the stage `memory`.

## Trials

Each trial runs the built program again with something changed:

- `{}` changes nothing;
- `{start: n}` fills every register but `sp` with other numbers first;
- `{changes: [{register, from, to}, ...]}`: the first time the register holds `from`, the
  program pauses, `to` goes in, and it goes on. Each change is made once. Without
  `register`, it is the first register that holds `from`;
- `{address: n}` puts the program at another place in memory: a multiple of 4096, from
  0x10000 to 0x3ffff000;
- `{set: [{label, offset, bytes}, ...]}` puts other bytes in memory before the first
  instruction, such as another list to add up. `bytes` is a list of numbers or a `Uint8Array`, at
  most 4096. `offset` is 0 if not given. Nothing is put, and nothing counted, when there is no
  such label, when the bytes do not fit in its `size`, or when the program may not change
  that memory (`.rodata`, `.text`);
- `{lines: [...]}` types these lines when the program waits.

One trial can have several of these. In the reply, `regs` are the registers when the
program asked to exit, or `null` if it never did; `changed` is how many of `changes` and `set` were made;
`entry` is the address of the first instruction.

`end` is as in a state, or `{steps: n}` when the program was stopped after `maxSteps`
instructions. Use this limit to check a learner's program. It gives the same answer on a
slow phone as on a quick computer, and an endless loop ends at once. `{timeout: true}` is
then only for a program that waits for something else.

Changing a register while the program is paused is allowed, and lessons may use it.

## Several files

Look for `files` in `features` first. v0.1.0-rc.2 and earlier do not have it.

`build` takes `files` in place of `source`: a list of 1 to 16 `{name, text}`. A name starts with a letter or `_`,
then has at most 40 more letters, digits, `_` and `-`, and ends in `.s` for a file of assembly or `.ld` for a linker script. There is at most
one script, at least one file of assembly, and no two names alike. A list that breaks these rules is an
error, and nothing runs. `source` keeps working, as one file.

- Each file of assembly is assembled on its own, as `as` does on a computer, to an object file with
  the same name and `.o`: `main.s` gives `main.o`. Every file is assembled, so `messages` can name
  faults in several files. Then `ld` joins the object files, in the order of the list.
- With a script, `ld` gets it with `-T`, and it places the parts. Without one, `ld` uses its own.
- `file` stands beside each `line`: in `messages`, `code`, `crash` and a state, and `ranFile` beside
  `ran`. With `source` alone none of these is there, as before. A syntax error in the script has the
  script's name, and line 0 when `ld` does not say which line. Any other fault or warning that `ld`
  names, such as parts that overlap, has `file` `null` and line 0, with `kind` `error` or `warning`.
- Every part must lie from 0x10000 up to 0x40000000, where Linux can load the program. A script can
  break this, and so can a very large `.bss`. Then the build fails at `link`, with line 0 and the
  script's name, or `file` `null` without a script.
- A program with a script cannot be moved: a trial with `address` is an error.
- `labels` has no `file`. Two files may each have a local label with the same name. Then both are in
  `labels`, and `memory` and `set` use the one with the lower address.
- A list that breaks the rules above clears the program that was built before, as a failed build does.
- A name that no file gives fails at `link`, with the file and line that use it. The program is a
  file called `program`.

**`inspect: true`** also lists what `objdump -f -h -t -r -p` shows of each file. The
reply then has `objects`, one for each file of assembly, and `program`, each with:

| Field | Meaning |
|---|---|
| `name`, `type` | `main.o` or `program`; `relocatable` or `executable` |
| `entry` | the address of the first instruction; 0 in an object file |
| `parts` | the sections: `name`, `size`, `address`, `offset` in the file, `align` and `flags`, such as `ALLOC`, `CODE` or `READONLY` |
| `names` | the symbols: `name`, `value`, `section` (`*UND*` when another file must give it), `global` (also true for `*UND*`, since another file must give it), and `kind`, objdump's letters |
| `relocations` | the places that the linker fills in: `section`, `offset`, `type` such as `R_RISCV_CALL_PLT`, `name` and `addend` |
| `segments` | what Linux loads: `type` (`LOAD` and others), `offset`, `address`, `fileSize`, `memorySize` and `flags` such as `rx` |

Parts for a debugger (`.debug_*`) and `.riscv.attributes` are left out, with their names and
relocations. A relocation can name a local label that the assembler made, such as `.L0`. It is not
in `names`, because `objdump` does not list it.

## Floating point registers

Look for `floats` in `features` first. A state has `fregs` and `fflags`: see "A state". Nothing
can change them from the page.

## Vectors and Zbb

Look for `vectors` in `features` first. The processor then has a part of the vector extension
1.0, with vectors of 128 bits (`vlenb` is 16), and the bit operations of Zbb. Linux lets every
program use vectors. The assembler still builds for `rv64g`, so a program asks for more with a
line such as `.option arch, +v` or `.option arch, +zbb`.

- **Vectors:** `vsetvli`, `vsetivli` and `vsetvl`, with elements of 8 to 64 bits and groups of
  1/8 to 8 registers. Loads and stores that are unit-stride, strided, of a mask and of whole
  registers. The integer `vadd`, `vsub`, `vrsub`, `vand`, `vor`, `vxor`, shifts, `vmin`, `vmax`
  and their unsigned forms, the compares `vmseq` to `vmsgt`, `vmul`, `vmulh`, `vmulhu`,
  `vmerge` and `vmv`, the integer reductions, `vmv.x.s`, `vmv.s.x`, `vid.v`, `vcpop.m`,
  `vfirst.m`, the mask logic and the whole-register moves. Any other vector instruction stops the
  program with signal 4, as on a processor without it.
- Places past `vl`, and those that a mask leaves out, keep what they held, also with `ta` or `ma`.
- **Zbb:** `andn`, `orn`, `xnor`, `min`, `minu`, `max`, `maxu`, `rol`, `ror`, `rori`, `clz`,
  `ctz`, `cpop`, their 32-bit forms, `sext.b`, `sext.h`, `zext.h`, `orc.b` and `rev8`.
- A state gives the vector registers, `vl` and `vtype` (see "A state"). A step's `changed`
  names no vector register. Nothing can change them from the page.
- `tests/qemu/compare.mjs` compares all of these with QEMU, the vector registers included. The engine tests check
  that illegal encodings stop the program.
- The device tree names `v`, so Linux's `AT_HWCAP` and `riscv_hwprobe` say that the processor has the whole vector
  extension. A library that chooses vector code from them, such as one with a vector `strlen`, may use an instruction
  that is not here and stop with signal 4. musl, the C library of the machine, does not.

## Without Linux

Look for `bare` in `features` first. v0.1.0-rc.5 and earlier do not have it.

`build` with `machine: 'bare'` makes a program for a machine without firmware or Linux, as for a small
board. The tools are the same as for Linux. `run`, `step`, `trials` and `read` then run it in that machine,
which is a second copy of the emulator, made at the first run. Linux is not touched.

**The machine** has what QEMU's `virt` machine has at the same addresses, so a program for this machine
runs on `qemu-system-riscv64 -M virt -bios none -kernel program`:

| Address | What |
|---|---|
| 0x80000000 | memory, 1 MB (QEMU's has 128 MB, so a stack at 0x88000000 is outside it here). Every part of the program must lie here, and be loaded here, or the build fails at `link`, with "section ... is at ..." or "... is loaded at ...". Without a linker script, `ld` puts the code at 0x80000000 |
| 0x02000000 | the CLINT: `mtimecmp` at 0x02004000 and `mtime` at 0x0200bff8, 8 bytes each. Loads and stores of 4 or 8 bytes; one of 1 or 2 bytes reads 0 and changes nothing. `mtime` goes up by 1 for every 16 instructions, a `wfi` moves it on to `mtimecmp`, and a program may set it. `mtimecmp` starts at the largest number, so no timer interrupt comes until a program sets it. There is no `msip`, so no software interrupt |
| 0x10000000 | a 16550 serial port, with registers of one byte. A byte written to register 0 is sent, and the page gets it as output |
| 0x00100000 | the test device: a store of 0x5555 turns the machine off, and `end` is `{status: 0}`. 0x3333, with a number in the upper 16 bits, turns it off with that `status`. 0x7777 resets it: `{reset: true}` |

- **A program starts** at its entry (`_start`), in machine mode, with every register 0, `sp` too. It sets
  its own stack. `mtvec` is 0, so a fault has no handler yet.
- **Each part goes where the file loads it**, as QEMU's loader puts it: for a part with `AT` in the script, that is
  the `AT` address, and the start code copies it to where the program uses it, as on a board with flash.
- **Memory that the file does not fill**, such as `.bss` and the stack, holds left-over bytes, as on a board
  that was just switched on. They are the same on each run. A trial with `start: n` changes them, and fills
  every register, `sp` too, with other numbers. So a program that does not clear `.bss` fails such a trial.
  QEMU's loader clears `.bss`; a board does not.
- **The serial port takes time.** It sends one byte in 10 ticks of `mtime` (160 instructions). Bit 5 of
  register 5, the line status, is 1 when it can take the next byte. A byte that comes while it is busy goes in
  the holding register. One more byte takes the place of the byte there, which is lost, as on a 16550 whose
  FIFO is off. With bit 0 of register 2 set, the FIFO holds 16 bytes, and a byte that does not fit is lost.
  QEMU's port is always ready. Nothing is ever received, and the port gives no interrupts.
- **Timer interrupts** work as the privileged manual says: `mie` bit 7, `mstatus` bit 3 and `mtvec`. The
  interrupt comes at the instruction where `mtime` reaches `mtimecmp`. `mtvec` has the direct and the
  vectored mode: with bit 0 set, an interrupt goes to the base and 4 bytes for each number of its cause. A write with a
  reserved mode (2 or 3) leaves `mtvec` as it was, as on QEMU. A program that sets `mtime` back does not slow the
  serial port, and `mip` bit 7 is 1 exactly while `mtime` is at `mtimecmp` or past it.
  There is no PLIC.
- **A load or store at an address with nothing there** is an access fault, as on QEMU.
- **How a run ends,** in `end`: the test device gives `{status}` or `{reset: true}`, and `exited` is true for
  `{status}`. `{halted: true}`: a `wfi` waits for an interrupt that cannot come. `{fault: cause}`: a trap while `mtvec`
  was 0, or a fault at the handler's first instruction; `crash` says where. For an interrupt with no handler,
  `end` and `crash` also have `interrupt: true`, and `crash` names the instruction that it came before. A
  program that does none of these runs into the time limit, or `maxSteps` in a trial. A real board would
  run on. However a run ends, what the serial port still holds is sent, as it would be.
- **A state** also has `csrs`, and a step that took a trap has `trap`. `regs` are those at the end, also after
  a fault. `steps` after `run` is the number of instructions that ran, and each trap that was taken counts as one more.
- `trials` counts the instructions in `steps`; `regs` and `memory` are those when the test device turned the
  machine off, or `null`. `address` and `lines` are errors: such a program cannot be moved, and takes no input.
  `open`, `check`, `type` and the others for typed input are errors too.
- `read` works while a program is paused, and only in the memory at 0x80000000.
- Threads, `stores`, `drain`, a trial's `threads`, `translate` and `traps` need Linux: for such a program they
  are errors, or not there.

**`machine: 'pico2'`** builds a program for the RISC-V cores of a Raspberry Pi Pico 2 (RP2350, Hazard3):
RV32IMAC with Zicsr, Zifencei, Zba, Zbb, Zbs, Zbkb and Zcb. The cores also have Zcmp, which this assembler
does not know. Every part must lie in its flash, from 0x10000000 up to 0x10400000, or in its SRAM, from
0x20000000 up to 0x20082000, and be loaded there. Without a linker script the code starts at 0x10000000 and the
data follow it in flash, so a program that changes its data needs a script that puts `.data` in SRAM. Such a program runs on the
board, not here: `run`, `step` and `trials` are errors. The reply to `build` has `image`:

| Field | Meaning |
|---|---|
| `entry` | the address of the first instruction |
| `segments` | the parts that the file fills, in the order of their addresses: `name`, `address`, `load` (where the board keeps it: the script's `AT`, or `address`) and `bytes`, a `Uint8Array` |

The page makes the file that the board takes, such as a UF2 file, from `image`. The bytes of `image`, and of a
program without Linux, are at most 512 KB, or the build fails at `size`. `labels`, `code`, `messages`
and `inspect` work as for Linux, with 32-bit addresses.
## Traps

Look for `traps` in `features` first. v0.1.0-rc.5 and earlier do not have it.

When an instruction cannot go on in the program, the processor stops it and jumps into Linux: a trap.
Linux then does the work and comes back, or ends the program with a signal. `traps` in a step's state
lists the traps of that step, at most four, as the processor gave them: `cause` (its number, as in the
`scause` register), `interrupt` (true for an interrupt, such as the timer's) and `value` (what
`stval` held, such as the address of a page fault, as an unsigned BigInt).

| `cause` | The trap |
|---|---|
| 2 | an illegal instruction, such as reading a register that a program may not read |
| 3 | `ebreak` |
| 8 | a system call (`ecall`) |
| 12, 13, 15 | a page fault on running, loading or storing: the page table has no fitting entry |

A step of a load or a store at a page that Linux has not given yet has a page fault, after which Linux gives the
page and the instruction runs again, so the step goes on. An `ecall` has cause 8. A crash gives the cause of the trap
that ended the program in `crash`.

## Threads

Look for `threads` in `features` first. v0.1.0-rc.5 and earlier do not have it.

The machine has one processor. A program can still have up to 4 threads that take turns on it, in the
order that the page chooses, one instruction at a time. They share the program's memory, as the
threads of one Linux process do. Each has its own registers, its own place in the program and its own
reservation for `lr` and `sc`, as if each thread had a processor of its own. The emulator runs every
instruction.

`step` takes:

- `threads`, with the first step: a list of 1 to 4 `{entry, regs}`. `entry` is a label among the
  program's instructions, where the thread starts. Thread 0 starts at the program's first instruction
  if it has none. `regs` sets registers, such as `{a0: 1}`. Every other register is 0, but `sp`.
  Thread 0 has the `sp` that Linux gave, and thread n 64 KB below it, so each has a stack of its own.
  Without `threads` and `stores` a step keeps the set-up of the steps before; `stores` alone keeps the
  threads, until the next `build`. Another set-up, `restart`, or a step after the program has ended begins
  the program again.
- `thread`: which thread runs one instruction, 0 if not given.
- `stores`: `memory` (as on one processor, and if not given) or `wait`, below.
- `drain`: in place of an instruction, one of the thread's waiting stores reaches memory, below.

The state is that of the thread that ran, with `thread` its number and `threads` a list, one for each
thread: `live`, `line` (and `file`), `pc`, `regs`, `end`, `steps`, `reserved` and `waiting`. `end` is
`{status}` once the thread asked to exit. `reserved` is the address that its last `lr` reserved, or
`null`. `waiting` is its stores that have not reached memory, `{address, bytes}`, oldest first.

- **A thread's exit.** When a thread asks to `exit` (93) and others still run, only that thread ends,
  as Linux ends only that thread. The last thread's exit ends the program, and so does `exit_group`
  (94) from any thread, or a crash. A step of a thread that has ended does nothing: `ran` is 0.
- **Reservations.** An `lr` reserves its address for that thread. A store, an `sc` that succeeds or an
  atomic instruction of another thread to the same 8 bytes ends the reservation, and so does the
  thread's own `sc`. A vector store of another thread ends it wherever it writes. Before the first step
  Linux gives every page of the program's `.data` and `.bss` parts, as a first store there would, so a
  first store there does not trap. A trap into Linux ends the reservation of the thread that trapped,
  on its way back, as on a real processor: a system call, or a first store to a page of its stack.
- **Not kept for each thread:** `fcsr` and the vector registers, which all threads share, also in
  `threads` and in a state. A thread's floating point registers are its own. Input is empty: a `read` from input 0 gets the end of the input.

**Stores that wait.** With `stores: 'wait'` each thread's stores wait in a store buffer of its own.
The thread itself sees them at once, the other threads only once they reach memory. One reaches
memory when the page sends `drain: index` for that thread (0 is the oldest). Any older store of the
same thread that shares bytes with it goes first, and so on for those, so the thread's own stores to
one place always reach memory in their order. All of them reach memory, oldest first, before any
`fence` (`fence r, r` too), an `lr`, `sc` or other atomic instruction, a vector store, a system call or the thread's exit.
A plain store (`sb` to `sd`, `fsw`, `fsd` and their short forms) waits; a store to a page that the
program has not used yet reaches memory at once. So the page can show an order of stores that another
processor may see, which one processor alone never shows. It is a model of store buffers. `read`, and
`memory` in a trial, give what is in memory, without the stores that wait.

**In a trial,** `threads` and `stores` are as above, and `order` is a list of turns: a thread's number
runs one instruction of it, and `{drain: n, index}` lets one store of thread n reach memory (skipped
when there is none). After the list the threads that are still live take turns, `turn` instructions
each (1 if not given), from thread 0. A trial with threads cannot have `changes` or `lines`. Its
result has `threads`, a list of `{end, regs, steps}`: `regs` when the thread asked to exit, or `null`.
`regs` of the trial are those of the thread whose `exit` or `exit_group` ended the program.

## Page tables

Look for `pages` in `features` first. v0.1.0-rc.5 and earlier do not have it.

Linux gives each program addresses of its own, and the processor turns each one into an address in
the real memory, with page tables that Linux keeps for the program. This machine's Linux uses Sv39:
three levels of tables, pages of 4096 bytes, and addresses of 39 bits.

`translate` reads those tables for the paused program, as the processor does. The reply has:

| Field | Meaning |
|---|---|
| `satp` | the register that names the first table, as an unsigned BigInt |
| `mode` | `Sv39` |
| `root` | the real address of the first table |
| `walk` | one row for each table that was read: `level` (2, 1, 0), `table` (its real address), `index` (0 to 511, from 9 bits of the address), `entryAddress`, `entry` (its 64 bits, as an unsigned BigInt) and `flags`, the names of its bits that are 1: `V` valid, `R`, `W`, `X` read, write and run, `U` for programs, `G`, `A` used, `D` changed |
| `physical` | the real address, or `null` when there is none |
| `pageSize` | 4096, or larger when an entry above level 0 is the last |
| `fault` | `missing` when an entry is not valid, so a use would trap; `reserved` for an entry that the processor refuses (write without read, or a large page that does not start at a multiple of its size); `address` when the address is outside the 39 bits |

Every BigInt is unsigned. Linux gives a page only at its first use. So an address of the program that
was not used yet can be `missing`; with `map: true` Linux puts a page of the program's own parts there
first, as `read` does. Without a paused program every field but `address` is `null`, `walk` too. The program does
not notice the request.

## Limits

| What | Limit |
|---|---|
| Source | 48 KB, all files together; 16 files |
| Memory in one answer | 4096 bytes for `read` and for each entry of `memory`, and 16 entries |
| Output kept | 64 KB, then `cut` is true. `open` ends the program there, and `check` at 4 KB unless the request says otherwise |
| Time | `run` 5 s and a trial 3 s, unless the request says otherwise. A step 5 s |
| Requests | one at a time |

What a program finds different from a real computer:

- **Time jumps.** When a program sleeps, the machine moves its clock forward and
  does not wait. A sleep of ten seconds ends at once.
- **`rdtime` works. `rdcycle` and `rdinstret` do not:** they stop the program as
  illegal instructions, as they do on many Linux systems.
- **`getrandom` is not random.** The bytes are the same after each fresh start: never
  use them for a secret. Reading `/dev/urandom` is the same.
- **Nothing stays behind.** Processes that a program started end when it ends.

## Another emulator

To use another emulator, replace `vm.mjs`, `rvemu.*` and `machine.*`, and the tool
that saves the machine, `runtime/tools/mksnap.mjs`. `engine.mjs` uses only these
members of a `VM`. A test checks the list.

| Member | What it must do |
|---|---|
| `write`, `run` | Put a file in the guest; run a command there and give `status` and `out` |
| `debug` | Load a program and stop at its first instruction, with every register but `sp` 0 |
| `resume` | Run on. With `calls`, stop before the next system call |
| `step`, `stepNow` | One instruction: waiting if needed; without waiting |
| `follow` | Go on with what `resume`, `step` or `stepNow` could not finish. These give `stopped`, `waiting`, `running` or `ended` |
| `input`, `endInput`, `interrupt` | Type into the program, end its input, send it Ctrl+C |
| `abandon` | End a program that has not ended |
| `breathe`, `halt`, `hurry` | Let the page's messages in; when `halt` is true, throw `Stopped`; when `hurry` is true, `follow` gives `running` at once |
| `pc`, `reg`, `regs`, `setReg`, `setPc`, `fregs`, `setFregs`, `fflags`, `vectors` | Read and set registers and the place in the program; read and set the floating point registers, read the flags and the vector registers with `vl` and `vtype` (`null` while vectors are off) |
| `reservation`, `setReservation` | The address that the last `lr` reserved, all ones for none |
| `satp`, `physical`, `traps` | The page tables' register, real memory, and the traps of the last step |
| `paused`, `read`, `poke` | Whether the program is at an instruction; its memory. With `map`, `read` lets Linux put the page there first |
| `live`, `end`, `out`, `text`, `cut` | Whether a program is there, how it ended, what it printed (`out` as bytes) |
| `restore` | Go back to the saved machine |

## Another emulator without Linux

For a program without Linux, the engine makes a `Bare` with `Bare.create(factory, options)` and uses only these members.

| Member | What it must do |
|---|---|
| `load` | Fill the memory with left-over bytes from a seed, put each part of the program's `image` at its load address, and start again at its entry |
| `run` | Up to n instructions. Then `live` is false when the program ended, and `end` says how |
| `done` | End a run that did not end by itself: what the serial port holds goes out |
| `traps`, `csrs` | How many traps were taken; the machine's CSRs, `mtime`, `mtimecmp`, the instructions that ran and the test device's code |
| `pc`, `reg`, `regs`, `setReg`, `fregs`, `fflags`, `vectors` | As for a `VM` |
| `read`, `poke` | Its memory at 0x80000000 |
| `live`, `end`, `text`, `cut` | Whether a program is there, how it ended, what the serial port sent |
