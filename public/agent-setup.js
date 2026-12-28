// The browser cookie is separate from the OAuth device list. An active
// device represents a CLI login or a connected agent.
export function agentCommand(devices, host, now = Date.now()) {
  if (!Array.isArray(devices) || devices.some(d => !d.revokedAt && Date.parse(d.expiresAt) > now)) return '';
  return 'npx -y getriff@latest login ' + host;
}

export function watchAgent(email, api, show) {
  const key = 'riff:agent-setup:' + email;
  let stopped = false;
  let checking = false;
  let timer;
  function stop() {
    stopped = true;
    clearInterval(timer);
    window.removeEventListener('focus', refresh);
    window.removeEventListener('storage', onStorage);
  }
  function onStorage(event) {
    if (event.key === key && event.newValue === '1') {
      stop();
      show('');
    }
  }
  async function refresh() {
    if (stopped || checking || document.hidden) return;
    checking = true;
    try {
      const {devices} = await api('GET', '/account/devices');
      if (!stopped) show(agentCommand(devices, location.host));
    } catch {
      if (!stopped) show('');
    } finally { checking = false; }
  }
  try { if (localStorage.getItem(key) === '1') return {stop}; } catch {}
  window.addEventListener('focus', refresh);
  window.addEventListener('storage', onStorage);
  timer = setInterval(refresh, 30000);
  refresh();
  return {stop, dismiss() {
    stop();
    show('');
    try { localStorage.setItem(key, '1'); } catch {}
  }};
}
