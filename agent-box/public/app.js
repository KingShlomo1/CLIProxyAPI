const $ = (id) => document.getElementById(id);
const LS = { get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } }, set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} } };
let token = localStorage.token || '', project = localStorage.project || 'main';
let chats = LS.get('chats', []), curId = localStorage.curChat || '';
let busy = false, abortCtl = null, status = {}, swarmId = localStorage.swarmId || '', tab = 'chats', muted = LS.get('muted', false);
let attachments = [];
const SEND = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M5 12l7-7 7 7"/></svg>';
const STOP = '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>';
$('send').innerHTML = SEND;

const H = () => ({ Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', 'X-Project': project });
const api = async (p, o = {}) => { const r = await fetch(p, { ...o, headers: { ...H(), ...(o.headers || {}) } }); if (r.status === 401 && !/auth|swarm/.test(p)) { $('gate').classList.add('on'); throw new Error('401'); } return r; };
const jget = async (p) => (await api(p)).json();
const jpost = (p, b, m = 'POST') => api(p, { method: m, body: JSON.stringify(b || {}) });
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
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
const copy = async (t) => { try { await navigator.clipboard.writeText(t); return true; } catch { prompt('Copy this:', t); return false; } };

// ---------- theme, sound, mood ----------
$('theme').onclick = () => { const t = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light'; document.documentElement.dataset.theme = t; localStorage.theme = t; document.querySelector('meta[name=theme-color]').content = t === 'light' ? '#f7f5f1' : '#151515'; };
let moodTimer = null;
function mood(m, ms) { document.body.dataset.mood = m; clearTimeout(moodTimer); if (ms) moodTimer = setTimeout(() => document.body.dataset.mood = '', ms); }
function tick() {
  if (muted) return;
  try { const ac = new (window.AudioContext || window.webkitAudioContext)(), o = ac.createOscillator(), g = ac.createGain(); o.frequency.value = 880; g.gain.value = 0.05; o.connect(g); g.connect(ac.destination); o.start(); g.gain.exponentialRampToValueAtTime(0.0001, ac.currentTime + 0.18); o.stop(ac.currentTime + 0.2); } catch {}
  if (navigator.vibrate) navigator.vibrate(15);
}
function notifyDone(msg) { if (document.hidden && window.Notification && Notification.permission === 'granted') new Notification(msg, { icon: '/mascot.jpg' }); }

// ---------- options (role, plan first, self-check) ----------
const opts = LS.get('opts', { role: '', plan: false, check: false });
function syncOpts() { $('role').value = opts.role; $('optPlan').classList.toggle('on', opts.plan); $('optCheck').classList.toggle('on', opts.check); LS.set('opts', opts); }
$('role').onchange = () => { opts.role = $('role').value; syncOpts(); };
$('optPlan').onclick = () => { opts.plan = !opts.plan; syncOpts(); };
$('optCheck').onclick = () => { opts.check = !opts.check; syncOpts(); };

// ---------- chats (per space) ----------
function saveChats() { chats = chats.slice(0, 80); chats.forEach((c) => c.msgs = c.msgs.slice(-200)); LS.set('chats', chats); }
const inProject = (c) => (c.project || 'main') === project;
function newChat() { const c = { id: Date.now().toString(36), title: 'New chat', sid: '', msgs: [], ts: Date.now(), project }; chats.unshift(c); curId = c.id; localStorage.curChat = curId; saveChats(); return c; }
const cur = () => chats.find((c) => c.id === curId && inProject(c)) || chats.find(inProject) || newChat();
function render(m, into) {
  const w = document.createElement('div'); const box = into || $('msgs');
  if (m.k === 'tool') { w.className = 'tool'; w.innerHTML = `<details><summary>⚙ ${esc(m.text)}</summary><pre>${esc(m.raw || '')}</pre></details>`; }
  else if (m.k === 'sys') { w.className = 'sys'; w.textContent = m.text; }
  else if (m.k === 'plan' || m.k === 'review') {
    w.className = 'card2' + (m.k === 'review' ? ' review' : '');
    w.innerHTML = `<span class="role">${m.k === 'plan' ? 'Plan' : 'Self-check review'}</span>${esc(m.text)}`;
    if (m.k === 'plan' && !m.done && !into) {
      const a = document.createElement('div'); a.className = 'acts';
      a.innerHTML = '<button class="btn small" data-a="ok">Approve</button><button class="btn small ghost" data-a="edit">Edit</button>';
      a.querySelector('[data-a=ok]').onclick = () => { m.done = true; saveChats(); a.remove(); sendMessage('Approved. Go ahead with the plan.', { plan: false }); };
      a.querySelector('[data-a=edit]').onclick = () => { m.done = true; saveChats(); a.remove(); opts.plan = false; syncOpts(); $('in').value = 'Use this edited plan:\n' + m.text; grow(); $('in').focus(); };
      w.append(a);
    }
  } else {
    w.className = 'row ' + (m.k === 'u' ? 'u' : 'a'); w.innerHTML = `<div class="b">${m.k === 'u' ? esc(m.text) : md(m.text)}</div>`;
    if (m.k === 'a' && !into) { const s = document.createElement('button'); s.className = 'star' + (m.pin ? ' on' : ''); s.type = 'button'; s.setAttribute('aria-label', 'Pin this reply'); s.textContent = m.pin ? '★' : '☆'; s.onclick = () => { m.pin = !m.pin; s.textContent = m.pin ? '★' : '☆'; s.classList.toggle('on', m.pin); saveChats(); pinList(); }; w.append(s); }
  }
  box.append(w); return w;
}
function empty() {
  const d = document.createElement('div'); d.className = 'empty'; d.id = 'empty';
  d.innerHTML = '<span class="mascot"><img src="/mascot.jpg" alt=""></span><h1>What should we do?</h1><p>I have my own computer. Give me a task.</p><div class="chips"></div>';
  ['Build me a landing page for a bakery', 'Research a topic and summarize it in a file', 'Write and run a Python script that sorts my data', 'What can you do on your computer?'].forEach((t) => { const b = document.createElement('button'); b.className = 'chip'; b.textContent = t; b.onclick = () => { $('in').value = t; $('f').requestSubmit(); }; d.querySelector('.chips').append(b); });
  $('msgs').append(d);
}
function draw() { $('msgs').innerHTML = ''; const c = cur(); if (!c.msgs.length) empty(); else c.msgs.forEach((m) => render(m)); scroll(); }
function push(m) { const c = cur(); c.msgs.push(m); c.ts = Date.now(); if (m.k === 'u' && c.title === 'New chat') c.title = m.text.slice(0, 40); $('empty')?.remove(); saveChats(); return render(m); }
function scroll() { const l = $('log'); l.scrollTop = l.scrollHeight; }
function setStatus(kind, txt) { $('dot').className = 'dot ' + kind; $('stxt').textContent = txt + (project !== 'main' ? ' · ' + project : ''); }
function idleText() { return status.loggedIn === false ? ['bad', 'Claude not connected'] : ['ok', 'Ready']; }
function setBusy(b) { busy = b; $('send').innerHTML = b ? STOP : SEND; $('send').classList.toggle('stop', b); $('send').setAttribute('aria-label', b ? 'Stop' : 'Send'); const [k, t] = idleText(); setStatus(b ? 'busy' : k, b ? 'Working…' : t); }
function chatList() {
  const l = $('chatlist'); l.innerHTML = '';
  chats.filter(inProject).forEach((c) => { const b = document.createElement('button'); b.className = 'item' + (c.id === curId ? ' on' : ''); b.innerHTML = `<span class="t">${esc(c.title)}</span>`; b.onclick = () => openChat(c.id); l.append(b); });
  pinList();
}
function openChat(id) { if (busy) return; curId = id; localStorage.curChat = id; draw(); chatList(); setMode('chat'); closeSheet(); }
function pinList() {
  const l = $('pinlist'); l.innerHTML = ''; let n = 0;
  chats.filter(inProject).forEach((c) => c.msgs.filter((m) => m.pin).forEach((m) => { n++; const b = document.createElement('button'); b.className = 'item'; b.innerHTML = `<span class="t">★ ${esc(m.text.slice(0, 70))}</span>`; b.onclick = () => openChat(c.id); l.append(b); }));
  filePins().forEach((p) => { n++; const b = document.createElement('button'); b.className = 'item'; b.innerHTML = `<span>★ ${esc(p)}</span>`; b.onclick = () => viewFile(p); l.append(b); });
  if (!n) l.innerHTML = '<div class="muted small" style="padding:6px 10px">Star a reply or file to keep it here.</div>';
}
const filePins = () => LS.get('pins:' + project, []);
$('newchat').onclick = () => { if (busy) return; newChat(); draw(); chatList(); setMode('chat'); closeSheet(); };

// ---------- spaces ----------
async function loadProjects() {
  try { const l = await jget('/api/projects'); if (!l.includes(project)) l.push(project); $('proj').innerHTML = l.sort().map((n) => `<option ${n === project ? 'selected' : ''}>${esc(n)}</option>`).join(''); } catch {}
}
async function switchProject(n) { if (busy) return; project = n; localStorage.project = n; curId = ''; draw(); chatList(); loadProjects(); refreshStatus(); if (tab === 'files') loadFiles(); if (tab === 'memory') loadMemory(); }
$('proj').onchange = () => switchProject($('proj').value);
$('newproj').onclick = async () => { const n = (prompt('Name for the new space (letters, numbers, - or _)') || '').trim(); if (!n) return; const r = await jpost('/api/projects', { name: n }); if (r.ok) switchProject(n); else alert('Use letters, numbers, - or _ (max 30).'); };

// ---------- attachments ----------
async function upload(file) {
  if (file.size > 15e6) return alert(file.name + ' is over 15 MB.');
  const r = await fetch('/api/upload?name=' + encodeURIComponent(file.name), { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'X-Project': project }, body: file });
  if (!r.ok) return alert('Upload failed for ' + file.name);
  const { path } = await r.json(); attachments.push(path); drawAttached();
}
function drawAttached() { $('attached').innerHTML = attachments.map((p, i) => `<span data-i="${i}">📎 ${esc(p.split('/').pop())} ✕</span>`).join(''); $('attached').querySelectorAll('span').forEach((s) => s.onclick = () => { attachments.splice(+s.dataset.i, 1); drawAttached(); }); }
$('attach').onclick = () => $('file').click();
$('file').onchange = async () => { for (const f of $('file').files) await upload(f); $('file').value = ''; };
$('in').addEventListener('paste', async (e) => { const fs = [...(e.clipboardData?.files || [])]; if (fs.length) { e.preventDefault(); for (const f of fs) await upload(f.name === 'image.png' ? new File([f], 'pasted-' + Date.now() + '.png', { type: f.type }) : f); } });
addEventListener('dragover', (e) => e.preventDefault());
addEventListener('drop', async (e) => { e.preventDefault(); for (const f of e.dataTransfer?.files || []) await upload(f); });

// ---------- sending ----------
function handle(ev, planRun) {
  const c = cur();
  if (ev.session_id) c.sid = ev.session_id;
  if (ev.type === 'assistant') for (const p of ev.message.content) {
    if (p.type === 'text' && p.text.trim()) {
      if (/not logged in|\/login/i.test(p.text)) { push({ k: 'sys', text: 'Claude isn’t connected yet.' }); openConnect(); mood('stuck', 4000); }
      else push({ k: ev.plan ? 'plan' : 'a', text: p.text });
    }
    if (p.type === 'tool_use') { mood('working'); push({ k: 'tool', text: summarizeTool(p.name, p.input), raw: JSON.stringify(p.input, null, 2).slice(0, 1500) }); }
  }
  if (ev.type === 'review') push({ k: 'review', text: ev.text });
  if (ev.type === 'status') push({ k: 'sys', text: ev.text });
  if (ev.type === 'stderr' && ev.text.trim()) { push({ k: 'sys', text: ev.text.trim().slice(0, 300) }); if (/limit|Stopped/i.test(ev.text)) mood('stuck', 4000); }
  if (ev.type === 'result' && ev.is_error && ev.result && !/not logged in/i.test(ev.result)) { push({ k: 'sys', text: String(ev.result).slice(0, 300) }); mood('stuck', 4000); }
  scroll();
}
async function sendMessage(message, o = {}) {
  if (busy) return;
  let full = message;
  if (attachments.length) { full += `\n\n(Attached files, read them: ${attachments.join(', ')})`; attachments = []; drawAttached(); }
  push({ k: 'u', text: message }); chatList(); setBusy(true); mood('thinking');
  const t = document.createElement('div'); t.className = 'row a'; t.innerHTML = '<div class="b typing"><i></i><i></i><i></i></div>'; $('msgs').append(t); scroll();
  abortCtl = new AbortController(); let ok = true;
  try {
    const body = { message: full, sessionId: cur().sid, role: opts.role, planFirst: o.plan ?? opts.plan, selfCheck: opts.check, maxSteps: LS.get('lsteps', 0), maxMinutes: LS.get('lmins', 0) };
    const r = await api('/api/chat', { method: 'POST', body: JSON.stringify(body), signal: abortCtl.signal });
    if (!r.ok) { ok = false; push({ k: 'sys', text: r.status === 409 ? 'The agent is busy with another task.' : r.status === 423 ? 'The app is locked.' : 'Error ' + r.status }); if (r.status === 423) refreshStatus(); }
    else {
      const rd = r.body.getReader(), dec = new TextDecoder(); let buf = '';
      for (;;) { const { done, value } = await rd.read(); if (done) break; buf += dec.decode(value, { stream: true }); let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (line.trim()) try { handle(JSON.parse(line)); } catch {} } }
      notifyDone('Agent finished'); tick();
    }
  } catch (err) { ok = false; if (err.name === 'AbortError') push({ k: 'sys', text: 'Stopped.' }); else if (err.message !== '401') { push({ k: 'sys', text: 'Connection lost. If the server was asleep, try again in a moment.' }); mood('stuck', 4000); } }
  t.remove(); setBusy(false); if (ok) mood('done', 3000); loadFiles(); refreshStatus();
}
$('f').onsubmit = async (e) => {
  e.preventDefault();
  if (busy) { abortCtl?.abort(); await api('/api/stop', { method: 'POST' }).catch(() => {}); return; }
  const message = $('in').value.trim(); if (!message) return;
  $('in').value = ''; grow();
  if (message === '/login') { openConnect(); return; }
  sendMessage(message);
};
function grow() { const t = $('in'); t.style.height = 'auto'; t.style.height = Math.min(t.scrollHeight, 160) + 'px'; }
$('in').oninput = grow;
$('in').onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && matchMedia('(hover:hover)').matches) { e.preventDefault(); $('f').requestSubmit(); } };
$('in').onfocus = () => setTimeout(scroll, 300);

