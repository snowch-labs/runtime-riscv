# SPDX-License-Identifier: MIT
# Ported from tools/release/offline_files.py of snowch-labs/runtime-linux (MIT), its pull request 16.
"""Make the version folder that Pages serves (contract section 3, "Offline copies").

make.py calls add() first and manifest() last, over the final folder:

- the page's modules and sw.js from runtime/js, and rvemu.mjs from the
  build, each with the directions comment of contract section 2,
  "Directions for third parties", put first;
- the other built files, byte for byte;
- frame.html, with the runtime's name and version, a link to the notices
  page, and the source files, the offline archive, the release page and the
  reporting route as plain links beside the save control;
- LICENSE and licences/, byte for byte;
- offline-manifest.json: path, size, SHA-256 and inventory kind of every
  file in the folder except itself. The kind lets the worker find the
  notice and licence rows, which it keeps before any other file (contract
  section 3, save rule 9). It cannot read inventory.json. This runtime has
  one set, core, which is every file.

The folder's SHA256SUMS is written before the manifest, so it lists every
file except itself and the manifest. The manifest lists SHA256SUMS. The
inventory has a row for both. The site's status.json is not in any version
folder, so neither list holds it.
"""
import hashlib
import html
import json
from pathlib import Path
import shutil

import common
from common import require

JS = common.ROOT/'runtime'/'js'
# The modules, and sw.js. Each starts with directions() (decision 29 of the contract).
SCRIPTS = ('frame.mjs', 'download.mjs', 'sw.js', 'worker.mjs', 'engine.mjs', 'vm.mjs')
BUILT = ('rvemu.mjs', 'rvemu.wasm', 'machine.json', 'machine.gz')
DIRECTED = (*SCRIPTS, 'rvemu.mjs')
FRAME = 'frame.html'
MANIFEST = 'offline-manifest.json'
PLACEHOLDERS = ('runtime', 'version', 'sources', 'archive', 'release', 'report')
SETS = {'core': {'title': 'Everything'}}


def e(text):
    return html.escape(str(text), quote=True)


def frame(template, s, v, built, policy_sources, archive_name):
    """Fill frame.html. built: source name -> (size, SHA-256)."""
    require(set(built) == set(policy_sources), 'Source files differ from components.json')
    rows = []
    for name in policy_sources:
        size, pin = built[name]
        rows.append(f'<li><a href="{e(common.download(s, v, name))}" target="_blank" rel="noopener">{e(name)}</a>: '
                    f'{size:,} bytes, SHA-256 <code>{e(pin)}</code>.</li>')
    values = dict(runtime=e(s['runtime']), version=e(v), sources='\n'.join(rows),
                  archive=e(common.download(s, v, archive_name)), release=e(common.release_page(s, v)),
                  report=e(s['report']))
    out = template
    for key in PLACEHOLDERS:
        require(out.count('{{' + key + '}}') >= 1, 'frame.html lacks {{' + key + '}}')
        out = out.replace('{{' + key + '}}', values[key])
    require('{{' not in out and '}}' not in out, 'Unknown placeholder in frame.html')
    return out


def directions(s, v):
    """The comment that starts each module in DIRECTED: the notices page and the release page."""
    return (f"// {s['runtime']} {v}\n"
            f"// Notices and source: {common.base(s, v)}index.html\n"
            f"// Release page: https://github.com/{s['repository']}/releases/tag/{common.tag(s, v)}\n")


def add(folder, s, v, runtime, built, policy_sources, archive_name, root=common.ROOT):
    """Write every file but the notices page, SHA256SUMS and the manifest. runtime: what runtime/build.sh made."""
    folder, runtime = Path(folder), Path(runtime)
    folder.mkdir(parents=True)
    names = sorted(x.name for x in runtime.iterdir())
    require(names == sorted(BUILT), f'Unexpected files in the build: {names}')
    head = directions(s, v).encode()
    for source, items in ((JS, SCRIPTS), (runtime, BUILT)):
        for name in items:
            data = (source/name).read_bytes()
            (folder/name).write_bytes(head + data if name in DIRECTED else data)
    (folder/FRAME).write_text(frame((JS/FRAME).read_text(), s, v, built, policy_sources, archive_name))
    shutil.copytree(root/'licences', folder/'licences')
    shutil.copyfile(root/'LICENSE', folder/'licences'/'MIT.txt')


def rows(folder, kinds):
    folder = Path(folder)
    names = [n for n in common.tree_files(folder) if n != MANIFEST]
    require(all(n in kinds for n in names), 'A file has no inventory kind')
    return [dict(path=n, size=(folder/n).stat().st_size, sha256=common.sha256_file(folder/n), kind=kinds[n])
            for n in names]


def manifest(folder, s, v, kinds):
    """Write offline-manifest.json over the final folder. Return its SHA-256.

    kinds: name -> inventory kind, as inventory.components() gives it."""
    folder = Path(folder)
    require(not (folder/MANIFEST).exists(), MANIFEST + ' exists')
    data = common.dumps(dict(runtime=s['runtime'], version=v, files=rows(folder, kinds), sets=SETS))
    (folder/MANIFEST).write_bytes(data)
    return hashlib.sha256(data).hexdigest()


def check(folder, inventory, s):
    """Rule 8 and the manifest's rows: every Pages row but its own, every notice and licence row among them."""
    folder = Path(folder)
    v = inventory['version']
    prefix = common.pages_prefix(s, v)
    data = json.loads((folder/MANIFEST).read_bytes())
    require(set(data) == {'runtime', 'version', 'files', 'sets'} and data['runtime'] == s['runtime']
            and data['version'] == v, 'Unexpected ' + MANIFEST)
    require(data['sets'] == SETS, 'Unexpected sets in ' + MANIFEST)
    listed = {r['path']: (r['size'], r['sha256'], r['kind']) for r in data['files']}
    require(len(listed) == len(data['files']), 'Repeated row in ' + MANIFEST)
    pages = {r['path'][len(prefix):]: r for r in inventory['files'] if 'path' in r}
    require(MANIFEST in pages, 'The inventory has no row for ' + MANIFEST)
    want = {n: (r['size'], r['sha256'], r['kind']) for n, r in pages.items() if n != MANIFEST}
    require(listed == want, MANIFEST + ' differs from the inventory\'s Pages rows')
    missing = [n for n, r in pages.items() if r['kind'] in ('notice', 'licence') and n not in listed]
    require(not missing, 'Rule 8: ' + MANIFEST + ' lacks notice or licence files: ' + ', '.join(missing[:5]))
    require(all(n in pages for n in (*SCRIPTS, *BUILT, FRAME)), 'The version folder lacks a file')
    lacking = [n for n in DIRECTED if not (folder/n).read_bytes().startswith(directions(s, v).encode())]
    require(not lacking, 'Section 2, "Directions for third parties": no directions comment first in '
            + ', '.join(lacking))
    return len(listed)
