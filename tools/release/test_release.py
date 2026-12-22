# SPDX-License-Identifier: MIT
# Follows tools/release/test_release.py of snowch-labs/runtime-linux (MIT), its pull request 16.
"""Tests for the release tools with small fixtures. The real files are tested in the release workflow."""
import copy
import html.parser
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest
import urllib.error
import urllib.request

import archive
import common
import fixtures as fx
import inventory as inv
import make
import notices
import offline_files

TAR = fx.TAG + '-offline.tar'


class Temp(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)

    def tearDown(self):
        self._tmp.cleanup()


class Common(unittest.TestCase):
    def test_real_site_setting(self):
        s, v = common.site(), 'v0.1.0-rc.1'
        self.assertEqual(common.base(s, v), 'https://snowch-labs.github.io/runtime-riscv/v0.1.0-rc.1/')
        self.assertEqual(common.download(s, v, 'a.tar'),
                         'https://github.com/snowch-labs/runtime-riscv/releases/download/runtime-riscv-v0.1.0-rc.1/a.tar')
        self.assertEqual(common.release_page(s, v),
                         'https://github.com/snowch-labs/runtime-riscv/releases/tag/runtime-riscv-v0.1.0-rc.1')

    def test_versions(self):
        for bad in ('0.2.0', 'v01.0.0', 'v1.0.0-rc.01', 'v1.0.0-beta.1', 'v\u0661.0.0', None):
            with self.assertRaises(ValueError):
                common.version(bad)

    def test_safe_paths(self):
        for bad in ('', '/a', 'a/../b', 'a/./b', 'a//b', 'a/', 'a b', 'a\\b', '\u00e9'):
            with self.assertRaises(ValueError):
                common.safe(bad)

    def test_folder_clash(self):
        with self.assertRaisesRegex(ValueError, 'also a folder'):
            common.no_folder_clash(['a', 'a/b'])
        with self.assertRaisesRegex(ValueError, 'Repeated'):
            common.no_folder_clash(['a', 'a'])

    def test_names_survive_github(self):
        self.assertEqual(common.asset('a_1~dfsg-7.dsc'), 'a_1.dfsg-7.dsc')
        self.assertFalse(common.ASSET.fullmatch('a_1~dfsg-7.dsc'))
        for name in inv.policy()[0]['sources']:
            self.assertTrue(common.ASSET.fullmatch(name), name)


class RealPolicy(unittest.TestCase):
    """The committed policy files against the file names of a real version folder."""

    def rows(self):
        p, texts = inv.policy()
        names = ['index.html', 'SHA256SUMS', offline_files.MANIFEST, offline_files.FRAME, *offline_files.SCRIPTS,
                 *offline_files.BUILT, 'licences/MIT.txt']
        names += ['licences/' + x.name for x in (common.ROOT/'licences').iterdir()]
        return p, texts, names, *inv.components(p, texts, sorted(names, key=common.by_parts))

    def test_policy_covers_the_real_folder(self):
        p, texts, names, rows, kinds = self.rows()
        covered = {f for c in rows for f in c['files']}
        self.assertEqual({n for n, k in kinds.items() if k == 'runtime'} - covered, set())
        self.assertTrue(all(t in names for t in texts.values()))
        # Every licence text and every source file is of use to a component.
        self.assertEqual({n for n in names if n.startswith('licences/')} - {n for c in rows for n in c['notices']}, set())
        self.assertEqual(set(p['sources']), {n for c in rows for n in c['source']})
        self.assertEqual(set(texts), {i for c in rows for i in c['licences']})

    def test_the_machine_names_all_that_is_in_it(self):
        p, _, _, rows, _ = self.rows()
        by = {c['name']: c for c in rows}
        inside = [c['name'] for c in rows if 'machine.gz' in c['files'] and c['name'] != 'saved-machine']
        self.assertEqual(by['saved-machine']['includes'], inside)
        for name in inside:
            for key in ('licences', 'notices', 'source'):
                self.assertLessEqual(set(by[name][key]), set(by['saved-machine'][key]), name)
        self.assertEqual(len(p['sources']), 17)


