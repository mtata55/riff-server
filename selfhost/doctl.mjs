// Explicit named context only. Never export the CLI's credentials.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export function doctlCloud(context, exec = promisify(execFile)) {
  const run = async (...args) => {
    const { stdout } = await exec('doctl', ['--context', context, '--output', 'json', 'compute', ...args], {
      timeout: 90000, maxBuffer: 8388608,
    }).catch(() => { throw new Error(`doctl ${args[0]} ${args[1]} failed. Check your context and permissions before resuming.`); });
    const result = stdout.trim() ? JSON.parse(stdout) : [];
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
