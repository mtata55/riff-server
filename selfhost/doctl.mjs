// Explicit named context only. Never export the CLI's credentials.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

// Only report known fields. Command output and API messages may contain credentials.
export class CloudError extends Error {
  constructor(kind, action, status) {
    const scope = kind.replace('-', '_') + ':' + action;
    const reason = status === 403 ? '403 Forbidden. Check for missing ' + scope + ' permission.'
      : status === 401 ? '401 Unauthorized. Check your token.'
      : status ? 'HTTP ' + status : 'Check your connection and credentials, then run again to resume.';
    super('DigitalOcean ' + kind + ' ' + action + ' failed. ' + reason);
  }
}

export function doctlCloud(context, exec = promisify(execFile)) {
  const run = async (...args) => {
    const { stdout } = await exec('doctl', ['--context', context, '--output', 'json', 'compute', ...args], {
      timeout: 90000, maxBuffer: 8388608,
    }).catch(err => {
      const detail = String(err.stderr || err.message);
      const status = /\b403\b|forbidden/i.test(detail) ? 403 : Number(detail.match(/\b([45]\d\d)\b/)?.[1]);
      throw new CloudError(args[0], ['get','list'].includes(args[1]) ? 'read' : args[1], status);
    });
    let result;
    try {
      result = !stdout.trim() && args[1] !== 'list' ? [] : JSON.parse(stdout);
      if (args[1] === 'list' && !Array.isArray(result)) throw new Error();
    } catch {
      throw new CloudError(args[0], args[1]);
    }
    return Array.isArray(result) ? result : [result];
  };
  const rules = entries => entries.map(({protocol,ports,sources,destinations}) =>
    [`protocol:${protocol}`, ...(ports ? ['ports:' + ports] : []),
      ...(sources ?? destinations).addresses.map(ip => 'address:' + ip)].join(',')).join(' ');
  const byName = async (kind, name) => (await run(kind,'list')).filter(x => x.name === name);
  return {
    price: async slug => (await run('size','list')).find(s => s.slug === slug)?.price_monthly,
    droplets: async tag => (await run('droplet','list','--tag-name',tag)).filter(d => d.tags?.includes(tag)),
    firewalls: tag => byName('firewall', tag),
    tags: tag => byName('tag', tag),
    keys: tag => byName('ssh-key', tag),
    async call(method, route, body) {
      if (method === 'DELETE') {
        const parts = route.split('/');
        const kind = {tags:'tag', droplets:'droplet', firewalls:'firewall', account:'ssh-key'}[parts[1]];
        if (!kind) throw new Error('Unknown resource');
        return run(kind, 'delete', parts.at(-1), '--force');
      }
      if (method === 'GET' && route.startsWith('/droplets/')) {
        return {droplet:(await run('droplet','get',route.split('/').at(-1)))[0]};
      }
      if (method !== 'POST') throw new Error('Unsupported cloud command');
      switch (route) {
        case '/tags':
          if (!(await byName('tag', body.name)).length) await run('tag','create',body.name);
          return;
        case '/account/keys':
          return {ssh_key:(await run('ssh-key','create',body.name,'--public-key',body.public_key))[0]};
        case '/firewalls':
          return run('firewall','create','--name',body.name,'--tag-names',body.tags.join(','),
            '--inbound-rules',rules(body.inbound_rules),'--outbound-rules',rules(body.outbound_rules));
        case '/droplets':
          return {droplet:(await run('droplet','create',body.name,'--image',body.image,'--region',body.region,
            '--size',body.size,'--ssh-keys',body.ssh_keys.join(','),'--tag-names',body.tags.join(','),'--user-data',body.user_data))[0]};
        default: throw new Error('Unsupported resource');
      }
    },
  };
}