class Inventory(Temp):
    def built(self, change=None):
        out, _ = fx.made(self.tmp)
        return fx.folder(out), out/'sources', fx.policy(self.tmp/'p2', change)

    def build(self, tree, src, p):
        return inv.build(tree, src, fx.VERSION, fx.COMMIT, fx.SITE, p)

    def test_build_and_check(self):
        tree, src, p = self.built()
        data, sums = self.build(tree, src, p)
        self.assertEqual(data['tag'], fx.TAG)
        kinds = {r.get('path', r.get('url')).rsplit('/', 1)[1]: r['kind'] for r in data['files']}
        self.assertEqual([kinds[n] for n in ('machine.gz', 'GPL-2.0.txt', 'linux.txt', 'tool_1.dfsg.tar.xz')],
                         ['runtime', 'licence', 'notice', 'source'])
        self.assertIn(f'  runtime-riscv/{fx.VERSION}/machine.gz\n', sums)
        self.assertIn('  tool_1.dfsg.tar.xz\n', sums)
        inv.check(data, sums, tree, src, fx.SITE)
        snap = next(c for c in data['components'] if c['name'] == 'snapshot')
        self.assertEqual(sorted(snap['licences']), ['GPL-2.0-only', 'LGPL-2.1-or-later', 'MIT'])
        self.assertEqual(len(snap['source']), 4)
        self.assertEqual(common.dumps(self.build(tree, src, p)[0]), common.dumps(data))

    def refused(self, message, edit, change=None):
        tree, src, p = self.built(change)
        edit(tree, src)
        with self.assertRaisesRegex(ValueError, message):
            self.build(tree, src, p)

    def test_a_file_in_no_component(self):
        self.refused('Rule 4', lambda tree, src: (tree/'stray.wasm').write_bytes(b'x'))

    def test_a_missing_licence_text(self):
        self.refused('matches no file', lambda tree, src: (tree/'licences/MIT.txt').unlink())

    def test_an_unknown_licence(self):
        self.refused('No licence text for WTFPL', lambda tree, src: None,
                     lambda d: d['components'][0].update(licences=['WTFPL']))

    def test_another_source_file(self):
        self.refused('Source files differ', lambda tree, src: (src/'extra.tar').write_bytes(b'x'))

    def test_another_archive(self):
        self.refused('carried pin', lambda tree, src: (src/'linux.tar.xz').write_bytes(b'other'))

    def test_a_component_may_not_claim_a_notice(self):
        self.refused('not runtime files', lambda tree, src: None,
                     lambda d: d['components'][0].update(files=['licences/MIT.txt']))

    def test_check_refuses_tampering(self):
        tree, src, p = self.built()
        data, sums = self.build(tree, src, p)

        def tagged(d):
            d['files'][-1]['url'] = d['files'][-1]['url'].replace('rc.1', 'rc.2')
        cases = [(tagged, 'Rule 2'), (lambda d: d['files'].append(dict(d['files'][0])), 'Rule 1'),
                 (lambda d: d['files'][0].update(path='other/v0.1.0-rc.1/x'), 'Rule 1'),
                 (lambda d: d['components'][0].update(source=[]), 'Rule 5'),
                 (lambda d: d['licences'].pop('MIT'), 'Rule 6'),
                 (lambda d: d['components'].pop(0), 'Rule 4')]
        for edit, rule in cases:
            d = copy.deepcopy(data)
            edit(d)
            with self.assertRaisesRegex(ValueError, rule):
                inv.check(d, s=fx.SITE)
        with self.assertRaisesRegex(ValueError, 'Rule 8'):
            inv.check(data, sums[:-2] + '\n', s=fx.SITE)
        (tree/'rvemu.wasm').write_bytes(b'\0asX')
        with self.assertRaisesRegex(ValueError, 'Changed file'):
            inv.check(data, sums, tree, src, fx.SITE)