// voice input
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
if (SR) {
  $('mic').hidden = false; let rec = null, base = '';
  $('mic').onclick = () => {
    if (rec) { rec.stop(); return; }
    rec = new SR(); rec.interimResults = true; rec.continuous = false; rec.lang = navigator.language || 'en-US';
    base = $('in').value ? $('in').value.trimEnd() + ' ' : '';
    rec.onresult = (e) => { $('in').value = base + [...e.results].map((r) => r[0].transcript).join(''); grow(); };
    rec.onend = rec.onerror = () => { rec = null; $('mic').classList.remove('rec'); };
    $('mic').classList.add('rec'); rec.start();
  };
}

// ---------- mode + drawer ----------
function setMode(m) { $('chatView').hidden = m !== 'chat'; $('swarmView').hidden = m !== 'swarm'; $('mChat').classList.toggle('on', m === 'chat'); $('mSwarm').classList.toggle('on', m === 'swarm'); if (m === 'swarm') { swarmPoll(); Field.start(); loadBees(); } else Field.stop(); }
$('mChat').onclick = () => setMode('chat'); $('mSwarm').onclick = () => setMode('swarm');
const desktop = () => matchMedia('(min-width:960px)').matches;
const drawerOpen = () => desktop() || document.body.classList.contains('sheet');
function closeSheet() { document.body.classList.remove('sheet'); }
$('menu').onclick = () => { document.body.classList.add('sheet'); showTab(tab); };
$('close').onclick = closeSheet;
document.body.addEventListener('click', (e) => { if (e.target === document.body && document.body.classList.contains('sheet')) closeSheet(); });
function showTab(t) {
  tab = t;
  document.querySelectorAll('#tabs [data-tab]').forEach((b) => { b.classList.toggle('on', b.dataset.tab === t); if (b.dataset.tab === t) b.scrollIntoView({ inline: 'center', block: 'nearest' }); });
  document.querySelectorAll('.pane').forEach((p) => p.hidden = p.id !== 'p-' + t);
  ({ chats: () => { chatList(); loadProjects(); }, files: loadFiles, plans: loadPlans, preview: loadPreview, browser: () => screenTick(true), skills: loadSkills, memory: loadMemory, log: loadLog, more: loadMore }[t] || (() => {}))();
}
document.querySelectorAll('#tabs [data-tab]').forEach((b) => b.onclick = () => showTab(b.dataset.tab));
function openTab(t) { if (!desktop()) document.body.classList.add('sheet'); showTab(t); }

