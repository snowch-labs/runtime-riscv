# The engine's interface

A lesson talks to the machine only through these requests. It never sees the
emulator, Linux or the saved machine. Another emulator can take the place of
TinyEMU by answering the same requests. `tests/engine.test.mjs` checks that this
page and the code agree.

| File | Knows about |
|---|---|
| `worker.mjs` | The address of the runtime's files. It passes requests to the engine, one at a time. |
| `engine.mjs` | Programs, source lines and registers. Not the emulator. |
| `vm.mjs` | TinyEMU and the saved machine. The only file to replace for another emulator, with `rvemu.*` and `machine.*`. |

## Messages

A page starts `worker.mjs` as a module worker and sends `{id, name, data}`. The
worker answers `{id, reply}` or `{id, error}`, where `error` is a text. While the
machine loads it also sends `{id, part}`, from 0 to 1. The first request starts
the machine if `start` was not sent.

## Requests

| Name | Data | Reply |
|---|---|---|
| `start` | none | `load`, `restore`: times in milliseconds |
| `build` | `source` | `ok`, `out`, `messages`; when it fails also `stage`: `assemble`, `link` or `size` |
| `run` | `limit` in milliseconds | a state |
| `step` | `restart`: true to begin again | a state, after one instruction |
| `trials` | `trials`, `limit`, `maxSteps` | a list of `regs`, `out`, `end`, `changed`, `steps`, one for each trial |
| `restore` | none | nothing. Puts the machine back as it was when it started |
| `exec` | `file`: the bytes of an RV64 Linux program, `limit` | `out`, `end`. For tests |

`messages` is a list of `line`, `kind` and `text`, in the assembler's or linker's
own words.

## A state

| Field | Meaning |
|---|---|
| `live` | the program has more to run |
| `line` | the source line that runs next, or 0 |
| `ran` | the line that just ran (`step` only) |
| `regs` | 32 numbers, `x0` to `x31`, as unsigned 64-bit BigInt. When the program is over: their values when it asked to exit |
| `changed` | the numbers of the registers that the step changed (`step` only) |
| `out`, `cut` | what the program printed; whether it was too long to keep |
| `end` | `null` while it runs, then `{status}`, `{signal}` or `{timeout: true}` |
| `exited` | it asked to exit, and did not crash |
| `crash` | after a crash: `line`, `past` (it ran past its last instruction) and `address` |

Every register but `sp` is 0 when a program starts. Linux leaves old values
there; the runtime clears them.

## Trials

Each trial runs the built program again with something changed:

- `{}` changes nothing;
- `{start: n}` fills every register but `sp` with other numbers first;
- `{change: {register, from, to}}` puts `to` in the register each time it becomes `from`;
- `{change: {any: true, from, to}}` does that for the first register that becomes `from`.
