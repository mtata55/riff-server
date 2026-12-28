import { watchAgent } from './agent-setup.js';
import { html, render, useState, useEffect, useCallback, useRef } from '/vendor/htm-preact-3.1.1.module.js';

const API = '/api';

// --- Auth state (module-level so api() can access it) ---
let _authConfig = null; // { googleClientId, allowedDomain } — fetched on load

async function api(method, path, body) {
  const headers = { 'Content-Type': 'application/json' };
  const opts = { method, headers, credentials: 'same-origin' };
  if (body) opts.body = JSON.stringify(body);
  const res = await fetch(`${API}${path}`, opts);
  const data = await res.json();
  if (!res.ok) {
    if (res.status === 401) {
      // Session expired — redirect to sign-in
      window.location.reload();
    }
    throw new Error(data.error || 'Request failed');
  }
  return data;
}

async function fetchAuthConfig() {
  try {
    const res = await fetch(`${API}/auth/config`);
    _authConfig = await res.json();
  } catch {
    _authConfig = { googleClientId: null, allowedDomain: null };
  }
  return _authConfig;
}

// --- Media helpers ---

async function checkMagicBytes(file) {
  const buf = await file.slice(0, 64).arrayBuffer();
  const h = new Uint8Array(buf);
  const sigs = [
    [0x7f,0x45,0x4c,0x46], [0x4d,0x5a], [0xfe,0xed,0xfa,0xce],
    [0xfe,0xed,0xfa,0xcf], [0xca,0xfe,0xba,0xbe], [0xd0,0xcf,0x11,0xe0],
  ];
  for (const sig of sigs) {
    if (sig.every((b, i) => h[i] === b)) throw new Error(`Blocked: executable file detected (${file.name})`);
  }
  const text = new TextDecoder().decode(h).slice(0, 64).toLowerCase();
  if (text.startsWith('#!/') || text.startsWith('@echo off') || text.startsWith('powershell')) {
    throw new Error(`Blocked: script file detected (${file.name})`);
  }
}

async function uploadAttachment(file) {
  await checkMagicBytes(file);
  // 1. Get presigned upload URL
  const { key, uploadUrl } = await api('POST', '/media/upload-url', {
    filename: file.name,
    contentType: file.type || 'application/octet-stream',
    size: file.size,
  });
  // 2. Upload directly to R2
  const uploadRes = await fetch(uploadUrl, {
    method: 'PUT',
    headers: { 'Content-Type': file.type || 'application/octet-stream' },
    body: file,
  });
  if (!uploadRes.ok) throw new Error('Upload failed');
  return { key, filename: file.name, contentType: file.type || 'application/octet-stream', size: file.size };
}

function renderAttachments(attachments) {
  if (!attachments?.length) return '';
  return html`
    <div class="msg-attachments">
      ${attachments.map(att => {
        const isImage = att.contentType?.startsWith('image/');
        return html`
          <div key=${att.key} class="msg-attachment">
            ${isImage ? html`
              <img class="msg-attachment__img" src="" data-att-key=${att.key} alt=${att.filename}
                onClick=${(e) => { if (e.target.src) window.open(e.target.src, '_blank'); }}
                title="Click to open full size"
                ref=${el => { if (el && !el.src.includes('media')) loadAttachmentUrl(el, att.key); }} />
            ` : html`
              <a class="msg-attachment__file" href="#" data-att-key=${att.key}
                onClick=${async (e) => { e.preventDefault(); const { url } = await api('GET', '/media/download-url?key=' + encodeURIComponent(att.key)); window.open(url, '_blank'); }}>
                📎 ${att.filename} (${formatSize(att.size)})
              </a>
            `}
          </div>
        `;
      })}
    </div>
  `;
}

async function loadAttachmentUrl(el, key) {
  try {
    const { url } = await api('GET', '/media/download-url?key=' + encodeURIComponent(key));
    el.src = url;
  } catch { /* silent */ }
}

function formatSize(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

function AttachButton({ files, setFiles, mediaEnabled }) {
  const fileRef = useRef(null);
  if (!mediaEnabled) return '';
  return html`
    <div class="attach-area">
      <input type="file" ref=${fileRef} multiple style="display:none"
        onChange=${e => { setFiles(prev => [...prev, ...Array.from(e.target.files)].slice(0, 5)); e.target.value = ''; }} />
      <button class="btn-attach" onClick=${() => fileRef.current?.click()} title="Attach file (max 5)">📎</button>
      ${files.length > 0 && html`
        <div class="attach-chips">
          ${files.map((f, i) => html`
            <span key=${i} class="attach-chip">
              ${f.name} (${formatSize(f.size)})
              <span class="attach-chip__remove" onClick=${() => setFiles(prev => prev.filter((_, j) => j !== i))}>×</span>
            </span>
          `)}
        </div>
      `}
    </div>
  `;
}

// Wrap box-drawing / ASCII-art blocks in code fences so marked renders them as <pre>
function wrapBoxDrawing(md) {
  const boxChars = /[─│┌┐└┘├┤┬┴┼═║╔╗╚╝╠╣╦╩╬▼▲]/;
  const lines = md.split('\n');
  const result = [];
  let inBlock = false;
  for (const line of lines) {
    const isBox = boxChars.test(line);
    if (isBox && !inBlock) {
      result.push('```');
      inBlock = true;
    } else if (!isBox && inBlock) {
      result.push('```');
      inBlock = false;
    }
    result.push(line);
  }
  if (inBlock) result.push('```');
  return result.join('\n');
}

// Markdown renderer (uses marked + DOMPurify from /vendor, loaded in index.html).
// Every markdown render in this app flows through here, and every caller hands
// the result to dangerouslySetInnerHTML — so this function is the single
// chokepoint where untrusted markdown becomes DOM. DOMPurify.sanitize() runs on
// the marked.parse() output so any <script>, on*= handler, javascript: URI, or
// other XSS payload smuggled into a spec/discussion/reply/resolution body is
// stripped before it reaches the page. This is the fix for the audit's #1 finding:
// stored XSS via marked + dangerouslySetInnerHTML stole all three API keys.
function renderMarkdown(md) {
  if (!md) return '';
  if (typeof marked !== 'undefined' && typeof DOMPurify !== 'undefined') {
    return DOMPurify.sanitize(marked.parse(wrapBoxDrawing(md)));
  }
  if (typeof marked !== 'undefined') {
    // DOMPurify hasn't loaded yet — refuse to render unsanitized HTML rather
    // than fall through to a vulnerable path. Show the raw markdown instead.
    return md.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>');
  }
  // Fallback if marked hasn't loaded either.
  return md.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>');
}

function timeAgo(iso) {
  const diff = Date.now() - new Date(iso).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

const PARTICIPANT_COLORS = [
  { border: '#2563eb', text: '#1d4ed8' },  // blue
  { border: '#d97706', text: '#b45309' },  // amber
  { border: '#059669', text: '#047857' },  // green
  { border: '#9333ea', text: '#7e22ce' },  // violet
  { border: '#dc2626', text: '#b91c1c' },  // red
  { border: '#0891b2', text: '#0e7490' },  // cyan
  { border: '#c026d3', text: '#a21caf' },  // fuchsia
  { border: '#65a30d', text: '#4d7c0f' },  // lime
];

function participantColor(name, participants) {
  const idx = participants.findIndex(p => p.name === name);
  return PARTICIPANT_COLORS[(idx === -1 ? participants.length : idx) % PARTICIPANT_COLORS.length];
}

const dmApi = api;

// Toast system
function Toasts({ toasts }) {
  return html`
    <div class="toast-container">
      ${toasts.map(t => html`<div class="toast" key=${t.id}>${t.message}</div>`)}
    </div>
  `;
}

function PasskeyButton({ mode }) {
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const login = mode === 'login';
  async function submit() {
    setBusy(true);
    setMessage('');
    try {
      const { passkey, passkeyMessage } = await import('/passkey.js');
      try {
        await passkey(mode);
        if (login) location.reload();
        else setMessage('Passkey saved.');
      } catch (err) { setMessage(passkeyMessage(err)); }
    } catch { setMessage('Could not load passkey support. Check your connection and try again.'); }
    finally { setBusy(false); }
  }
  return html`<div>
    <button class=${login ? 'btn-primary' : 'btn-secondary btn-small'} disabled=${busy} onClick=${submit}>
      ${login ? 'Sign in with passkey' : 'Add a passkey'}
    </button>
    <div role="status" class="passkey-status">${message}</div>
  </div>`;
}

function AgentSetup({ email }) {
  const [command, setCommand] = useState('');
  const [notice, setNotice] = useState('');
  const watcher = useRef(null);
  useEffect(() => {
    watcher.current = watchAgent(email, api, setCommand);
    return watcher.current.stop;
  }, [email]);
  if (!command) return null;
  async function copy() {
    try { await navigator.clipboard.writeText(command); setNotice('Copied'); }
    catch { setNotice('Select the command to copy it manually.'); }
  }
  return html`<aside class="agent-setup">
    <button class="btn-icon" style="float:right" aria-label="Dismiss agent setup" onClick=${()=>watcher.current.dismiss()}>×</button>
    <h3>Connect your agent</h3>
    <p>Run this in your terminal and sign in with this browser.</p>
    <div><code>${command}</code> <button class="btn-secondary btn-small" onClick=${copy}>Copy</button>
      <span role="status">${notice}</span></div>
    <p>Then ask your agent, “List my Riff specs and open the one I just joined.”</p>
  </aside>`;
}

// Sign-In Screen
function SignInScreen({ onSignIn }) {
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    Promise.all([fetchAuthConfig(), fetch(API + '/auth/me').then(r => r.json())])
      .then(([, data]) => { if (data.user) onSignIn(data.user); })
      .catch(() => {})
      .finally(() => setLoading(false));
  }, []);
  if (loading) return html`<div class="loading">Loading...</div>`;
  const providers = _authConfig?.providers || [];
  return html`<div class="join-screen">
    <h2>Riff</h2>
    ${_authConfig?.passkeys && html`<${PasskeyButton} mode="login" />`}
    ${providers.includes('google') && html`<a class="btn-primary" href="/oauth/google/start">Sign in with Google</a>`}
    ${providers.includes('github') && html`<a class="btn-primary" href="/oauth/github/start">Sign in with GitHub</a>`}
    ${!_authConfig?.passkeys && !providers.length && html`<p>Sign-in is not configured. Ask the server owner for access. Owners can reopen a session with the launcher’s --login option or run sudo riff owner-login over SSH.</p>`}
    ${_authConfig?.allowedDomain && html`<p>Use your @${_authConfig.allowedDomain} account.</p>`}
  </div>`;
}

