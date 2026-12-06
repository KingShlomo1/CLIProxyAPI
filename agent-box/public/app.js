const $ = (id) => document.getElementById(id);
const LS = { get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } }, set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} } };
let token = localStorage.token || '';
let chats = LS.get('chats', []), curId = localStorage.curChat || '';
let busy = false, abortCtl = null, status = {}, swarmId = localStorage.swarmId || '', tab = 'chats';
const SEND = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M5 12l7-7 7 7"/></svg>';
const STOP = '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>';
$('send').innerHTML = SEND;

const H = () => ({ Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' });
const api = async (p, o = {}) => { const r = await fetch(p, { ...o, headers: { ...H(), ...(o.headers || {}) } }); if (r.status === 401 && !/auth|swarm/.test(p)) { $('gate').classList.add('on'); throw new Error('401'); } return r; };
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const plain = (n) => document.createTextNode(n);
function md(t) {
  return t.split(/```(?:\w+)?\n?([\s\S]*?)```/).map((p, i) => i % 2
    ? `<div class="code"><button class="copy" type="button">Copy</button><pre><code>${esc(p)}</code></pre></div>`
    : esc(p.replace(/^\n+|\n+$/g, '')).replace(/`([^`\n]+)`/g, '<code>$1</code>').replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>').replace(/(https?:\/\/[^\s<)]+)/g, '<a href="$1" target="_blank" rel="noopener">$1</a>')).join('');
}
document.addEventListener('click', async (e) => {
  const b = e.target.closest('.copy'); if (!b) return;
  try { await navigator.clipboard.writeText(b.parentElement.querySelector('code').textContent); b.textContent = 'Copied'; setTimeout(() => b.textContent = 'Copy', 1500); } catch { b.textContent = 'Select text'; }
});
const fmtTok = (n) => n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'k' : String(n);

// ---------- theme ----------
$('theme').onclick = () => { const t = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light'; document.documentElement.dataset.theme = t; localStorage.theme = t; document.querySelector('meta[name=theme-color]').content = t === 'light' ? '#f7f5f1' : '#151515'; };

// ---------- chats ----------
function saveChats() { chats = chats.slice(0, 40); chats.forEach((c) => c.msgs = c.msgs.slice(-150)); LS.set('chats', chats); }
function newChat() { const c = { id: Date.now().toString(36), title: 'New chat', sid: '', msgs: [], ts: Date.now() }; chats.unshift(c); curId = c.id; localStorage.curChat = curId; saveChats(); return c; }
const cur = () => chats.find((c) => c.id === curId) || newChat();
function render(m) {
  const w = document.createElement('div');
  if (m.k === 'tool') { w.className = 'tool'; w.innerHTML = `<details><summary>⚙ ${esc(m.text)}</summary><pre>${esc(m.raw || '')}</pre></details>`; }
  else if (m.k === 'sys') { w.className = 'sys'; w.textContent = m.text; }
  else { w.className = 'row ' + (m.k === 'u' ? 'u' : 'a'); w.innerHTML = `<div class="b">${m.k === 'u' ? esc(m.text) : md(m.text)}</div>`; }
  $('msgs').append(w); return w;
}
function empty() {
  const d = document.createElement('div'); d.className = 'empty'; d.id = 'empty';
  d.innerHTML = '<span class="mascot"><img src="/mascot.jpg" alt=""></span><h1>What should we do?</h1><p>I have my own computer. Give me a task.</p><div class="chips"></div>';
  ['Build me a landing page for a bakery', 'Research a topic and summarize it in a file', 'Write and run a Python script that sorts my data', 'What can you do on your computer?'].forEach((t) => { const b = document.createElement('button'); b.className = 'chip'; b.textContent = t; b.onclick = () => { $('in').value = t; $('f').requestSubmit(); }; d.querySelector('.chips').append(b); });
  $('msgs').append(d);
}
function draw() { $('msgs').innerHTML = ''; const c = cur(); if (!c.msgs.length) empty(); else c.msgs.forEach(render); scroll(); }
function push(m) { const c = cur(); c.msgs.push(m); c.ts = Date.now(); if (m.k === 'u' && c.title === 'New chat') c.title = m.text.slice(0, 40); $('empty')?.remove(); saveChats(); return render(m); }
function scroll() { const l = $('log'); l.scrollTop = l.scrollHeight; }
function setStatus(kind, txt) { $('dot').className = 'dot ' + kind; $('stxt').textContent = txt; }
function setBusy(b) { busy = b; $('send').innerHTML = b ? STOP : SEND; $('send').classList.toggle('stop', b); $('send').setAttribute('aria-label', b ? 'Stop' : 'Send'); setStatus(b ? 'busy' : status.loggedIn === false ? 'bad' : 'ok', b ? 'Working…' : status.loggedIn === false ? 'Claude not connected' : 'Ready'); }
function chatList() {
  const l = $('chatlist'); l.innerHTML = '';
  chats.forEach((c) => { const b = document.createElement('button'); b.className = 'item' + (c.id === curId ? ' on' : ''); b.innerHTML = `<span class="t">${esc(c.title)}</span>`; b.onclick = () => { if (busy) return; curId = c.id; localStorage.curChat = curId; draw(); chatList(); setMode('chat'); closeSheet(); }; l.append(b); });
}
$('newchat').onclick = () => { if (busy) return; newChat(); draw(); chatList(); setMode('chat'); closeSheet(); };
function notifyDone(msg) { if (document.hidden && window.Notification && Notification.permission === 'granted') new Notification(msg, { icon: '/mascot.jpg' }); }

// ---------- sending ----------
function handle(ev) {
  const c = cur();
  if (ev.session_id) c.sid = ev.session_id;
  if (ev.type === 'assistant') for (const p of ev.message.content) {
    if (p.type === 'text' && p.text.trim()) { if (/not logged in|\/login/i.test(p.text)) { push({ k: 'sys', text: 'Claude isn’t connected yet.' }); openConnect(); } else push({ k: 'a', text: p.text }); }
    if (p.type === 'tool_use') push({ k: 'tool', text: summarizeTool(p.name, p.input), raw: JSON.stringify(p.input, null, 2).slice(0, 1500) });
  }
  if (ev.type === 'stderr' && ev.text.trim()) push({ k: 'sys', text: ev.text.trim().slice(0, 300) });
  if (ev.type === 'result' && ev.is_error && ev.result && !/not logged in/i.test(ev.result)) push({ k: 'sys', text: String(ev.result).slice(0, 300) });
  scroll();
}
$('f').onsubmit = async (e) => {
  e.preventDefault();
  if (busy) { abortCtl?.abort(); await api('/api/stop', { method: 'POST' }).catch(() => {}); return; }
  const message = $('in').value.trim(); if (!message) return;
  $('in').value = ''; grow();
  if (message === '/login') { openConnect(); return; }
  push({ k: 'u', text: message }); chatList(); setBusy(true);
  const t = document.createElement('div'); t.className = 'row a'; t.innerHTML = '<div class="b typing"><i></i><i></i><i></i></div>'; $('msgs').append(t); scroll();
  abortCtl = new AbortController();
  try {
    const r = await api('/api/chat', { method: 'POST', body: JSON.stringify({ message, sessionId: cur().sid }), signal: abortCtl.signal });
    if (!r.ok) push({ k: 'sys', text: r.status === 409 ? 'The agent is busy with another task.' : 'Error ' + r.status });
    else {
      const rd = r.body.getReader(), dec = new TextDecoder(); let buf = '';
      for (;;) { const { done, value } = await rd.read(); if (done) break; buf += dec.decode(value, { stream: true }); let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (line.trim()) try { handle(JSON.parse(line)); } catch {} } }
      notifyDone('Agent finished');
    }
  } catch (err) { if (err.name === 'AbortError') push({ k: 'sys', text: 'Stopped.' }); else if (err.message !== '401') push({ k: 'sys', text: 'Connection lost. If the server was asleep, try again in a moment.' }); }
  t.remove(); setBusy(false); loadFiles(); refreshStatus();
};
function grow() { const t = $('in'); t.style.height = 'auto'; t.style.height = Math.min(t.scrollHeight, 160) + 'px'; }
$('in').oninput = grow;
$('in').onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && matchMedia('(hover:hover)').matches) { e.preventDefault(); $('f').requestSubmit(); } };
$('in').onfocus = () => setTimeout(scroll, 300);

// ---------- voice input ----------
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
if (SR) {
  $('mic').hidden = false; let rec = null, base = '';
  $('mic').onclick = () => {
    if (rec) { rec.stop(); return; }
    rec = new SR(); rec.interimResults = true; rec.continuous = false; rec.lang = navigator.language || 'en-US';
    base = $('in').value ? $('in').value.trimEnd() + ' ' : '';
    rec.onresult = (e) => { $('in').value = base + [...e.results].map((r) => r[0].transcript).join(''); grow(); };
    rec.onend = () => { rec = null; $('mic').classList.remove('rec'); };
    rec.onerror = () => { rec = null; $('mic').classList.remove('rec'); };
    $('mic').classList.add('rec'); rec.start();
  };
}

// ---------- mode switch ----------
function setMode(m) { $('chatView').hidden = m !== 'chat'; $('swarmView').hidden = m !== 'swarm'; $('mChat').classList.toggle('on', m === 'chat'); $('mSwarm').classList.toggle('on', m === 'swarm'); if (m === 'swarm') swarmPoll(); }
$('mChat').onclick = () => setMode('chat'); $('mSwarm').onclick = () => setMode('swarm');

// ---------- drawer ----------
const desktop = () => matchMedia('(min-width:960px)').matches;
const drawerOpen = () => desktop() || document.body.classList.contains('sheet');
function closeSheet() { document.body.classList.remove('sheet'); }
$('menu').onclick = () => { document.body.classList.add('sheet'); showTab(tab); };
$('close').onclick = closeSheet;
document.body.addEventListener('click', (e) => { if (e.target === document.body && document.body.classList.contains('sheet')) closeSheet(); });
function showTab(t) {
  tab = t;
  document.querySelectorAll('#tabs [data-tab]').forEach((b) => b.classList.toggle('on', b.dataset.tab === t));
  document.querySelectorAll('.pane').forEach((p) => p.hidden = p.id !== 'p-' + t);
  if (t === 'chats') chatList(); if (t === 'files') loadFiles(); if (t === 'plans') loadPlans(); if (t === 'preview') loadPreview(); if (t === 'browser') screenTick(true);
}
document.querySelectorAll('#tabs [data-tab]').forEach((b) => b.onclick = () => showTab(b.dataset.tab));

// ---------- files ----------
async function loadFiles() {
  if (tab !== 'files' || !drawerOpen()) return;
  try {
    const f = await (await api('/api/files')).json(); const l = $('files'); l.innerHTML = '';
    if (!f.length) { l.innerHTML = '<div class="muted small" style="padding:10px">Nothing here yet. Files the agent creates will show up here.</div>'; return; }
    f.forEach((x) => { const b = document.createElement('button'); b.className = 'item'; const depth = x.path.split('/').length - 1; b.style.paddingLeft = 10 + depth * 14 + 'px'; b.innerHTML = `${x.dir ? '📁' : '📄'}<span>${esc(x.path.split('/').pop())}</span>`; if (!x.dir) b.onclick = () => viewFile(x.path); l.append(b); });
  } catch {}
}
async function viewFile(p) {
  $('vname').textContent = p; $('vbody').textContent = 'Loading…'; $('viewer').classList.add('on');
  $('vdl').onclick = () => download('/api/file?dl=1&path=' + encodeURIComponent(p), p.split('/').pop());
  const r = await api('/api/file?path=' + encodeURIComponent(p));
  if (!r.ok) { $('vbody').textContent = 'Could not open this file.'; return; }
  if ((r.headers.get('content-type') || '').startsWith('image/')) { const img = document.createElement('img'); img.src = URL.createObjectURL(await r.blob()); $('vbody').replaceChildren(img); }
  else { const pre = document.createElement('pre'); pre.textContent = await r.text() + (r.headers.get('x-truncated') === '1' ? '\n\n… (preview truncated, download for the full file)' : ''); $('vbody').replaceChildren(pre); }
}
$('vclose').onclick = () => $('viewer').classList.remove('on');
async function download(url, name) {
  const r = await api(url); if (!r.ok) return alert('Download failed');
  const a = document.createElement('a'); a.href = URL.createObjectURL(await r.blob()); a.download = name; document.body.append(a); a.click(); a.remove();
}
$('zip').onclick = () => download('/api/zip', 'workspace.zip');

// ---------- live browser + take-over ----------
let screenTimer = null;
async function screenTick(once) {
  clearTimeout(screenTimer);
  if (tab === 'browser' && drawerOpen() && !document.hidden && status.browser !== false) {
    try {
      const r = await api('/api/screen');
      if (r.ok) { const u = URL.createObjectURL(await r.blob()); const o = $('screen').src; $('screen').src = u; $('screen').hidden = false; $('screenNote').hidden = true; $('kbd').hidden = false; $('takeNote').hidden = false; if (o.startsWith('blob:')) URL.revokeObjectURL(o); }
      else $('screenNote').textContent = 'Browser not ready yet.';
    } catch {}
  } else if (status.browser === false) { $('screenNote').textContent = 'The browser is off on this plan (it needs more memory).'; $('screenNote').hidden = false; }
  screenTimer = setTimeout(screenTick, 1500);
}
const bsend = (b) => api('/api/browser', { method: 'POST', body: JSON.stringify(b) }).then(() => setTimeout(() => screenTick(), 300)).catch(() => {});
$('screen').onclick = (e) => { const r = e.target.getBoundingClientRect(); bsend({ action: 'click', x: (e.clientX - r.left) / r.width * e.target.naturalWidth, y: (e.clientY - r.top) / r.height * e.target.naturalHeight }); };
$('ksend').onclick = () => { const t = $('ktext').value; if (t) { bsend({ action: 'type', text: t }); $('ktext').value = ''; } };
document.querySelectorAll('[data-key]').forEach((b) => b.onclick = () => bsend({ action: 'key', key: b.dataset.key }));

// ---------- live preview ----------
function previewUrl() { return `/p/${status.previewKey}/${$('ppath').value.replace(/^\/+/, '')}`; }
function loadPreview() { if (!status.previewKey) return; $('pframe').src = previewUrl(); $('pnew').href = previewUrl(); }
$('pgo').onclick = loadPreview;

// ---------- schedules ----------
$('pkind').onchange = () => { const e = $('pkind').value === 'every'; $('ptime').hidden = e; $('pmin').hidden = !e; };
async function loadPlans() {
  $('ntfyNote').textContent = status.ntfy ? 'Phone push is on (ntfy).' : 'For phone push, set NTFY_TOPIC on the server and subscribe to that topic in the ntfy app.';
  try {
    const s = await (await api('/api/schedules')).json(); const l = $('planlist'); l.innerHTML = '';
    if (!s.length) l.innerHTML = '<div class="muted small" style="padding:10px">No schedules yet.</div>';
    s.forEach((x) => {
      const d = document.createElement('div'); d.className = 'wcard';
      d.innerHTML = `<div class="whead"><b>${esc(x.name)}</b><span class="pill ${x.running ? 'running' : ''}">${x.running ? 'running' : x.kind === 'every' ? 'every ' + x.minutes + ' min' : 'daily ' + x.hhmm}</span></div>` + (x.lastResult ? `<details><summary class="muted small">Last result</summary><div class="wtext">${esc(x.lastResult)}</div></details>` : '<div class="muted small">Hasn’t run yet.</div>') + '<div class="wact"><button class="btn small ghost">Delete</button></div>';
      d.querySelector('button').onclick = async () => { await api('/api/schedules/' + x.id, { method: 'DELETE' }); loadPlans(); };
      l.append(d);
    });
  } catch {}
}
$('padd').onclick = async () => {
  const prompt = $('pprompt').value.trim(); if (!prompt) return;
  const body = { name: $('pname').value.trim() || prompt.slice(0, 40), prompt, kind: $('pkind').value, hhmm: $('ptime').value, minutes: +$('pmin').value, tz: Intl.DateTimeFormat().resolvedOptions().timeZone };
  const r = await api('/api/schedules', { method: 'POST', body: JSON.stringify(body) });
  if (r.ok) { $('pprompt').value = ''; $('pname').value = ''; loadPlans(); } else alert('Could not add that schedule.');
};
$('notif').onclick = async () => { if (!window.Notification) return alert('Notifications are not supported here. On iPad, add this page to your Home Screen first.'); const p = await Notification.requestPermission(); $('notif').textContent = p === 'granted' ? 'Notifications on (while this page is open)' : 'Notifications blocked'; };

// ---------- swarm ----------
let swTimer = null;
function swarmMeter() {
  const u = status.usage || { tokens: 0, budget: 1 }; const pct = Math.min(100, u.tokens / u.budget * 100);
  $('mbar').style.width = pct + '%'; $('mbar').classList.toggle('hot', pct > 85);
  $('mtxt').textContent = `${fmtTok(u.tokens)} of ${fmtTok(u.budget)} tokens used by this agent since the server started. Your plan’s own limit isn’t visible here, and every worker draws on it.`;
  $('slimit').textContent = status.limits ? `Runs ${status.limits.maxParallel} at a time` : '';
}
function wcard(w, id) {
  const d = document.createElement('div'); d.className = 'wcard';
  const act = ['running', 'queued', 'waiting'].includes(w.status) ? `<button class="btn small ghost" data-a="stop">Stop</button>` : `<button class="btn small ghost" data-a="retry">Retry</button>`;
  d.innerHTML = `<div class="whead"><span class="role">${esc(w.role)}</span><span class="pill ${w.status}">${w.status}</span></div><div class="wtitle">${esc(w.title)}</div>` +
    `<div class="wtools">${w.tools.map((t, i) => `<div class="${w.status === 'running' && i === w.tools.length - 1 ? 'live' : ''}">${esc(t)}</div>`).join('') || '<div>—</div>'}</div>` +
    (w.text && w.status !== 'running' ? `<div class="wtext">${esc(w.text)}</div>` : '') + (w.error ? `<div class="err">${esc(w.error)}</div>` : '') + `<div class="wact">${act}</div>`;
  d.querySelector('[data-a]').onclick = async (e) => { e.target.disabled = true; const r = await api(`/api/swarm/${id}/worker/${w.i}/${e.target.dataset.a}`, { method: 'POST' }); if (r.ok) drawBoard(await r.json()); };
  return d;
}
function drawBoard(s) {
  const b = $('board'); b.innerHTML = '';
  const head = document.createElement('div'); head.className = 'wcard final'; head.style.borderColor = 'var(--line)';
  head.innerHTML = `<div class="whead"><span class="role">Goal</span><span class="pill ${s.state === 'done' ? 'done' : s.state === 'failed' ? 'failed' : 'running'}">${s.state}</span></div><div>${esc(s.goal)}</div>` + (s.error ? `<div class="err">${esc(s.error)}</div>` : '') + (['planning', 'running', 'merging'].includes(s.state) ? '<div class="wact"><button class="btn small ghost">Stop everything</button></div>' : '');
  const sb = head.querySelector('button'); if (sb) sb.onclick = async () => { const r = await api(`/api/swarm/${s.id}/stop`, { method: 'POST' }); if (r.ok) drawBoard(await r.json()); };
  b.append(head);
  s.workers.forEach((w) => b.append(wcard(w, s.id)));
  if (s.final.status !== 'idle') {
    const f = document.createElement('div'); f.className = 'wcard final';
    f.innerHTML = `<div class="whead"><span class="role">Lead · merge</span><span class="pill ${s.final.status}">${s.final.status}</span></div>` +
      `<div class="wtools">${s.final.tools.map((t) => `<div>${esc(t)}</div>`).join('')}</div>` + (s.final.text ? `<div class="b" style="background:none;border:0;padding:0;max-width:none">${md(s.final.text)}</div>` : '') + `<div class="muted small">Files are in <code>${esc(s.final.dir)}</code>. Open the Files tab to view or download them.</div>`;
    b.append(f);
  }
}
async function swarmPoll() {
  clearTimeout(swTimer);
  if ($('swarmView').hidden) return;
  swarmMeter();
  if (swarmId) { try { const r = await api('/api/swarm/' + swarmId); if (r.ok) { const s = await r.json(); drawBoard(s); if (['done', 'failed', 'stopped'].includes(s.state) && swarmPoll.last && swarmPoll.last !== s.state && s.state === 'done') notifyDone('Swarm finished'); swarmPoll.last = s.state; } } catch {} }
  swTimer = setTimeout(swarmPoll, 1500);
}
$('slaunch').onclick = async () => {
  const goal = $('sgoal').value.trim(); if (!goal) return;
  $('slaunch').disabled = true;
  const r = await api('/api/swarm', { method: 'POST', body: JSON.stringify({ goal, maxWorkers: +$('smax').value }) });
  $('slaunch').disabled = false;
  if (r.status === 401) { openConnect(); return; }
  if (!r.ok) return alert('Could not start the swarm.');
  const s = await r.json(); swarmId = s.id; localStorage.swarmId = swarmId; swarmPoll.last = ''; $('sgoal').value = ''; drawBoard(s); swarmPoll();
};

// ---------- status ----------
async function refreshStatus() {
  try { status = await (await api('/api/status')).json(); if (!busy) setStatus(status.loggedIn ? 'ok' : 'bad', status.loggedIn ? 'Ready' : 'Claude not connected'); swarmMeter(); return status; } catch { setStatus('bad', 'Offline'); }
}

// ---------- gate ----------
$('gateForm').onsubmit = async (e) => { e.preventDefault(); token = $('pw').value.trim(); const r = await fetch('/api/status', { headers: H() }); if (r.ok) { localStorage.token = token; $('gate').classList.remove('on'); boot(); } else $('gerr').textContent = 'Wrong password.'; };

// ---------- connect Claude ----------
let poll = null;
function showStep(id) { ['c1', 'c2', 'c3'].forEach((x) => $(x).hidden = x !== id); $('cclose').hidden = id === 'c3'; }
function openConnect() { $('connect').classList.add('on'); showStep('c1'); $('cerr').textContent = ''; }
$('cclose').onclick = () => { $('connect').classList.remove('on'); clearInterval(poll); };
$('cdone').onclick = () => { $('connect').classList.remove('on'); refreshStatus(); };
$('cstart').onclick = async () => {
  $('cstart').disabled = true; $('cstart').textContent = 'Starting…'; $('cerr').textContent = '';
  await api('/api/auth/start', { method: 'POST' }); clearInterval(poll);
  const reset = () => { $('cstart').disabled = false; $('cstart').textContent = 'Start sign-in'; };
  poll = setInterval(async () => {
    const s = await (await api('/api/status')).json(); const l = s.login; if (!l) return;
    if (l.state === 'waiting' && l.url) { $('curl').href = l.url; showStep('c2'); reset(); }
    if (l.state === 'done') { clearInterval(poll); $('ctok').textContent = l.token; showStep('c3'); }
    if (l.state === 'failed') { clearInterval(poll); showStep('c1'); reset(); $('cerr').textContent = l.error || 'Sign-in failed. Try again.'; }
  }, 1200);
};
$('csend').onclick = async () => {
  const code = $('ccode').value.trim(); if (!code) return; $('cerr').textContent = '';
  const r = await api('/api/auth/code', { method: 'POST', body: JSON.stringify({ code }) });
  if (!r.ok) $('cerr').textContent = 'That code did not work. Start again.'; else { $('csend').textContent = 'Checking…'; setTimeout(() => $('csend').textContent = 'Finish', 4000); }
};
$('ccopy').onclick = async () => { try { await navigator.clipboard.writeText($('ctok').textContent); $('ccopy').textContent = 'Copied'; } catch { $('ccopy').textContent = 'Select and copy it above'; } };

async function boot() {
  cur(); draw(); chatList(); showTab('chats');
  const s = await refreshStatus(); if (s && !s.loggedIn) openConnect();
  screenTick(); setInterval(refreshStatus, 20000); setInterval(loadFiles, 15000);
}
if (!token) $('gate').classList.add('on'); else boot();
