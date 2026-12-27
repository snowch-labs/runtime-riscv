#!/bin/bash
# SPDX-License-Identifier: MIT
# From the pinned source archives to the files the page loads.
#
#   runtime/build.sh            every step
#   runtime/build.sh STEP...    only these: fetch unpack firmware emulator headers
#                               musl kernel busybox binutils agent image snapshot
#   runtime/build.sh where      print the folders it would use, and do nothing
#
# Needs: Emscripten, a riscv64-linux-gnu GCC, node, fakeroot, cpio, bc, bison, flex.
# runtime/tools/versions.txt lists the versions. The build stops on other compilers.
set -euo pipefail
umask 022    # file modes are part of the guest's first files, and so of the saved machine
HERE=$(cd "$(dirname "$0")" && pwd -P); ROOT=$(dirname "$HERE")
B=${BUILD:-$ROOT/build}; D=${DOWNLOADS:-$ROOT/downloads}; OUT=${OUT:-$ROOT/out/runtime}
J=${JOBS:-$(nproc)}; X=riscv64-linux-gnu; RAM_MB=${RAM_MB:-32}
export SOURCE_DATE_EPOCH=1704067200 LC_ALL=C TZ=UTC
export KBUILD_BUILD_TIMESTAMP='Mon Jan  1 00:00:00 UTC 2024' KBUILD_BUILD_USER=build KBUILD_BUILD_HOST=runtime-riscv KBUILD_BUILD_VERSION=1
# Plain paths only: no "..", no links. The kernel's makefile resolves its own
# folder, so the mapping below misses any other spelling and the bytes change.
plain() { mkdir -p "$1"; (cd "$1" && pwd -P); }
B=$(plain "$B"); D=$(plain "$D"); OUT=$(plain "$OUT")
case $B in *[!A-Za-z0-9/._+~@-]*) echo "the build folder's path has a character that make or GCC cannot take: $B" >&2; exit 1;; esac
mkdir -p "$B/bin"
MUSL=$B/musl; MCC=$MUSL/bin/musl-gcc
MAP="-ffile-prefix-map=$B=/build"

field() { node -p "JSON.parse(require('fs').readFileSync('$HERE/sources.json')).sources.find(s=>s.name==='$1').$2"; }
run() { local log="$B/$1.log"; shift; "$@" >"$log" 2>&1 || { tail -30 "$log" >&2; echo "failed: $*; see $log" >&2; exit 1; }; }

# No file may name the folder it was built in. In a folder called /build there is nothing to tell apart.
no_paths() {
  local f real=$B/; [ "$B" != /build ] || real=$HERE/
  for f; do
    if grep -qaF -e "$real" -e "$HERE/" "$f"; then echo "$f names the build folder" >&2; exit 1; fi
  done
}
where() { printf 'build %s\ndownloads %s\nout %s\n' "$B" "$D" "$OUT"; }

