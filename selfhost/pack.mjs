// Produce a tarball for review. Publishing is a separate operator action.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [version, revision, image] = process.argv.slice(2);
if (!/^\d+\.\d+\.\d+(-[a-z0-9.-]+)?$/.test(version ?? '') || !/^[a-f0-9]{40}$/.test(revision ?? '') ||
    !/^ghcr\.io\/[a-z0-9._-]+\/riff-server@sha256:[0-9a-f]{64}$/.test(image ?? '')) {
  throw new Error('Usage: node selfhost/pack.mjs VERSION COMMIT IMAGE@sha256:DIGEST');
}
const dir = mkdtempSync(join(tmpdir(), 'riff-pack-'));
for (const file of ['launch.mjs','doctl.mjs','starter.mjs','README.md']) copyFileSync(new URL(file, import.meta.url), join(dir,file));
copyFileSync(new URL('../LICENSE', import.meta.url), join(dir,'LICENSE'));
const config = readFileSync(new URL('digitalocean.yaml', import.meta.url), 'utf8');
if (!config.includes('    ln -s /opt/riff')) throw new Error('Missing installer anchor');
writeFileSync(join(dir,'digitalocean.yaml'), config.replace('    ln -s /opt/riff',
  `    git -C /opt/riff checkout --detach ${revision}\n    echo '${image}' > /etc/riff-image\n    ln -s /opt/riff`));
writeFileSync(join(dir,'package.json'), JSON.stringify({
  name:'create-riff-server',version,type:'module',license:'MIT',engines:{node:'>=22'},
  bin:{'create-riff-server':'launch.mjs'},repository:'github:mtata55/riff-server',
},null,2));
execFileSync('npm',['pack','--ignore-scripts','--pack-destination',process.cwd()], {cwd:dir,stdio:'inherit'});
