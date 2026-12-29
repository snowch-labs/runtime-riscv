# runtime-riscv

A small RISC-V Linux system that runs in the browser. Courses use it to assemble,
run and step through RISC-V programs. The page gets registers, output and
messages. It does not see Linux or the emulator.

The newest prerelease is runtime-riscv v0.1.0-rc.6. A
[release](https://github.com/snowch-labs/runtime-riscv/releases) holds every file and its complete
source, and [the runtime's own site](https://snowch-labs.github.io/runtime-riscv/) serves it. A course
starts it from there. A course must not carry copies of these files, because each copy needs its
notices and its source beside it.

## What is inside

| Part | Version | Licence |
|---|---|---|
| TinyEMU, with our patches | 2019-12-21 | MIT |
| Boot loader, helper program, page code | this repository | MIT |
| Linux | 6.18.70 | GPL-2.0-only with the system call note |
| BusyBox | 1.37.0 | GPL-2.0-only; its shell also carries a BSD notice |
| GNU binutils: as, ld, objdump | 2.42, with one fix from its maintainers | GPL-3.0-or-later; parts from libiberty also LGPL (2.0 or 2.1, or later) and BSD; zlib under its own licence |
| musl | 1.2.6, with two fixes from its maintainers | MIT |
| GCC start-up code and helper routines | 13.3.0 | GPL-3.0-or-later with the Runtime Library Exception; parts LGPL-2.1-or-later with a linking exception |

The build adds small support routines from Emscripten 3.1.6 (MIT, NCSA,
Apache-2.0 with the LLVM exception, and public domain). The licence texts are in `LICENSE` and
`licences/`.

## What is where

| Path | What |
|---|---|
| `runtime/build.sh` | From the pinned archives to the files a page loads |
| `runtime/sources.json` | Every archive: address, size, SHA-256, and how it was checked |
| `runtime/tinyemu/` | Our patches, in order, and our front end for the browser |
| `runtime/firmware/`, `runtime/guest/` | Boot loader, helper program, kernel and BusyBox settings |
| `runtime/js/` | The page's side. [INTERFACE.md](runtime/js/INTERFACE.md) is what lessons rely on |
| `runtime/tools/` | Saves the machine, collects and checks sources, lists release files |
| `release/components.json`, `licences.json` | Every part: its files, licences, notices and source files |
| `release/assets.json` | The built files and their SHA-256 |
| `release/site.json` | The version, and where it is served |
| `release/manifest.json` | The next release, or `null` |
| `release/hosted.json`, `suspended.json`, `reasons.json`, `rights.json` | Which versions the site serves, and why others not |
| `release/consumers.json` | The courses that use this runtime |
| `tools/release/` | Makes, publishes and watches a release. See [its README](tools/release/README.md) |
| `tests/` | The tests of the engine and of the frame, a check in a browser, the comparison with QEMU, and checks of this repository |

No binary and no third-party archive is in git. They are release files.

## Build

On Ubuntu 24.04, with Node 22:

```sh
sudo apt-get install --no-install-recommends emscripten gcc-riscv64-linux-gnu qemu-user qemu-system-misc fakeroot cpio bc bison flex
runtime/build.sh
```

The result is in `out/runtime/`. The same tools give the same bytes each time.
`runtime/tools/versions.txt` lists the versions. The build stops when a compiler,
Emscripten or gzip package differs from the list, because a release publishes the
source of that exact compiler. For a test only, `ALLOW_OTHER_TOOLS=1` turns the
stop into a warning. To make the files of a release here, also run:

```sh
node runtime/tools/verify-sources.mjs    # check the archives with their publishers
node runtime/tools/assets.mjs            # update release/assets.json, then commit it
runtime/tools/collect-source.sh          # gather the source files, check the licence texts
```

## Test

```sh
node --test tests/tree.test.mjs tests/engine.test.mjs tests/worker.test.mjs tests/frame.test.mjs
python3 -B -m unittest discover -s tools/release
node tests/qemu/compare.mjs
node tests/qemu/bare.mjs                                       # needs qemu-system-riscv64
npm ci --prefix tests/browser                                  # once
runtime/tools/collect-source.sh own                            # needs a clean commit
python3 -B tools/release/make.py folder out/runtime out/source v0.1.0-rc.6 "$(git rev-parse HEAD)" made
CHROMIUM=/usr/bin/google-chrome node tests/browser/check.mjs made/site
```

The browser check uses the version folder that a release would serve, as a course
does: a first visit, a visit from kept files, one with no network, typed input, Stop, a
damaged copy, a withdrawn version, and files that are missing or do not come.

## The comparison with QEMU

TinyEMU has had no release since 2019, so this repository looks after it. The
safety net is a second emulator. `tests/qemu/compare.mjs` runs the same programs
on this runtime and on QEMU. After each tested instruction it compares every
register: `x0` to `x31`, `f0` to `f31` and `fcsr`. Groups that store to memory also
compare 5 KB of it, so a store to the wrong place shows. The vector groups store all 32
vector registers there after each case, and read `vl`, `vtype` and `vstart` into registers.
They run QEMU with vectors of 128 bits and Zbb, as the runtime has. **Any difference fails.**
The check `qemu` runs on every pull request, and `main` requires it.

QEMU is a second opinion, not the standard. When the two differ, read the RISC-V
manual to see which one is wrong.

### Compared today

| Group | What it covers |
|---|---|
| `integer-add` | add, sub, addi, lui, auipc and their 32-bit forms |
| `integer-logic` | and, or, xor, shifts, slt, their immediate and 32-bit forms |
| `memory` | loads and stores at aligned addresses, floating point ones too, with offsets from -2048 to 2047 |
| `branches` | the six branches, jal, jalr, near and as far as they reach |
| `atomics` | lr, sc and the nine amo instructions, on one hart |
| `fence` | fence and fence.i, with reserved fields set |
| `multiply` | multiply, divide and remainder |
| `single` | single precision: arithmetic, fused, compare, all rounding modes and flags |
| `double` | the same for double precision |
| `convert` | conversions and moves between integer, single and double |
| `float-status` | reads and writes of fcsr, frm and fflags |
| `compressed` | every 16-bit instruction but `c.ebreak`, with every offset and immediate, hints, jumps and branches over 9 to 12 distances each way up to their reach, and 32-bit instructions between them, across a page boundary too |
| `misaligned` | loads and stores of 2, 4 and 8 bytes at every address that is not a multiple of their size, across a page boundary too. `lr`, `sc` and the amo instructions must fail there; that is not compared |
| `mixed-integer` | random mixtures of integer instructions over all registers |
| `mixed-compressed` | random mixtures of 16-bit and 32-bit integer instructions |
| `mixed-float` | random mixtures of floating point instructions over all registers |
| `zbb` | Zbb: andn, orn, xnor, min, max, rotations, clz, ctz, cpop, their 32-bit forms, sext, zext.h, orc.b and rev8 |
| `vector-config` | vsetvli, vsetivli and vsetvl for every element size and group size, lengths, policies and illegal settings |
| `vector-arith` | the integer vector instructions, .vv, .vx and .vi, with and without a mask |
| `vector-other` | reductions, moves, merges, vid, vcpop, vfirst, mask logic and whole-register moves |
| `vector-memory` | unit-stride, strided, mask and whole-register loads and stores, and a loop over a list |

### Not compared yet

| Group | Why it matters |
|---|---|
| `paging` | Address translation, page faults, privilege modes and interrupts. These need QEMU's system mode |
| `counters` | cycle, time and instret. Their values differ by design |

To add a group, add an entry to `tests/qemu/groups.mjs` and a row above. A test
checks that the two agree. Add the group before a lesson depends on it.

### Without Linux

`tests/qemu/bare.mjs` runs programs for the machine without Linux (`machine: 'bare'`, see
INTERFACE.md) here and on `qemu-system-riscv64 -M virt -bios none`. Each program prints what it
found on the serial port: registers after arithmetic, CSRs, and `mcause`, `mepc` and `mtval` after
an `ecall`, an illegal instruction, load, store and fetch faults, and timer interrupts, also vectored.
Two set `mtime`, also back below `mtimecmp`, one sets a reserved `mtvec` mode, one copies `.data` from where `AT` loaded it, and two end with a loop or a fault, not
at the test device: for those only the output is compared. Otherwise the output and the status must be
the same. Two things differ on purpose and are not compared: this serial port
takes time to send a byte, and memory that the file does not fill holds left-over bytes, where
QEMU's loader clears it. QEMU also runs a few instructions on after the test device turns it off,
so each program waits there.

## For reviewers

A pull request can change the tests that it must pass, and one from a fork can do
that too. A green check says nothing about a change to the check itself. **A person
must read every change under `tests/` and `.github/`,** and ask why each changed or
removed case is right.

## Before a release

[RELEASE-TODO.md](RELEASE-TODO.md) lists what is still missing.

## Licence

The original work here is under the MIT licence, in `LICENSE`. Every other part
keeps its own licence. Each release will carry the complete source of every
part in the table, GCC's included, and of Emscripten, whose support code is in
`rvemu.wasm` and `rvemu.mjs`.

Where our own code comes from:

- The boot loader, the helper program, the browser front end, the page code, the
  build scripts and the tests were written for this repository.
- `frame.html`, `frame.mjs`, `sw.js`, `download.mjs` and `tests/frame.test.mjs` began as
  files of `snowch-labs/runtime-linux`, which is MIT too. Each one says so.
- The tools in `tools/release/` were ported from the same repository.
- The patches to TinyEMU were written for this repository too. They change
  TinyEMU's files and keep its MIT licence.
- The random numbers in `tests/qemu/groups.mjs` come from "mulberry32", a small
  public-domain generator.
