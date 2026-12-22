# What is still open

runtime-riscv v0.1.0-rc.1 is a prerelease. On 2026-12-22 the owner agreed to publish
it with these lines open. Remove a line in the pull request that does it. What had to
be done before the first prerelease is in this file's history.

## Before a course that uses it goes public

- The shared rules must allow this runtime:
  [pull request 69 of the shared repository](https://github.com/snowch-labs/course-and-lab-shared/pull/69).
  It has the exception for a second emulator, GCC's objects, this runtime's own lists of
  source files and build hosts, and the saved machine that is built again and compared.
- Try it on real phones, Safari, Firefox and with a screen reader. The course measures how
  fast it starts on a phone.

## Before v0.1.0

- A review of the final candidate, as published.
- Fetch the files from Ubuntu once from their lasting addresses on Launchpad. `sources.json`
  has the addresses. Ubuntu's archive removes old versions. Each release also holds these files itself.
- Compare paging with QEMU. It needs QEMU's system mode. No lesson teaches paging.