class Visible(html.parser.HTMLParser):
    """Text and links outside script, style, template and hidden elements, as shared's pipeline.py reads them."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.stack, self.text, self.links, self.scripts = [], [], [], 0

    def handle_starttag(self, tag, attrs):
        hidden = tag in ('script', 'style', 'template') or any(n == 'hidden' for n, _ in attrs)
        self.scripts += tag == 'script'
        if tag == 'a' and not any(h for _, h in self.stack) and not hidden:
            self.links += [v for n, v in attrs if n == 'href']
        if tag not in ('meta', 'br', 'link', 'img', 'hr'):
            self.stack.append((tag, hidden))

    def handle_endtag(self, tag):
        for i in range(len(self.stack) - 1, -1, -1):
            if self.stack[i][0] == tag:
                del self.stack[i:]
                return

    def handle_data(self, data):
        if not any(h for _, h in self.stack):
            self.text.append(' '.join(data.split()))


class Notices(Temp):
    def test_page_shows_what_the_contract_asks(self):
        out, report = fx.made(self.tmp)
        folder = fx.folder(out)
        page = (folder/'index.html').read_text()
        v = Visible()
        v.feed(page)
        text = ' '.join(v.text)
        self.assertEqual(v.scripts, 0)
        for sentence in ('Use trusted code only', 'Keep secrets out of the guest', notices.HEADING, fx.TAG, fx.COMMIT,
                         'BUILD.md', "It removes one only by the owner's recorded decision in an incident"):
            self.assertIn(sentence, text)
        self.assertIn('https://github.com/snowch-labs/runtime-riscv/releases/tag/' + fx.TAG, v.links)
        self.assertIn(fx.SITE['report'], v.links)
        for name in fx.SOURCES:
            size, pin = report['release'][name]
            self.assertIn(common.download(fx.SITE, fx.VERSION, name), v.links)
            self.assertIn(f'{size:,} bytes', text)
            self.assertIn(pin, text)
        # Each link inside the folder leads to a file.
        for link in v.links:
            if ':' not in link and not link.startswith('#'):
                self.assertTrue((folder/link).is_file(), link)
        self.assertNotIn('written offer', text.lower())
        self.assertIn('Ubuntu calls it <code>tool_1~dfsg.tar.xz</code>', page)
        row = re.search(r'<tr id="linux">(.*?)</tr>', page, re.S)[1]
        for part in ('linux.tar.xz', 'machine.gz', 'licences/linux.txt', 'Kernel &lt;b&gt;', 'One patch &amp; more'):
            self.assertIn(part, row)


class Release(Temp):
    """make.py end to end on fixtures, then the archive and the preview."""

    def test_make_writes_every_release_file(self):
        out, report = fx.made(self.tmp)
        release, srcs, folder = out/'release', out/'sources', fx.folder(out)
        self.assertEqual(sorted(x.name for x in release.iterdir()), ['SHA256SUMS', 'inventory.json', TAR])
        self.assertEqual(sorted(x.name for x in srcs.iterdir()), sorted(fx.SOURCES))
        data = common.read_json(release/'inventory.json')
        inv.check(data, (release/'SHA256SUMS').read_text(), folder, srcs, fx.SITE)
        self.assertEqual(report['inventory_sha256'], common.sha256_file(release/'inventory.json'))
        self.assertEqual(set(report['release']), {*fx.SOURCES, 'SHA256SUMS', 'inventory.json', TAR})
        archive.check(release/TAR, srcs, release, fx.SITE)
        # Section 2, "Directions for third parties", in every module. All other files are byte for byte the input.
        for name in offline_files.SCRIPTS:
            self.assertEqual((folder/name).read_bytes(), fx.DIRECTIONS + (offline_files.JS/name).read_bytes())
        self.assertEqual((folder/'rvemu.mjs').read_bytes(), fx.DIRECTIONS + fx.BUILT['rvemu.mjs'])
        for name in ('rvemu.wasm', 'machine.json', 'machine.gz'):
            self.assertEqual((folder/name).read_bytes(), fx.BUILT[name])

    def test_the_manifest_lists_every_other_file(self):
        out, report = fx.made(self.tmp)
        folder = fx.folder(out)
        manifest = json.loads((folder/offline_files.MANIFEST).read_bytes())
        listed = {r['path'] for r in manifest['files']}
        self.assertEqual(listed, set(common.tree_files(folder)) - {offline_files.MANIFEST})
        self.assertIn('SHA256SUMS', listed)
        self.assertNotIn(offline_files.MANIFEST, common.read_sums((folder/'SHA256SUMS').read_text()))
        self.assertEqual(manifest['sets'], {'core': {'title': 'Everything'}})
        page = (folder/'frame.html').read_text()
        for name in fx.SOURCES:
            size, pin = report['release'][name]
            self.assertIn(common.download(fx.SITE, fx.VERSION, name), page)
            self.assertIn(f'{size:,} bytes, SHA-256 <code>{pin}</code>', page)
        self.assertIn(common.download(fx.SITE, fx.VERSION, TAR), page)
        self.assertNotIn('{{', page)

    def test_offline_check_fails_closed(self):
        out, _ = fx.made(self.tmp)
        folder = fx.folder(out)
        data = common.read_json(out/'release'/'inventory.json')
        path = folder/offline_files.MANIFEST
        good = json.loads(path.read_bytes())

        def drop(name):
            return lambda m: m.update(files=[r for r in m['files'] if r['path'] != name])
        for edit, message in (
                (lambda m: m.pop('sets'), 'Unexpected offline-manifest'),
                (lambda m: m['sets'].update(more={}), 'Unexpected sets'),
                (drop('licences/GPL-2.0.txt'), 'differs from the inventory'),
                (drop('licences/linux.txt'), 'differs from the inventory'),
                (lambda m: m['files'][0].update(size=1), 'differs from the inventory'),
                (lambda m: next(r for r in m['files'] if r['kind'] == 'licence').update(kind='runtime'), 'differs')):
            m = copy.deepcopy(good)
            edit(m)
            path.write_text(json.dumps(m))
            with self.assertRaisesRegex(ValueError, message):
                offline_files.check(folder, data, fx.SITE)
        path.write_text(json.dumps(good))
        offline_files.check(folder, data, fx.SITE)
        for name in offline_files.DIRECTED:
            kept = (folder/name).read_bytes()
            for wrong in (kept[len(fx.DIRECTIONS):], b'// first\n' + kept):
                (folder/name).write_bytes(wrong)
                with self.assertRaisesRegex(ValueError, 'no directions comment first in ' + name):
                    offline_files.check(folder, data, fx.SITE)
            (folder/name).write_bytes(kept)

    def test_make_refuses(self):
        def run(version=fx.VERSION, pin=fx.sha(fx.STATE), size=len(fx.STATE), built=None, sources=None, root=None):
            shutil.rmtree(self.tmp/'a', ignore_errors=True)
            return make.make(fx.write(self.tmp/'a/r', {**fx.BUILT, **(built or {})}),
                             fx.write(self.tmp/'a/s', {**fx.SOURCES, **(sources or {})}), version, fx.COMMIT, pin, size,
                             self.tmp/'a/out', fx.SITE, fx.policy(self.tmp/'policy'),
                             fx.write(self.tmp/'root', {**fx.ROOT, **(root or {})}))
        run()
        for message, change in (('not the reviewed one', dict(pin='0' * 64)), ('not the reviewed one', dict(size=1)),
                                ('not the reviewed one', dict(built={'machine.gz': b'other'})),
                                ('rvemu.wasm is not the reviewed one', dict(built={'rvemu.wasm': b'\0asX'})),
                                ('rvemu.mjs is not the reviewed one', dict(built={'rvemu.mjs': b'export default 2;\n'})),
                                ('machine.json is not the reviewed one', dict(built={'machine.json': b'[]'})),
                                ('Unexpected release/assets.json', dict(root={'release/assets.json': b'{"built": []}'})),
                                ('names v0.1.0-rc.1 in its SOURCE.txt', dict(version='v0.1.0-rc.2')),
                                ('Unexpected files in the build', dict(built={'more.wasm': b''})),
                                ('differs from its pin', dict(sources={'linux.tar.xz': b'x'})),
                                ('Source files differ', dict(sources={'more.tar': b'x'}))):
            with self.assertRaisesRegex(ValueError, message):
                run(**change)

    def test_the_folder_for_browser_tests_is_the_released_one(self):
        out, _ = fx.made(self.tmp)
        own = fx.write(self.tmp/'own', {n: fx.SOURCES[n] for n in ('own.tar.gz', 'BUILD.md')})
        folder = make.test_folder(self.tmp/'runtime', own, fx.VERSION, fx.COMMIT, self.tmp/'test', fx.SITE,
                                  fx.policy(self.tmp/'policy'), self.tmp/'root')
        released = fx.folder(out)
        self.assertEqual(common.tree_files(folder), common.tree_files(released))
        for name in common.tree_files(folder):
            self.assertEqual((folder/name).read_bytes(), (released/name).read_bytes(), name)
        (own/'BUILD.md').unlink()
        with self.assertRaisesRegex(ValueError, 'Missing source BUILD.md'):
            make.digests(own, fx.policy(self.tmp/'policy')[0]['sources'], pinned=True)

    def test_archive_check_finds_changes(self):
        out, _ = fx.made(self.tmp)
        release, srcs = out/'release', out/'sources'
        tar = release/TAR
        again = self.tmp/'again.tar'
        archive.build(fx.folder(out), srcs, release, again, fx.SITE)
        self.assertEqual(common.sha256_file(again), common.sha256_file(tar))
        (srcs/'BUILD.md').write_bytes(b'changed')
        with self.assertRaisesRegex(ValueError, 'Standalone source differs'):
            archive.check(tar, srcs, release, fx.SITE)
        (srcs/'BUILD.md').write_bytes(fx.SOURCES['BUILD.md'])
        extra = self.tmp/'extra.tar'
        shutil.copyfile(tar, extra)
        with tarfile.open(extra, 'a') as t:
            item = tarfile.TarInfo(fx.TAG + '/extra')
            item.size = 1
            t.addfile(item, io.BytesIO(b'x'))
        with self.assertRaisesRegex(ValueError, 'Unexpected member'):
            archive.check(extra, srcs, release, fx.SITE)
        # One byte of one member, with every name and size the same.
        whole = tar.read_bytes()
        for data in (fx.STATE, fx.KERNEL):
            at = whole.index(data)
            extra.write_bytes(whole[:at] + b'!' + whole[at + 1:])
            with self.assertRaisesRegex(ValueError, 'Member differs'):
                archive.check(extra, srcs, release, fx.SITE)

    def test_the_archive_holds_nothing_of_the_build(self):
        # No time, user or mode of the files it was made from.
        out, _ = fx.made(self.tmp)
        folder = fx.folder(out)
        for path in (*folder.rglob('*'), *(out/'sources').iterdir()):
            os.utime(path, (1, 1))
            path.chmod(0o700)
        again = self.tmp/'again.tar'
        archive.build(folder, out/'sources', out/'release', again, fx.SITE)
        self.assertEqual(again.read_bytes(), (out/'release'/TAR).read_bytes())
        with tarfile.open(again) as t:
            for item in t:
                self.assertEqual((item.mtime, item.uid, item.gid, item.uname, item.gname), (0, 0, 0, '', ''))
                self.assertEqual(item.mode, 0o755 if item.name.endswith('/preview.py') else 0o644)

    def test_preview_serves_only_the_checked_archive_on_loopback(self):
        out, _ = fx.made(self.tmp)
        unpack = self.tmp/'unpack'
        unpack.mkdir()
        with tarfile.open(out/'release'/TAR) as t:
            t.extractall(unpack, filter='data')
        root = unpack/fx.TAG
        for name in ('OFFLINE.md', 'start.html'):
            self.assertNotIn('{{', (root/name).read_text())
        self.assertIn('tool_1.dfsg.tar.xz', (root/'OFFLINE.md').read_text())
        subprocess.run(['sha256sum', '-c', '--quiet', 'SHA256SUMS'], cwd=root, check=True)
        pin = common.sha256_file(root/'inventory.json')
        bad = subprocess.run([sys.executable, '-I', str(root/'preview.py'), '0' * 64], capture_output=True, text=True)
        self.assertNotEqual(bad.returncode, 0)
        self.assertIn('Nothing is served', bad.stderr)
        proc = subprocess.Popen([sys.executable, '-I', str(root/'preview.py'), pin], stdout=subprocess.PIPE, text=True)
        try:
            url = re.search(r'http://127\.0\.0\.1:\d+/', proc.stdout.readline())[0]
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect)

            def get(path, headers=None):
                try:
                    with opener.open(urllib.request.Request(url + path, headers=headers or {}), timeout=10) as r:
                        return r.status, r.read(), r.headers
                except urllib.error.HTTPError as error:
                    return error.code, b'', error.headers
            folder = f'runtime-riscv/{fx.VERSION}'
            self.assertIn(b'Complete corresponding source for exactly this version', get('')[1])
            self.assertEqual(get(folder + '/')[0], 200)
            self.assertEqual(get(folder + '/machine.gz')[1], fx.STATE)
            status, _, headers = get(folder)
            self.assertEqual((status, headers['Location']), (301, f'/{folder}/'))
            self.assertEqual(get('linux.tar.xz')[0], 200)
            self.assertEqual(get('preview.py')[0], 404)
            self.assertEqual(get(folder + '/../preview.py')[0], 404)
            self.assertEqual(get('', {'Host': 'example.org'})[0], 403)
            self.assertEqual(get('', {'Sec-Fetch-Site': 'cross-site'})[0], 403)
        finally:
            proc.terminate()
            proc.wait(10)
            proc.stdout.close()
        (root/folder/'rvemu.wasm').write_bytes(b'\0asX')
        bad = subprocess.run([sys.executable, '-I', str(root/'preview.py')], capture_output=True, text=True)
        self.assertIn('differs from the inventory', bad.stderr)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


if __name__ == '__main__':
    unittest.main()
