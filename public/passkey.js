class PasskeyError extends Error {}

export function passkeyMessage(error) {
  if (error instanceof PasskeyError) return error.message;
  if (error?.name === 'NotAllowedError' || error?.name === 'AbortError') {
    return 'The passkey prompt was cancelled or timed out.';
  }
  if (error?.name === 'NotSupportedError') return 'This browser does not support passkeys. Try a current browser.';
  return 'The device could not complete the passkey request.';
}

async function post(path, body) {
  let response;
  try {
    response = await fetch('/access/' + path, {
      method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body),
    });
  } catch {
    throw new PasskeyError('Network error. Check your connection and try again.');
  }
  if (!response.ok) throw new PasskeyError('The server refused the request. Check your session and try again.');
  return response.json();
}

export async function passkey(mode) {
  const registering = mode === 'register';
  const parse = registering ? 'parseCreationOptionsFromJSON' : 'parseRequestOptionsFromJSON';
  if (!globalThis.PublicKeyCredential?.[parse] || !navigator.credentials?.[registering ? 'create' : 'get']) {
    throw new PasskeyError('This browser does not support passkeys. Try a current browser.');
  }
  const publicKey = PublicKeyCredential[parse](await post(mode + '/options', {}));
  const credential = registering
    ? await navigator.credentials.create({publicKey})
    : await navigator.credentials.get({publicKey});
  if (!credential?.toJSON) throw new PasskeyError('This browser does not support passkeys. Try a current browser.');
  await post(mode + '/verify', credential.toJSON());
}

function setupAccessPage() {
  const join = document.querySelector('#join');
  const recover = document.querySelector('#recover');
  const message = document.querySelector('#message');
  const login = document.querySelector('#passkey-login');
  if (login) login.onclick = async () => {
    try {
      await passkey('login');
      if (join) message.textContent = 'Signed in. Press Join to accept.';
      else location.reload();
    } catch (error) { message.textContent = passkeyMessage(error); }
  };

  const secret = location.hash.slice(1);
  if (location.pathname.startsWith('/access/')) history.replaceState(null, '', location.pathname);
  const copy = document.querySelector('#copy-join');
  if (copy && /^mtk_[A-Za-z0-9_-]{43}$/.test(secret) && /^\/access\/invite\/[a-f0-9]{64}$/.test(location.pathname)
      && /^https:\/\/[a-z0-9.-]+(:[0-9]+)?$/.test(location.origin)) {
    copy.hidden = false;
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(`npx -y getriff@latest join '${location.origin}${location.pathname}#${secret}'`);
        message.textContent = 'Copied. Keep the command private.';
      } catch { message.textContent = 'Could not copy. You can still join here.'; }
    };
  }
  const button = join || recover;
  if (!button) return;
  button.onclick = async () => {
    button.disabled = true;
    let result;
    try {
      result = await post(location.pathname.slice('/access/'.length), {secret});
    } catch (error) {
      message.textContent = passkeyMessage(error) + ' Check your account and link.';
      button.disabled = false;
      return;
    }
    copy?.remove();
    if (!result.created && !recover) return location.replace(result.next);

    // The link has been consumed. From here on, only use the session cookie.
    const link = document.createElement('a');
    link.href = result.next;
    link.textContent = 'Continue to Riff';
    button.textContent = 'Try again';
    button.onclick = async () => {
      button.disabled = true;
      message.textContent = 'Save a passkey for your next sign-in.';
      try {
        await passkey('register');
        location.replace(result.next);
      } catch (error) {
        message.textContent = passkeyMessage(error) + ' You are signed in for this session. You can add a passkey later from the home page. If you get locked out, ask the owner for a new link.';
        message.after(link);
        button.disabled = false;
      }
    };
    await button.onclick();
  };
}

setupAccessPage();