// ---------- files ----------
async function loadFiles() {
  if (tab !== 'files' || !drawerOpen()) return;
  try {
    const f = await jget('/api/files'); const l = $('files'); l.innerHTML = ''; const pins = filePins();
    if (!f.length) { l.innerHTML = '<div class="muted small" style="padding:10px">Nothing here yet. Files the agent creates will show up here.</div>'; return; }
    f.sort((a, b) => (pins.includes(b.path) - pins.includes(a.path)));
    f.forEach((x) => { const b = document.createElement('button'); b.className = 'item'; const depth = x.path.split('/').length - 1; b.style.paddingLeft = 10 + depth * 14 + 'px'; b.innerHTML = `${x.dir ? '📁' : pins.includes(x.path) ? '★' : '📄'}<span>${esc(x.path.split('/').pop())}</span>`; if (!x.dir) b.onclick = () => viewFile(x.path); l.append(b); });
  } catch {}
}
let viewing = '';
async function viewFile(p) {
  viewing = p; $('vname').textContent = p; $('vbody').textContent = 'Loading…'; $('viewer').classList.add('on');
  const syncPin = () => $('vpin').textContent = filePins().includes(p) ? '★' : '☆'; syncPin();
  $('vpin').onclick = () => { let pins = filePins(); pins = pins.includes(p) ? pins.filter((x) => x !== p) : [...pins, p]; LS.set('pins:' + project, pins); syncPin(); pinList(); };
  $('vshare').onclick = () => shareThing(p);
  $('vdl').onclick = () => download('/api/file?dl=1&path=' + encodeURIComponent(p), p.split('/').pop());
  const r = await api('/api/file?path=' + encodeURIComponent(p));
  if (!r.ok) { $('vbody').textContent = 'Could not open this file.'; return; }
  if ((r.headers.get('content-type') || '').startsWith('image/')) { const img = document.createElement('img'); img.src = URL.createObjectURL(await r.blob()); $('vbody').replaceChildren(img); }
  else { const pre = document.createElement('pre'); pre.textContent = await r.text() + (r.headers.get('x-truncated') === '1' ? '\n\n… (preview truncated, download for the full file)' : ''); $('vbody').replaceChildren(pre); }
}
$('vclose').onclick = () => $('viewer').classList.remove('on');
async function download(url, name) { const r = await api(url); if (!r.ok) return alert('Download failed'); const a = document.createElement('a'); a.href = URL.createObjectURL(await r.blob()); a.download = name; document.body.append(a); a.click(); a.remove(); }
$('zip').onclick = () => download('/api/zip', project + '.zip');
async function shareThing(p) {
  const r = await jpost('/api/shares', { path: p, days: 7 }); if (!r.ok) return alert('Could not create a link.');
  const { url } = await r.json(); const full = location.origin + url; await copy(full); alert('Read-only link copied. Anyone with it can view this (not the agent) for 7 days.\n\n' + full);
}

