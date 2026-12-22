# Before the first release

From the reviews of the first pull request. Tick a line in the pull request
that does it.

## Files on the release

- [x] `inventory.json`
- [x] `SHA256SUMS` over every page file and source file
- [x] The offline archive, with `OFFLINE.md`
- [x] Build and relinking instructions as a readable file of their own
- [x] Source for Emscripten's support code
- [x] An attestation for every file, made before anything is public
- [x] File names that GitHub keeps. A `~` becomes a dot, and `BUILD.md` says how to change it back.

## Files on the site

- [x] The notices page, static HTML
- [x] `frame.html` with its module, and `sw.js`, which keeps the notices before any other file
- [x] `offline-manifest.json` (core set)
- [x] `status.json` and the list of versions
- [ ] The runtime is served from its own release. A course must not carry runtime files. The README says so. The shared contract must say it too.
- [x] A comment at the top of each module with the addresses of the notices and of the release
- [x] The same addresses in a file inside the guest

## Records in the repository

- [x] `licences.json` and a component list
- [x] `release/manifest.json`, `hosted.json`, `suspended.json` and the list of known consumers
- [ ] Lasting addresses for the files from Ubuntu, whose archive removes old versions. Launchpad keeps them. `sources.json` has the addresses. Nobody has fetched a file from one yet.

## Workflows

- [x] The release is built on a clean machine from the commit that its tag names
- [x] The release workflow enforces the exact tool versions. It never sets `ALLOW_OTHER_TOOLS`, which the `qemu` check does.
- [x] Release, Pages, and a weekly check that every source file can still be fetched without signing in, also before Pages goes live
- [x] The release build stops on other bytes. `node runtime/tools/assets.mjs --compare` fails on other bytes.
- [x] The release build accepts only the reviewed snapshot, by its SHA-256

The three workflows have run only in tests with a stand-in for GitHub. The first real run is the release itself.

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
- [x] Make `getrandom` quick
- [ ] Move the trial lesson pages to the new engine. They still use an older copy, without the time-limit fix and `stop`.
- [x] Typed input. The time a program waits for the learner does not count towards its limit.
- [ ] Try it on real phones, Safari, Firefox and with a screen reader

## Reviews

- [x] The exact snapshot bytes, for licences: `machine.gz` with SHA-256 `59ad2a37…`, in `release/assets.json`
- [ ] The final candidate
