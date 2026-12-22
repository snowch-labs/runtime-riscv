# SPDX-License-Identifier: MIT
# Ported from tools/release/test_pipeline.py of snowch-labs/runtime-linux (MIT), its pull request 16.
"""Tests for pipeline.py and hosting.py with a fake GitHub API, small fixtures and a local server."""
import gzip
import hashlib
import http.server
import json
from pathlib import Path
import tempfile
import threading
import unittest
import urllib.error

import archive
import common
import fixtures as fx
import hosting
import inventory as inv
import pipeline
import watch

SHA = 'a' * 40
PIN = {'sha256': fx.sha(fx.STATE), 'size': len(fx.STATE)}
NOTES = ('# {{title}}\n\nUse trusted code only. Keep secrets out of the guest.\n\n'
         'Commit {{commit}}. Notices: {{notices}}\n\n{{files}}\n')


def env(**kw):
    e = dict(GITHUB_ACTIONS='true', GITHUB_REPOSITORY=pipeline.REPO, GITHUB_REPOSITORY_ID=pipeline.REPOSITORY_ID,
             GITHUB_REF='refs/heads/main', GITHUB_REF_PROTECTED='true',
             GITHUB_WORKFLOW_REF=f'{pipeline.REPO}/{pipeline.WORKFLOW}@refs/heads/main',
             GITHUB_EVENT_NAME='workflow_run', GITHUB_SHA=SHA)
    e.update(kw)
    return e


class Api:
    """A fake of the REST reads the pipeline makes."""

    def __init__(self, releases=(), tags=(), head=SHA):
        self.releases, self.tags, self.head = list(releases), list(tags), head

    def __call__(self, path):
        if path.startswith('compare/'):
            return {'status': 'ahead'}
        if path == 'commits/main':
            return {'sha': self.head}
        if path.startswith('actions/workflows/checks.yml/runs'):
            return {'workflow_runs': [dict(head_sha=SHA, head_branch='main', event='push', path=pipeline.CHECKS,
                                           status='completed', conclusion='success',
                                           head_repository={'full_name': pipeline.REPO})]}
        if path.startswith('releases?'):
            return self.releases if 'page=1' in path else []
        if path.startswith('git/matching-refs/tags/'):
            return [{'ref': 'refs/tags/' + t} for t in self.tags]
        raise AssertionError('Unexpected read ' + path)


CONSUMERS = [{'name': 'A course', 'repository': 'example/course', 'site': 'https://example.test/course/'}]
SITE_PIN = 'https://example.test/course/runtime.json'
MAIN_PIN = 'https://raw.githubusercontent.com/example/course/main/runtime.json'


def pin_of(*versions):
    return json.dumps({'runtimes': [{'repository': 'snowch-labs/runtime-riscv', 'tag': 'runtime-riscv-' + v}
                                    for v in versions]}).encode()


class Root:
    """A repository root with release state files."""

    def __init__(self, tmp, manifest=None, hosted=(), suspended=(), withdrawn=None):
        self.root = Path(tmp)
        release = self.root/'release'
        (release/'notes').mkdir(parents=True, exist_ok=True)
        (release/'notes'/'rc1.md').write_text(NOTES)
        (release/'manifest.json').write_text(json.dumps(manifest))
        (release/'hosted.json').write_text(json.dumps({'hosted': list(hosted)}))
        (release/'suspended.json').write_text(json.dumps({'suspended': list(suspended)}))
        (release/'rights.json').write_text(json.dumps({'withdrawn': withdrawn or {}}))
        (release/'reasons.json').write_text(json.dumps({'reasons': {}}))
        (release/'consumers.json').write_text(json.dumps({'consumers': CONSUMERS}))


def good_manifest():
    return {'version': fx.VERSION, 'title': 'runtime-riscv v0.1.0-rc.1', 'notes': 'notes/rc1.md',
            'expect': {'snapshot': PIN}}


