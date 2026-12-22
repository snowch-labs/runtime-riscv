# SPDX-License-Identifier: MIT
# Follows tools/release/fixtures.py of snowch-labs/runtime-linux (MIT), its pull request 16.
"""Small fixtures for the release tool tests: a built runtime, source files, a policy and a site."""
import hashlib
import json
from pathlib import Path

import common
import inventory as inv
import make

VERSION = 'v0.1.0-rc.1'
TAG = 'runtime-riscv-' + VERSION
COMMIT = '1' * 40
SITE = {'runtime': 'runtime-riscv', 'version': VERSION, 'repository': 'snowch-labs/runtime-riscv',
        'origin': 'https://snowch-labs.github.io/', 'folder': 'runtime-riscv/',
        'report': 'https://example.invalid/report'}
STATE = b'\x1f\x8b machine bytes'
BUILT = {'rvemu.mjs': b'export default 1;\n', 'rvemu.wasm': b'\0asm', 'machine.json': b'{}', 'machine.gz': STATE}
KERNEL, TOOL = b'kernel source\n' * 10, b'tool source\n' * 10
SOURCES = {'linux.tar.xz': KERNEL, 'tool_1.dfsg.tar.xz': TOOL, 'own.tar.gz': b'own', 'BUILD.md': b'# Build\n'}
PAGE = ['frame.html', 'frame.mjs', 'download.mjs', 'sw.js', 'worker.mjs', 'engine.mjs', 'vm.mjs', 'offline-manifest.json']


def sha(data):
    return hashlib.sha256(data).hexdigest()


def pin(name, file, data):
    return {'name': name, 'version': '1', 'part': name + ' in the machine', 'file': file, 'url': 'https://example.invalid/' + file,
            'size': len(data), 'sha256': sha(data)}


PINS = {'sources': [pin('linux', 'linux.tar.xz', KERNEL), pin('tool', 'tool_1~dfsg.tar.xz', TOOL)]}
POLICY = {
    'about': 'test',
    'notices': ['index.html', 'SHA256SUMS', 'licences/*'],
    'sources': {'own.tar.gz': {'title': 'This project'}, 'BUILD.md': {'title': 'Steps'}},
    'components': [
        {'name': 'page', 'title': 'Page', 'licences': ['MIT'], 'files': PAGE, 'notices': ['licences/MIT.txt'],
         'source': ['own.tar.gz']},
        {'name': 'emulator', 'title': 'Emulator', 'licences': ['MIT'], 'files': ['rvemu.*'],
         'notices': ['licences/MIT.txt'], 'source': ['own.tar.gz', 'BUILD.md']},
        {'name': 'linux', 'title': 'Kernel <b>', 'statement': 'One patch & more', 'licences': ['GPL-2.0-only'],
         'files': ['machine.gz'], 'notices': ['licences/linux.txt', 'licences/GPL-2.0.txt'], 'source': ['linux.tar.xz', 'BUILD.md']},
        {'name': 'tool', 'title': 'Tool', 'licences': ['LGPL-2.1-or-later'], 'files': ['machine.gz'],
         'notices': ['licences/LGPL-2.1.txt'], 'source': ['tool_1.dfsg.tar.xz']},
        {'name': 'snapshot', 'title': 'Saved machine', 'includes': ['linux', 'tool'], 'licences': ['MIT'],
         'files': ['machine.gz', 'machine.json'], 'notices': ['licences/MIT.txt'], 'source': ['own.tar.gz']},
    ],
}
TEXTS = {'GPL-2.0-only': 'licences/GPL-2.0.txt', 'MIT': 'licences/MIT.txt', 'LGPL-2.1-or-later': 'licences/LGPL-2.1.txt'}
ROOT = {'LICENSE': b'MIT licence\n', 'licences/GPL-2.0.txt': b'GPL-2 text\n', 'licences/linux.txt': b'linux notice\n',
        'licences/LGPL-2.1.txt': b'LGPL text\n',
        'release/assets.json': json.dumps({'built': [{'file': n, 'size': len(b), 'sha256': hashlib.sha256(b).hexdigest()}
                                                     for n, b in BUILT.items()]}).encode()}
DIRECTIONS = (f'// runtime-riscv {VERSION}\n// Notices and source: https://snowch-labs.github.io/runtime-riscv/{VERSION}/index.html\n'
              f'// Release page: https://github.com/snowch-labs/runtime-riscv/releases/tag/{TAG}\n').encode()


def write(root, files):
    for name, data in files.items():
        path = Path(root)/name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
    return Path(root)


def policy(root, change=None):
    """inventory.policy() of the fixture. change edits the component list first."""
    data = json.loads(json.dumps(POLICY))
    if change:
        change(data)
    write(root, {'components.json': json.dumps(data).encode(), 'pins.json': json.dumps(PINS).encode(),
                 'licences.json': json.dumps({'about': 'test', 'texts': TEXTS}).encode()})
    return inv.policy(root/'components.json', root/'licences.json', root/'pins.json')


def made(tmp, commit=COMMIT, s=SITE):
    """Run make.py on the fixture. Return the output folder and the report."""
    report = make.make(write(tmp/'runtime', BUILT), write(tmp/'collected', SOURCES), VERSION, commit, sha(STATE),
                       len(STATE), tmp/'out', s, policy(tmp/'policy'), write(tmp/'root', ROOT))
    return tmp/'out', report


def folder(out):
    return out/'site'/'runtime-riscv'/VERSION
