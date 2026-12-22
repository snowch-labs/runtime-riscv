# The engine's interface

A lesson talks to the machine only through these requests. It never sees the
emulator, Linux or the saved machine. Another emulator can take the place of
TinyEMU by answering the same requests. `tests/engine.test.mjs` checks that this
page and the code agree.

| File | Knows about |
|---|---|
| `worker.mjs` | The address of the runtime's files. It passes requests to the engine, one at a time, and `stop` at once. |
| `engine.mjs` | Programs, source lines and registers. Not the emulator. |
| `vm.mjs` | TinyEMU and the saved machine. See "Another emulator". |

## Messages

A page starts `worker.mjs` as a module worker and sends `{id, name, data}`. The
worker answers `{id, reply}` or `{id, error}`, where `error` is a text. While the
machine loads it also sends `{id, part}`, from 0 to 1. The first request starts
the machine if `start` was not sent.

Requests wait for the one before them. `stop` does not wait.

## Requests

| Name | Data | Reply |
|---|---|---|
| `start` | none | `load`, `restore`: times in milliseconds |
| `build` | `source` | `ok`, `out`, `messages`; when it fails also `stage`: `assemble`, `link`, `size` or `stopped` |
| `run` | `limit` in milliseconds, 5000 if not given | a state |
| `step` | `restart`: true to begin again | a state, after one instruction |
| `trials` | `trials`, `limit`, `maxSteps` | a list of `regs`, `out`, `end`, `changed`, `steps`, one for each trial |
| `stop` | none | `stopped`: whether there was a request to end |
| `restore` | none | nothing. Puts the machine back as it was when it started |
| `exec` | `file`: the bytes of an RV64 Linux program, `limit` | `out`, `end`. For tests |

`messages` is a list of `line`, `kind` and `text`, in the assembler's or linker's
own words.

`run`, `step` and `trials` need a program that was built. After a failed or
stopped build they answer with an error, and the page must ask for a new build.

## Time and Stop

`limit` counts real time from the program's first instruction, over the whole
run. Getting the machine ready again after a program was cut off takes longer:
the reply can come up to about a second after the limit, and later on a busy
computer. A `limit` that is not a number, or is negative or endless, counts as not
given: there is always a limit.

After a crash, `run` runs the program again step by step to find the line. That is
outside the limit. With a limit of 5 seconds a reply came after 5.9. `stop` ends the
search too.

`stop` ends the request that is running, whatever it is. That request then gives
its own reply, in which `end` is `{stopped: true}` (for `build`, `stage` is
`stopped`). The built program is kept, so `run` and `step` work again at once. After a
stopped `build` there is no program, because the old one is not what was asked for.
Requests behind it still run. If nothing was running, `stopped` is false.

Programs cannot read typed input yet. When they can, the time a program waits for
the learner must not count towards `limit`.

## A state

| Field | Meaning |
|---|---|
| `live` | the program has more to run |
| `line` | the source line that runs next, or 0 |
| `ran` | the line that just ran (`step` only) |
| `regs` | 32 numbers, `x0` to `x31`, as unsigned 64-bit BigInt. When the program is over: their values when it asked to exit, or `null` if it never did |
| `changed` | the numbers of the registers that the step changed (`step` only) |
| `out`, `cut` | what the program printed; whether it was too long to keep |
| `end` | `null` while it runs, then `{status}`, `{signal}`, `{timeout: true}` or `{stopped: true}` |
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

## Limits

| What | Limit |
|---|---|
| Source | 48 KB |
| Output kept | 64 KB, then `cut` is true |
| Time | `run` 5 s and a trial 3 s, unless the request says otherwise. A step 5 s |
| Requests | one at a time |

What a program finds different from a real computer:

- **Time jumps.** When a program sleeps, the machine moves its clock forward and
  does not wait. A sleep of ten seconds ends at once.
- **`rdtime` works. `rdcycle` and `rdinstret` do not:** they stop the program as
  illegal instructions, as they do on many Linux systems.
- **`getrandom` is slow and not random.** The first call takes about 7.5 seconds of
  the machine's time, which is 13 seconds or more of real time, so a program with
  the usual limit is cut off. The bytes are the same after each fresh start: never
  use them for a secret. Reading `/dev/urandom` is the same. Later calls are quick.
- **Nothing stays behind.** Processes that a program started end when it ends.

## Another emulator

To use another emulator, replace `vm.mjs`, `rvemu.*` and `machine.*`, and the tool
that saves the machine, `runtime/tools/mksnap.mjs`. `engine.mjs` uses only these
members of a `VM`. A test checks the list.

| Member | What it must do |
|---|---|
| `write`, `run` | Put a file in the guest; run a command there and give `status` and `out` |
| `debug` | Load a program and stop at its first instruction, with every register but `sp` 0 |
| `resume` | Run on. With `calls`, stop before the next system call. Gives `stopped` or `ended` |
| `step`, `stepNow`, `settle` | One instruction: waiting if needed; without waiting; the rest of a step that `stepNow` could not finish |
| `abandon` | End a paused program |
| `finished` | Note how a program ended, or that its time ran out |
| `breathe`, `halt` | Let the page's messages in; when `halt` is true, throw `Stopped` |
| `pc`, `reg`, `regs`, `setReg` | Read and set registers |
| `live`, `end`, `text`, `cut` | Whether a program is paused, how it ended, what it printed |
| `restore` | Go back to the saved machine |