class Temp(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        self.out = self.tmp/'github_output'
        self.out.write_text('')

    def tearDown(self):
        self._tmp.cleanup()

    def outputs(self):
        return dict(line.split('=', 1) for line in self.out.read_text().splitlines())


class Identity(unittest.TestCase):
    def test_accepts_only_this_workflow_on_main(self):
        self.assertEqual(pipeline.identity(env()), SHA)
        for key, value in (('GITHUB_REPOSITORY', 'snowch-labs/other'), ('GITHUB_REF', 'refs/heads/x'),
                           ('GITHUB_REF_PROTECTED', 'false'), ('GITHUB_EVENT_NAME', 'push'),
                           ('GITHUB_WORKFLOW_REF', pipeline.REPO + '/.github/workflows/x.yml@refs/heads/main'),
                           ('GITHUB_REPOSITORY_ID', '1'), ('GITHUB_SHA', 'x')):
            with self.assertRaises(ValueError):
                pipeline.identity(env(**{key: value}))


class Plan(Temp):
    def run_plan(self, api, manifest=None):
        root = Root(self.tmp/'r', manifest if manifest is not None else good_manifest()).root
        return pipeline.plan(env(GITHUB_OUTPUT=str(self.out)), api, root)

    def test_idle(self):
        root = Root(self.tmp/'r', None).root
        self.assertEqual(pipeline.plan(env(GITHUB_OUTPUT=str(self.out)), Api(), root), 'none')
        self.assertEqual(self.outputs(), {'action': 'none'})

    def test_build(self):
        self.assertEqual(self.run_plan(Api()), 'build')
        self.assertEqual(self.outputs(), dict(action='build', version=fx.VERSION, tag=fx.TAG, sha256=PIN['sha256'],
                                              size=str(PIN['size'])))

    def test_refuses_a_version_the_machine_does_not_name(self):
        with self.assertRaisesRegex(ValueError, 'site.json is set to'):
            self.run_plan(Api(), {**good_manifest(), 'version': 'v0.1.0-rc.2'})

    def test_verify_when_published(self):
        api = Api(releases=[{'tag_name': 'runtime-riscv-v0.1.0-rc.1', 'draft': False}])
        self.assertEqual(self.run_plan(api), 'verify')

    def test_refuses_without_snapshot_pin(self):
        m = good_manifest()
        m.pop('expect')
        with self.assertRaisesRegex(ValueError, 'expect.snapshot'):
            self.run_plan(Api(), m)

    def test_refuses_a_moved_main_or_an_existing_tag(self):
        with self.assertRaisesRegex(ValueError, 'moved on'):
            self.run_plan(Api(head='c' * 40))
        with self.assertRaisesRegex(ValueError, 'exists'):
            self.run_plan(Api(tags=['runtime-riscv-v0.1.0-rc.1']))


class Built(Temp):
    """A make.py output on fixtures, as the build job leaves it."""

    def setUp(self):
        super().setUp()
        self.commit = fx.COMMIT
        self.build, _ = fx.made(self.tmp, s=pipeline.SITE)
        self.m = good_manifest()

    def test_examine_and_render(self):
        built = pipeline.examine(self.build, self.m, self.commit)
        self.assertIn('runtime-riscv-v0.1.0-rc.1-offline.tar', built)
        self.assertIn('linux.tar.xz', built)
        notes = pipeline.render(self.m, built, self.commit, NOTES)
        self.assertIn('https://github.com/snowch-labs/runtime-riscv/releases/download/runtime-riscv-v0.1.0-rc.1/'
                      'linux.tar.xz', notes)
        self.assertIn(built['inventory.json'][1], notes)
        with self.assertRaisesRegex(ValueError, 'warnings'):
            pipeline.render(self.m, built, self.commit, '{{files}}')
        with self.assertRaisesRegex(ValueError, 'placeholder'):
            pipeline.render(self.m, built, self.commit, NOTES + '{{nope}}')
        self.assertEqual(len(pipeline.subjects(built).splitlines()), len(built))

    def test_examine_refuses_another_commit_or_snapshot(self):
        with self.assertRaisesRegex(ValueError, 'another version or commit'):
            pipeline.examine(self.build, self.m, 'c' * 40)
        m = good_manifest()
        m['expect']['snapshot'] = {**PIN, 'sha256': '0' * 64}
        with self.assertRaisesRegex(ValueError, 'not the reviewed one'):
            pipeline.examine(self.build, m, self.commit)

    def test_validate(self):
        built = pipeline.examine(self.build, self.m, self.commit)
        row = dict(tag_name='runtime-riscv-v0.1.0-rc.1', target_commitish=self.commit, draft=False, prerelease=True,
                   name=self.m['title'], author={'login': pipeline.BOT}, body='b',
                   assets=[dict(name=n, state='uploaded', size=s, digest='sha256:' + p,
                                browser_download_url=common.download(pipeline.SITE, fx.VERSION, n))
                           for n, (s, p) in built.items()])
        pipeline.validate(row, self.m, built, self.commit, 'b', draft=False)
        row['assets'] = row['assets'][1:]
        with self.assertRaisesRegex(ValueError, 'Incomplete'):
            pipeline.validate(row, self.m, built, self.commit, 'b', draft=False)
        with self.assertRaisesRegex(ValueError, 'metadata'):
            pipeline.validate({**row, 'prerelease': False}, self.m, built, self.commit, 'b', draft=False)

    def test_published_notes_match_what_was_sent(self):
        # The first release failed here: the real notes end with {{files}}, whose
        # rows end in a newline. GitHub keeps the body as sent, and validate()
        # compared it stripped with the unstripped notes.
        built = pipeline.examine(self.build, self.m, self.commit)
        m = {**self.m, 'notes': 'notes/v0.1.0-rc.1.md'}
        template = pipeline.notes_template(m)
        self.assertTrue(template.rstrip().endswith('{{files}}'))
        for t in (template, NOTES, template.replace('\n', '\r\n')):
            notes = pipeline.render(m, built, self.commit, t)
            self.assertEqual(notes, notes.strip())
            row = dict(tag_name='runtime-riscv-v0.1.0-rc.1', target_commitish=self.commit, draft=False,
                       prerelease=True, name=m['title'], author={'login': pipeline.BOT},
                       assets=[dict(name=n, state='uploaded', size=s, digest='sha256:' + p,
                                    browser_download_url=common.download(pipeline.SITE, fx.VERSION, n))
                               for n, (s, p) in built.items()])
            for body in (notes, notes + '\n', notes.replace('\n', '\r\n') + '\r\n'):
                pipeline.validate({**row, 'body': body}, m, built, self.commit, notes, draft=False)
                pipeline.validate({**row, 'body': body}, m, built, self.commit, notes + '\n', draft=False)
            with self.assertRaisesRegex(ValueError, 'metadata'):
                pipeline.validate({**row, 'body': notes + 'x'}, m, built, self.commit, notes, draft=False)

    def test_hosting_build_from_local_output(self):
        p = dict(served=[fx.VERSION], removed=[], removal_only=False,
                 status={'runtime': 'runtime-riscv', 'versions': {fx.VERSION: {'state': 'hosted'}}})
        site = self.tmp/'site'
        hosting.build(None, site, p, local={fx.VERSION: self.build})
        root = site/'runtime-riscv'
        data = common.read_json(self.build/'release'/'inventory.json')
        inv.check(data, (self.build/'release'/'SHA256SUMS').read_text(), root/fx.VERSION, self.build/'sources',
                  pipeline.SITE)
        self.assertEqual(json.loads((root/'status.json').read_text()), p['status'])
        self.assertIn('v0.1.0-rc.1/index.html', (root/'index.html').read_text())

    def test_extract_pages_checks_every_row(self):
        data = common.read_json(self.build/'release'/'inventory.json')
        tar = self.build/'release'/archive.name(pipeline.SITE, fx.VERSION)
        hosting.extract_pages(tar, data, self.tmp/'dest')
        self.assertTrue((self.tmp/'dest'/'runtime-riscv'/fx.VERSION/'machine.gz').is_file())
        row = next(r for r in data['files'] if 'path' in r)
        row['sha256'] = '0' * 64
        with self.assertRaisesRegex(ValueError, 'differs'):
            hosting.extract_pages(tar, data, self.tmp/'dest2')


class Definite(unittest.TestCase):
    def test_classification(self):
        self.assertTrue(pipeline.definite(ValueError('Public bytes differ')))
        self.assertTrue(pipeline.definite(urllib.error.HTTPError('u', 404, 'x', {}, None)))
        self.assertTrue(pipeline.definite(urllib.error.HTTPError('u', 410, 'x', {}, None)))
        self.assertFalse(pipeline.definite(urllib.error.HTTPError('u', 503, 'x', {}, None)))
        self.assertFalse(pipeline.definite(OSError('reset')))
        with self.assertRaises(SystemExit):
            pipeline.verdict({'definite': ['x'], 'transient': []})
        with self.assertRaises(pipeline.Unsure):
            pipeline.verdict({'definite': [], 'transient': ['x']})
        pipeline.verdict({'definite': [], 'transient': []})


class Decide(unittest.TestCase):
    V1, V2, V3 = 'v0.1.0-rc.1', 'v0.1.0-rc.2', 'v0.1.0'

    def test_states(self):
        versions = {self.V1: '1' * 64, self.V2: '2' * 64, self.V3: '3' * 64}
        served, status = hosting.decide([self.V2, self.V3], [self.V3], {self.V3: 'Withdrawn for a rights reason.'},
                                        versions)
        self.assertEqual(served, [self.V2])
        s = status['versions']
        self.assertEqual(list(s), [self.V1, self.V2, self.V3])
        self.assertEqual(s[self.V1], {'state': 'retired', 'superseded': True, 'reason': hosting.RETIRED})
        self.assertEqual(s[self.V2], {'state': 'hosted', 'inventory_sha256': '2' * 64})
        self.assertEqual(s[self.V3], {'state': 'suspended', 'recorded': True, 'withdrawn': True,
                                      'reason': hosting.SUSPENDED,
                                      'notice': 'Withdrawn for a rights reason.'})

    def test_removal_only_suspension_and_its_record(self):
        versions = {self.V1: '1' * 64}
        served, status = hosting.decide([self.V1], [], {}, versions, suspend=[self.V1])
        self.assertEqual(served, [])
        self.assertEqual(status['versions'][self.V1], {'state': 'suspended', 'recorded': False,
                                                       'reason': hosting.EMERGENCY})
        # A later normal deploy does not bring it back before a reviewed pull request records it.
        served, again = hosting.decide([self.V1], [], {}, versions, live=status)
        self.assertEqual(served, [])
        # Recorded, then cleared by a reviewed pull request: served again.
        served, recorded = hosting.decide([self.V1], [self.V1], {}, versions, live=status)
        self.assertEqual(recorded['versions'][self.V1]['recorded'], True)
        served, _ = hosting.decide([self.V1], [], {}, versions, live=recorded)
        self.assertEqual(served, [self.V1])

    def test_recorded_reasons(self):
        versions = {self.V1: '1' * 64, self.V2: '2' * 64, self.V3: '3' * 64}
        why = {self.V1: {'reason': 'Its source check failed.', 'correction': 'The base source link was wrong.',
                         'source': 'https://example.org/fixed'},
               self.V3: {'reason': 'A licence question is open.'}}
        _, status = hosting.decide([self.V2, self.V3], [self.V3], {}, versions, reasons=why)
        s = status['versions']
        self.assertEqual(s[self.V1], {'state': 'retired', 'superseded': False, **why[self.V1]})
        self.assertEqual(s[self.V3], {'state': 'suspended', 'recorded': True, 'reason': 'A licence question is open.'})
        self.assertEqual(s[self.V2], {'state': 'hosted', 'inventory_sha256': '2' * 64})

    def test_unpublished_hosted_version(self):
        with self.assertRaisesRegex(ValueError, 'Not published yet'):
            hosting.decide([self.V1], [], {}, {})

    def test_order(self):
        self.assertEqual(sorted(['v0.1.0', 'v0.1.0-rc.10', 'v0.1.0-rc.2', 'v0.10.0'], key=hosting.order),
                         ['v0.1.0-rc.2', 'v0.1.0-rc.10', 'v0.1.0', 'v0.10.0'])

    def test_plan_reads_state_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Root(tmp, None, hosted=[self.V1]).root
            row = {'tag_name': 'runtime-riscv-' + self.V1, 'draft': False,
                   'assets': [{'name': 'inventory.json', 'digest': 'sha256:' + '1' * 64}]}
            api = Api(releases=[row])
            p = hosting.plan(api, root=root)
            self.assertEqual((p['served'], p['removal_only'], p['changed']), ([self.V1], False, True))
            p2 = hosting.plan(api, live=p['status'], root=root)
            self.assertEqual((p2['removal_only'], p2['changed']), (True, False))
            p3 = hosting.plan(api, suspend=[self.V1], live=p['status'], root=root)
            self.assertEqual((p3['served'], p3['removed'], p3['removal_only']), ([], [self.V1], True))
            with self.assertRaisesRegex(ValueError, 'not hosted'):
                hosting.plan(api, suspend=['v9.0.0'], root=root)

    def test_a_version_in_use_is_not_retired(self):
        rows = [{'tag_name': 'runtime-riscv-' + v, 'draft': False,
                 'assets': [{'name': 'inventory.json', 'digest': 'sha256:' + n * 64}]}
                for v, n in ((self.V1, '1'), (self.V2, '2'))]
        old, new, gone = (200, pin_of(self.V1)), (200, pin_of(self.V2)), (404, None)
        with tempfile.TemporaryDirectory() as tmp:
            both = hosting.plan(Api(releases=rows), root=Root(Path(tmp)/'a', None, hosted=[self.V1, self.V2]).root)
            root = Root(Path(tmp)/'b', None, hosted=[self.V2]).root
            waits = []

            def plan(site, main, **more):
                answers = {SITE_PIN: site, MAIN_PIN: main}
                return hosting.plan(Api(releases=rows), live=both['status'], root=root, fetch=answers.__getitem__,
                                    sleep=waits.append, **more)

            self.assertEqual(plan(new, new)['removed'], [self.V1])
            self.assertEqual(plan(gone, gone)['removed'], [self.V1], 'no pin anywhere: nothing depends on it')
            for site, main in ((old, new), (new, old), (old, old)):
                with self.assertRaisesRegex(ValueError, 'A course .* pins v0.1.0-rc.1'):
                    plan(site, main)
            for site, main in ((gone, new), (new, gone), ((200, b'<html>'), new), (new, (200, b'{}'))):
                with self.assertRaisesRegex(ValueError, 'one place only|Could not understand'):
                    plan(site, main)
            self.assertEqual(waits, [])
            with self.assertRaisesRegex(ValueError, 'Retirement waits'):
                plan((None, None), new)
            self.assertEqual(waits, [1, 2, 4], 'an unreadable site is asked again first')
            # An urgent removal, and a recorded suspension, never wait for a consumer.
            self.assertEqual(plan((None, None), old, suspend=[self.V2])['served'], [])
            held = Root(Path(tmp)/'c', None, hosted=[self.V2], suspended=[self.V1]).root
            p = hosting.plan(Api(releases=rows), live=both['status'], root=held, fetch=lambda u: (None, None),
                             sleep=waits.append)
            self.assertEqual((p['served'], p['removed']), ([self.V2], [self.V1]))

    def test_index_page(self):
        _, status = hosting.decide([self.V1], [], {}, {self.V1: '1' * 64, self.V2: '2' * 64})
        page = hosting.index_page(status)
        self.assertIn('href="v0.1.0-rc.1/index.html"', page)
        self.assertIn('Use trusted code only', page)
        self.assertIn('v0.1.0-rc.2: retired', page)


class Pages(http.server.BaseHTTPRequestHandler):
    """Answers as Pages does: gzip for .bin and .wasm, 301 for a folder without its slash."""
    files = {}

    def log_message(self, *args):
        pass

    def do_GET(self):
        body = self.files.get(self.path)
        if body is None:
            self.send_response(404)
            self.send_header('Content-Length', '0')
            self.end_headers()
            return
        self.send_response(200)
        if self.path.endswith(('.bin', '.wasm')):
            body = gzip.compress(body)
            self.send_header('Content-Encoding', 'gzip')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)