// ---------- browser take-over ----------
let screenTimer = null;
async function screenTick() {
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
const bsend = (b) => jpost('/api/browser', b).then(() => setTimeout(() => screenTick(), 300)).catch(() => {});
$('screen').onclick = (e) => { const r = e.target.getBoundingClientRect(); bsend({ action: 'click', x: (e.clientX - r.left) / r.width * e.target.naturalWidth, y: (e.clientY - r.top) / r.height * e.target.naturalHeight }); };
$('ksend').onclick = () => { const t = $('ktext').value; if (t) { bsend({ action: 'type', text: t }); $('ktext').value = ''; } };
document.querySelectorAll('[data-key]').forEach((b) => b.onclick = () => bsend({ action: 'key', key: b.dataset.key }));

// ---------- preview ----------
const previewUrl = () => `/p/${status.previewKey}/${project}/${$('ppath').value.replace(/^\/+/, '')}`;
function loadPreview() { if (!status.previewKey) return; $('pframe').src = previewUrl(); $('pnew').href = previewUrl(); }
$('pgo').onclick = loadPreview;
$('pshare').onclick = () => { const p = $('ppath').value.replace(/^\/+/, ''); const dir = p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : null; shareThing(dir || p); };

// ---------- plans (schedules) ----------
$('pkind').onchange = () => { const e = $('pkind').value === 'every'; $('ptime').hidden = e; $('pmin').hidden = !e; };
async function loadPlans() {
  try {
    const s = await jget('/api/schedules'); const l = $('planlist'); l.innerHTML = '';
    if (!s.length) l.innerHTML = '<div class="muted small" style="padding:10px">No schedules yet.</div>';
    s.forEach((x) => {
      const d = document.createElement('div'); d.className = 'wcard';
      d.innerHTML = `<div class="whead"><b>${esc(x.name)}</b><span class="pill ${x.running ? 'running' : ''}">${x.running ? 'running' : x.kind === 'every' ? 'every ' + x.minutes + ' min' : 'daily ' + x.hhmm}</span></div>` + (x.lastResult ? `<details><summary class="muted small">Last result</summary><div class="wtext">${esc(x.lastResult)}</div></details>` : '<div class="muted small">Hasn’t run yet.</div>') + '<div class="wact"><button class="btn small ghost">Delete</button></div>';
      d.querySelector('button').onclick = async () => { await jpost('/api/schedules/' + x.id, {}, 'DELETE'); loadPlans(); };
      l.append(d);
    });
  } catch {}
}
$('padd').onclick = async () => {
  const prompt = $('pprompt').value.trim(); if (!prompt) return;
  const r = await jpost('/api/schedules', { name: $('pname').value.trim() || prompt.slice(0, 40), prompt, kind: $('pkind').value, hhmm: $('ptime').value, minutes: +$('pmin').value, tz: Intl.DateTimeFormat().resolvedOptions().timeZone });
  if (r.ok) { $('pprompt').value = ''; $('pname').value = ''; loadPlans(); } else alert('Could not add that schedule.');
};
$('notif').onclick = $('notif2').onclick = async () => { if (!window.Notification) return alert('Notifications are not supported here. On iPad, add this page to your Home Screen first.'); const p = await Notification.requestPermission(); $('notif').textContent = $('notif2').textContent = p === 'granted' ? 'Notifications on (while open)' : 'Notifications blocked'; };
$('ntfyNote').textContent = '';

// ---------- skills ----------
async function loadSkills() {
  try {
    const s = await jget('/api/skills'); const l = $('skilllist'); l.innerHTML = '';
    s.forEach((x) => {
      const row = document.createElement('div'); row.className = 'rowbtn';
      row.innerHTML = `<button class="item" style="flex:1"><span class="t">${esc(x.name)}${x.role ? ' · ' + esc(x.role) : ''}</span></button>` + (x.builtin ? '' : '<button aria-label="Delete skill">✕</button>');
      row.querySelector('.item').onclick = () => { if (busy) return; newChat(); draw(); chatList(); setMode('chat'); closeSheet(); if (x.role) { opts.role = x.role; syncOpts(); } $('in').value = x.prompt; $('f').requestSubmit(); };
      const del = row.querySelector('[aria-label]'); if (del) del.onclick = async () => { await jpost('/api/skills/' + x.id, {}, 'DELETE'); loadSkills(); };
      l.append(row);
    });
  } catch {}
}
$('sadd').onclick = async () => { const name = $('sname').value.trim(), prompt = $('sprompt').value.trim(); if (!name || !prompt) return; const r = await jpost('/api/skills', { name, prompt, role: opts.role }); if (r.ok) { $('sname').value = $('sprompt').value = ''; loadSkills(); } };

// ---------- memory ----------
async function loadMemory() { try { $('memtext').value = (await jget('/api/memory')).text; } catch {} }
$('memsave').onclick = async () => { const r = await jpost('/api/memory', { text: $('memtext').value }, 'PUT'); $('memsave').textContent = r.ok ? 'Saved' : 'Failed'; setTimeout(() => $('memsave').textContent = 'Save notes', 1500); };

// ---------- audit log ----------
let logT = null;
async function loadLog() {
  try {
    const rows = await jget('/api/audit?q=' + encodeURIComponent($('logq').value)); const l = $('loglist'); l.innerHTML = '';
    if (!rows.length) l.innerHTML = '<div class="muted small" style="padding:10px">Nothing logged yet.</div>';
    rows.forEach((r) => { const d = document.createElement('div'); d.className = 'logrow'; d.innerHTML = `<i>${new Date(r.t).toLocaleString()} · ${esc(r.source || '')}${r.project ? ' · ' + esc(r.project) : ''}</i><br><b>${esc(r.tool || '')}</b> ${esc(r.summary || '')}${r.detail && r.detail !== r.summary ? '<br>' + esc(r.detail) : ''}`; l.append(d); });
  } catch {}
}
$('logq').oninput = () => { clearTimeout(logT); logT = setTimeout(loadLog, 250); };

// ---------- more: usage, limits, secrets, shares, webhook, kill ----------
async function loadMore() {
  try {
    const d = await jget('/api/usage-days'); const max = Math.max(1, ...d.map((x) => x.runs));
    $('chart').innerHTML = '<div class="bars">' + d.map((x, i) => `<div class="${i === d.length - 1 ? 'today' : ''}" style="height:${Math.max(3, x.runs / max * 100)}%" title="${x.d}: ${x.runs} tasks"></div>`).join('') + '</div><div class="muted small">Tasks per day, last 14 days</div>';
    const u = status.usage || { tokens: 0, runs: 0, budget: 0 };
    $('usagetxt').textContent = `${fmtTok(u.tokens)} tokens in ${u.runs} runs since the server started (budget ${fmtTok(u.budget)}). Your subscription's own limit isn't visible to this app. If runs start failing with a limit message, you have hit it.`;
    $('lsteps').value = LS.get('lsteps', '') || ''; $('lsteps').placeholder = status.limits?.maxSteps || 150;
    $('lmins').value = LS.get('lmins', '') || ''; $('lmins').placeholder = status.limits?.maxMinutes || 30;
    const sec = await jget('/api/secrets'); $('seclist').innerHTML = sec.map((n) => `<div class="rowbtn"><span>${esc(n)}</span><button data-n="${esc(n)}">Delete</button></div>`).join('') || '<div class="muted small">No secrets saved.</div>';
    $('seclist').querySelectorAll('button').forEach((b) => b.onclick = async () => { await jpost('/api/secrets/' + b.dataset.n, {}, 'DELETE'); loadMore(); });
    const sh = await jget('/api/shares'); $('sharelist').innerHTML = sh.map((x) => `<div class="rowbtn"><span>${esc(x.path)} (${esc(x.project)})</span><button data-c="${x.id}">Copy</button><button data-r="${x.id}">Revoke</button></div>`).join('') || '<div class="muted small">No shared links.</div>';
    $('sharelist').querySelectorAll('[data-c]').forEach((b) => b.onclick = () => copy(location.origin + '/s/' + b.dataset.c + '/'));
    $('sharelist').querySelectorAll('[data-r]').forEach((b) => b.onclick = async () => { await jpost('/api/shares/' + b.dataset.r, {}, 'DELETE'); loadMore(); });
    const h = await jget('/api/hook'); $('hookurl').textContent = location.origin + h.path;
    $('joblist').innerHTML = h.jobs.slice(0, 5).map((j) => `<div class="rowbtn"><span>${esc(j.status)} · ${esc(j.prompt.slice(0, 40))}</span></div>`).join('');
    $('mute').textContent = muted ? 'Sound off' : 'Sound on';
  } catch {}
}
$('lsteps').onchange = () => LS.set('lsteps', +$('lsteps').value || 0);
$('lmins').onchange = () => LS.set('lmins', +$('lmins').value || 0);
$('secadd').onclick = async () => { const r = await jpost('/api/secrets', { name: $('secname').value.trim(), value: $('secval').value }); if (r.ok) { $('secname').value = $('secval').value = ''; loadMore(); } else alert('Use a name like MY_API_KEY (capitals, numbers, _). Some names are reserved.'); };
$('hookcopy').onclick = () => copy($('hookurl').textContent);
$('hookrot').onclick = async () => { if (confirm('Make a new webhook URL? The old one stops working.')) { await jpost('/api/hook/rotate'); loadMore(); } };
$('mute').onclick = () => { muted = !muted; LS.set('muted', muted); $('mute').textContent = muted ? 'Sound off' : 'Sound on'; if (!muted) tick(); };
$('kill').onclick = async () => { if (!confirm('Stop every running agent and lock the app?')) return; await jpost('/api/kill'); abortCtl?.abort(); refreshStatus(); };
$('unlock').onclick = async () => { await jpost('/api/unlock'); $('lockM').classList.remove('on'); refreshStatus(); };

// ---------- replay ----------
let rTimer = null;
function replayTo(n) { $('rbody').innerHTML = ''; cur().msgs.slice(0, n).forEach((m) => render(m, $('rbody'))); $('rbody').scrollTop = 1e9; }
function openReplay() { const n = cur().msgs.length; if (!n) return; $('rrange').max = n; $('rrange').value = n; replayTo(n); $('replayM').classList.add('on'); }
$('rrange').oninput = () => replayTo(+$('rrange').value);
$('rclose').onclick = () => { clearInterval(rTimer); $('rplay').textContent = 'Play'; $('replayM').classList.remove('on'); };
$('rplay').onclick = () => { if (rTimer) { clearInterval(rTimer); rTimer = null; $('rplay').textContent = 'Play'; return; } let i = 0; $('rplay').textContent = 'Pause'; rTimer = setInterval(() => { i++; $('rrange').value = i; replayTo(i); if (i >= +$('rrange').max) { clearInterval(rTimer); rTimer = null; $('rplay').textContent = 'Play'; } }, 450); };
$('replay').onclick = () => { closeSheet(); openReplay(); };

// ---------- command palette ----------
function commands() {
  const c = [
    ['New chat', () => $('newchat').click()], ['Open files', () => openTab('files')], ['Open live browser', () => openTab('browser')], ['Open live preview', () => openTab('preview')],
    ['Open memory notes', () => openTab('memory')], ['Open skills', () => openTab('skills')], ['Open activity log', () => openTab('log')], ['Open usage and settings', () => openTab('more')],
    ['Go to Swarm', () => setMode('swarm')], ['Go to Chat', () => setMode('chat')], ['Toggle plan first', () => $('optPlan').click()], ['Toggle self-check', () => $('optCheck').click()],
    ['Replay this chat', openReplay], ['Switch light or dark', () => $('theme').click()], ['Toggle sound', () => $('mute').click()],
  ];
  ['', 'coder', 'researcher', 'designer', 'writer', 'ops'].forEach((r) => c.push(['Switch role: ' + (r || 'auto'), () => { opts.role = r; syncOpts(); }]));
  [...$('proj').options].forEach((o) => c.push(['Switch space: ' + o.value, () => switchProject(o.value)]));
  return c;
}
function drawPalette() {
  const q = $('palq').value.toLowerCase(); const l = $('pallist'); l.innerHTML = '';
  commands().filter(([n]) => n.toLowerCase().includes(q)).slice(0, 8).forEach(([n, fn], i) => { const b = document.createElement('button'); b.className = 'item' + (i === 0 ? ' on' : ''); b.innerHTML = `<span class="t">${esc(n)}</span>`; b.onclick = () => { closePalette(); fn(); }; l.append(b); });
}
function openPalette() { $('palM').classList.add('on'); $('palq').value = ''; drawPalette(); setTimeout(() => $('palq').focus(), 50); }
function closePalette() { $('palM').classList.remove('on'); }
$('palq').oninput = drawPalette;
$('palq').onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); $('pallist').querySelector('.item')?.click(); } if (e.key === 'Escape') closePalette(); };
$('palM').onclick = (e) => { if (e.target === $('palM')) closePalette(); };
$('cmdk').onclick = $('palette').onclick = () => { closeSheet(); openPalette(); };
addEventListener('keydown', (e) => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); openPalette(); } });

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
  d.innerHTML = `<div class="whead"><span class="role">${esc(w.label || w.role)}</span><span class="pill ${w.status}">${w.status}</span></div><div class="wtitle">${esc(w.title)}</div>${w.status === 'running' ? `<div class="muted small">about ${Math.round(w.progress * 100)}% (estimate from steps taken)</div>` : ''}` +
    `<div class="wtools">${w.tools.map((t, i) => `<div class="${w.status === 'running' && i === w.tools.length - 1 ? 'live' : ''}">${esc(t)}</div>`).join('') || '<div>—</div>'}</div>` +
    (w.text && w.status !== 'running' ? `<div class="wtext">${esc(w.text)}</div>` : '') + (w.error ? `<div class="err">${esc(w.error)}</div>` : '') + `<div class="wact">${act}</div>`;
  d.querySelector('[data-a]').onclick = async (e) => { e.target.disabled = true; const r = await api(`/api/swarm/${id}/worker/${w.i}/${e.target.dataset.a}`, { method: 'POST' }); if (r.ok) drawBoard(await r.json()); };
  return d;
}
let lastSwarm = null;
function drawBoard(s) {
  lastSwarm = s; Field.update(s);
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
  if (swarmId) { try { const r = await api('/api/swarm/' + swarmId); if (r.ok) { const s = await r.json(); drawBoard(s); if (swarmPoll.last && swarmPoll.last !== s.state && s.state === 'done') { notifyDone('Swarm finished'); tick(); mood('done', 3000); } swarmPoll.last = s.state; } } catch {} }
  swTimer = setTimeout(swarmPoll, 1500);
}
$('slaunch').onclick = async () => {
  const goal = $('sgoal').value.trim(); if (!goal) return;
  $('slaunch').disabled = true;
  const r = await jpost('/api/swarm', { goal, maxWorkers: +$('smax').value, bees: bees.filter((b) => !beeOff.includes(b.id)).map((b) => b.id) });
  $('slaunch').disabled = false;
  if (r.status === 401) { openConnect(); return; }
  if (r.status === 423) { refreshStatus(); return; }
  if (!r.ok) return alert('Could not start the swarm.');
  const s = await r.json(); swarmId = s.id; localStorage.swarmId = swarmId; swarmPoll.last = ''; $('sgoal').value = ''; drawBoard(s); swarmPoll();
};

