# What is still open

runtime-riscv v0.1.0-rc.1 to v0.1.0-rc.6 are prereleases. On 2026-12-22 the owner agreed
to publish the first one with these lines open. Remove a line in the pull request that does it. What had to
be done before the first prerelease is in this file's history.

## Before a course that uses it goes public

- Try it on real phones, Safari, Firefox and with a screen reader. The course measures how
  fast it starts on a phone.

## Before v0.1.0

- A review of the final candidate, as published.
- Fetch the files from Ubuntu once from their lasting addresses on Launchpad. `sources.json`
  has the addresses. Ubuntu's archive removes old versions. Each release also holds these files itself.
- Compare paging with QEMU. It needs QEMU's system mode. Since v0.1.0-rc.6 a lesson shows the page tables
  (`translate`). The engine tests check its walk against the processor's own, but not against QEMU.
