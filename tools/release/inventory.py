# SPDX-License-Identifier: MIT
# Ported from tools/release/inventory.py of snowch-labs/runtime-linux (MIT), its pull request 16.
"""Build and check the release inventory and SHA256SUMS (runtime release contract, section 2).

inventory.json lists every Pages file of the version (path, size, SHA-256,
kind) and every source file on the release (URL, size, SHA-256), and every
component with its licences, notice files and source files. SHA256SUMS
holds exactly the same rows. A course pins the SHA-256 of inventory.json.

build() reads release/components.json, release/licences.json and
runtime/sources.json and fails closed on any rule of section 2. check()
checks a finished inventory by the same rules without the policy files, so a
published one can be checked again. Rule 7 is about files carried over from
an earlier release. Here a release builds every file again from the source
files beside it and carries nothing over.

Usage:
  inventory.py build TREE SOURCES VERSION COMMIT OUTPUT
    TREE     the version folder as Pages will serve it
    SOURCES  a folder holding exactly the release's source files
    OUTPUT   a new folder for inventory.json and SHA256SUMS
  inventory.py check INVENTORY SHA256SUMS [TREE [SOURCES]]
"""
import json
from pathlib import Path
import re
import sys

import common
from common import require

POLICY = common.ROOT/'release'/'components.json'
LICENCES = common.ROOT/'release'/'licences.json'
PINS = common.ROOT/'runtime'/'sources.json'
KINDS = ('runtime', 'notice', 'licence', 'source')
COMPONENT_KEYS = {'name', 'title', 'licences', 'files', 'notices', 'source'}
COMPONENT_EXTRA = {'statement', 'includes'}
NAME = re.compile('[a-z][a-z0-9-]*')
IDENTIFIER = re.compile('[A-Za-z0-9][A-Za-z0-9.+-]*')


def pattern(glob):
    """A glob as a regex. * stays inside one folder, ** crosses folders."""
    common.safe(glob.replace('**', 'x').replace('*', 'x'))
    parts = []
    for i, piece in enumerate(glob.split('**')):
        if i:
            parts.append('.+')
        parts.append('[^/]*'.join(re.escape(p) for p in piece.split('*')))
    return re.compile(''.join(parts))


def expand(globs, names, what):
    found = []
    for glob in globs:
        rx = pattern(glob)
        hits = [n for n in names if rx.fullmatch(n)]
        require(hits, f'{what}: {glob} matches no file')
        found += [h for h in hits if h not in found]
    return found


def strings(value, what, form=None):
    require(isinstance(value, list) and all(isinstance(v, str) and v for v in value)
            and len(value) == len(set(value)), 'Unexpected ' + what)
    if form:
        require(all(form.fullmatch(v) for v in value), 'Unexpected ' + what)
    return value


def pinned(path=PINS):
    """The publishers' archives in runtime/sources.json, as rows of the policy's sources."""
    out = {}
    for row in common.read_json(path)['sources']:
        name = common.asset(row['file'])
        require(name not in out, 'Two source files are called ' + name)
        out[name] = dict(title=f"{row['name']} {row['version']}. {row['part']}",
                         carried={'from': row['url'], 'size': row['size'], 'sha256': row['sha256']})
        if name != row['file']:
            out[name]['original'] = row['file']
    return out


