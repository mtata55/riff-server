// Produce a tarball for review. Publishing is a separate operator action.
import { releaseInfo, repository } from './release.mjs';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [version, revision, image] = process.argv.slice(2);
if (!image?.startsWith(repository+'@')) throw new Error('Expected the public Riff image pinned by digest.');
const release = releaseInfo({version,commit:revision,digest:image.slice(repository.length+1)});
const dir = mkdtempSync(join(tmpdir(), 'riff-pack-'));
for (const file of ['launch.mjs','doctl.mjs','starter.mjs','release.mjs','digitalocean.yaml','README.md']) copyFileSync(new URL(file, import.meta.url), join(dir,file));
copyFileSync(new URL('../LICENSE', import.meta.url), join(dir,'LICENSE'));
writeFileSync(join(dir,'release.json'), JSON.stringify(release,null,2)+'\n');
writeFileSync(join(dir,'package.json'), JSON.stringify({
  name:'create-riff-server',version,type:'module',license:'MIT',engines:{node:'>=22'},
  bin:{'create-riff-server':'launch.mjs'},repository:'github:mtata55/riff-server',
},null,2));
execFileSync('npm',['pack','--ignore-scripts','--pack-destination',process.cwd()], {cwd:dir,stdio:'inherit'});
