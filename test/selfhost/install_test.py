"""Exercise real install state files against simulated Git, Docker and health checks."""
import hashlib
import io
import json
import os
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


class Permissions(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = self.root = Path(temp.name).resolve()
        self.source = ops.ROOT
        self.addCleanup(os.umask, os.umask(0o077))
        mock = patch.multiple(ops, ROOT=root, PIN=root/'pin', ENV=root/'settings')
        mock.start()
        self.addCleanup(mock.stop)

    def mode(self, name):
        return (self.root / name).stat().st_mode & 0o777

    def test_old_installer_runtime_layer(self):
        # Execute the Dockerfile permission step on the modes an old host supplies.
        for name in ('package.json', 'package-lock.json', 'dist/index.js', 'public/sub/index.html'):
            path = self.root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.touch()
            self.assertEqual(self.mode(name), 0o600)
        dockerfile = (self.source / 'Dockerfile').read_text().split('FROM ')[-1].split('USER node')[0]
        command = next(line for line in dockerfile.splitlines() if line.startswith('RUN chmod '))
        subprocess.run(['sh', '-c', command[4:]], cwd=self.root, check=True)
        for path in self.root.rglob('*'):
            self.assertEqual(self.mode(path), 0o755 if path.is_dir() else 0o644)

    def fixture(self):
        # Never let an inherited repository or index redirect the fixture's writes.
        environment = patch.dict(os.environ)
        environment.start()
        self.addCleanup(environment.stop)
        for key in ('GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY'):
            os.environ.pop(key, None)
        ops.git('init', '-q')
        (self.root / 'public').mkdir()
        (self.root / 'public/unchanged').touch()
        for version in ('1.0.0', '2.0.0'):
            (self.root / 'package.json').write_text(json.dumps(dict(version=version)))
            (self.root / 'public/page').write_text(version)
            ops.git('add', 'package.json', 'public')
            ops.git('-c', 'user.name=Test', '-c', 'user.email=test@example.com',
                    'commit', '-qm', version)
        self.target = ops.git('rev-parse', 'HEAD')
        ops.git('checkout', '-q', '--detach', 'HEAD^')
        self.previous = ops.git('rev-parse', 'HEAD')
        self.assertEqual(self.mode('package.json'), 0o600)
        (self.root / '.git/info/exclude').write_text('/settings\n/pin\n')
        ops.ENV.touch()

    def test_source_update_and_rollback(self):
        self.fixture()
        # Run the real update function. Only the network and service operations
        # are simulated. Check modes at each build, before any rollback.
        here = self.root / 'selfhost'
        here.mkdir()
        (here / 'install.py').write_bytes((self.source / 'selfhost/install.py').read_bytes())
        with (self.root / '.git/info/exclude').open('a') as exclude:
            exclude.write('/selfhost/\n')
        script = (self.source / 'selfhost/riff').read_text().split('main "$@"')[0]
        script = script.replace('/etc/riff-image', '$REPO/pin')
        script += r'''
REPO=$PWD
HERE=$1
ENV_FILE=$PWD/settings
git() { if [ "$1" = fetch ]; then return 0; fi; command git "$@"; }
cmd_backup() { LAST_BACKUP=$REPO/test.tgz; touch "$LAST_BACKUP"; }
compose() {
  if [ "$1" = logs ]; then echo "$*"; return 1; fi
  [ "$1" = up ] || exit 90
  python3 -c '
from pathlib import Path
for name in ("package.json", "public/page", "public/unchanged", "settings", "test.tgz", "public"):
    expected = 0o600 if name in ("settings","test.tgz") else 0o755 if name == "public" else 0o644
    assert Path(name).stat().st_mode & 0o777 == expected, name
' || exit 91
  echo "build $(git rev-parse HEAD)"
  [ "$3" = --build ] && [ "$(git rev-parse HEAD)" != "$target" ] && [ "$fail_both" = no ]
}
fail_both=$3
cmd_update "$2"
'''
        for both in ('no', 'yes'):
            result = subprocess.run(['bash', '-c', script, str(ops.RIFF), str(here),
                                     self.target, both], cwd=self.root, text=True,
                                    stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
            self.assertEqual(result.returncode, 1, result.stdout)
            output = result.stdout
            self.assertLess(output.index('build '+self.target), output.index('logs --tail 20 riff'))
            self.assertLess(output.index('logs --tail 20 riff'), output.index('build '+self.previous))
            if both == 'yes':
                self.assertRegex(output, 'Riff is down.*sudo riff setup.*test.tgz')
                self.assertNotIn('running again', output)
            else:
                self.assertIn('previous version is running again', output)
            (self.root / 'test.tgz').unlink()

    def test_switch_and_rollback(self):
        self.fixture()
        real_run = ops.run
        candidate = dict(commit=self.target, version='2.0.0', digest=new['digest'])
        def local_run(*args, **kwargs):
            if args[:2] == ('git', 'fetch') or args[0] == ops.RIFF:
                return subprocess.CompletedProcess(args, 0, 'backup')
            if args[:3] == ('git', 'show', 'origin/main:selfhost/release.json'):
                return subprocess.CompletedProcess(args, 0, json.dumps(candidate))
            return real_run(*args, **kwargs)
        ops.git('update-ref', 'refs/remotes/origin/main', self.target)
        builds = []
        pin_modes = []
        def start(pin):
            builds.append(ops.git('rev-parse', 'HEAD'))
            for name in ('package.json', 'public/page', 'public/unchanged'):
                self.assertEqual(self.mode(name), 0o644)
            self.assertEqual(self.mode('public'), 0o755)
            self.assertEqual(self.mode('settings'), 0o600)
            if pin:
                pin_modes.append(self.mode('pin'))
                raise ValueError('failed start')
        with patch.object(ops, 'run', local_run), patch.object(ops, 'start', start), \
                patch.object(ops, 'pull', return_value=image(new)):
            with self.assertRaisesRegex(ValueError, 'previous installation'):
                ops.change('prebuilt')
        self.assertEqual(builds, [self.target, self.previous])
        self.assertEqual(pin_modes, [0o600])
        self.assertFalse(ops.PIN.exists())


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
        self.missing = False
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
            if cmd == 'ls-files':
                return ok()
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
            if args[1] == 'backup':
                return ok('Backed up to /var/backups/riff/test.tgz')
            if args[1]=='doctor' and self.failure=='doctor':
                print('  FAIL  Automatic updates disabled')
                fail('doctor')
            return ok()
        if args[:2] == ('docker','pull'):
            self.assertEqual(kwargs['stdout'], subprocess.PIPE)
            self.assertEqual(kwargs['stderr'], subprocess.STDOUT)
            self.events.append('pull')
            if self.missing:
                self.assertEqual(args[-1], image(old))
                self.missing = False
                return ok('Digest: ' + old['digest'])
            self.assertEqual(args[-1],image(new))
            if self.failure in ('unreachable','digest mismatch'):
                fail(self.failure)
            return ok('Digest: '+(old if self.failure=='reported' else new)['digest'])
        if args[:3] == ('docker','image','inspect'):
            if args[3:5] == ('--format', '{{.Id}}'):
                self.assertEqual(args[-1], ops.installed() or 'riff-server:local')
                return ok('expected-id')
            if self.missing:
                raise subprocess.CalledProcessError(1, args, stderr='Error: No such image')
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
        if args[-4:] == ('logs', '--tail', '20', 'riff'):
            self.events.append('logs')
            return ok()
        if args[-3:] == ('ps','-q','riff'):
            return ok('container-id')
        self.assertIn('--wait',args)
        self.assertEqual(kwargs['env']['RIFF_IMAGE'],ops.installed() or 'riff-server:local')
        self.assertIn('--no-build' if ops.installed() else '--build',args)
        self.events.append(('up',self.head,ops.installed()))
        if self.failure == 'both' or (self.failure == 'start' and self.head == new['commit']):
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
                if self.failure == 'start':
                    self.assertEqual(self.events[-3:-1], ['logs', 'checkout'])
                self.assertEqual(self.events[-1], ('up', old['commit'], image(old)))
                self.assertEqual(ops.installed(), image(old))

    def test_failed_rollback_reports_outage_and_backup(self):
        self.existing()
        self.failure = 'both'
        with self.assertRaisesRegex(ValueError, 'Riff is down.*sudo riff setup.*test.tgz'):
            ops.change('update')
        self.assertEqual(self.events.count('logs'), 2)

    def test_missing_pin_restored_except_during_doctor(self):
        self.existing()
        self.missing = True
        with self.assertRaisesRegex(ValueError, 'Cannot inspect pinned image'):
            ops.describe()
        self.assertEqual(self.events, [])
        for action in (ops.prepare, lambda: ops.change('update'), lambda: ops.change('source')):
            self.remote = old
            self.missing = True
            self.events.clear()
            action()
            self.assertEqual(self.events[0], 'pull')
            self.assertFalse(self.missing)

    def test_missing_pin_must_still_match(self):
        self.existing()
        self.missing = True
        self.failure = 'revision'
        with self.assertRaisesRegex(ValueError, 'mismatch'):
            ops.prepare()
        self.assertEqual(self.events, ['pull'])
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