def policy(components=POLICY, licences=LICENCES, pins=PINS):
    """Read and check the policy files. components.json lists this project's own source files, and
    runtime/sources.json the publishers' archives."""
    p = common.read_json(components)
    require(isinstance(p, dict) and isinstance(p.get('sources'), dict), 'Unexpected components.json')
    archives = pinned(pins)
    require(not set(archives) & set(p['sources']), 'A source file is in both lists')
    p['sources'] = {**p['sources'], **archives}
    require(set(p) == {'about', 'notices', 'sources', 'components'}, 'Unexpected components.json')
    strings(p['notices'], 'notice patterns')
    sources = p['sources']
    require(isinstance(sources, dict) and sources, 'Unexpected sources')
    for name, spec in sources.items():
        require(common.ASSET.fullmatch(name), 'Unexpected source name ' + name)
        require(isinstance(spec, dict) and 'title' in spec and set(spec) <= {'title', 'carried', 'original'},
                'Unexpected source ' + name)
        if 'carried' in spec:
            c = spec['carried']
            require(isinstance(c, dict) and set(c) == {'from', 'size', 'sha256'} and type(c['size']) is int
                    and c['size'] > 0 and common.DIGEST.fullmatch(c['sha256']), 'Unexpected carried pin ' + name)
    names = []
    for c in p['components']:
        require(isinstance(c, dict) and COMPONENT_KEYS <= set(c) <= COMPONENT_KEYS | COMPONENT_EXTRA,
                'Unexpected component fields')
        require(NAME.fullmatch(c['name']) and c['name'] not in names, 'Unexpected component name')
        names.append(c['name'])
        strings(c['licences'], c['name'] + ' licences', IDENTIFIER)
        strings(c['files'], c['name'] + ' files')
        strings(c['notices'], c['name'] + ' notices')
        strings(c['source'], c['name'] + ' source')
        require(c['files'], c['name'] + ' lists no files')
        require(all(s in sources for s in c['source']), c['name'] + ' names an unknown source file')
    for c in p['components']:
        for other in strings(c.get('includes', []), c['name'] + ' includes'):
            require(other in names and other != c['name'], c['name'] + ' includes an unknown component')
            require(not dict((x['name'], x) for x in p['components'])[other].get('includes'),
                    'An included component may not include others')
    texts = common.read_json(licences)
    require(isinstance(texts, dict) and set(texts) == {'about', 'texts'} and isinstance(texts['texts'], dict),
            'Unexpected licences.json')
    for key, value in texts['texts'].items():
        require(IDENTIFIER.fullmatch(key) and isinstance(value, str), 'Unexpected licence entry ' + key)
        common.safe(value)
    return p, texts['texts']


def classify(name, notice_rx, licence_paths):
    if name in licence_paths:
        return 'licence'
    if any(rx.fullmatch(name) for rx in notice_rx):
        return 'notice'
    return 'runtime'


def components(p, texts, names):
    """Expand every component against the version folder's file names. Return (rows, kinds)."""
    notice_rx = [pattern(g) for g in p['notices']]
    licence_paths = set(texts.values())
    kinds = {n: classify(n, notice_rx, licence_paths) for n in names}
    by_name = {}
    for c in p['components']:
        files = expand(c['files'], names, c['name'])
        bad = [f for f in files if kinds[f] != 'runtime']
        require(not bad, f"{c['name']} lists files that are not runtime files: {bad}")
        notices = expand(c['notices'], names, c['name'] + ' notices')
        bad = [f for f in notices if kinds[f] not in ('notice', 'licence')]
        require(not bad, f"{c['name']} lists notices that are not notice files: {bad}")
        by_name[c['name']] = dict(name=c['name'], title=c['title'], licences=list(c['licences']),
                                  files=files, notices=notices, source=list(c['source']))
        if 'statement' in c:
            by_name[c['name']]['statement'] = c['statement']
    for c in p['components']:
        if c.get('includes'):
            row = by_name[c['name']]
            row['includes'] = list(c['includes'])
            for other in c['includes']:
                for key in ('licences', 'notices', 'source'):
                    row[key] += [v for v in by_name[other][key] if v not in row[key]]
    return [by_name[c['name']] for c in p['components']], kinds


