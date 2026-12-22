# Before the first release

From the reviews of the first pull request. Tick a line in the pull request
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
- [ ] The runtime is served from its own release. A course must not carry runtime files. State this in the README and in the shared contract.
- [ ] A comment at the top of each module with the addresses of the notices and of the release, and the same addresses in a file inside the guest

## Records in the repository

- [ ] `release/manifest.json`, `hosted.json`, `suspended.json`, `licences.json`, a component list and the list of known consumers
- [ ] Lasting addresses for the files from Ubuntu, whose archive removes old versions. Launchpad keeps them.

## Workflows

- [ ] The release is built from its tag on a clean machine
- [ ] The release workflow enforces the exact tool versions. It never sets `ALLOW_OTHER_TOOLS`, which the `qemu` check does.
- [ ] Release, Pages, and a weekly check that every source file can still be fetched without signing in, also before Pages goes live
- [ ] The release build stops on other bytes. `node runtime/tools/assets.mjs --compare` fails on other bytes.
- [ ] The release build accepts only the reviewed snapshot, by its SHA-256

## Shared contract

- [ ] A decision for GCC's objects in this runtime, beside decision 44
- [ ] Section 2 says "No other GCC code is linked into a shipped file". Limit that to `runtime-linux`, and add this runtime's rows to the licence table.
- [ ] Decisions 24 and 45: add this build's source hosts
- [ ] Decision 25: allow a different set of source files for each runtime
- [ ] Snapshots: the text says that two captures never match. Here they do, so a release can rebuild and compare.
- [ ] The exception for a second emulator, with the accepted changes to its wording. The same v64-only rule is in SE-1, CDG-38, MIG-4, RP-1, PLT-2, `AGENTS.md`, the shared README and `platform-design-brief.md`. Change every one, and check CDG-39 too. Change `conformance/rules.json` and the review history in the same pull request.

## The runtime

- [x] Compare compressed instructions and misaligned addresses with QEMU
- [ ] Compare paging with QEMU. It needs QEMU's system mode.
- [ ] Make `getrandom` quick: call it once in `runtime/tools/mksnap.mjs` before the machine is saved. This changes the snapshot, so do it with its next rebuild.
- [ ] Move the trial lesson pages to the new engine. They still use an older copy, without the time-limit fix and `stop`.
- [ ] Typed input. The time a program waits for the learner must not count towards its limit.
- [ ] Try it on real phones, Safari, Firefox and with a screen reader

## Reviews

- [ ] The exact snapshot bytes, for licences
- [ ] The final candidate
