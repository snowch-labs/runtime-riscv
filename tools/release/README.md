# Releases

`make.py` turns the built runtime and its source files into the files of one release, as
section 2 of the
[runtime release contract](https://github.com/snowch-labs/course-and-lab-shared/blob/main/docs/design/runtime-release-contract.md)
asks. It writes only into its output folder.

```sh
runtime/build.sh
runtime/tools/collect-source.sh
python3 -B tools/release/make.py release out/runtime out/source VERSION COMMIT MACHINE_SHA256 MACHINE_SIZE OUTPUT
```

`MACHINE_SHA256` and `MACHINE_SIZE` are those of the reviewed `machine.gz`. Any other
machine stops it. So does a source archive that is not the one in `runtime/sources.json`.

| Output | What |
|---|---|
| `site/runtime-riscv/<version>/` | The version folder as Pages serves it |
| `sources/` | Every source file |
| `release/` | `inventory.json`, `SHA256SUMS` and the offline archive |

In the version folder, `index.html` is the notices page: each part with its files, licences
and source files. It is static. `offline-manifest.json` lists every other file, so that the
frame can keep and check them. Each module, and `sw.js`, starts with a comment that gives
the addresses of the notices and of the release.

The offline archive holds all of it in one folder, with `OFFLINE.md`, a start page and a
small preview server. The same inputs give the same bytes.

`release/components.json` says what each part is. The build fails when a served file is in
no part, a licence has no text, a pattern matches nothing or a source file is missing.
**This list is a starting point. The licensing review confirms it.**

A release's file name cannot hold a `~`: GitHub changes it. `common.asset()` puts a dot
there, and `BUILD.md`, which is on the release too, says how to change it back.

`make.py folder` makes only the version folder, for the browser check. It takes the size
and SHA-256 of the publishers' archives from `runtime/sources.json`.

These tools were ported from
[runtime-linux](https://github.com/snowch-labs/runtime-linux). Two things differ. There is
no step that carries a captured machine: this runtime's machine is built again each time and
compared. And rule 7 of the contract, on files carried over from an earlier release, has
nothing to check, because every release builds every file from the source beside it.

## Publish a release

**Merging a reviewed pull request is the approval.** Nobody dispatches or uploads anything.

1. In a pull request, set the version in `release/site.json`. Run `runtime/build.sh`, and then
   `node runtime/tools/assets.mjs`, which writes `release/assets.json`. The saved machine holds its
   own version and address, so each release has a new one, and it needs a licensing look. Write the
   notes, and name the release in `release/manifest.json`:

   ```json
   {"version": "v0.1.0-rc.1", "title": "RISC-V Linux runtime v0.1.0-rc.1", "notes": "notes/v0.1.0-rc.1.md",
    "expect": {"snapshot": {"sha256": "...", "size": 0}}}
   ```

   `expect.snapshot` is the reviewed `machine.gz`, as in `release/assets.json`. `preflight` compares it, and the version,
   and `qemu` then fails unless its build gave exactly the listed bytes.
2. After the merge, `release.yml` waits for the checks of `main`. It builds everything on a clean
   machine with the exact tools in `runtime/tools/versions.txt`, and stops on any other byte. It attests
   every file, publishes binaries and source together as a prerelease, and downloads each file
   again without signing in. If a download is wrong, it removes the offline archive, never a source file.
3. In a second pull request, add the version to `release/hosted.json` and set
   `release/manifest.json` back to `null`. Look again after the branch took in `main`: git then keeps the old
   manifest without a conflict, and `preflight` refuses it. After the merge, `pages.yml` checks every source file
   again, and then serves the version. At most two versions are served. Between the two merges the
   site says that the version is not hosted yet.

When Ubuntu offers a newer compiler, step 2 stops with "Install the pinned versions". Then a new
round is needed: new versions, the new compiler's source, a new machine and its review.

## Take a version down

Run `pages.yml` by hand and name the version. Only the site changes: the release and its source stay.
**See that the run ends green.** A newer deploy that waits at the same moment can cancel it. If the run is
cancelled or red, start a new one. Then record the takedown in `release/suspended.json` in a pull request,
before you merge anything else.

A takedown only takes down. It serves what the site serves at that time, without the versions you name. A change of
`hosted.json` that is merged but not deployed yet waits for its own deploy, which asks the consumers and checks every source file.

Pages can serve an old `status.json` for 10 to 15 minutes. So a deploy also reads which takedowns
GitHub lists for the last 30 minutes, from the names of their runs. It looks at that, at the live site and at
the head of `main` when it plans, after the build, and right before it goes live. **It stops, red, when `main`
has moved on or when it would bring a version back.** That is meant: do not run it again. A run that
takes a version down goes on when `main` moves, unless a pull request changed meanwhile what else is to be served, or another
deploy changed the site. Then it stops too: start a new one. An old one cannot be run again. If you take a version down within
15 minutes of another deploy, look at the site afterwards: Pages may still have told the takedown what it served before.

A new head of `main` is deployed only after its `Checks` and `Release` runs pass. If one of them hangs or is red, a
deploy that you need waits, and nothing tries again by itself: run that one again, or fix `main`. Taking a version down by
hand works meanwhile.

To bring a version back, take it out of `suspended.json` in a pull request, an hour or more after the takedown.

## The hosting check

`weekly.yml` fetches every source file of every release, and every file that the site serves,
each week from Wednesday 10:00 UTC, and every few hours while something is wrong: it asks for a run each hour, and
GitHub starts one every 4 to 8 hours. It opens an issue, and closes it when all is well
again. It takes a version down at once when a file is missing or has other bytes.

Passing faults take a version down only after 24 hours of failed checks of that version, one after the other. The issue's
body keeps since when, in a hidden last line. Leave that line as it is: without it, the hours start again. They also start again
when no check ran for 12 hours. When two such issues are open, the check goes on with the oldest, and a check that passes
closes both. A suspension that is not recorded has an issue of its own, "Record a suspension".

When GitHub refuses a read or a write, the report tries again for about a minute. A check is done only when its report
has ended. After a report that failed, the next scheduled run checks again. To check again, start a new run. Do not run
an old report again.

**GitHub stops scheduled workflows in a public repository after 60 days without activity.** The check
then no longer runs, and nothing here can notice. To start it again, open
[the workflow's page](https://github.com/snowch-labs/runtime-riscv/actions/workflows/weekly.yml) and choose
"Enable workflow".

## The tools

| File | What |
|---|---|
| `make.py` | The files of a release, with `inventory.py`, `notices.py`, `offline_files.py`, `archive.py`, `common.py` |
| `pipeline.py` | The jobs of `release.yml` |
| `hosting.py` | The jobs of `pages.yml`, and the hosting check |
| `watch.py` | What the hosting check does with its result |
| `fetch.py` | Downloads without signing in, only from GitHub's hosts |
| `release_state.py` | The form of the state files in `release/` |

```sh
python3 -B -m unittest discover -s tools/release
```

The tests use a stand-in for GitHub. They cannot prove a real release, attestation or deploy.
