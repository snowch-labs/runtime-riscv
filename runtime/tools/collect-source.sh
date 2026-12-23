#!/bin/bash
# SPDX-License-Identifier: MIT
# Collects the complete corresponding source for the files in out/runtime into
# out/source: the pinned archives, this runtime's own source at the current
# commit, the list of GCC's objects, and BUILD.md. Each file gets the name it has
# on the release (tools/release/common.py, asset). It also checks the licence
# texts in git against the archives. Run after build.sh, on a clean commit.
#
#   collect-source.sh own   only this project's own files, for tests. Not a release.
set -euo pipefail
umask 022   # the source archive holds file modes
HERE=$(cd "$(dirname "$0")/.." && pwd); ROOT=$(dirname "$HERE")
B=${BUILD:-$ROOT/build}; D=${DOWNLOADS:-$ROOT/downloads}; OUT=${OUT:-$ROOT/out}
S=$OUT/source; L=$OUT/licences; own=${1:-}
[ -z "$own" ] || [ "$own" = own ] || { echo "usage: collect-source.sh [own]" >&2; exit 1; }
# The published compiler source must be the installed compiler's. No exception for a release.
[ -n "$own" ] || ALLOW_OTHER_TOOLS= "$HERE/tools/check-tools.sh"
rm -rf "$S" "$L"; mkdir -p "$S" "$L"

if [ -n "$(git -C "$ROOT" status --porcelain -- .)" ]; then echo "commit first" >&2; exit 1; fi

# Archives, each checked against its pin. Hard links save space here.
[ -n "$own" ] || node -e '
const {sources} = JSON.parse(require("fs").readFileSync(process.argv[1]));
for (const s of sources) console.log([s.sha256, s.file, s.url, s.lasting].join("\t"));' "$HERE/sources.json" |
while IFS=$'\t' read -r sum file url lasting; do
  "$HERE/tools/fetch.sh" "$D/$file" "$sum" "$url" ${lasting:+"$lasting"}
  ln "$D/$file" "$S/${file//\~/.}" 2>/dev/null || cp "$D/$file" "$S/${file//\~/.}"
done
# Our patches, front end, boot loader, helper, settings and scripts, and the settings as the builds expanded them.
# Git gives the group the right to write, and tar keeps that only when it runs as root. So say the modes here.
T=$(mktemp -d); (cd "$ROOT" && git -c tar.umask=022 archive --prefix=runtime-riscv/ HEAD .) | tar xf - -C "$T"
mkdir -p "$T/runtime-riscv/runtime/expanded"
"$HERE/tools/kernel-settings.sh" "$B/bin/kernel.config.full" >"$T/runtime-riscv/runtime/expanded/kernel.config.full"
cp "$B/bin/busybox.config.full" "$T/runtime-riscv/runtime/expanded/"
tar --sort=name --owner=0 --group=0 --numeric-owner --mtime=@1704067200 -C "$T" -cf - runtime-riscv | gzip -n9 >"$S/runtime-riscv-source.tar.gz"
rm -rf "$T"

if [ -z "$own" ]; then
# Licence texts and notices, from the archives themselves.
cp "$ROOT/LICENSE" "$L/MIT.txt"
cp "$B/src-tinyemu/MIT-LICENSE.txt" "$L/tinyemu-MIT.txt"
cp "$B/src-linux/COPYING" "$L/linux-COPYING.txt"
cp "$B/src-linux/LICENSES/preferred/GPL-2.0" "$L/GPL-2.0.txt"
cp "$B/src-linux/LICENSES/exceptions/Linux-syscall-note" "$L/Linux-syscall-note.txt"
cp "$B/src-busybox/LICENSE" "$L/busybox-LICENSE.txt"
cp "$B/src-binutils/COPYING3" "$L/GPL-3.0.txt"
cp "$B/src-binutils/libiberty/COPYING.LIB" "$L/LGPL-2.1.txt"; grep -q "Version 2.1, February 1999" "$L/LGPL-2.1.txt"
sed -n '/^ *Copyright notice:/,/jloup@gzip/p' "$B/src-binutils/zlib/README" >"$L/zlib.txt"; test -s "$L/zlib.txt"
# Two files under BSD terms that ask for their notice beside the programs. In
# binutils, xatexit.c has the same copyright line and names the same terms.
sed '/\*\//q' "$B/src-binutils/libiberty/bsearch_r.c" >"$L/libiberty-BSD.txt"
sed -n '/^\/\*-$/,/\*\//p' "$B/src-busybox/shell/ash.c" >"$L/busybox-ash-BSD.txt"
for n in libiberty busybox-ash; do grep -q "Regents of the University of California" "$L/$n-BSD.txt"; grep -q "SUCH DAMAGE" "$L/$n-BSD.txt"; done
cp "$B/src-musl/COPYRIGHT" "$L/musl-COPYRIGHT.txt"
tar xJOf "$D/gcc-13.3.0.tar.xz" gcc-13.3.0/COPYING.RUNTIME >"$L/GCC-exception-3.1.txt"
cp /usr/share/doc/emscripten/copyright "$L/emscripten-copyright.txt"
cp /usr/share/emscripten/system/lib/libc/musl/COPYRIGHT "$L/emscripten-musl-COPYRIGHT.txt"
{ cat /usr/share/common-licenses/Apache-2.0; echo; sed -n '/LLVM Exceptions to the Apache/,/^Files:/p' /usr/share/doc/llvm-15/copyright | sed '/^Files:/,$d;s/^ \.$//;s/^ //'; } >"$L/Apache-2.0-LLVM-exception.txt"

# The same texts are in git, in licences/. They must agree. MIT.txt is LICENSE itself.
diff -r -x MIT.txt "$L" "$ROOT/licences"
fi

# Which GCC objects each program really contains.
for m in init busybox as ld objdump; do
  sed -n '/^Linker script and memory map/,$p' "$B/bin/$m.map" | awk -v m=$m '
    /^ *(\.|COMMON)/ && match($0, /0x[0-9a-f]+ +0x[0-9a-f]+ +[^ ]*(libgcc\.a\([^)]*\)|crt(begin|end)[A-Za-z]*\.o)$/) { n=split(substr($0,RSTART),f," "); if (f[2] != "0x0") seen[f[3]]=1 }
    match($0, /^ +0x[0-9a-f]+ +0x[0-9a-f]+ +[^ ]*(libgcc\.a\([^)]*\)|crt(begin|end)[A-Za-z]*\.o)$/) { split($0,f," "); if (f[2] != "0x0") seen[f[3]]=1 }
    END { for (k in seen) { sub(".*/","",k); print m "\t" k } }'
done | sort >"$S/gcc-objects.txt"

node "$HERE/tools/manifest.mjs" "$HERE/sources.json" "$S"
du -sch --apparent-size "$S" | tail -1
