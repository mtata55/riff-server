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
  expect(yaml).toContain('Automatic-Reboot "false"');
  expect(yaml).toContain('if [ -f /var/lib/riff-initial-upgrade.done ]; then rm -f /etc/apt/apt.conf.d/53riff-first-boot');
  expect(yaml).toContain('DPkg::Lock::Timeout=-1');
});

it('retries an archive lock and marks completion only after a successful upgrade', () => {
  const script = yaml.split('      #!/bin/sh\n')[1].split('\nruncmd:')[0];
  const run = (message:string) => spawnSync('bash',['-c',`
    attempts=0
    apt-get() {
      attempts=$((attempts+1))
      if [ "$attempts" = 1 ]; then echo "$errorMessage" >&2; return 100; fi
      echo "$@"
    }
    touch() { echo "$1"; }
    sleep() { :; }
    ${script}
  `],{env:{...process.env,errorMessage:message},encoding:'utf8',timeout:2000});
  const ok = run('Could not get lock /var/cache/apt/archives/lock');
  expect(ok.status).toBe(0);
  expect(ok.stdout).toMatch(/dist-upgrade\n\/var\/lib\/riff-initial-upgrade.done/);
  const failed = run('Disk full');
  expect(failed.status).toBe(1);
  expect(failed.stdout).toBe('');
});

it('reports pending, failed and finished upgrades separately from reboot needs', () => {
  const fn = read('riff').split('upgrade_status() {')[1].split('\n}')[0];
  const doctor = (finished:boolean, failed:boolean, reboot:boolean) => execFileSync('bash',['-c',`
    pass() { echo "$*"; }
    fail() { echo "$*"; }
    systemctl() { return ${failed ? 0 : 1}; }
    ${fn.replace('/etc/systemd/system/riff-initial-upgrade.service','/bin/sh')
      .replace('/var/lib/riff-initial-upgrade.done',finished ? '/bin/sh' : '/dev/null')
      .replace('/var/run/reboot-required',reboot ? '/bin/sh' : '/dev/null')}
  `],{encoding:'utf8'});
  expect(doctor(false,false,false)).toMatch(/pending.*No reboot needed/s);
  expect(doctor(false,true,false)).toContain('upgrade failed');
  expect(doctor(true,false,true)).toMatch(/finished.*Reboot needed/s);
});
