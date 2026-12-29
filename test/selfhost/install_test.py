"""Exercise real install state files against simulated Git, Docker and health checks."""
import hashlib
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'selfhost'))
import install as ops


def fixture(version):
    return dict(version=version, commit=hashlib.sha1(version.encode()).hexdigest(),
                digest='sha256:' + hashlib.sha256(version.encode()).hexdigest())


old, new = fixture('1.9.0'), fixture('1.10.0')


def image(record):
    return ops.REPOSITORY + '@' + record['digest']


class Installer(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        (root / 'selfhost').mkdir()
        self.manifest = root / 'selfhost/release.json'
        self.manifest.write_text(json.dumps(new))
        self.events = []
        self.head = old['commit']
        self.failure = ''
        self.remote = new
        mock = patch.multiple(ops, ROOT=root, PIN=root/'pin', REQUEST=root/'request',
                              ENV=root/'env', run=self.run_command)
        mock.start()
        self.addCleanup(mock.stop)

    def run_command(self, *args, **kwargs):
        def ok(value=''):
            return subprocess.CompletedProcess(args, 0, value)
        def fail(message):
            raise subprocess.CalledProcessError(1, args, output=message)
        if args[0] == 'git':
            cmd = args[1]
            if cmd == 'rev-parse':
                return ok(self.head if args[-1]=='HEAD' else args[-1].split('^')[0])
            if cmd == 'show':
                if args[-1]=='origin/main:selfhost/release.json':
                    return ok(json.dumps(self.remote))
                for row in (old, new):
                    if args[-1] == row['commit']+':package.json':
                        return ok(json.dumps({'version':row['version']}))
            if cmd == 'checkout':
                self.head = args[-1]
                self.events.append('checkout')
            else:
                self.assertIn(cmd, ['fetch','merge-base','status'])
            return ok()
        if args[0] == ops.RIFF:
            self.events.append(args[1])
            if args[1]=='doctor' and self.failure=='doctor':
                print('  FAIL  Automatic updates disabled')
                fail('doctor')
            return ok()
        if args[:2] == ('docker','pull'):
            self.assertEqual(kwargs['stdout'], subprocess.PIPE)
            self.assertEqual(kwargs['stderr'], subprocess.STDOUT)
            self.events.append('pull')
            self.assertEqual(args[-1],image(new))
            if self.failure in ('unreachable','digest mismatch'):
                fail(self.failure)
            return ok('Digest: '+(old if self.failure=='reported' else new)['digest'])
        if args[:3] == ('docker','image','inspect'):
            if args[3:5] == ('--format', '{{.Id}}'):
                self.assertEqual(args[-1], ops.installed() or 'riff-server:local')
                return ok('expected-id')
            row = old if args[-1]==image(old) else new
            labels = {'org.opencontainers.image.revision':row['commit'],
                      'org.opencontainers.image.version':row['version']}
            if self.failure=='revision':
                labels['org.opencontainers.image.revision']='bad'
            return ok(json.dumps([{'RepoDigests':[] if self.failure=='inspect' else [image(row)],
                                   'Config':{'Labels':labels}}]))
        if args[:2] == ('docker','inspect'):
            self.assertEqual(args[2:], ('--format','{{.Image}}','container-id'))
            if self.failure == 'wrong-image' and self.head == new['commit']:
                return ok('different-id')
            return ok('expected-id')
        self.assertEqual(args[:2],('docker','compose'))
        if args[-3:] == ('ps','-q','riff'):
            return ok('container-id')
        self.assertIn('--wait',args)
        self.assertEqual(kwargs['env']['RIFF_IMAGE'],ops.installed() or 'riff-server:local')
        self.assertIn('--no-build' if ops.installed() else '--build',args)
        self.events.append(('up',self.head,ops.installed()))
        if self.failure == 'start' and self.head == new['commit']:
            fail('unhealthy')
        return ok()

    def existing(self):
        ops.ENV.write_text('settings')
        ops.set_image(image(old))

    def test_setup_and_rerun(self):
        for answer in ('source',''):
            with self.subTest(answer=answer):
                ops.REQUEST.unlink(missing_ok=True)
                ops.ENV.unlink(missing_ok=True)
                with patch('builtins.input',return_value=answer) as ask:
                    ops.prepare()
                    ops.ENV.write_text('settings')
                    ops.prepare()
                    ask.assert_called_once()
                self.assertEqual(ops.installed(), image(new) if not answer else None)
                self.assertEqual(ops.ENV.read_text(),'settings')

    def test_no_release(self):
        self.manifest.write_text('{"released":false}')
        with patch('builtins.input',side_effect=AssertionError):
            ops.prepare()
        self.assertIsNone(ops.installed())
        self.assertEqual(self.events,[])

    def test_launcher_record_overrides_build_commits_older_file(self):
        self.manifest.write_text(json.dumps(old))
        ops.REQUEST.write_text(json.dumps(new))
        self.head = new['commit']
        ops.prepare()
        self.assertEqual(ops.installed(), image(new))
        with patch('sys.stdout',new_callable=io.StringIO) as out:
            ops.describe()
            for value in ('prebuilt', new['commit'], new['version']):
                self.assertIn(value, out.getvalue())

    def test_unavailable_builds_exact_commit_and_remembers_source(self):
        self.failure='unreachable'
        ops.REQUEST.write_text(json.dumps(new))
        ops.prepare()
        self.assertEqual(self.head,new['commit'])
        self.assertIsNone(ops.installed())
        ops.prepare()
        self.assertEqual(self.events,['pull','checkout'])

    def test_rejects_bad_metadata_and_integrity_failures(self):
        for change in [{'version':'v1.2'}, {'digest':'latest'}, {'commit':'HEAD'}, {'extra':1}]:
            with self.assertRaises(ValueError):
                ops.release(json.dumps({**new,**change}))
        for self.failure in ('digest mismatch','reported','inspect','revision'):
            ops.REQUEST.write_text(json.dumps(new))
            with self.assertRaisesRegex(ValueError,'digest|mismatch'):
                ops.prepare()
            self.assertIsNone(ops.installed())
            self.assertEqual(self.head,old['commit'])

    def test_update_and_no_new_release(self):
        self.existing()
        ops.change('update')
        self.assertEqual(self.events,['backup','pull','checkout',('up',new['commit'],image(new)),'doctor'])
        self.events.clear()
        ops.change('update')
        self.assertEqual(self.events,[])

    def test_same_version_cannot_replace_the_installed_image(self):
        self.existing()
        self.remote = {**old, 'digest':new['digest']}
        with self.assertRaisesRegex(ValueError,'version increase'):
            ops.change('update')
        self.assertEqual(self.events,[])

    def test_update_unavailable_leaves_running_pair(self):
        self.existing()
        self.failure='unreachable'
        with self.assertRaises(ValueError):
            ops.change('update')
        self.assertEqual(self.events,['backup','pull'])
        self.assertEqual(ops.installed(),image(old))

    def test_pull_notice_before_download(self):
        with patch('builtins.print', side_effect=lambda msg, **kw: self.events.append((msg, kw))):
            ops.pull(new, 'HEAD', allow_source=False)
        notice, pull = self.events
        self.assertEqual(pull, 'pull')
        self.assertIn(new['version'], notice[0])
        self.assertIn('can take a minute', notice[0])
        self.assertTrue(notice[1]['flush'])

    def test_doctor_failure_keeps_change(self):
        self.existing()
        self.failure = 'doctor'
        for mode in ('update', 'source', 'prebuilt'):
            with self.subTest(mode=mode), patch('sys.stdout', new_callable=io.StringIO) as out, \
                    patch('sys.stderr', new_callable=io.StringIO) as err:
                self.events.clear()
                with self.assertRaises(SystemExit) as exit_status:
                    ops.change(mode)
                self.assertEqual(exit_status.exception.code, 1)
                self.assertIn('FAIL  Automatic updates disabled', out.getvalue())
                self.assertIn('succeeded', err.getvalue())
                self.assertEqual(self.events.count('checkout'), 1)
                self.assertEqual(self.head, new['commit'])
                self.assertEqual(ops.installed(), None if mode == 'source' else image(new))

    def test_start_or_image_failure_restores_pair(self):
        self.existing()
        for self.failure in ('start', 'wrong-image'):
            with self.subTest(failure=self.failure):
                self.events.clear()
                with self.assertRaisesRegex(ValueError, 'previous installation'):
                    ops.change('update')
                self.assertNotIn('doctor', self.events)
                self.assertEqual(self.events[-1], ('up', old['commit'], image(old)))
                self.assertEqual(ops.installed(), image(old))

    def test_switch_preserves_settings(self):
        self.existing()
        ops.change('source')
        self.assertEqual(self.events[-2],('up',old['commit'],None))
        ops.change('prebuilt')
        self.assertEqual(self.events[-2],('up',new['commit'],image(new)))
        self.assertEqual(ops.ENV.read_text(),'settings')
        self.assertEqual(self.events.count('backup'),2)


if __name__ == '__main__':
    unittest.main()
