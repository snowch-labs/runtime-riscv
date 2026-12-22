# The files of a release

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

```sh
python3 -B -m unittest discover -s tools/release
```
