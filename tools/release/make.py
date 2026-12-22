# SPDX-License-Identifier: MIT
# Follows tools/release/make.py of snowch-labs/runtime-linux (MIT), its pull request 16.
"""Turn the built runtime and its source files into the release's files: Pages folder, source files, inventory, archive.

Inputs, each checked, failing closed:
- RUNTIME: the four files that runtime/build.sh made. For a release each one
  must have the reviewed bytes, which release/assets.json lists;
- SOURCES: the files that runtime/tools/collect-source.sh made, under their
  release names. Each publisher's archive must match runtime/sources.json;
- VERSION and COMMIT, the release commit;
- MACHINE_SHA256 and MACHINE_SIZE: the reviewed saved machine, machine.gz.

Output, a new folder:
- site/<folder><version>/: the version folder as Pages serves it, with
  SHA256SUMS, and offline-manifest.json written last (see offline_files.py);
- sources/: every source file, as release assets;
- release/: inventory.json, SHA256SUMS and the offline archive.

`folder` makes only site/, for tests in a browser. It needs only this
project's own files in SOURCES (collect-source.sh own). The size and SHA-256
of every other source file come from runtime/sources.json. It is not a release.

Usage: make.py release RUNTIME SOURCES VERSION COMMIT MACHINE_SHA256 MACHINE_SIZE OUTPUT
       make.py folder RUNTIME SOURCES VERSION COMMIT OUTPUT
"""
import json
from pathlib import Path
import shutil
import sys

import archive
import common
from common import require
import inventory as inv
import notices
import offline_files

STATE = 'machine.gz'


def machine(runtime, pin, size, root):
    """The built files are the reviewed ones: the machine by its pin, and all four by release/assets.json."""
    require(common.DIGEST.fullmatch(pin) and isinstance(size, int) and size > 0, 'Unexpected machine pin')
    state = Path(runtime)/STATE
    require(state.is_file() and state.stat().st_size == size and common.sha256_file(state) == pin,
            STATE + ' is not the reviewed one')
    listed = {r['file']: (r['size'], r['sha256']) for r in common.read_json(root/'release'/'assets.json')['built']}
    require(set(listed) == set(offline_files.BUILT) and listed[STATE] == (size, pin), 'Unexpected release/assets.json')
    for name, want in listed.items():
        path = Path(runtime)/name
        require(path.is_file() and (path.stat().st_size, common.sha256_file(path)) == want, name + ' is not the reviewed one')
    return dict(sha256=pin, size=size)


def digests(sources, policy_sources, pinned=False):
    """Source name -> (size, SHA-256), from the files. pinned: take the archives that are not there from their pins."""
    out = {}
    for name, spec in policy_sources.items():
        path = Path(sources)/name
        pin = spec.get('carried')
        if pin and pinned and not path.exists():
            out[name] = (pin['size'], pin['sha256'])
            continue
        require(path.is_file() and not path.is_symlink(), 'Missing source ' + name)
        out[name] = (path.stat().st_size, common.sha256_file(path))
        require(not pin or out[name] == (pin['size'], pin['sha256']), name + ' differs from its pin')
    return out


def folder(runtime, built, v, commit, output, s, p, root=common.ROOT):
    """Write the version folder under output/site. Return its path."""
    policy, texts = p
    out = Path(output)/'site'/common.pages_prefix(s, v)
    out.parent.mkdir(parents=True)
    offline_files.add(out, s, v, runtime, built, policy['sources'], archive.name(s, v), root)
    names = sorted(common.tree_files(out) + ['index.html', 'SHA256SUMS', offline_files.MANIFEST], key=common.by_parts)
    comps, kinds = inv.components(policy, texts, names)
    (out/'index.html').write_text(notices.page(s, v, commit, comps, texts, policy['sources'], built))
    common.write_sums(out)
    offline_files.manifest(out, s, v, kinds)
    return out


def start(v, commit, output, s, p):
    s = s or common.site()
    p = p or inv.policy()
    common.version(v, s['runtime'])
    require(v == s['version'], f"The machine names {s['version']} in its SOURCE.txt, not {v}")
    require(isinstance(commit, str) and common.COMMIT.fullmatch(commit), 'Unexpected commit')
    require(not Path(output).exists(), 'Output exists: ' + str(output))
    return s, p


def test_folder(runtime, sources, v, commit, output, s=None, p=None, root=common.ROOT):
    """Only the version folder, for tests."""
    s, p = start(v, commit, output, s, p)
    return folder(runtime, digests(sources, p[0]['sources'], pinned=True), v, commit, output, s, p, root)


def make(runtime, sources, v, commit, pin, size, output, s=None, p=None, root=common.ROOT):
    """s, p and root replace the real settings in tests with small fixtures."""
    s, p = start(v, commit, output, s, p)
    output = Path(output)
    reviewed = machine(runtime, pin, size, Path(root))
    present = sorted(x.name for x in Path(sources).iterdir())
    require(present == sorted(p[0]['sources']), f'Source files differ from the lists: {present}')
    built = digests(sources, p[0]['sources'])
    tree = folder(runtime, built, v, commit, output, s, p, root)
    out_sources = output/'sources'
    out_sources.mkdir()
    for name in built:
        shutil.copyfile(Path(sources)/name, out_sources/name)
    data, sums = inv.build(tree, out_sources, v, commit, s, p)
    offline_files.check(tree, data, s)
    release = output/'release'
    inventory_sha = inv.write(data, sums, release)
    offline = archive.build(tree, out_sources, release, release/archive.name(s, v), s)
    pages = [r['size'] for r in data['files'] if 'path' in r]
    report = dict(version=v, tag=common.tag(s, v), commit=commit, inventory_sha256=inventory_sha, machine=reviewed,
                  pages=dict(files=len(pages), bytes=sum(pages)),
                  release={**{n: list(x) for n, x in built.items()},
                           'inventory.json': [(release/'inventory.json').stat().st_size, inventory_sha],
                           'SHA256SUMS': [(release/'SHA256SUMS').stat().st_size, common.sha256_file(release/'SHA256SUMS')],
                           offline['name']: [offline['size'], offline['sha256']]})
    (output/'report.json').write_bytes(common.dumps(report))
    return report


if __name__ == '__main__':
    a = sys.argv[1:]
    if len(a) == 8 and a[0] == 'release':
        print(json.dumps(make(*a[1:6], int(a[6]), a[7]), indent=1))
    elif len(a) == 6 and a[0] == 'folder':
        print(test_folder(*a[1:]))
    else:
        sys.exit(__doc__)