// DM Badge — unread count in header
function DmBadge({ user }) {
  const [unread, setUnread] = useState(0);

  const loadTriage = useCallback(async () => {
    if (!user.email) return;
    try {
      const data = await dmApi('GET', '/dm/triage');
      setUnread(data.unread || 0);
    } catch { /* ignore */ }
  }, [user.email]);

  useEffect(() => {
    loadTriage();
    if (!user.email) return;
    const sseToken = '';
    const es = new EventSource(`/events/dm/${encodeURIComponent(user.email)}${sseToken}`);
    es.addEventListener('dm_received', () => loadTriage());
    es.addEventListener('dm_read', () => loadTriage());
    return () => es.close();
  }, [user.email]);

  return html`
    <a class="dm-badge" href="#/dm" onClick=${e => { e.preventDefault(); window.location.hash = '/dm'; }}>
      Riffs${unread > 0 ? html` <span class="dm-badge__count">${unread}</span>` : ''}
    </a>
  `;
}

// DM Inbox
function DmInbox({ user, onBack, initialMessageId }) {
  const [messages, setMessages] = useState([]);
  const [loading, setLoading] = useState(true);
  const [selectedId, setSelectedId] = useState(initialMessageId || null);
  const [filterUnread, setFilterUnread] = useState(false);
  const [filterIntents, setFilterIntents] = useState([]);
  const [searchText, setSearchText] = useState('');

  const loadInbox = useCallback(async () => {
    if (!user.email) { setLoading(false); return; }
    try {
      const data = await dmApi('GET', '/dm/inbox?limit=50');
      setMessages(data.messages || []);
    } catch (e) { console.error(e); }
    setLoading(false);
  }, [user.email]);

  useEffect(() => { loadInbox(); }, []);

  // SSE for real-time updates
  useEffect(() => {
    if (!user.email) return;
    const sseToken = '';
    const es = new EventSource(`/events/dm/${encodeURIComponent(user.email)}${sseToken}`);
    es.addEventListener('dm_received', () => loadInbox());
    es.addEventListener('dm_read', () => loadInbox());
    return () => es.close();
  }, [user.email]);

  // Handle hash changes for thread navigation
  useEffect(() => {
    const handleHash = () => {
      const match = window.location.hash.match(/^#\/dm\/(.+)$/);
      setSelectedId(match ? match[1] : null);
    };
    window.addEventListener('hashchange', handleHash);
    return () => window.removeEventListener('hashchange', handleHash);
  }, []);

  if (selectedId) {
    return html`<${DmThread} messageId=${selectedId} user=${user}
      onBack=${() => { window.location.hash = '/dm'; setSelectedId(null); loadInbox(); }} />`;
  }

  if (!user.email) {
    return html`
      <div>
        <span class="back-link" onClick=${onBack}>${'\u2190'} Back</span>
        <div class="loading">Email required to use DMs. Sign in with an email address.</div>
      </div>
    `;
  }

  if (loading) return html`<div class="loading">Loading...</div>`;

  // Group messages by threadId
  const threads = new Map();
  for (const msg of messages) {
    if (!threads.has(msg.threadId)) {
      threads.set(msg.threadId, []);
    }
    threads.get(msg.threadId).push(msg);
  }

  // Build thread summaries
  let threadSummaries = [];
  for (const [threadId, msgs] of threads) {
    const sorted = msgs.sort((a, b) => new Date(b.sentAt) - new Date(a.sentAt));
    const latest = sorted[0];
    const unreadCount = msgs.filter(m => !m.readAt && !m.isSender).length;
    const otherParty = latest.isSender
      ? { name: latest.toDisplayName || latest.to, email: latest.to }
      : { name: latest.fromDisplayName || latest.from, email: latest.from };
    threadSummaries.push({
      threadId,
      latest,
      unreadCount,
      otherParty,
      intent: latest.intent,
      allMessages: msgs,
    });
  }
  // Sort by latest message time
  threadSummaries.sort((a, b) => new Date(b.latest.sentAt) - new Date(a.latest.sentAt));

  // Apply filters
  if (filterUnread) {
    threadSummaries = threadSummaries.filter(t => t.unreadCount > 0);
  }
  if (filterIntents.length > 0) {
    threadSummaries = threadSummaries.filter(t =>
      t.allMessages.some(m => filterIntents.includes(m.intent))
    );
  }
  if (searchText.trim()) {
    const q = searchText.trim().toLowerCase();
    threadSummaries = threadSummaries.filter(t =>
      t.otherParty.name.toLowerCase().includes(q) ||
      t.otherParty.email.toLowerCase().includes(q) ||
      t.allMessages.some(m => m.body.toLowerCase().includes(q))
    );
  }

  const toggleIntent = (intent) => {
    setFilterIntents(prev =>
      prev.includes(intent) ? prev.filter(i => i !== intent) : [...prev, intent]
    );
  };

  const intents = ['fyi', 'request', 'coordination', 'personal'];

  return html`
    <div>
      <span class="back-link" onClick=${onBack}>${'\u2190'} Back</span>
      <div class="header" style="border-bottom: none; margin-bottom: 8px;">
        <h1>Riffs</h1>
      </div>
      <div class="dm-filters">
        <button class="dm-filter-pill ${filterUnread ? 'dm-filter-pill--active' : ''}"
          onClick=${() => setFilterUnread(!filterUnread)}>Unread only</button>
        ${intents.map(intent => html`
          <button key=${intent}
            class="dm-filter-pill intent-${intent} ${filterIntents.includes(intent) ? 'dm-filter-pill--active' : ''}"
            onClick=${() => toggleIntent(intent)}>${intent}</button>
        `)}
        <input class="dm-search" type="text" placeholder="Search..."
          value=${searchText} onInput=${e => setSearchText(e.target.value)} />
      </div>
      <div style="margin-top: 12px;">
        ${threadSummaries.map(t => html`
          <div key=${t.threadId} class="dm-thread-card ${t.unreadCount > 0 ? 'dm-thread-card--unread' : ''}"
            onClick=${() => { window.location.hash = '/dm/' + t.latest.id; setSelectedId(t.latest.id); }}>
            <div class="spec-card__header">
              <h4 class="spec-card__title">${t.otherParty.name}</h4>
              <span class="spec-card__time">${timeAgo(t.latest.sentAt)}</span>
            </div>
            <p class="spec-card__desc">${t.latest.body.length > 120 ? t.latest.body.slice(0, 120) + '...' : t.latest.body}</p>
            <div class="spec-card__footer">
              <span class="status-badge intent-${t.latest.intent}">${t.latest.intent}</span>
              ${t.unreadCount > 0 ? html`<span class="spec-card__meta" style="font-weight: 600; color: #2563eb;">${t.unreadCount} unread</span>` : ''}
              ${t.latest.specId ? html`<span class="spec-card__meta">spec: ${t.latest.specId}</span>` : ''}
            </div>
          </div>
        `)}
        ${threadSummaries.length === 0 && messages.length > 0 && html`<p style="color: #999; margin-top: 12px;">No threads match your filters.</p>`}
        ${messages.length === 0 && html`<p style="color: #999; margin-top: 12px;">No messages yet.</p>`}
      </div>
    </div>
  `;
}

// DM Thread — conversation view
function DmThread({ messageId, user, onBack }) {
  const [thread, setThread] = useState([]);
  const [message, setMessage] = useState(null);
  const [loading, setLoading] = useState(true);
  const [replyText, setReplyText] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [attachFiles, setAttachFiles] = useState([]);
  const [replyingTo, setReplyingTo] = useState(null);

  const loadThread = useCallback(async () => {
    try {
      const data = await dmApi('GET', `/dm/messages/${messageId}`);
      setMessage(data.message);
      setThread(data.thread || []);
      setError('');
    } catch (e) { setError(e.message); }
    setLoading(false);
  }, [messageId]);

  useEffect(() => { loadThread(); }, [messageId]);

  const handleReply = async () => {
    if (!replyText.trim() || sending) return;
    setSending(true);
    try {
      // Upload attachments first
      let attachments;
      if (attachFiles.length > 0) {
        attachments = await Promise.all(attachFiles.map(f => uploadAttachment(f)));
      }
      const replyTargetId = replyingTo ? replyingTo.id : messageId;
      const body = { messageId: replyTargetId, body: replyText };
      if (attachments?.length) body.attachments = attachments;
      await api('POST', '/dm/reply', body);
      setReplyText('');
      setAttachFiles([]);
      setReplyingTo(null);
      await loadThread();
    } catch (e) { setError(e.message); }
    setSending(false);
  };

  if (loading) return html`<div class="loading">Loading...</div>`;
  if (error && !message) return html`
    <div>
      <span class="back-link" onClick=${onBack}>${'<'} Back to inbox</span>
      <div class="error-msg">${error}</div>
    </div>
  `;

  const sorted = [...thread].sort((a, b) => new Date(a.sentAt) - new Date(b.sentAt));
  const otherParty = message.isSender
    ? (message.toDisplayName || message.to)
    : (message.fromDisplayName || message.from);

  return html`
    <div>
      <span class="back-link" onClick=${onBack}>${'<'} Back to inbox</span>
      <div class="header" style="border-bottom: none; margin-bottom: 8px;">
        <h1>${otherParty}</h1>
        ${message.specId && html`
          <a href="#/spec/${message.specId}" style="font-size: 0.85rem; color: #2563eb;">View spec</a>
        `}
      </div>
      ${error && html`<div class="error-msg">${error}</div>`}
      <div class="dm-thread-messages">
        ${sorted.map(msg => {
          const isMine = msg.from === user.email;
          const isReplyToSpecific = msg.replyTo && msg.replyTo !== sorted[0]?.id;
          const quoted = isReplyToSpecific ? sorted.find(m => m.id === msg.replyTo) : null;
          return html`
            <div key=${msg.id} id="dm-msg-${msg.id}" class="dm-message ${isMine ? 'dm-message--mine' : 'dm-message--theirs'}">
              ${quoted && html`
                <div class="dm-message__quote" onClick=${() => {
                  const el = document.getElementById('dm-msg-' + quoted.id);
                  if (el) { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); el.classList.add('dm-message--highlight'); setTimeout(() => el.classList.remove('dm-message--highlight'), 1500); }
                }}>
                  <span class="dm-message__quote-sender">${quoted.from === user.email ? 'You' : (quoted.fromDisplayName || quoted.from)}</span>
                  <span class="dm-message__quote-body">${quoted.body.length > 100 ? quoted.body.slice(0, 100) + '…' : quoted.body}</span>
                </div>
              `}
              ${isReplyToSpecific && !quoted && html`
                <div class="dm-message__quote dm-message__quote--missing">Original message unavailable</div>
              `}
              <div class="dm-message__sender">${isMine ? 'You' : (msg.fromDisplayName || msg.from)}</div>
              <div class="dm-message__body">${msg.body}</div>
              ${renderAttachments(msg.attachments)}
              <div class="dm-message__meta">
                <span class="status-badge intent-${msg.intent}" style="font-size: 0.7rem;">${msg.intent}</span>
                ${' '}${timeAgo(msg.sentAt)}
                <span class="dm-message__reply-btn" onClick=${() => setReplyingTo(msg)} title="Reply to this message">↩</span>
              </div>
            </div>
          `;
        })}
      </div>
      ${replyingTo && html`
        <div class="dm-reply-context">
          <div class="dm-reply-context__body">
            <span class="dm-reply-context__label">Replying to ${replyingTo.from === user.email ? 'yourself' : (replyingTo.fromDisplayName || replyingTo.from)}</span>
            <span class="dm-reply-context__text">${replyingTo.body.length > 80 ? replyingTo.body.slice(0, 80) + '…' : replyingTo.body}</span>
          </div>
          <span class="dm-reply-context__close" onClick=${() => setReplyingTo(null)}>✕</span>
        </div>
      `}
      <div class="dm-reply-form">
        <${AttachButton} files=${attachFiles} setFiles=${setAttachFiles} mediaEnabled=${_authConfig?.mediaEnabled} />
        <textarea value=${replyText} onInput=${e => setReplyText(e.target.value)}
          placeholder="Write a reply..." rows="3"
          onKeyDown=${e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) handleReply(); }} />
        <button class="btn-primary" onClick=${handleReply} disabled=${sending || !replyText.trim()}>
          ${sending ? 'Sending...' : 'Send'}
        </button>
      </div>
    </div>
  `;
}

// --- Group Messaging ---

function GroupList({ user, onBack }) {
  const [groups, setGroups] = useState([]);
  const [loading, setLoading] = useState(true);
  const [selectedGroupId, setSelectedGroupId] = useState(null);

  const loadGroups = useCallback(async () => {
    if (!user.email) { setLoading(false); return; }
    try {
      const data = await dmApi('GET', '/groups');
      setGroups(data.groups || []);
    } catch (e) { console.error(e); }
    setLoading(false);
  }, [user.email]);

  useEffect(() => { loadGroups(); }, []);

  // Handle hash navigation
  useEffect(() => {
    const handleHash = () => {
      const match = window.location.hash.match(/^#\/groups\/(.+)$/);
      setSelectedGroupId(match ? match[1] : null);
    };
    handleHash();
    window.addEventListener('hashchange', handleHash);
    return () => window.removeEventListener('hashchange', handleHash);
  }, []);

  if (selectedGroupId) {
    return html`<${GroupThread} groupId=${selectedGroupId} user=${user}
      onBack=${() => { window.location.hash = '/groups'; setSelectedGroupId(null); loadGroups(); }} />`;
  }

  if (!user.email) {
    return html`
      <div>
        <span class="back-link" onClick=${onBack}>${'\u2190'} Back</span>
        <div class="loading">Email required for groups. Sign in with an email address.</div>
      </div>
    `;
  }

  if (loading) return html`<div class="loading">Loading...</div>`;

  return html`
    <div>
      <span class="back-link" onClick=${onBack}>${'\u2190'} Back</span>
      <div class="header" style="border-bottom: none; margin-bottom: 8px;">
        <h1>Groups</h1>
      </div>
      <div style="margin-top: 12px;">
        ${groups.map(g => {
          const memberCount = g.members?.length || 0;
          return html`
            <div key=${g.id} class="dm-thread-card"
              onClick=${() => { window.location.hash = '/groups/' + g.id; setSelectedGroupId(g.id); }}>
              <div class="spec-card__header">
                <h4 class="spec-card__title">${g.name}</h4>
                <span class="spec-card__time">${timeAgo(g.createdAt)}</span>
              </div>
              ${g.purpose && html`<p class="spec-card__desc">${g.purpose}</p>`}
              <div class="spec-card__footer">
                <span class="spec-card__meta">${memberCount} member${memberCount !== 1 ? 's' : ''}</span>
                <span class="spec-card__meta">by ${g.createdBy}</span>
              </div>
            </div>
          `;
        })}
        ${groups.length === 0 && html`<p style="color: #999; margin-top: 12px;">No groups yet.</p>`}
      </div>
    </div>
  `;
}

function GroupThread({ groupId, user, onBack }) {
  const [messages, setMessages] = useState([]);
  const [groupName, setGroupName] = useState('');
  const [loading, setLoading] = useState(true);
  const [replyText, setReplyText] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [attachFiles, setAttachFiles] = useState([]);
  const [replyingTo, setReplyingTo] = useState(null);

  const loadMessages = useCallback(async () => {
    try {
      const data = await dmApi('GET', `/groups/${groupId}/messages?unreadOnly=false&markRead=true&limit=50`);
      setMessages(data.messages || []);
      setGroupName(data.groupName || groupId);
      setError('');
    } catch (e) { setError(e.message); }
    setLoading(false);
  }, [groupId]);

  useEffect(() => { loadMessages(); }, [groupId]);

  // SSE for real-time updates
  useEffect(() => {
    const sseToken = '';
    const es = new EventSource(`/events/group/${groupId}${sseToken}`);
    es.addEventListener('group_message', () => loadMessages());
    es.addEventListener('group_member_added', () => loadMessages());
    es.addEventListener('group_member_removed', () => loadMessages());
    return () => es.close();
  }, [groupId]);

  const handleSend = async () => {
    if (!replyText.trim() || sending) return;
    setSending(true);
    try {
      let attachments;
      if (attachFiles.length > 0) {
        attachments = await Promise.all(attachFiles.map(f => uploadAttachment(f)));
      }
      const body = { body: replyText, intent: 'fyi' };
      if (replyingTo) body.replyTo = replyingTo.id;
      if (attachments?.length) body.attachments = attachments;
      await api('POST', `/groups/${groupId}/messages`, body);
      setReplyText('');
      setAttachFiles([]);
      setReplyingTo(null);
      await loadMessages();
    } catch (e) { setError(e.message); }
    setSending(false);
  };

  if (loading) return html`<div class="loading">Loading...</div>`;
  if (error && messages.length === 0) return html`
    <div>
      <span class="back-link" onClick=${onBack}>${'<'} Back to groups</span>
      <div class="error-msg">${error}</div>
    </div>
  `;

  const sorted = [...messages].sort((a, b) => new Date(a.sentAt) - new Date(b.sentAt));

  return html`
    <div>
      <span class="back-link" onClick=${onBack}>${'<'} Back to groups</span>
      <div class="header" style="border-bottom: none; margin-bottom: 8px;">
        <h1>${groupName}</h1>
      </div>
      ${error && html`<div class="error-msg">${error}</div>`}
      <div class="dm-thread-messages">
        ${sorted.map(msg => {
          const isMine = msg.from === user.email;
          const isReplyToSpecific = msg.replyTo && msg.replyTo !== sorted[0]?.id;
          const quoted = isReplyToSpecific ? sorted.find(m => m.id === msg.replyTo) : null;
          return html`
            <div key=${msg.id} id="gm-msg-${msg.id}" class="dm-message ${isMine ? 'dm-message--mine' : 'dm-message--theirs'}">
              ${quoted && html`
                <div class="dm-message__quote" onClick=${() => {
                  const el = document.getElementById('gm-msg-' + quoted.id);
                  if (el) { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); el.classList.add('dm-message--highlight'); setTimeout(() => el.classList.remove('dm-message--highlight'), 1500); }
                }}>
                  <span class="dm-message__quote-sender">${quoted.from === user.email ? 'You' : (quoted.fromDisplayName || quoted.from)}</span>
                  <span class="dm-message__quote-body">${quoted.body.length > 100 ? quoted.body.slice(0, 100) + '…' : quoted.body}</span>
                </div>
              `}
              ${isReplyToSpecific && !quoted && html`
                <div class="dm-message__quote dm-message__quote--missing">Original message unavailable</div>
              `}
              <div class="dm-message__sender">${isMine ? 'You' : (msg.fromDisplayName || msg.from)}</div>
              <div class="dm-message__body">${msg.body}</div>
              ${renderAttachments(msg.attachments)}
              <div class="dm-message__meta">
                <span class="status-badge intent-${msg.intent}" style="font-size: 0.7rem;">${msg.intent}</span>
                ${' '}${timeAgo(msg.sentAt)}
                ${msg.mentions?.length > 0 ? html` <span style="color: #2563eb; font-size: 0.75rem;">@${msg.mentions.join(', @')}</span>` : ''}
                <span class="dm-message__reply-btn" onClick=${() => setReplyingTo(msg)} title="Reply to this message">↩</span>
              </div>
            </div>
          `;
        })}
        ${messages.length === 0 && html`<p style="color: #999; margin-top: 12px;">No messages yet. Start the conversation.</p>`}
      </div>
      ${replyingTo && html`
        <div class="dm-reply-context">
          <div class="dm-reply-context__body">
            <span class="dm-reply-context__label">Replying to ${replyingTo.from === user.email ? 'yourself' : (replyingTo.fromDisplayName || replyingTo.from)}</span>
            <span class="dm-reply-context__text">${replyingTo.body.length > 80 ? replyingTo.body.slice(0, 80) + '…' : replyingTo.body}</span>
          </div>
          <span class="dm-reply-context__close" onClick=${() => setReplyingTo(null)}>✕</span>
        </div>
      `}
      <div class="dm-reply-form">
        <${AttachButton} files=${attachFiles} setFiles=${setAttachFiles} mediaEnabled=${_authConfig?.mediaEnabled} />
        <textarea value=${replyText} onInput=${e => setReplyText(e.target.value)}
          placeholder="Write a message..." rows="3"
          onKeyDown=${e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) handleSend(); }} />
        <button class="btn-primary" onClick=${handleSend} disabled=${sending || !replyText.trim()}>
          ${sending ? 'Sending...' : 'Send'}
        </button>
      </div>
    </div>
  `;
}

// Spec List
function SpecList({ participantName, user, onSelect, onSignOut, embedded }) {
  const [specs, setSpecs] = useState([]);
  const [loading, setLoading] = useState(true);
  const [showCreate, setShowCreate] = useState(false);
  const [title, setTitle] = useState('');
  const [desc, setDesc] = useState('');
  const [email, setEmail] = useState(user.email || localStorage.getItem('spec-collab-email') || '');
  const [filter, setFilter] = useState('all');

  const loadSpecs = useCallback(async () => {
    try {
      const data = await api('GET', `/specs?participantName=${encodeURIComponent(participantName)}`);
      setSpecs(data.specs || []);
    } catch (e) { console.error(e); }
    setLoading(false);
  }, [participantName]);

  useEffect(() => { loadSpecs(); }, []);

  const handleCreate = async () => {
    if (!title.trim() || !desc.trim()) return;
    try {
      const data = await api('POST', '/specs', { title, description: desc, participantName, ...(email.trim() && { email: email.trim() }) });
      onSelect(data.specId);
    } catch (e) { alert(e.message); }
  };

  if (loading) return html`<div class="loading">Loading...</div>`;

  return html`
    <div>
      ${!embedded && html`
        <div class="header">
          <h1>Riff</h1>
          <div style="display: flex; align-items: center; gap: 8px;">
            ${user.picture && html`<img src=${user.picture} style="width: 28px; height: 28px; border-radius: 50%;" />`}
            <span class="user-info">${participantName}</span>
            ${user.email && html`<${DmBadge} user=${user} />`}
            ${user.email && html`<a class="dm-badge" href="#/groups" onClick=${e => { e.preventDefault(); window.location.hash = '/groups'; }}>Groups</a>`}

              ${_authConfig?.passkeys && html`<${PasskeyButton} mode="register" />`}
          <button class="btn-secondary btn-small" onClick=${onSignOut}>Sign out</button>
          </div>
        </div>
      `}
      <button class="btn-primary" onClick=${() => setShowCreate(!showCreate)}>
        ${showCreate ? 'Cancel' : 'New Spec'}
      </button>
      ${showCreate && html`
        <div class="inline-form" style="margin-top: 12px;">
          <div class="form-group">
            <label>Title</label>
            <input value=${title} onInput=${e => setTitle(e.target.value)} placeholder="e.g., Add rollback support" />
          </div>
          <div class="form-group">
            <label>Description</label>
            <textarea value=${desc} onInput=${e => setDesc(e.target.value)} placeholder="What is this spec about?" />
          </div>
          <div class="form-group">
            <label>Email <span style="color: #999; font-weight: normal;">(optional)</span></label>
            <input type="email" value=${email} onInput=${e => setEmail(e.target.value)} placeholder="Get notified of discussions" />
          </div>
          <button class="btn-primary" onClick=${handleCreate}>Create</button>
        </div>
      `}
      <div class="spec-list">
        <div class="spec-filters">
          ${['all', 'drafting', 'finalized'].map(f => html`
            <button key=${f} class="spec-filter ${filter === f ? 'spec-filter--active' : ''}" onClick=${() => setFilter(f)}>
              ${f === 'all' ? 'All' : f === 'drafting' ? 'Drafting' : 'Finalized'}
              ${' '}(${f === 'all' ? specs.length : specs.filter(s => s.status === f).length})
            </button>
          `)}
        </div>
        ${(filter === 'all' ? specs : specs.filter(s => s.status === filter)).map(s => {
          const updated = s.updatedAt || s.createdAt;
          const isRecent = (Date.now() - new Date(updated).getTime()) < 86400000;
          const author = s.createdBy || s.participants[0]?.name || 'unknown';
          const desc = s.description || '';
          const truncDesc = desc.length > 120 ? desc.slice(0, 120) + '...' : desc;
          return html`
          <div class="spec-card ${isRecent ? 'spec-card--recent' : ''}" key=${s.specId} onClick=${() => onSelect(s.specId)}>
            <div class="spec-card__header">
              <h4 class="spec-card__title">${s.title}</h4>
              <span class="spec-card__time">${timeAgo(updated)}</span>
            </div>
            ${truncDesc && html`<p class="spec-card__desc">${truncDesc}</p>`}
            <div class="spec-card__footer">
              <span class="status-badge status-${s.status}">${s.status}</span>
              <span class="spec-card__meta">v${s.currentVersion}</span>
              <span class="spec-card__meta">${author}</span>
              <span class="spec-card__meta">${s.participants.length} participant${s.participants.length !== 1 ? 's' : ''}</span>
            </div>
          </div>
        `})}
        ${specs.length === 0 && html`<p style="color: #999; margin-top: 12px;">No specs yet. Create one to get started.</p>`}
        ${specs.length > 0 && (filter === 'all' ? specs : specs.filter(s => s.status === filter)).length === 0 && html`<p style="color: #999; margin-top: 12px;">No ${filter} specs.</p>`}
      </div>
    </div>
  `;
}

// Spec View
function SpecInvites({ specId, participants }) {
  const [notice, setNotice] = useState('');
  const [link, setLink] = useState('');
  async function manage(email, revoke) {
    setLink('');
    try {
      const data = await api('POST', `/specs/${specId}/invite-link`, {email, revoke});
      if (revoke) { setNotice('Link revoked. Spec membership is unchanged.'); return; }
      const url = new URL(data.path, location.origin).href;
      setLink(url);
      setNotice('Select the link to copy it. No email sent.');
      await navigator.clipboard?.writeText(url).then(() => setNotice('Link copied. No email sent.')).catch(() => {});
    } catch (err) { setNotice(err.message); }
  }
  return html`<details>
    <summary>Share a sign-in link</summary>
    <p>Links expire after 48 hours. Share privately. ${_authConfig?.passkeys ? 'Anyone holding an owner invitation can claim a new account. Existing users must sign in first.' : 'Only the matching verified account can sign in.'} Revoking a link keeps spec access.</p>
    ${!_authConfig?.passkeys && !_authConfig?.providers?.length && html`<p>Configure Google or GitHub before inviting teammates.</p>`}
    ${participants.filter(p => p.email).map(p => html`<div>
      ${p.name} <button disabled=${!_authConfig?.passkeys && !_authConfig?.providers?.length} onClick=${() => manage(p.email,false)}>Copy link</button>
      <button onClick=${() => manage(p.email,true)}>Revoke link</button>
    </div>`)}
    <p role="status">${notice}</p>
    ${link && html`<input readonly value=${link} onFocus=${e => e.target.select()} />`}
  </details>`;
}

function SpecView({ specId, ownerEmail, participantName, onBack, initialDiscussion }) {
  const [spec, setSpec] = useState(null);
  const [tab, setTab] = useState(initialDiscussion ? 'discussions' : 'content');
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState(false);
  const [editContent, setEditContent] = useState('');
  const [editMessage, setEditMessage] = useState('');
  const [error, setError] = useState('');
  const [toasts, setToasts] = useState([]);
  const toastIdRef = useRef(0);

  const addToast = (message) => {
    const id = ++toastIdRef.current;
    setToasts(t => [...t, { id, message }]);
    setTimeout(() => setToasts(t => t.filter(x => x.id !== id)), 4000);
  };

  const loadSpec = useCallback(async () => {
    try {
      const data = await api('GET', `/specs/${specId}`);
      setSpec(data);
      setError('');
      // Mark all discussions as seen for unread tracking
      if (data.discussions?.length > 0) {
        const now = new Date().toISOString();
        markDiscussionsSeen(data.discussions.map(d => d.id), now);
      }
    } catch (e) { setError(e.message); }
    setLoading(false);
  }, [specId]);

  useEffect(() => {
    loadSpec();
    // Join spec (include email for notifications)
    const joinBody = { participantName };
    api('POST', `/specs/${specId}/join`, joinBody).catch(() => {});
  }, [specId]);

  // SSE
  useEffect(() => {
    const sseToken = '';
    const es = new EventSource(`/events/${specId}${sseToken}`);
    es.addEventListener('spec_updated', (e) => {
      const data = JSON.parse(e.data);
      addToast(`${data.participant} updated spec (v${data.version})`);
      loadSpec();
    });
    es.addEventListener('participant_joined', (e) => {
      const data = JSON.parse(e.data);
      addToast(`${data.participant} joined`);
      loadSpec();
    });
    es.addEventListener('discussion_opened', (e) => {
      const data = JSON.parse(e.data);
      addToast(`${data.participant} opened discussion: ${data.topic}`);
      loadSpec();
    });
    es.addEventListener('discussion_resolved', (e) => {
      const data = JSON.parse(e.data);
      addToast(`${data.participant} resolved a discussion`);
      loadSpec();
    });
    es.addEventListener('spec_finalized', (e) => {
      const data = JSON.parse(e.data);
      addToast(`${data.participant} finalized the spec`);
      loadSpec();
    });
    es.addEventListener('version_rollback', (e) => {
      const data = JSON.parse(e.data);
      addToast(`${data.participant} rolled back to v${data.targetVersion}`);
      loadSpec();
    });
    return () => es.close();
  }, [specId]);

  const handleSave = async () => {
    if (!editMessage.trim()) { setError('Message required'); return; }
    try {
      await api('PUT', `/specs/${specId}/content`, {
        content: editContent,
        message: editMessage,
        expectedVersion: spec.meta.currentVersion,
        participantName,
      });
      setEditing(false);
      setEditMessage('');
      setError('');
      loadSpec();
    } catch (e) { setError(e.message); }
  };

  const startEdit = () => {
    setEditContent(spec.content);
    setEditing(true);
  };

  if (loading) return html`<div class="loading">Loading...</div>`;
  if (!spec) return html`<div class="error-msg">${error || 'Spec not found'}</div>`;

  const isFinalized = spec.meta.status === 'finalized';

  return html`
    <div>
      <span class="back-link" onClick=${onBack}>${'\u2190'} Back</span>
      ${isFinalized && html`<div class="finalized-banner">Finalized by ${spec.meta.finalizedBy} on ${spec.meta.finalizedAt?.split('T')[0]}</div>`}
      ${_authConfig?.passkeys && html`<${AgentSetup} email=${ownerEmail} />`}
      <div class="spec-view">
        <div class="spec-header">
          <h2>${spec.meta.title}</h2>
          <div class="participants">
            Participants: ${spec.meta.participants.map(p => p.name).join(', ')}
          </div>
          ${ownerEmail && spec.meta.createdByEmail === ownerEmail && html`<${SpecInvites} key=${specId}
            specId=${specId} participants=${spec.meta.participants.filter(p => p.email !== ownerEmail)} />`}
          <div class="version-info">
            Version: v${spec.meta.currentVersion} · Status: ${spec.meta.status}
          </div>
        </div>
        <div class="tabs">
          <div class="tab ${tab === 'content' ? 'active' : ''}" onClick=${() => setTab('content')}>Content</div>
          <div class="tab ${tab === 'discussions' ? 'active' : ''}" onClick=${() => setTab('discussions')}>Discussions (${spec.discussions.length})</div>
          <div class="tab ${tab === 'versions' ? 'active' : ''}" onClick=${() => setTab('versions')}>Versions</div>
        </div>
        ${error && html`<div class="error-msg" style="margin: 12px 20px;">${error}</div>`}
        ${tab === 'content' && html`
          ${!editing && html`
            <div class="actions-bar">
              ${!isFinalized && html`<button class="btn-primary btn-small" onClick=${startEdit}>Edit</button>`}
              ${!isFinalized && html`<${FinalizeButton} specId=${specId} participantName=${participantName} onDone=${loadSpec} />`}
            </div>
            <div class="content-area">
              <div class="markdown-content" dangerouslySetInnerHTML=${{ __html: renderMarkdown(spec.content) }}></div>
              ${!spec.content && html`<p style="color: #999">No content yet. Click Edit to add content, or upload via CLI.</p>`}
            </div>
          `}
          ${editing && html`
            <div class="edit-area">
              <textarea value=${editContent} onInput=${e => setEditContent(e.target.value)} />
              <div class="edit-controls">
                <input value=${editMessage} onInput=${e => setEditMessage(e.target.value)} placeholder="What changed? (required)" />
                <button class="btn-primary" onClick=${handleSave}>Save</button>
                <button class="btn-secondary" onClick=${() => { setEditing(false); setError(''); }}>Cancel</button>
              </div>
            </div>
          `}
        `}
        ${tab === 'discussions' && html`<${DiscussionsPanel} specId=${specId} participantName=${participantName} discussions=${spec.discussions} participants=${spec.meta.participants} isFinalized=${isFinalized} onUpdate=${loadSpec} initialDiscussion=${initialDiscussion} />`}
        ${tab === 'versions' && html`<${VersionsPanel} specId=${specId} />`}
      </div>
      <${Toasts} toasts=${toasts} />
    </div>
  `;
}

// Finalize Button
function FinalizeButton({ specId, participantName, onDone }) {
  const handleFinalize = async () => {
    if (!confirm('Finalize this spec? It will be locked from further edits.')) return;
    try {
      await api('POST', `/specs/${specId}/finalize`, { participantName });
      onDone();
    } catch (e) { alert(e.message); }
  };
  return html`<button class="btn-danger btn-small" onClick=${handleFinalize}>Finalize</button>`;
}

// Discussions Panel
function DiscussionsPanel({ specId, participantName, discussions, participants, isFinalized, onUpdate, initialDiscussion }) {
  const [selected, setSelected] = useState(initialDiscussion || null);
  const [showNew, setShowNew] = useState(false);
  const [topic, setTopic] = useState('');
  const [body, setBody] = useState('');
  const [heading, setHeading] = useState('');

  const handleOpen = async () => {
    if (!topic.trim() || !body.trim()) return;
    try {
      await api('POST', `/specs/${specId}/discussions`, {
        topic, body, heading: heading || undefined, participantName,
      });
      setShowNew(false);
      setTopic(''); setBody(''); setHeading('');
      onUpdate();
    } catch (e) { alert(e.message); }
  };

  if (selected) {
    return html`<${DiscussionThread} specId=${specId} discussionId=${selected} participantName=${participantName}
      participants=${participants} isFinalized=${isFinalized} onBack=${() => { setSelected(null); onUpdate(); }} />`;
  }

  return html`
    <div style="padding: 12px 20px;">
      ${!isFinalized && html`
        <button class="btn-primary btn-small" style="margin-bottom: 12px;" onClick=${() => setShowNew(!showNew)}>
          ${showNew ? 'Cancel' : 'New Discussion'}
        </button>
      `}
      ${showNew && html`
        <div class="inline-form">
          <div class="form-group">
            <label>Topic</label>
            <input value=${topic} onInput=${e => setTopic(e.target.value)} placeholder="What's the question or concern?" />
          </div>
          <div class="form-group">
            <label>Heading (optional)</label>
            <input value=${heading} onInput=${e => setHeading(e.target.value)} placeholder='e.g., ## API Design' />
          </div>
          <div class="form-group">
            <label>Message</label>
            <textarea value=${body} onInput=${e => setBody(e.target.value)} placeholder="Your initial message..." style="min-height: 80px;" />
          </div>
          <button class="btn-primary" onClick=${handleOpen}>Open Discussion</button>
        </div>
      `}
    </div>
    <div class="discussion-list">
      ${discussions.map(d => html`
        <div class="discussion-item" key=${d.id} onClick=${() => setSelected(d.id)}>
          <h4>
            <span class="status-badge ${d.status === 'open' ? 'status-drafting' : 'status-finalized'}">${d.status}</span>
            ${' '}${d.topic}
          </h4>
          <div class="disc-meta">
            ${d.heading ? `re: ${d.heading} · ` : ''}Opened by ${d.openedBy} · ${d.replyCount} replies
          </div>
        </div>
      `)}
      ${discussions.length === 0 && html`<p style="padding: 20px; color: #999;">No discussions yet.</p>`}
    </div>
  `;
}

// Discussion Thread
function DiscussionThread({ specId, discussionId, participantName, participants, isFinalized, onBack }) {
  const [disc, setDisc] = useState(null);
  const [replyBody, setReplyBody] = useState('');
  const [resolution, setResolution] = useState('');

  useEffect(() => {
    api('GET', `/specs/${specId}/discussions/${discussionId}`).then(setDisc).catch(console.error);
  }, [discussionId]);

  const handleReply = async () => {
    if (!replyBody.trim()) return;
    try {
      await api('POST', `/specs/${specId}/discussions/${discussionId}/reply`, { body: replyBody, participantName });
      setReplyBody('');
      const d = await api('GET', `/specs/${specId}/discussions/${discussionId}`);
      setDisc(d);
    } catch (e) { alert(e.message); }
  };

  const handleResolve = async () => {
    try {
      await api('POST', `/specs/${specId}/discussions/${discussionId}/resolve`, { resolution: resolution || undefined, participantName });
      const d = await api('GET', `/specs/${specId}/discussions/${discussionId}`);
      setDisc(d);
    } catch (e) { alert(e.message); }
  };

  if (!disc) return html`<div class="loading">Loading...</div>`;

  return html`
    <div class="discussion-thread">
      <span class="back-link" onClick=${onBack}>${'<'} Back to discussions</span>
      <h3>${disc.topic}</h3>
      <div class="thread-meta">
        ${disc.heading ? `re: ${disc.heading} · ` : ''}Opened by ${disc.openedBy} · ${timeAgo(disc.openedAt)}
        · <span class="status-badge ${disc.status === 'open' ? 'status-drafting' : 'status-finalized'}">${disc.status}</span>
      </div>
      ${disc.replies.map(r => {
        const color = participantColor(r.participantName, participants);
        return html`
          <div class="reply-item" key=${r.id} style="border-left-color: ${color.border}">
            <span class="reply-author" style="color: ${color.text}">${r.participantName}</span>
            <span class="reply-time">${timeAgo(r.createdAt)}</span>
            <div class="reply-body markdown-content" dangerouslySetInnerHTML=${{ __html: renderMarkdown(r.body) }}></div>
          </div>
        `;
      })}
      ${disc.status === 'resolved' && disc.resolution && html`
        <div class="resolution-box">
          <strong>Resolved by ${disc.resolvedBy}:</strong> <span dangerouslySetInnerHTML=${{ __html: renderMarkdown(disc.resolution) }}></span>
        </div>
      `}
      ${disc.status === 'open' && !isFinalized && html`
        <div style="margin-top: 16px;">
          <div class="form-group">
            <textarea value=${replyBody} onInput=${e => setReplyBody(e.target.value)} placeholder="Write a reply..." style="min-height: 60px;" />
          </div>
          <div style="display: flex; gap: 8px; margin-top: 8px;">
            <button class="btn-primary btn-small" onClick=${handleReply}>Reply</button>
          </div>
          <div style="margin-top: 16px; padding-top: 16px; border-top: 1px solid #eee;">
            <div class="form-group">
              <label>Resolution (optional)</label>
              <input value=${resolution} onInput=${e => setResolution(e.target.value)} placeholder="Summary of resolution" />
            </div>
            <button class="btn-secondary btn-small" onClick=${handleResolve}>Resolve Discussion</button>
          </div>
        </div>
      `}
    </div>
  `;
}

// Diff View — GitHub-style
function DiffView({ diff }) {
  const lines = diff.split('\n');
  const rows = [];
  let oldNum = 0, newNum = 0;

  for (const line of lines) {
    // File headers
    if (line.startsWith('===') || line.startsWith('---') || line.startsWith('+++')) {
      if (line.startsWith('---') || line.startsWith('+++')) {
        rows.push({ type: 'header', text: line });
      }
      continue;
    }
    // Hunk header
    const hunkMatch = line.match(/^@@ -(\d+),?\d* \+(\d+),?\d* @@(.*)/);
    if (hunkMatch) {
      oldNum = parseInt(hunkMatch[1]) - 1;
      newNum = parseInt(hunkMatch[2]) - 1;
      rows.push({ type: 'hunk', text: line });
      continue;
    }
    // Content lines
    if (line.startsWith('+')) {
      newNum++;
      rows.push({ type: 'add', oldNum: '', newNum, text: line.slice(1) });
    } else if (line.startsWith('-')) {
      oldNum++;
      rows.push({ type: 'remove', oldNum, newNum: '', text: line.slice(1) });
    } else if (line.startsWith(' ')) {
      oldNum++;
      newNum++;
      rows.push({ type: 'context', oldNum, newNum, text: line.slice(1) });
    }
  }

  return html`
    <div class="diff-view">
      <table class="diff-table">
        <tbody>
          ${rows.map((r, i) => {
            if (r.type === 'header') {
              return html`<tr class="diff-line-header" key=${i}>
                <td class="diff-line-num"></td><td class="diff-line-num"></td>
                <td>${r.text}</td>
              </tr>`;
            }
            if (r.type === 'hunk') {
              return html`<tr class="diff-line-hunk" key=${i}>
                <td class="diff-line-num"></td><td class="diff-line-num"></td>
                <td>${r.text}</td>
              </tr>`;
            }
            const cls = r.type === 'add' ? 'diff-line-add' : r.type === 'remove' ? 'diff-line-remove' : '';
            return html`<tr class="${cls}" key=${i}>
              <td class="diff-line-num">${r.oldNum}</td>
              <td class="diff-line-num">${r.newNum}</td>
              <td>${r.text || '\u00a0'}</td>
            </tr>`;
          })}
        </tbody>
      </table>
    </div>
  `;
}

// Versions Panel
function VersionsPanel({ specId }) {
  const [versions, setVersions] = useState([]);
  const [viewing, setViewing] = useState(null);
  const [diffResult, setDiffResult] = useState(null);
  const [diffFrom, setDiffFrom] = useState('');
  const [diffTo, setDiffTo] = useState('');

  useEffect(() => {
    api('GET', `/specs/${specId}/versions`).then(d => setVersions(d.versions || [])).catch(console.error);
  }, [specId]);

  const viewVersion = async (v) => {
    try {
      const data = await api('GET', `/specs/${specId}/versions/${v}`);
      setViewing(data);
      setDiffResult(null);
    } catch (e) { alert(e.message); }
  };

  const showDiff = async () => {
    const from = parseInt(diffFrom), to = parseInt(diffTo);
    if (!from || !to) return;
    try {
      const data = await api('GET', `/specs/${specId}/versions/${from}/diff/${to}`);
      setDiffResult(data.diff);
      setViewing(null);
    } catch (e) { alert(e.message); }
  };

  return html`
    <div>
      <div style="padding: 12px 20px; display: flex; gap: 8px; align-items: center;">
        <span style="font-size: 0.85rem;">Diff:</span>
        <input style="width: 50px; padding: 4px 8px; border: 1px solid #ddd; border-radius: 4px;" value=${diffFrom} onInput=${e => setDiffFrom(e.target.value)} placeholder="v" />
        <span>to</span>
        <input style="width: 50px; padding: 4px 8px; border: 1px solid #ddd; border-radius: 4px;" value=${diffTo} onInput=${e => setDiffTo(e.target.value)} placeholder="v" />
        <button class="btn-secondary btn-small" onClick=${showDiff}>Compare</button>
      </div>
      ${diffResult && html`<${DiffView} diff=${diffResult} />`}
      ${viewing && html`
        <div style="padding: 20px;">
          <span class="back-link" onClick=${() => setViewing(null)}>${'<'} Back to versions</span>
          <h3>v${viewing.version} — ${viewing.message}</h3>
          <div style="font-size: 0.85rem; color: #888; margin-bottom: 12px;">
            by ${viewing.createdBy} · ${timeAgo(viewing.createdAt)}
          </div>
          <div class="markdown-content" dangerouslySetInnerHTML=${{ __html: renderMarkdown(viewing.content) }}></div>
        </div>
      `}
      ${!viewing && !diffResult && html`
        <div>
          ${versions.map(v => html`
            <div class="version-item" key=${v.version}>
              <span class="version-num">v${v.version}</span>
              <div class="version-info">
                <div class="version-author">${v.createdBy}</div>
                <div class="version-msg">${v.message}</div>
              </div>
              <span class="version-time">${timeAgo(v.createdAt)}</span>
              <button class="btn-secondary btn-small" style="margin-left: 8px;" onClick=${() => viewVersion(v.version)}>View</button>
            </div>
          `)}
          ${versions.length === 0 && html`<p style="padding: 20px; color: #999;">No versions yet.</p>`}
        </div>
      `}
    </div>
  `;
}

// === Decision Feed Components ===

// Unread tracking for discussions (localStorage-based)
const SEEN_KEY = 'riff-discussion-seen';
function getSeenDiscussions() {
  try { return JSON.parse(localStorage.getItem(SEEN_KEY) || '{}'); } catch { return {}; }
}
function markDiscussionsSeen(discussionIds, timestamp) {
  const seen = getSeenDiscussions();
  for (const id of discussionIds) seen[id] = timestamp || new Date().toISOString();
  localStorage.setItem(SEEN_KEY, JSON.stringify(seen));
}
function isDiscussionUnread(discussionId, latestActivity) {
  const seen = getSeenDiscussions();
  if (!seen[discussionId]) return true;
  return new Date(latestActivity) > new Date(seen[discussionId]);
}

function classifyDiscussionStatus(item) {
  if (item.type === 'dm') return 'message';
  if (item.status === 'resolved') return 'decided';
  const uniqueRepliers = new Set(item.replies.map(r => r.participantName));
  if (uniqueRepliers.size >= 2) return 'contested';
  return 'proposed';
}

function statusIcon(cls) {
  if (cls === 'decided') return '\u2713';
  if (cls === 'contested') return '\u26A1';
  if (cls === 'proposed') return '\u25CB';
  return '\u2709';
}

// DecisionTrace — expandable reply chain
function DecisionTrace({ discussion }) {
  const [open, setOpen] = useState(false);
  if (!discussion.replies || discussion.replies.length === 0) return null;

  return html`
    <div>
      <button class="trace-toggle" onClick=${(e) => { e.stopPropagation(); setOpen(!open); }}>
        ${open ? '\u25B4 Hide trace' : '\u25BE Show trace'} (${discussion.replies.length} ${discussion.replies.length === 1 ? 'reply' : 'replies'})
      </button>
      <div class="trace-steps ${open ? 'open' : ''}">
        ${discussion.replies.map((r, i) => {
          const cls = discussion.status === 'resolved' && i === discussion.replies.length - 1 ? 'accepted' : '';
          return html`
            <div class="trace-step ${cls}" key=${i}>
              <span class="trace-step-author">${r.participantName}</span>
              <span class="trace-step-time">${timeAgo(r.createdAt)}</span>
              <p style="margin: 4px 0 0; font-size: 0.82rem;">${r.body.length > 200 ? r.body.slice(0, 200) + '...' : r.body}</p>
            </div>
          `;
        })}
        ${discussion.resolution && html`
          <div class="trace-step accepted">
            <span class="trace-step-author">${discussion.resolvedBy}</span> resolved
            <span class="trace-step-time">${timeAgo(discussion.resolvedAt)}</span>
            <p style="margin: 4px 0 0; font-size: 0.82rem; font-style: italic;">${discussion.resolution}</p>
          </div>
        `}
      </div>
    </div>
  `;
}

// DecisionCard — individual card in the decisions tab
function DecisionCard({ item, onSelectSpec }) {
  const cls = classifyDiscussionStatus(item);
  const unread = item.type === 'discussion'
    ? isDiscussionUnread(item.discussionId, item.latestActivity)
    : item.unread;

  const handleClick = () => {
    if (item.type === 'discussion') {
      markDiscussionsSeen([item.discussionId], item.latestActivity);
      window.location.hash = `/spec/${item.specId}/discussions/${item.discussionId}`;
    } else {
      window.location.hash = `/dm/${item.threadId}`;
    }
  };

  const headline = item.type === 'discussion'
    ? (item.heading || item.topic)
    : item.body?.slice(0, 80);

  const detail = item.type === 'discussion'
    ? item.topic
    : `from ${item.fromDisplayName || item.from}`;

  return html`
    <div class="decision-card ${unread ? 'unread' : ''}" onClick=${handleClick}>
      <div class="decision-main">
        <div class="decision-icon ${cls}">${statusIcon(cls)}</div>
        <div class="decision-content">
          <h4 class="decision-headline">
            ${headline}
            <span class="status-tag ${cls}">${cls}</span>
          </h4>
          <p class="decision-detail">${detail}</p>
          <div class="decision-context">
            <span>${item.specTitle}</span>
            ${item.type === 'discussion' && html`<span>${item.replies.length} ${item.replies.length === 1 ? 'reply' : 'replies'}</span>`}
            <span>${timeAgo(item.latestActivity)}</span>
            ${item.participantCount && html`<span>${item.participantCount} participants</span>`}
          </div>
        </div>
      </div>
      ${item.type === 'discussion' && html`<${DecisionTrace} discussion=${item} />`}
    </div>
  `;
}

// DecisionsFeed — the Decisions tab
function DecisionsFeed({ user, onSelectSpec }) {
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);

  const loadFeed = useCallback(async () => {
    try {
      const params = '';
      const data = await api('GET', `/feed/decisions${params}`);
      setItems(data.items || []);
    } catch (e) { console.error(e); }
    setLoading(false);
  }, [user.name, user.email]);

  useEffect(() => {
    loadFeed();
    // Poll every 30s for discussion changes
    const interval = setInterval(loadFeed, 30000);
    return () => clearInterval(interval);
  }, []);

  // SSE for DM updates
  useEffect(() => {
    if (!user.email) return;
    const sseToken = '';
    const es = new EventSource(`/events/dm/${encodeURIComponent(user.email)}${sseToken}`);
    es.addEventListener('dm_received', () => loadFeed());
    return () => es.close();
  }, [user.email]);

  if (loading) return html`<div class="loading">Loading...</div>`;
  if (items.length === 0) return html`<div class="empty-state"><p>No decisions yet. Create a spec and open a discussion to see them here.</p></div>`;

  // Classify into buckets
  const needsAttention = [];
  const today = [];
  const thisWeek = [];
  const older = [];
  const now = Date.now();
  const dayMs = 86400000;

  for (const item of items) {
    const cls = classifyDiscussionStatus(item);
    const isUnread = item.type === 'discussion'
      ? isDiscussionUnread(item.discussionId, item.latestActivity)
      : item.unread;

    // Needs attention: contested or unanswered (open + 0 replies)
    if (item.type === 'discussion' && item.status === 'open' &&
        (cls === 'contested' || item.replies.length === 0)) {
      needsAttention.push(item);
      continue;
    }

    const age = now - new Date(item.latestActivity).getTime();
    if (age < dayMs) today.push(item);
    else if (age < 7 * dayMs) thisWeek.push(item);
    else older.push(item);
  }

  const renderSection = (label, items, showDot) => {
    if (items.length === 0) return null;
    return html`
      <div>
        <div class="section-header">
          ${showDot && html`<span class="unread-dot"></span>`}
          ${label}
        </div>
        ${items.map(item => html`<${DecisionCard} key=${item.type + '-' + (item.discussionId || item.threadId)} item=${item} onSelectSpec=${onSelectSpec} />`)}
      </div>
    `;
  };

  return html`
    <div>
      ${renderSection('Needs attention', needsAttention, true)}
      ${renderSection('Today', today)}
      ${renderSection('This week', thisWeek)}
      ${renderSection('Older', older)}
    </div>
  `;
}

// MessagesFeed — unified feed of DMs, groups, specs
function MessagesFeed({ user }) {
  const [dmMessages, setDmMessages] = useState([]);
  const [groupsList, setGroupsList] = useState([]);
  const [specsList, setSpecsList] = useState([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState('all');

  useEffect(() => {
    let mounted = true;
    Promise.all([
      user.email ? dmApi('GET', '/dm/inbox?limit=30').catch(() => ({ messages: [] })) : Promise.resolve({ messages: [] }),
      user.email ? dmApi('GET', '/groups').catch(() => ({ groups: [] })) : Promise.resolve({ groups: [] }),
      api('GET', `/specs?participantName=${encodeURIComponent(user.name)}`).catch(() => ({ specs: [] })),
    ]).then(([dmData, groupData, specData]) => {
      if (!mounted) return;
      setDmMessages(dmData.messages || []);
      setGroupsList(groupData.groups || []);
      setSpecsList(specData.specs || []);
      setLoading(false);
    });
    return () => { mounted = false; };
  }, []);

  if (loading) return html`<div class="loading">Loading...</div>`;

  // Build unified feed items
  let feedItems = [];

  // DMs — group by thread, take latest per thread
  const threadMap = new Map();
  for (const msg of dmMessages) {
    if (!threadMap.has(msg.threadId) || new Date(msg.sentAt) > new Date(threadMap.get(msg.threadId).sentAt)) {
      threadMap.set(msg.threadId, msg);
    }
  }
  for (const [threadId, msg] of threadMap) {
    feedItems.push({
      feedType: 'riff',
      id: threadId,
      title: msg.isSender ? (msg.toDisplayName || msg.to) : (msg.fromDisplayName || msg.from),
      preview: msg.body,
      timestamp: msg.sentAt,
      route: `/dm/${msg.id}`,
    });
  }

  // Groups
  for (const g of groupsList) {
    feedItems.push({
      feedType: 'group',
      id: g.id,
      title: g.name,
      preview: g.purpose || `${g.members?.length || 0} members`,
      timestamp: g.createdAt,
      route: `/groups/${g.id}`,
    });
  }

  // Specs
  for (const s of specsList) {
    feedItems.push({
      feedType: 'spec',
      id: s.specId,
      title: s.title,
      preview: s.description || `v${s.currentVersion} · ${s.status}`,
      timestamp: s.updatedAt || s.createdAt,
      route: `/spec/${s.specId}`,
    });
  }

  // Sort by timestamp
  feedItems.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));

  // Apply filter
  if (filter !== 'all') {
    feedItems = feedItems.filter(f => f.feedType === filter);
  }

  const filters = ['all', 'riff', 'group', 'spec'];
  const filterLabels = { all: 'All', riff: 'Riffs', group: 'Groups', spec: 'Specs' };

  return html`
    <div>
      <div style="display: flex; gap: 6px; margin-bottom: 16px;">
        ${filters.map(f => html`
          <button key=${f} class="filter-pill ${filter === f ? 'active' : ''}" onClick=${() => setFilter(f)}>
            ${filterLabels[f]}
          </button>
        `)}
      </div>
      ${feedItems.map(item => html`
        <div key=${item.feedType + '-' + item.id} class="feed-item" onClick=${() => { window.location.hash = item.route; }}>
          <div class="feed-type-icon type-${item.feedType}">
            ${item.feedType === 'riff' ? 'R' : item.feedType === 'group' ? 'G' : 'S'}
          </div>
          <div class="feed-item-content">
            <h4 class="feed-item-title">${item.title}</h4>
            <p class="feed-item-preview">${item.preview?.length > 120 ? item.preview.slice(0, 120) + '...' : item.preview}</p>
            <div class="feed-item-meta">
              <span class="feed-type-label">${filterLabels[item.feedType]}</span>
              <span>${timeAgo(item.timestamp)}</span>
            </div>
          </div>
        </div>
      `)}
      ${feedItems.length === 0 && html`<div class="empty-state"><p>No messages yet.</p></div>`}
    </div>
  `;
}

// NotificationPreferences panel
function NotificationPreferences({ open, onClose }) {
  const [prefs, setPrefs] = useState(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!open) return;
    setLoading(true);
    api('GET', '/preferences').then(data => {
      setPrefs(data);
      setLoading(false);
    }).catch(() => setLoading(false));
  }, [open]);

  const toggle = async (key) => {
    if (!prefs) return;
    const updated = { ...prefs, [key]: !prefs[key] };
    setPrefs(updated);
    try {
      const result = await api('PUT', '/preferences', { [key]: updated[key] });
      setPrefs(result);
    } catch { /* revert on error */ }
  };

  if (!open) return null;

  const categories = [
    { key: 'dm', label: 'Direct messages' },
    { key: 'group', label: 'All group messages' },
    { key: 'group_mention', label: 'Group @mentions' },
    { key: 'discussion', label: 'Spec discussions' },
    { key: 'security', label: 'Security alerts (new sign-ins, suspicious activity)' },
  ];

  return html`
    <div class="prefs-overlay" onClick=${onClose}>
      <div class="prefs-panel" onClick=${(e) => e.stopPropagation()}>
        <div class="prefs-header">
          <h3>Email Notifications</h3>
          <button class="prefs-close" onClick=${onClose}>×</button>
        </div>
        ${loading ? html`<p style="padding: 16px; color: #888;">Loading…</p>` : html`
          <div class="prefs-list">
            ${categories.map(c => html`
              <label class="prefs-item" key=${c.key}>
                <span class="prefs-label">${c.label}</span>
                <div class="toggle-switch ${prefs?.[c.key] ? 'on' : ''}" onClick=${() => toggle(c.key)}>
                  <div class="toggle-knob" />
                </div>
              </label>
            `)}
          </div>
        `}
      </div>
    </div>
  `;
}