// ---------- hive field: picking + custom bees ----------
let bees = [], beeOff = LS.get('beeOff', []);
async function loadBees() {
  try { bees = await jget('/api/bees'); } catch { return; }
  const bar = $('beebar'); bar.innerHTML = '';
  bees.forEach((b) => {
    const c = document.createElement('span'); c.className = 'beechip' + (beeOff.includes(b.id) ? ' off' : '');
    c.innerHTML = `<i style="background:${esc(b.color)}"></i><button class="nm" title="Tap to include or leave out of the next swarm">${esc(b.name)}${b.kind === 'drone' ? ' (drone)' : ''}</button><button aria-label="Delete ${esc(b.name)}">✕</button>`;
    c.querySelector('.nm').onclick = () => { beeOff = beeOff.includes(b.id) ? beeOff.filter((x) => x !== b.id) : [...beeOff, b.id]; LS.set('beeOff', beeOff); loadBees(); };
    c.querySelector('[aria-label]').onclick = async () => { if (confirm('Delete the bee ' + b.name + '?')) { await jpost('/api/bees/' + b.id, {}, 'DELETE'); loadBees(); } };
    bar.append(c);
  });
  const h = document.createElement('button'); h.className = 'chip'; h.textContent = '＋ Hatch a bee'; h.onclick = () => { $('berr').textContent = ''; $('hatchM').classList.add('on'); $('bname').focus(); }; bar.append(h);
}
$('hatchclose').onclick = () => $('hatchM').classList.remove('on');
$('hatchForm').onsubmit = async (e) => {
  e.preventDefault();
  const r = await jpost('/api/bees', { name: $('bname').value, job: $('bjob').value, color: $('bcolor').value, kind: $('bkind').value, instructions: $('bins').value });
  if (!r.ok) { $('berr').textContent = 'Could not hatch it. Names must be unique and not a built-in job (coder, researcher, designer, writer, ops, reviewer). Max 12 bees.'; return; }
  $('hatchForm').reset(); $('hatchM').classList.remove('on'); loadBees();
};
$('beeclose').onclick = () => $('beeM').classList.remove('on');
Field.onPick((p) => {
  if (!lastSwarm) return; const s = lastSwarm, box = $('beebody'); box.innerHTML = '';
  if (p.type === 'worker') { const w = s.workers[p.i]; box.append(wcard(w, s.id)); const info = document.createElement('div'); info.className = 'muted small'; info.innerHTML = `Works only in its own folder: <code>${esc(w.dir)}</code>`; box.append(info);
    if (w.status === 'done') { const b = document.createElement('button'); b.className = 'btn small'; b.textContent = 'Show files'; b.onclick = () => { $('beeM').classList.remove('on'); openTab('files'); }; box.append(b); } }
  else if (p.type === 'final') { box.innerHTML = `<div class="whead"><span class="role">Result</span><span class="pill ${s.final.status}">${s.final.status}</span></div>` + (s.final.text ? `<div class="b" style="background:none;border:0;padding:8px 0;max-width:none">${md(s.final.text)}</div>` : '<div class="muted">Not ready yet.</div>') + `<div class="muted small">Files: <code>${esc(s.final.dir)}</code></div>`; }
  else box.innerHTML = `<div class="whead"><span class="role">Hive</span><span class="pill">${esc(s.state)}</span></div><div>${esc(s.goal)}</div><div class="muted small">${s.workers.length} bees. ${Math.round(s.workers.filter((w) => w.status === 'done').length / Math.max(1, s.workers.length) * 100)}% of tasks finished.</div>`;
  $('beeM').classList.add('on');
});

