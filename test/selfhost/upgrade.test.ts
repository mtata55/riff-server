import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';

const read = (name:string) => fs.readFileSync(path.join(__dirname,'../../selfhost',name),'utf8');
const yaml = read('digitalocean.yaml');

it('installs prerequisites and swap up front and schedules a server-side fallback', () => {
  expect(yaml).toMatch(/package_update: true\npackage_upgrade: false\npackages: \[docker.io/);
  expect(yaml).toContain('swapon /swapfile');
  expect(yaml).toContain('OnActiveSec=15min');
  expect(yaml).toContain('systemctl enable --now riff-initial-upgrade.timer');
  expect(yaml).toContain('NEEDRESTART_SUSPEND=1');
  expect(yaml).toContain('"live-restore":true');
  expect(yaml).toContain('Automatic-Reboot "true"');
  expect(yaml).toContain('Automatic-Reboot-Time "04:00"');
  expect(yaml).not.toMatch(/bootcmd:|53riff-first-boot|Automatic-Reboot "false"/);
  expect(yaml).toContain('DPkg::Lock::Timeout=-1');
});

const script = yaml.split('      #!/bin/sh\n')[1].split('\nruncmd:')[0];
function run(message:string, now?:number, timerExit = 0) {
  return spawnSync('bash',['-c',`
    attempts=0
    apt-get() {
      attempts=$((attempts+1))
      if [ "$attempts" = 1 ]; then echo "$errorMessage" >&2; return 100; fi
      echo "$@"
    }
    touch() { echo "$1"; }
    sleep() { :; }
    date() {
      case "$*" in
        +%F) echo 2030-12-31 ;;
        +%s) echo ${now ?? 0} ;;
        "-d 2030-12-31 04:00 +%s") echo 14400 ;;
        "-d 2030-12-31 + 1 day +%F") echo 2031-01-01 ;;
        *) exit 2 ;;
      esac
    }
    systemd-run() { echo "$@"; return ${timerExit}; }
    ${script.replace('/var/run/reboot-required', now === undefined ? '/dev/null' : '/bin/sh')}
  `],{env:{...process.env,errorMessage:message},encoding:'utf8',timeout:2000});
}

it('retries an archive lock and marks completion only after a successful upgrade', () => {
  const ok = run('Could not get lock /var/cache/apt/archives/lock');
  expect(ok.status).toBe(0);
  expect(ok.stdout).not.toContain('reboot');
  expect(ok.stdout).toMatch(/dist-upgrade\n\/var\/lib\/riff-initial-upgrade.done/);
  const failed = run('Disk full');
  expect(failed.status).toBe(1);
  expect(failed.stdout).toBe('');
});

it.each([
  [14400 - 901, '2030-12-31'],
  [14400 - 900, '2031-01-01'],
  [14400, '2031-01-01'],
  [14400 + 1, '2031-01-01'],
] as const)('schedules only a deferred reboot at second %i of the day', (now, day) => {
  const result = run('Could not get lock', now);
  expect(result.status).toBe(0);
  expect(result.stdout).toContain('--on-calendar=' + day + ' 04:00:00');
  expect(result.stdout).toContain('if [ -f /var/run/reboot-required ]; then exec /usr/bin/systemctl reboot; fi');
});

it('reports scheduling failure instead of marking the upgrade complete', () => {
  const result = run('Could not get lock', 0, 1);
  expect(result.status).toBe(1);
  expect(result.stdout).not.toContain('riff-initial-upgrade.done');
});

it('reports pending, failed and finished upgrades separately from reboot needs', () => {
  const fn = read('riff').split('upgrade_status() {')[1].split('\n}')[0];
  const doctor = (finished:boolean, failed:boolean, reboot:boolean, automatic = true) => execFileSync('bash',['-c',`
    pass() { echo "$*"; }
    fail() { echo "$*"; }
    apt-config() {
      echo 'Unattended-Upgrade::Automatic-Reboot "${automatic}";'
      echo 'Unattended-Upgrade::Automatic-Reboot-Time "04:00";'
    }
    systemctl() { return ${failed ? 0 : 1}; }
    ${fn.replace('/etc/systemd/system/riff-initial-upgrade.service','/bin/sh')
      .replace('/var/lib/riff-initial-upgrade.done',finished ? '/bin/sh' : '/dev/null')
      .replace('/var/run/reboot-required',reboot ? '/bin/sh' : '/dev/null')}
  `],{encoding:'utf8'});
  expect(doctor(false,false,false)).toMatch(/pending.*No reboot needed/s);
  expect(doctor(false,true,false)).toContain('upgrade failed');
  expect(doctor(true,false,true)).toMatch(/finished.*Reboot needed.*04:00 server time/s);
  expect(doctor(true,false,true,false)).not.toContain('04:00');
});

it('checks setup, release integrity, switching and rollback without a live Docker host', () => {
  const result = spawnSync('python3',['-IB',path.join(__dirname,'install_test.py')],{encoding:'utf8'});
  expect(result.status,result.stderr).toBe(0);
});