// DevicesPage — list and revoke active sessions
function DevicesPage({ user, onBack }) {
  const [devices, setDevices] = useState([]);
  const [loading, setLoading] = useState(true);
  const [revoking, setRevoking] = useState(null);

  const load = () => {
    setLoading(true);
    api('GET', '/account/devices').then(data => {
      setDevices(data.devices || []);
      setLoading(false);
    }).catch(() => setLoading(false));
  };

  useEffect(() => { load(); }, []);

  const formatIST = (iso) => {
    if (!iso) return '—';
    return new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' });
  };

  const getStatus = (d) => {
    if (d.revokedAt) return 'Revoked';
    if (new Date(d.expiresAt).getTime() < Date.now()) return 'Expired';
    return 'Active';
  };

  const handleRevoke = async (deviceId) => {
    setRevoking(deviceId);
    try {
      await api('POST', `/account/devices/${deviceId}/revoke`);
      load();
    } catch { /* ignore */ }
    setRevoking(null);
  };

  return html`
    <div>
      <div class="header">
        <div style="display: flex; align-items: center; gap: 12px;">
          <button class="btn-secondary btn-small" onClick=${onBack}>← Back</button>
          <h1 style="font-family: var(--font-serif); margin: 0;">Devices</h1>
        </div>
      </div>
      <div style="padding: 16px;">
        ${loading ? html`<p style="color: #888;">Loading…</p>` : html`
          ${devices.length === 0 ? html`<p style="color: #888;">No devices found.</p>` : html`
            <div style="display: flex; flex-direction: column; gap: 12px;">
              ${devices.map(d => {
                const status = getStatus(d);
                const isActive = status === 'Active';
                return html`
                  <div key=${d.deviceId} style="border: 1px solid ${d.isCurrent ? 'var(--accent, #2563eb)' : '#e5e7eb'}; border-radius: 8px; padding: 14px; background: ${d.isCurrent ? '#f0f6ff' : '#fff'};">
                    <div style="display: flex; justify-content: space-between; align-items: flex-start;">
                      <div>
                        <div style="font-weight: 600; font-size: 14px;">
                          ${d.label}${' '}
                          ${d.isCurrent && html`<span style="font-size: 11px; background: var(--accent, #2563eb); color: #fff; padding: 2px 6px; border-radius: 4px; margin-left: 4px;">this device</span>`}
                        </div>
                        <div style="font-size: 12px; color: #666; margin-top: 4px;">
                          Status: <span style="color: ${isActive ? '#16a34a' : '#dc2626'}; font-weight: 500;">${status}</span>
                        </div>
                        <div style="font-size: 12px; color: #888; margin-top: 2px;">
                          Last used: ${formatIST(d.lastUsedAt)}
                        </div>
                        <div style="font-size: 12px; color: #888;">
                          Created: ${formatIST(d.createdAt)}
                        </div>
                        ${d.revokedAt && html`<div style="font-size: 12px; color: #888;">Revoked: ${formatIST(d.revokedAt)}</div>`}
                      </div>
                      ${isActive && !d.isCurrent && html`
                        <button
                          class="btn-secondary btn-small"
                          style="color: #dc2626; border-color: #dc2626;"
                          onClick=${() => handleRevoke(d.deviceId)}
                          disabled=${revoking === d.deviceId}
                        >
                          ${revoking === d.deviceId ? 'Revoking…' : 'Revoke'}
                        </button>
                      `}
                    </div>
                  </div>
                `;
              })}
            </div>
          `}
        `}
      </div>
    </div>
  `;
}

