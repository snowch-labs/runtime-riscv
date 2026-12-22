#!/bin/bash
# SPDX-License-Identifier: MIT
# Prints the kernel's expanded settings without what they note about programs on
# the build machine that this kernel does not use: Rust, pahole, and whether test
# programs link. So each machine makes the same source archive. The kernel's
# build looks for them again when it reads the file.
#
#   kernel-settings.sh FILE
set -euo pipefail
grep -q '^CONFIG_RISCV=y$' "$1" || { echo "not the settings of a RISC-V kernel: $1" >&2; exit 1; }
if grep -E '^CONFIG_(RUST|DEBUG_INFO_BTF)=y$' "$1" >&2; then echo "this kernel uses Rust or pahole, so their versions belong in the source" >&2; exit 1; fi
echo "# Left out by runtime/tools/kernel-settings.sh: RUSTC_*, RUST_IS_AVAILABLE, PAHOLE_* and CC_CAN_LINK*."
sed -E '/^(# )?CONFIG_(RUSTC_|RUST_IS_AVAILABLE|PAHOLE_|CC_CAN_LINK)/d' "$1"
