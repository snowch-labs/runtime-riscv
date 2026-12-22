# Before the first release

From the two reviews of the first pull request. Tick a line in the pull request
that does it.

## Files on the release

- [ ] `inventory.json`
- [ ] `SHA256SUMS` over every page file and source file. Today it covers the source folder only.
- [ ] The offline archive, with `OFFLINE.md`
- [ ] Build and relinking instructions as a readable file of their own
- [x] Source for Emscripten's support code
- [ ] An attestation for every file, made before anything is public
- [ ] Check the file names. GitHub changes some characters in the names of release files, and Ubuntu's names have a `~`. The `.dsc` files and `SHA256SUMS` name the files as Ubuntu does.

## Files on the site

- [ ] The notices page, static HTML
- [ ] `frame.html` with its module, `sw.js`, `offline-manifest.json` (core set, notices first), `status.json` and the list of versions
- [ ] A comment at the top of each module with the addresses of the notices and of the release, and the same addresses in a file inside the guest

## Records in the repository

- [ ] `release/manifest.json`, `hosted.json`, `suspended.json`, `licences.json`, a component list and the list of known consumers
- [ ] Lasting addresses for the files from Ubuntu, whose archive removes old versions. Launchpad keeps them.

## Workflows

- [ ] Release, Pages, and a weekly check that every source file can still be fetched without signing in, also before Pages goes live
- [ ] A release build that stops on other tools or other bytes. `build.sh` stops on other tools unless `ALLOW_OTHER_TOOLS=1` is set, which the release workflow must not do. `node runtime/tools/assets.mjs --compare` fails on other bytes.
- [ ] The release build accepts only the reviewed snapshot, by its SHA-256

## Shared contract

- [ ] A decision for GCC's objects in this runtime, beside decision 44
- [ ] Decisions 24 and 45: add this build's source hosts
- [ ] Decision 25: allow a different set of source files for each runtime
- [ ] Snapshots: the text says that two captures never match. Here they do, so a release can rebuild and compare.
- [ ] The exception for a second emulator, with the accepted changes to its wording

## The runtime

- [ ] Compare compressed instructions, misaligned addresses and paging with QEMU. Paging needs QEMU's system mode.
- [ ] Typed input. The time a program waits for the learner must not count towards its limit.
- [ ] Try it on real phones, Safari, Firefox and with a screen reader

## Reviews

- [ ] The exact snapshot bytes, for licences
- [ ] The final candidate