class Check(unittest.TestCase):
    def setUp(self):
        self.server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Pages)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.base = f'http://127.0.0.1:{self.server.server_address[1]}'
        Pages.files = {'/r/v1/a.bin': b'block', '/r/v1/index.html': b'<p>', '/r/old/index.html': b'old'}

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()

    def want(self):
        return {self.base + '/r/v1/a.bin': (5, hashlib.sha256(b'block').hexdigest()),
                self.base + '/r/v1/index.html': (3, hashlib.sha256(b'<p>').hexdigest()),
                self.base + '/r/old/index.html': None}

    def test_decoded_bytes_and_removal(self):
        now = [0]

        def sleep(seconds):
            now[0] += seconds
            # The cached copy of the removed version expires after a while.
            if now[0] > 100:
                Pages.files.pop('/r/old/index.html', None)
        wrong = hosting.check(self.want(), window=900, wait=20, clock=lambda: now[0], sleep=sleep)
        self.assertEqual(wrong, {})
        self.assertGreater(now[0], 100)

    def test_gives_a_verdict_after_the_window(self):
        Pages.files['/r/v1/a.bin'] = b'other'
        now = [0]
        wrong = hosting.check(self.want(), window=60, wait=20, clock=lambda: now[0],
                              sleep=lambda s: now.__setitem__(0, now[0] + s))
        self.assertIn(self.base + '/r/v1/a.bin', wrong)

    def test_get_refuses_redirects(self):
        class Redirect(Pages):
            def do_GET(self):
                self.send_response(301)
                self.send_header('Location', '/elsewhere')
                self.send_header('Content-Length', '0')
                self.end_headers()
        server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Redirect)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            self.assertEqual(hosting.get(f'http://127.0.0.1:{server.server_address[1]}/x'), (301, None))
        finally:
            server.shutdown()
            server.server_close()


