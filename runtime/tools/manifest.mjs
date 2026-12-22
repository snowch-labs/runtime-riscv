// SPDX-License-Identifier: MIT
// node manifest.mjs sources.json SOURCEDIR: writes SOURCES.json and SOURCES.md there.
import {createHash} from 'node:crypto';
import fs from 'node:fs';
const [, , pins, dir] = process.argv;
const {sources} = JSON.parse(fs.readFileSync(pins));
const own = fs.readFileSync(dir + '/riscv-runtime-source.tar.gz');
const rows = [...sources, {name: 'riscv-runtime', version: 'this release', licence: 'MIT', verified: 'own', confirmed: 'Made from the tagged commit.', part: 'Our patches, boot loader, helper, page code, settings, build scripts and tests',
  file: 'riscv-runtime-source.tar.gz', url: null, size: own.length, sha256: createHash('sha256').update(own).digest('hex'), licences: ['MIT.txt']}]
  .map(({build, ...row}) => row);
for (const row of rows) if (fs.statSync(dir + '/' + row.file).size !== row.size) throw Error(row.file + ' has the wrong size');
const total = rows.reduce((sum, row) => sum + row.size, 0);
fs.writeFileSync(dir + '/SOURCES.json', JSON.stringify({total, sources: rows}, null, 2) + '\n');
fs.writeFileSync(dir + '/SOURCES.md', `# Source for the RISC-V runtime

The source of the files the page loads. Start with \`riscv-runtime-source.tar.gz\`: put the other archives in a
folder called \`downloads\` beside its \`runtime\` folder and run \`runtime/build.sh\`. The build also needs tools from
Ubuntu 24.04, such as the compiler. They are not here. \`runtime/tools/versions.txt\` in the same archive lists them with
their exact versions, and its \`README.md\` says how to install them.

| Name | Version | Licence | File | Bytes | SHA-256 | From | How it was checked |
|---|---|---|---|---|---|---|---|
${rows.map(r => `| ${r.name} | ${r.version} | ${r.licence} | \`${r.file}\` | ${r.size.toLocaleString('en')} | \`${r.sha256}\` | ${r.url ?? 'This project'} | ${r.confirmed} |`).join('\n')}

Total: ${total.toLocaleString('en')} bytes.

Each archive is the publisher's own file. \`runtime/tools/verify-sources.mjs\` repeats the checks in the last column.
Our patches are applied to TinyEMU only.

\`gcc-objects.txt\` lists the few GCC objects inside each program. Ubuntu's \`gcc-13\` and \`gcc-13-cross\` packages
built the compiler from the GCC archive above; their packaging and patches are the four \`gcc-13\` files. None of those
patches changes the source of the objects in the list.

Ubuntu's \`.dsc\` file names a wrapper archive, \`gcc-13_13.3.0.orig.tar.gz\`, which is not here. It holds this same GCC
archive, and newlib, which the RISC-V compiler does not use. So \`dpkg-source\` alone cannot unpack these files. To get
the source as Ubuntu built it, on Ubuntu 24.04 with \`quilt\`, \`autoconf\`, \`lsb-release\` and \`dpkg-dev\`:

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
\`dpkg-dev\` installed:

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
console.log(`${rows.length} files, ${total} bytes`);
