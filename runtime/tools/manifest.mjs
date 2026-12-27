// SPDX-License-Identifier: MIT
// node manifest.mjs sources.json SOURCEDIR: writes BUILD.md there, a release file:
// where each source file comes from, and how to build and relink everything.
import fs from 'node:fs';
const [, , pins, dir] = process.argv;
const {sources} = JSON.parse(fs.readFileSync(pins));
// GitHub would replace the ~ in a release file's name, so the release has a dot there.
const asset = name => name.replaceAll('~', '.');
const renamed = sources.filter(row => asset(row.file) !== row.file);
const total = sources.reduce((sum, row) => sum + row.size, 0);
fs.writeFileSync(dir + '/BUILD.md', `# Build and relink the RISC-V runtime

Everything the page loads is made from the source files of the same release. You need Ubuntu 24.04 with the tools
that \`runtime/tools/versions.txt\` lists with their exact versions. The \`README.md\` inside
\`runtime-riscv-source.tar.gz\` says how to install them. The tools themselves are not here.

## Build

Download every source file of the release into one empty folder. Then:

\`\`\`sh
# Give Ubuntu's files their own names again. GitHub does not allow a ~ in a file name.
${renamed.map(row => `mv ${asset(row.file)} ${row.file}`).join('\n')}
tar xf runtime-riscv-source.tar.gz
mkdir runtime-riscv/downloads
mv *.tar.* *.dsc runtime-riscv/downloads/
cd runtime-riscv
runtime/build.sh
\`\`\`

The files are then in \`out/runtime\`. The same tools give the same bytes. When Ubuntu offers other versions of the
tools, the build stops. \`ALLOW_OTHER_TOOLS=1 runtime/build.sh\` goes on with them, and gives other bytes. On the site, each \`.mjs\` file and
\`sw.js\` starts with three more lines, which name the version and its source.

## Change and relink

Change what you like and run \`runtime/build.sh\` again. It compiles and links every program from source: the emulator,
Linux, BusyBox, musl, and binutils with its library parts. To change an archive's code, unpack the archive, change it,
pack it again under the same name in \`downloads\`, and put its new size and SHA-256 in \`runtime/sources.json\`.

The new files work in place of the old ones, in your own copy of the page. Take \`offline-manifest.json\` out of that
copy: it holds the old sizes and SHA-256, and the page would refuse the new files. Without it the page checks
\`machine.gz\` and \`rvemu.wasm\` against \`machine.json\`, which the build writes. Three things more to know:

- \`preview.py\` in the offline archive refuses changed files. Serve the folder with another web server on 127.0.0.1.
- If the browser kept or saved an earlier copy at the same address, remove that first: clear the data of that site.
- Saving for offline use needs \`offline-manifest.json\`. For that, put it back with the new sizes and SHA-256.

## The source files

| Name | Version | Licence | File | Bytes | SHA-256 | From | How it was checked |
|---|---|---|---|---|---|---|---|
${sources.map(r => `| ${r.name} | ${r.version} | ${r.licence} | \`${asset(r.file)}\` | ${r.size.toLocaleString('en')} | \`${r.sha256}\` | ${r.url} | ${r.confirmed} |`).join('\n')}

Beside them: \`runtime-riscv-source.tar.gz\`, this project's own source at the release's commit, and
\`gcc-objects.txt\`. \`SHA256SUMS\` on the release lists every file.

Each archive is the publisher's own file. \`runtime/tools/verify-sources.mjs\` repeats the checks in the last column.
Our patches are applied to TinyEMU. musl gets two fixes from its maintainers, for CVE-2026-107891 and CVE-2026-6042,
and binutils one, for CVE-2025-0840. They are in \`runtime/musl/patches/\` and \`runtime/binutils/patches/\` in
\`runtime-riscv-source.tar.gz\`. Nothing else is patched.

\`gcc-objects.txt\` lists the few GCC objects inside each program. Ubuntu's \`gcc-13\` and \`gcc-13-cross\` packages
built the compiler from the GCC archive above; their packaging and patches are the four \`gcc-13\` files. None of those
patches changes the source of the objects in the list.

Ubuntu's \`.dsc\` file names a wrapper archive, \`gcc-13_13.3.0.orig.tar.gz\`, which is not here. It holds this same GCC
archive, and newlib, which the RISC-V compiler does not use. So \`dpkg-source\` alone cannot unpack these files. To get
the source as Ubuntu built it, on Ubuntu 24.04 with \`quilt\`, \`autoconf\`, \`lsb-release\` and \`dpkg-dev\`, start in the
folder that holds the archives under their own names (\`downloads\` above):

\`\`\`sh
mkdir gcc-13-13.3.0 && cd gcc-13-13.3.0
cp ../gcc-13.3.0.tar.xz .
tar xf ../gcc-13_13.3.0-6ubuntu2~24.04.2.debian.tar.xz
make -f debian/rules unpack    # GCC's source, into src/
make -f debian/rules patch     # Ubuntu's patches
\`\`\`

The objects come from \`src/libgcc/\`. \`gcc-13-cross\` holds only the packaging that builds this source for RISC-V.

The four \`emscripten\` files are Ubuntu's source package, as published. \`rvemu.wasm\` holds parts of Emscripten's C library
(from musl), of compiler-rt and of dlmalloc, and \`rvemu.mjs\` is made from its JavaScript. All of that source is in the
package. Ubuntu ships the library parts ready-made. To make them again, on Ubuntu 24.04 with \`emscripten\` and
\`dpkg-dev\` installed, start in the same folder:

\`\`\`sh
dpkg-source -x emscripten_3.1.6~dfsg-7.dsc emscripten-source
(cd emscripten-source && python3 tools/create_dom_pk_codes.py)
sed "s#^EMSCRIPTEN_ROOT.*#EMSCRIPTEN_ROOT = '$PWD/emscripten-source'#; s/^FROZEN_CACHE.*/FROZEN_CACHE = False/" \\
  /usr/share/emscripten/.emscripten >emscripten-config
mkdir cache
export EM_CONFIG=$PWD/emscripten-config EM_CACHE=$PWD/cache
\`\`\`

Then run the \`emcc\` command in \`runtime/tinyemu/web/Makefile\` with \`python3 emscripten-source/emcc.py\` in place of
\`emcc\`. It builds the libraries into \`cache\` first. The result has the same bytes as the released files.
`);
console.log(`BUILD.md names ${sources.length} archives, ${total.toLocaleString('en')} bytes`);