class Watch(unittest.TestCase):
    AT = watch.parse_time('2027-01-06T10:23:00Z')  # a Wednesday

    def test_gate(self):
        self.assertTrue(watch.gate('schedule', None, self.AT))
        self.assertFalse(watch.gate('schedule', None, self.AT + watch.datetime.timedelta(hours=1)))
        self.assertTrue(watch.gate('schedule', {'number': 1}, self.AT + watch.datetime.timedelta(hours=1)))
        self.assertTrue(watch.gate('workflow_dispatch', None, self.AT + watch.datetime.timedelta(hours=1)))

    def verdict(self, **rows):
        base = {'v0.1.0-rc.1': dict(hosted=True, definite=[], transient=[]),
                'v0.0.9': dict(hosted=False, definite=[], transient=[])}
        for v, change in rows.items():
            base[v.replace('_', '.')] = {**base[v.replace('_', '.')], **change}
        return base

    def test_decide(self):
        ok = self.verdict()
        self.assertEqual(watch.decide(ok, None, self.AT), ('none', []))
        self.assertEqual(watch.decide(ok, {'created_at': '2027-01-06T00:00:00Z'}, self.AT), ('close', []))
        # A missing source file of a version no longer hosted opens the issue but suspends nothing.
        gone = {'v0.0.9': dict(hosted=False, definite=['x: 404'], transient=[])}
        self.assertEqual(watch.decide({**ok, **gone}, None, self.AT), ('open', []))
        # Definite failure of a hosted version: suspend at once.
        wrong = {'v0.1.0-rc.1': dict(hosted=True, definite=['wrong bytes'], transient=[])}
        self.assertEqual(watch.decide({**ok, **wrong}, None, self.AT), ('open', ['v0.1.0-rc.1']))
        # Transient: only after 24 hours since the issue opened.
        slow = {'v0.1.0-rc.1': dict(hosted=True, definite=[], transient=['503'])}
        self.assertEqual(watch.decide({**ok, **slow}, None, self.AT), ('open', []))
        self.assertEqual(watch.decide({**ok, **slow}, {'created_at': '2027-01-05T11:00:00Z'}, self.AT),
                         ('comment', []))
        self.assertEqual(watch.decide({**ok, **slow}, {'created_at': '2027-01-05T10:00:00Z'}, self.AT),
                         ('comment', ['v0.1.0-rc.1']))

    def test_report_writes(self):
        calls = []
        verdict = {'v0.1.0-rc.1': dict(hosted=True, definite=['wrong bytes'], transient=[])}
        action, suspend = watch.report(verdict, {'GITHUB_RUN_ID': '5'}, read=lambda p: [],
                                       write=lambda *a: calls.append(a))
        self.assertEqual((action, suspend), ('open', ['v0.1.0-rc.1']))
        self.assertEqual(calls[0][:2], ('issues', 'POST'))
        self.assertIn('removal-only deploy of v0.1.0-rc.1', calls[0][2]['body'])
        self.assertEqual(calls[1], ('actions/workflows/pages.yml/dispatches', 'POST',
                                    {'ref': 'main', 'inputs': {'suspend': 'v0.1.0-rc.1'}}))
        calls.clear()
        issue = {'number': 3, 'title': watch.TITLE, 'created_at': '2027-01-01T00:00:00Z'}
        verdict['v0.1.0-rc.1']['definite'] = []
        watch.report(verdict, {'GITHUB_RUN_ID': '6'}, read=lambda p: [issue], write=lambda *a: calls.append(a))
        self.assertEqual([c[:2] for c in calls], [('issues/3/comments', 'POST'), ('issues/3', 'PATCH')])


if __name__ == '__main__':
    unittest.main()
