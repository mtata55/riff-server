import { readFileSync } from 'node:fs';

export const repository = 'ghcr.io/mtata55/riff-server';

// A source checkout may precede the first published image. Invalid metadata
// must never turn into a tag, a shell fragment or an implicit downgrade.
export function releaseInfo(value) {
  const keys = Object.keys(value ?? {}).sort().join(',');
  if (keys === 'released' && value.released === false) return null;
  if (keys !== 'commit,digest,version' ||
      typeof value.version !== 'string' || !/^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/.test(value.version) ||
      typeof value.commit !== 'string' || !/^[0-9a-f]{40}$/.test(value.commit) ||
      typeof value.digest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(value.digest)) {
    throw new Error('Invalid self-host release metadata.');
  }
  return {version:value.version,commit:value.commit,digest:value.digest};
}

export function readRelease() {
  const text = readFileSync(new URL('release.json', import.meta.url),'utf8');
  const value = JSON.parse(text);
  if (text.match(/"\s*:/g)?.length !== Object.keys(value).length) throw new Error('Duplicate release field.');
  return releaseInfo(value);
}

export function cloudConfig(template, install, packaged) {
  install ??= {mode:'source'}; // Older launchers built from source.
  const {mode,release} = install;
  if (mode !== 'source' && mode !== 'prebuilt') throw new Error('Invalid installation mode.');
  const pin = release && releaseInfo(release);
  if (mode === 'prebuilt' && !pin) throw new Error('Missing pinned release.');
  const anchor = '    ln -s /opt/riff';
  if (!template.includes(anchor)) throw new Error('Missing installer anchor');
  // The build commit's own release.json necessarily describes an older
  // release. Carry the selected record outside the checkout.
  const checkout = pin && (mode === 'prebuilt' || packaged)
    ? `    git -C /opt/riff merge-base --is-ancestor ${pin.commit} HEAD\n    git -C /opt/riff checkout --detach ${pin.commit}\n` : '';
  const request = mode === 'source' ? 'source' : JSON.stringify(pin);
  return template.replace(anchor, checkout + `    echo '${request}' > /etc/riff-install-request\n` + anchor);
}