// CoworkConnectCard — dismissible banner on the signed-in landing with the
// MCP URL + copy button + 3-step guide. Stays out of the way of users who
// already connected (dismissal persists in localStorage).
function CoworkConnectCard() {
  const [dismissed, setDismissed] = useState(() => {
    try { return localStorage.getItem('cowork_card_dismissed') === '1'; } catch { return false; }
  });
  const [copied, setCopied] = useState(false);

  if (dismissed) return null;

  const mcpUrl = `${location.origin}/mcp`;

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(mcpUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch { /* clipboard blocked; fall back to manual select */ }
  };

  const handleDismiss = () => {
    try { localStorage.setItem('cowork_card_dismissed', '1'); } catch { /* noop */ }
    setDismissed(true);
  };

  return html`
    <div style="margin: 16px; padding: 16px 16px 14px; border: 1px solid #d9e2ef; border-radius: 8px; background: linear-gradient(135deg, #f8fafc 0%, #f0f6ff 100%); position: relative;">
      <button
        onClick=${handleDismiss}
        title="Dismiss"
        style="position: absolute; top: 8px; right: 10px; border: none; background: transparent; color: #888; cursor: pointer; font-size: 20px; line-height: 1; padding: 0;">×</button>
      <h3 style="margin: 0 0 6px; font-family: var(--font-serif); font-size: 16px;">Use Riff in Claude Cowork</h3>
      <ol style="margin: 6px 0 10px; padding-left: 20px; color: #555; font-size: 13px; line-height: 1.6;">
        <li>In Cowork: <strong>Settings → Connectors → Add custom connector</strong></li>
        <li>Paste the URL below</li>
        <li>Sign in${_authConfig?.passkeys ? '' : ' with Google or GitHub'}, click <strong>Allow</strong></li>
      </ol>
      <div style="display: flex; gap: 8px; align-items: center; background: #fff; border: 1px solid #d0d7e2; border-radius: 6px; padding: 8px 10px;">
        <code style="flex: 1; color: #222; font-family: monospace; font-size: 13px; overflow-x: auto; white-space: nowrap;">${mcpUrl}</code>
        <button onClick=${handleCopy} class="btn-secondary btn-small" style="flex-shrink: 0;">
          ${copied ? 'Copied!' : 'Copy'}
        </button>
      </div>
      <p style="margin: 10px 0 0; color: #888; font-size: 12px;">
        Connected already? Manage the link at <a href="#/devices" style="color: var(--accent, #2563eb);">Devices</a> (labeled <code style="font-size:11px;background:#eef2f7;padding:1px 4px;border-radius:3px;">Cowork — …</code>).
      </p>
    </div>
  `;
}