// ---------- status ----------
async function refreshStatus() {
  try {
    status = await jget('/api/status'); const [k, t] = idleText(); if (!busy) setStatus(k, t);
    $('lockM').classList.toggle('on', !!status.locked); swarmMeter();
    $('ntfyNote').textContent = status.ntfy ? 'Phone push is on (ntfy).' : 'For phone push, set NTFY_TOPIC on the server and subscribe to that topic in the ntfy app.';
    return status;
  } catch { setStatus('bad', 'Offline'); }
}

// ---------- gate + connect Claude ----------
$('gateForm').onsubmit = async (e) => { e.preventDefault(); token = $('pw').value.trim(); const r = await fetch('/api/status', { headers: H() }); if (r.ok) { localStorage.token = token; $('gate').classList.remove('on'); boot(); } else $('gerr').textContent = 'Wrong password.'; };
let poll = null;
function showStep(id) { ['c1', 'c2', 'c3'].forEach((x) => $(x).hidden = x !== id); $('cclose').hidden = id === 'c3'; }
function openConnect() { $('connect').classList.add('on'); showStep('c1'); $('cerr').textContent = ''; }
$('cclose').onclick = () => { $('connect').classList.remove('on'); clearInterval(poll); };
$('cdone').onclick = () => { $('connect').classList.remove('on'); refreshStatus(); };
$('cstart').onclick = async () => {
  $('cstart').disabled = true; $('cstart').textContent = 'Starting…'; $('cerr').textContent = '';
  await jpost('/api/auth/start'); clearInterval(poll);
  const reset = () => { $('cstart').disabled = false; $('cstart').textContent = 'Start sign-in'; };
  poll = setInterval(async () => {
    const s = await jget('/api/status'); const l = s.login; if (!l) return;
    if (l.state === 'waiting' && l.url) { $('curl').href = l.url; showStep('c2'); reset(); }
    if (l.state === 'done') { clearInterval(poll); $('ctok').textContent = l.token; showStep('c3'); }
    if (l.state === 'failed') { clearInterval(poll); showStep('c1'); reset(); $('cerr').textContent = l.error || 'Sign-in failed. Try again.'; }
  }, 1200);
};
$('csend').onclick = async () => {
  const code = $('ccode').value.trim(); if (!code) return; $('cerr').textContent = '';
  const r = await jpost('/api/auth/code', { code });
  if (!r.ok) $('cerr').textContent = 'That code did not work. Start again.'; else { $('csend').textContent = 'Checking…'; setTimeout(() => $('csend').textContent = 'Finish', 4000); }
};
$('ccopy').onclick = async () => { $('ccopy').textContent = (await copy($('ctok').textContent)) ? 'Copied' : 'Copy the token above'; };

async function boot() {
  syncOpts(); cur(); draw(); chatList(); loadProjects(); showTab('chats');
  const s = await refreshStatus(); if (s && !s.loggedIn) openConnect();
  screenTick(); setInterval(refreshStatus, 20000); setInterval(loadFiles, 15000);
}
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
if (!token) $('gate').classList.add('on'); else boot();