def build(tree, sources, v, commit, s=None, p=None):
    """Return (inventory, SHA256SUMS text) for a finished version folder and its source files."""
    s = s or common.site()
    p, texts = p or policy()
    tree, sources = Path(tree), Path(sources)
    common.version(v, s['runtime'])
    require(isinstance(commit, str) and common.COMMIT.fullmatch(commit), 'Unexpected commit')
    names = common.tree_files(tree)
    prefix = common.pages_prefix(s, v)
    common.no_folder_clash(prefix + n for n in names)
    rows, kinds = components(p, texts, names)
    files = []
    total = 0
    for n in names:
        size = (tree/n).stat().st_size
        total += size
        files.append(dict(path=prefix + n, size=size, sha256=common.sha256_file(tree/n), kind=kinds[n]))
    require(total < common.SITE_LIMIT, 'The version folder exceeds the Pages limit')
    present = sorted(x.name for x in sources.iterdir())
    require(present == sorted(p['sources']), f'Source files differ from components.json: {present}')
    for name, spec in p['sources'].items():
        path = sources/name
        require(path.is_file() and not path.is_symlink(), 'Missing source ' + name)
        size, pin = path.stat().st_size, common.sha256_file(path)
        require(size > 0, 'Empty source ' + name)
        if 'carried' in spec:
            require((size, pin) == (spec['carried']['size'], spec['carried']['sha256']),
                    f'{name} differs from the carried pin')
        files.append(dict(url=common.download(s, v, name), size=size, sha256=pin, kind='source'))
    urls = {name: common.download(s, v, name) for name in p['sources']}
    used = sorted({i for c in rows for i in c['licences']})
    missing = [i for i in used if i not in texts]
    require(not missing, 'No licence text for ' + ', '.join(missing))
    for c in rows:
        c['files'] = [prefix + f for f in c['files']]
        c['notices'] = [prefix + f for f in c['notices']]
        c['source'] = [urls[x] for x in c['source']]
    inventory = dict(runtime=s['runtime'], version=v, tag=common.tag(s, v), commit=commit, files=files,
                     components=rows, licences={i: prefix + texts[i] for i in used})
    sums = check(inventory, s=s)
    return inventory, sums