fetch() {
  for n in tinyemu linux busybox binutils musl; do
    "$HERE/tools/fetch.sh" "$D/$(field $n file)" "$(field $n sha256)" "$(field $n url)"
  done
}
unpack() {
  for n in tinyemu linux busybox binutils musl; do
    rm -rf "$B/src-$n"; mkdir -p "$B/src-$n"
    tar xf "$D/$(field $n file)" -C "$B/src-$n" --strip-components=1
  done
  for p in "$HERE"/tinyemu/patches/*.patch; do patch -s -d "$B/src-tinyemu" -p1 <"$p"; done
  # The musl maintainers' fixes for CVE-2026-107891 (regcomp) and CVE-2026-6042 (iconv), not yet in a release.
  for p in "$HERE"/musl/patches/*.patch; do patch -s -d "$B/src-musl" -p1 <"$p"; done
  # The binutils maintainers' fix for CVE-2025-0840 (objdump), as Ubuntu applies it to 2.42.
  for p in "$HERE"/binutils/patches/*.patch; do patch -s -d "$B/src-binutils" -p1 <"$p"; done
  cp "$HERE"/tinyemu/web/* "$B/src-tinyemu/"
}
firmware() {
  $X-gcc -nostdlib -static -march=rv64g -mabi=lp64d -mcmodel=medany -Wl,--build-id=none,--no-warn-rwx-segments \
    -T "$HERE/firmware/fw.lds" -o "$B/fw.elf" "$HERE/firmware/fw.S"
  $X-objcopy -O binary "$B/fw.elf" "$B/fw.bin"
}
emulator() {
  rm -f "$B"/src-tinyemu/rvemu.*
  run emulator make -C "$B/src-tinyemu" -f Makefile rvemu.mjs
  cp "$B"/src-tinyemu/rvemu.{mjs,wasm} "$OUT/"; chmod 644 "$OUT"/rvemu.*
}
headers() {
  local o=$B/kernel-headers; run headers make -C "$B/src-linux" ARCH=riscv O="$o" headers
  mkdir -p "$MUSL"; (cd "$o/usr" && find include -name '*.h' -print0 | tar cf - --null -T -) | tar xf - -C "$MUSL"
}
musl() {
  cd "$B/src-musl"
  run musl-configure ./configure --target=riscv64 --prefix="$MUSL" --disable-shared --enable-wrapper=gcc CROSS_COMPILE=$X- CC=$X-gcc CFLAGS="-Os $MAP"
  run musl make -j"$J"; run musl-install make install; cd "$ROOT"
}
kernel() {
  local o=$B/kernel; mkdir -p "$o"
  run kernel-config make -C "$B/src-linux" ARCH=riscv CROSS_COMPILE=$X- O="$o" KCONFIG_ALLCONFIG="$HERE/guest/kernel.config" allnoconfig
  run kernel make -C "$B/src-linux" ARCH=riscv CROSS_COMPILE=$X- O="$o" KCFLAGS="$MAP" -j"$J" Image
  # The mapping must have worked, or the kernel holds other names and other bytes.
  grep -qaF /build/src-linux/init/main.c "$o/arch/riscv/boot/Image" || { echo "the path mapping missed the kernel: $MAP" >&2; exit 1; }
  cp "$o/arch/riscv/boot/Image" "$B/bin/Image"; cp "$o/.config" "$B/bin/kernel.config.full"
}
busybox() {
  local o=$B/busybox; rm -rf "$o"; mkdir -p "$o"
  run busybox-config make -C "$B/src-busybox" O="$o" KCONFIG_ALLCONFIG="$HERE/guest/busybox.config" allnoconfig
  run busybox make -C "$o" CC="$MCC -no-pie" AR=$X-ar STRIP=$X-strip EXTRA_CFLAGS="$MAP" -j"$J" busybox
  $X-strip -o "$B/bin/busybox" "$o/busybox"; cp "$o/.config" "$B/bin/busybox.config.full"; cp "$o/busybox_unstripped.map" "$B/bin/busybox.map"
}
binutils() {
  local o=$B/binutils h=riscv64-linux-musl d; rm -rf "$o"; mkdir -p "$o"; cd "$o"
  # Reproducible archives and no build paths in the programs.
  local cf="-O2 -ffunction-sections -fdata-sections -no-pie $MAP"
  run binutils-config "$B/src-binutils/configure" --build=x86_64-linux-gnu --host=$h --target=riscv64-linux-gnu --prefix=/usr \
    --disable-nls --disable-werror --disable-gdb --disable-gdbserver --disable-sim --disable-gprof --disable-gprofng \
    --disable-gold --disable-plugins --disable-shared --enable-static --without-zstd --without-debuginfod --disable-multilib \
    --disable-separate-code --enable-deterministic-archives \
    CC="$MCC" AR=$X-ar RANLIB=$X-ranlib STRIP=$X-strip NM=$X-nm CFLAGS="$cf" LDFLAGS="-static -no-pie"
  run binutils make -j"$J" all-binutils all-gas all-ld MAKEINFO=true
  for d in gas:as-new ld:ld-new binutils:objdump; do
    rm -f "${d%:*}/${d#*:}"
    run "link-${d#*:}" make -C "${d%:*}" "${d#*:}" MAKEINFO=true LDFLAGS="-all-static -no-pie -Wl,--gc-sections -Wl,--build-id=none -Wl,-Map=$o/${d#*:}.map"
    local n=${d#*:}; $X-strip -o "$B/bin/${n%-new}" "${d%:*}/$n"; cp "$o/$n.map" "$B/bin/${n%-new}.map"
  done
  cd "$ROOT"
}
agent() {
  # A high load address, so a breakpoint in the learner's program never matches the agent.
  "$MCC" -Os -static -no-pie $MAP -Wl,--build-id=none,-Ttext-segment=0x40000000 -Wl,-Map="$B/bin/init.map" -o "$B/bin/init" "$HERE/guest/agent.c"
  $X-strip "$B/bin/init"
}
image() {
  no_paths "$B/fw.bin" "$B"/bin/{Image,init,busybox,as,ld,objdump} "$OUT"/rvemu.{mjs,wasm}
  local r=$B/root; rm -rf "$r"; mkdir -p "$r"/{bin,sbin,dev,proc,sys,tmp,root,work,usr/bin,etc}
  cp "$B/bin/init" "$r/init"; cp "$B/bin/busybox" "$r/bin/"; cp "$B"/bin/{as,ld,objdump} "$r/usr/bin/"
  ln -s busybox "$r/bin/sh"
  # Anyone who has only the saved machine can find its source (runtime release contract, section 2).
  mkdir -p "$r/usr/share/doc/runtime-riscv"
  node "$HERE/tools/site.mjs" source >"$r/usr/share/doc/runtime-riscv/SOURCE.txt"
  find "$r" -exec touch -h -d @$SOURCE_DATE_EPOCH {} +
  (cd "$r"; find . | sort | fakeroot cpio -o -H newc -R 0:0 --reproducible --quiet) >"$B/bin/initramfs.cpio"
}
snapshot() { node "$HERE/tools/mksnap.mjs" "$B/fw.bin" "$B/bin/Image" "$B/bin/initramfs.cpio" "$OUT" "$RAM_MB"; }

steps=("$@"); [ $# -gt 0 ] || steps=(fetch unpack firmware emulator headers musl kernel busybox binutils agent image snapshot)
if [ "${steps[*]}" = where ]; then where; exit; fi
for s in "${steps[@]}"; do
  case $s in fetch|unpack) ;; *) [ -n "${checked:-}" ] || "$HERE/tools/check-tools.sh"; checked=1;; esac
  echo "== $s"; "$s"
done