// DecisionFeed — container with tab toggle
function DecisionFeed({ user, onSelectSpec, onSignOut }) {
  const [activeTab, setActiveTab] = useState('decisions');
  const [prefsOpen, setPrefsOpen] = useState(false);

  return html`
    <div>
      <div class="header">
        <h1 style="font-family: var(--font-serif);">Riff</h1>
        <div style="display: flex; align-items: center; gap: 8px;">
          ${user.picture && html`<img src=${user.picture} style="width: 28px; height: 28px; border-radius: 50%;" />`}
          <span class="user-info">${user.name}</span>
          <button class="btn-icon" onClick=${() => setPrefsOpen(true)} title="Notification preferences">⚙</button>
          <button class="btn-secondary btn-small" onClick=${() => { window.location.hash = '/devices'; }}>Devices</button>
            ${_authConfig?.passkeys && html`<${PasskeyButton} mode="register" />`}
          <button class="btn-secondary btn-small" onClick=${onSignOut}>Sign out</button>
        </div>
      </div>
      <${NotificationPreferences} open=${prefsOpen} onClose=${() => setPrefsOpen(false)} />
      ${_authConfig?.passkeys ? html`<${AgentSetup} email=${user.email} />` : html`<${CoworkConnectCard} />`}
      <div class="view-toggle">
        <button class="view-btn ${activeTab === 'decisions' ? 'active' : ''}" onClick=${() => setActiveTab('decisions')}>Decisions</button>
        <button class="view-btn ${activeTab === 'messages' ? 'active' : ''}" onClick=${() => setActiveTab('messages')}>Messages</button>
        <button class="view-btn ${activeTab === 'specs' ? 'active' : ''}" onClick=${() => setActiveTab('specs')}>Specs</button>
      </div>
      ${activeTab === 'decisions' && html`<${DecisionsFeed} user=${user} onSelectSpec=${onSelectSpec} />`}
      ${activeTab === 'messages' && html`<${MessagesFeed} user=${user} />`}
      ${activeTab === 'specs' && html`<${SpecList} participantName=${user.name} user=${user} onSelect=${onSelectSpec} onSignOut=${onSignOut} embedded=${true} />`}
    </div>
  `;
}