def check(inventory, sums=None, tree=None, sources=None, s=None):
    """Check an inventory by the rules of section 2. Return its SHA256SUMS text.

    With sums, the given SHA256SUMS must be exactly that text. With tree and
    sources, the files on disk must be exactly the rows, byte for byte.
    """
    s = s or common.site()
    inv = inventory
    require(isinstance(inv, dict) and set(inv) == {'runtime', 'version', 'tag', 'commit', 'files',
                                                   'components', 'licences'}, 'Unexpected inventory fields')
    require(inv['runtime'] == s['runtime'], 'Unexpected runtime')
    v = common.version(inv['version'], s['runtime'])
    require(inv['tag'] == common.tag(s, v), 'Unexpected tag')
    require(isinstance(inv['commit'], str) and common.COMMIT.fullmatch(inv['commit']), 'Unexpected commit')
    prefix = common.pages_prefix(s, v)
    require(isinstance(inv['files'], list) and inv['files'], 'No files')
    pages, sources_by_url, lines = {}, {}, []
    for row in inv['files']:
        require(isinstance(row, dict) and row.get('kind') in KINDS and type(row.get('size')) is int
                and row['size'] >= 0 and isinstance(row.get('sha256'), str)
                and common.DIGEST.fullmatch(row['sha256']), 'Unexpected file row')
        if row['kind'] == 'source':
            require(set(row) == {'url', 'size', 'sha256', 'kind'} and isinstance(row['url'], str), 'Unexpected source row')
            name = row['url'].rsplit('/', 1)[-1]
            require(row['url'] == common.download(s, v, name), 'Rule 2: unexpected source URL ' + row['url'])
            require(row['url'] not in sources_by_url, 'Rule 2: repeated source file ' + name)
            require(row['size'] > 0, 'Empty source ' + name)
            sources_by_url[row['url']] = row
            lines.append(f"{row['sha256']}  {name}\n")
        else:
            require(set(row) == {'path', 'size', 'sha256', 'kind'} and isinstance(row['path'], str), 'Unexpected Pages row')
            path = common.safe(row['path'])
            require(path.startswith(prefix) and len(path) > len(prefix), 'Rule 1: path outside the version folder ' + path)
            require(path not in pages, 'Rule 1: repeated path ' + path)
            pages[path] = row
            lines.append(f"{row['sha256']}  {path}\n")
    common.no_folder_clash(pages)
    names = [line.split('  ', 1)[1] for line in lines]
    require(len(names) == len(set(names)), 'A source file name equals a Pages path')
    require(sources_by_url, 'No source files')
    licence_rows = {p for p, r in pages.items() if r['kind'] == 'licence'}
    require(isinstance(inv['licences'], dict), 'Unexpected licences')
    for ident, path in inv['licences'].items():
        require(IDENTIFIER.fullmatch(ident) and path in licence_rows, f'Rule 6: no licence row for {ident}')
    require(isinstance(inv['components'], list) and inv['components'], 'No components')
    covered, seen = set(), set()
    for c in inv['components']:
        require(isinstance(c, dict) and COMPONENT_KEYS <= set(c)
                <= COMPONENT_KEYS | COMPONENT_EXTRA, 'Unexpected component')
        require(isinstance(c['name'], str) and NAME.fullmatch(c['name']) and c['name'] not in seen,
                'Unexpected component name')
        seen.add(c['name'])
        strings(c['licences'], 'licences')
        strings(c['files'], 'files')
        strings(c['notices'], 'notices')
        strings(c['source'], 'source')
        require(c['licences'], f"Rule 5: {c['name']} names no licence")
        require(c['notices'], f"Rule 5: {c['name']} names no notice file")
        require(c['source'], f"Rule 5: {c['name']} names no source file")
        require(all(f in pages and pages[f]['kind'] == 'runtime' for f in c['files']),
                f"{c['name']} lists a file that is not a runtime row")
        require(all(f in pages and pages[f]['kind'] in ('notice', 'licence') for f in c['notices']),
                f"Rule 5: {c['name']} lists a notice that is not a notice row")
        require(all(u in sources_by_url for u in c['source']), f"Rule 5: {c['name']} names a source that is not a row")
        require(all(i in inv['licences'] for i in c['licences']), f"Rule 6: {c['name']} names a licence with no text")
        covered.update(c['files'])
    for c in inv['components']:
        require(all(o in seen for o in c.get('includes', [])), 'Unknown included component')
    loose = [p for p, r in pages.items() if r['kind'] == 'runtime' and p not in covered]
    require(not loose, f'Rule 4: runtime files in no component: {loose[:5]}')
    text = ''.join(lines)
    if sums is not None:
        require(sums == text, 'Rule 8: SHA256SUMS differs from the inventory rows')
    if tree is not None:
        tree = Path(tree)
        on_disk = {prefix + n for n in common.tree_files(tree)}
        require(on_disk == set(pages), 'The version folder differs from the inventory')
        for path, row in pages.items():
            f = tree/path[len(prefix):]
            require(f.stat().st_size == row['size'] and common.sha256_file(f) == row['sha256'], 'Changed file ' + path)
    if sources is not None:
        sources = Path(sources)
        require(sorted(x.name for x in sources.iterdir()) == sorted(u.rsplit('/', 1)[1] for u in sources_by_url),
                'The source folder differs from the inventory')
        for url, row in sources_by_url.items():
            f = sources/url.rsplit('/', 1)[1]
            require(f.stat().st_size == row['size'] and common.sha256_file(f) == row['sha256'], 'Changed source ' + url)
    return text


def write(inventory, sums, output):
    output = Path(output)
    output.mkdir(parents=True, exist_ok=True)
    (output/'inventory.json').write_bytes(common.dumps(inventory))
    (output/'SHA256SUMS').write_text(sums)
    return common.sha256_file(output/'inventory.json')


if __name__ == '__main__':
    a = sys.argv[1:]
    if len(a) == 6 and a[0] == 'build':
        inv, sums = build(a[1], a[2], a[3], a[4])
        print(write(inv, sums, a[5]))
    elif len(a) in (3, 4, 5) and a[0] == 'check':
        check(json.loads(Path(a[1]).read_bytes(), object_pairs_hook=common.unique_keys), Path(a[2]).read_text(),
              *(a[3:]))
        print('Inventory passed')
    else:
        sys.exit(__doc__)
