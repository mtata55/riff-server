async function post(path, body) {
  const response = await fetch('/access/' + path, {
    method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body),
  });
  if (!response.ok) throw Error('Request refused');
  return response.json();
}

export async function passkey(mode) {
  const options = await post(mode + '/options', {});
  const registering = mode === 'register';
  const credential = registering
    ? await navigator.credentials.create({publicKey:PublicKeyCredential.parseCreationOptionsFromJSON(options)})
    : await navigator.credentials.get({publicKey:PublicKeyCredential.parseRequestOptionsFromJSON(options)});
  await post(mode + '/verify', credential.toJSON());
}

const join = document.querySelector('#join');
const recover = document.querySelector('#recover');
const message = document.querySelector('#message');
const login = document.querySelector('#passkey-login');
if (login) login.onclick = async () => {
  try {
    await passkey('login');
    if (join) message.textContent = 'Signed in. Press Join to accept.';
    else location.reload();
  } catch { message.textContent = 'Could not sign in. Try again or ask the owner for a recovery link.'; }
};

if (location.pathname.startsWith('/access/invite/') && !join) history.replaceState(null, '', location.pathname);
if (join || recover) {
  const secret = location.hash.slice(1);
  history.replaceState(null, '', location.pathname);
  const button = join || recover;
  button.onclick = async () => {
    button.disabled = true;
    let result;
    try {
      result = await post(location.pathname.slice('/access/'.length), {secret});
    } catch {
      message.textContent = 'Check your account and invitation. If the link expired, ask the owner for a new one.';
      button.disabled = false;
      return;
    }
    if (result.created || recover) {
      try {
        message.textContent = 'Save a passkey for your next sign-in.';
        await passkey('register');
      } catch {
        message.textContent = 'Passkey not saved. You are signed in for this session. If you get locked out, ask the owner for a new link.';
        const link = document.createElement('a');
        link.href = result.next;
        link.textContent = 'Continue to Riff';
        message.after(link);
        return;
      }
    }
    location.replace(result.next);
  };
}