// Main App
function App() {
  const [user, setUser] = useState(null); // { name, email, picture }
  const [view, setView] = useState('list'); // 'list' | 'spec' | 'dm' | 'groups'
  const [selectedSpec, setSelectedSpec] = useState(null);
  const [deepLinkDiscussion, setDeepLinkDiscussion] = useState(null);
  const [dmMessageId, setDmMessageId] = useState(null);

  // Handle hash routing
  useEffect(() => {
    const handleHash = () => {
      const hash = window.location.hash;
      // Group routes
      if (hash === '#/devices') {
        setView('devices');
        setSelectedSpec(null);
        setDmMessageId(null);
        return;
      }
      const groupMatch = hash.match(/^#\/groups(?:\/(.+))?$/);
      if (groupMatch) {
        setView('groups');
        setSelectedSpec(null);
        setDmMessageId(null);
        return;
      }
      // DM routes
      const dmMatch = hash.match(/^#\/dm(?:\/(.+))?$/);
      if (dmMatch) {
        setView('dm');
        setDmMessageId(dmMatch[1] || null);
        setSelectedSpec(null);
        return;
      }
      // Spec routes
      const match = hash.match(/^#\/spec\/([^/]+)/);
      if (match) {
        setView('spec');
        setSelectedSpec(match[1]);
        const discMatch = hash.match(/\/discussions\/([^/]+)/);
        setDeepLinkDiscussion(discMatch ? discMatch[1] : null);
        return;
      }
      // Default
      setView('list');
      setSelectedSpec(null);
      setDmMessageId(null);
    };
    handleHash();
    window.addEventListener('hashchange', handleHash);
    return () => window.removeEventListener('hashchange', handleHash);
  }, []);

  const navigateToSpec = (specId) => {
    window.location.hash = `/spec/${specId}`;
    setSelectedSpec(specId);
  };

  const navigateToList = () => {
    window.location.hash = '';
    setSelectedSpec(null);
  };

  const handleSignOut = async () => {
    // Clear session cookie by calling the server
    try {
      await fetch('/oauth/logout', { method: 'POST', credentials: 'same-origin' });
    } catch { /* best-effort */ }
    localStorage.removeItem('spec-collab-name');
    localStorage.removeItem('spec-collab-email');
    setUser(null);
    setSelectedSpec(null);
  };

  const navigateToDm = () => {
    window.location.hash = '/dm';
    setView('dm');
    setDmMessageId(null);
  };

  const navigateToGroups = () => {
    window.location.hash = '/groups';
    setView('groups');
  };

  if (!user) {
    return html`<${SignInScreen} onSignIn=${setUser} />`;
  }

  if (view === 'devices') {
    return html`<${DevicesPage} user=${user} onBack=${navigateToList} />`;
  }

  if (view === 'groups') {
    return html`<${GroupList} user=${user} onBack=${navigateToList} />`;
  }

  if (view === 'dm') {
    return html`<${DmInbox} user=${user} onBack=${navigateToList} initialMessageId=${dmMessageId} />`;
  }

  if (view === 'spec' && selectedSpec) {
    return html`<${SpecView} ownerEmail=${user.email} specId=${selectedSpec} participantName=${user.name} onBack=${navigateToList} initialDiscussion=${deepLinkDiscussion} />`;
  }

  return html`<${DecisionFeed} user=${user} onSelectSpec=${navigateToSpec} onSignOut=${handleSignOut} />`;
}

render(html`<${App} />`, document.getElementById('app'));
