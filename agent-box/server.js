// Minimal web chat for a Claude Code agent running inside a sandbox. No dependencies.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { summarizeTool } = require('./public/tools.js');

const PORT = process.env.PORT || 3000;
const TOKEN = process.env.AGENT_TOKEN;
const WORKSPACE = process.env.WORKSPACE || path.join(process.env.HOME || '.', 'workspace');
const CLAUDE_BIN = process.env.CLAUDE_BIN || 'claude';
const PUBLIC = path.join(__dirname, 'public');
if (!TOKEN) { console.error('AGENT_TOKEN is required'); process.exit(1); }
fs.mkdirSync(WORKSPACE, { recursive: true });
// Every Claude process shares this many slots. Each one needs roughly 300-500 MB of RAM.
const MAX_PARALLEL = Math.max(1, parseInt(process.env.MAX_PARALLEL, 10) || (process.env.NO_BROWSER ? 1 : 2));
const TOKEN_BUDGET = parseInt(process.env.TOKEN_BUDGET, 10) || 3000000;
const NTFY_TOPIC = process.env.NTFY_TOPIC || '';
const PREVIEW_KEY = crypto.createHash('sha256').update(TOKEN + ':preview').digest('hex').slice(0, 24);
const usage = { runs: 0, tokens: 0, costUsd: 0, since: Date.now() };
const MIME = { html: 'text/html', css: 'text/css', js: 'text/javascript', json: 'application/json', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', svg: 'image/svg+xml', webp: 'image/webp', txt: 'text/plain', md: 'text/plain', ico: 'image/x-icon' };
const mimeOf = (f) => MIME[path.extname(f).slice(1).toLowerCase()] || 'text/plain';

// Push notification through ntfy.sh (install the ntfy app and subscribe to your topic). Never includes task content.
function notify(title, message) {
  if (!NTFY_TOPIC) return;
  fetch('https://ntfy.sh/' + encodeURIComponent(NTFY_TOPIC), { method: 'POST', body: message, headers: { Title: title } }).catch(() => {});
}

// Resolve a user-supplied relative path inside the workspace, or null if it escapes.
function safePath(rel, root) {
  const base = root || WORKSPACE;
  const full = path.resolve(base, String(rel || '').replace(/^\/+/, ''));
  return full === base || full.startsWith(base + path.sep) ? full : null;
}

// One place that starts Claude Code and parses its stream-json output.
function runClaude({ prompt, cwd, resume, extraArgs = [], onEvent, onClose }) {
  fs.mkdirSync(cwd, { recursive: true });
  const args = ['-p', prompt, '--output-format', 'stream-json', '--verbose', '--dangerously-skip-permissions', ...extraArgs];
  if (resume && /^[\w-]+$/.test(resume)) args.push('--resume', resume);
  const child = spawn(CLAUDE_BIN, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d; let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      let ev; try { ev = JSON.parse(line); } catch { continue; }
      if (ev.type === 'result') {
        const u = ev.usage || {};
        usage.runs++; usage.costUsd += ev.total_cost_usd || 0;
        usage.tokens += (u.input_tokens || 0) + (u.output_tokens || 0) + (u.cache_creation_input_tokens || 0);
      }
      onEvent(ev);
    }
  });
  child.stderr.on('data', (d) => onEvent({ type: 'stderr', text: String(d) }));
  child.on('error', (e) => onEvent({ type: 'stderr', text: String(e.message) }));
  child.on('close', (code) => onClose(code));
  return child;
}
const swarm = require('./swarm.js')({ runClaude, workspace: WORKSPACE, maxParallel: MAX_PARALLEL, budget: TOKEN_BUDGET, usage, notify });

let busy = false; // one run at a time
let current = null; // running chat child process

// ---- Subscription login, driven in-app through a pseudo-terminal (`claude setup-token`) ----
const TOKEN_FILE = path.join(process.env.HOME || '.', '.claude-oauth-token');
if (!process.env.CLAUDE_CODE_OAUTH_TOKEN && fs.existsSync(TOKEN_FILE)) {
  process.env.CLAUDE_CODE_OAUTH_TOKEN = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
}
const stripAnsi = (t) => t.replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '').replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, '').replace(/\r/g, '');
let login = null; // { proc, out, url, token, state: starting|waiting|done|failed, error }
function loginStart() {
  if (login && login.proc && login.state !== 'done' && login.state !== 'failed') { try { login.proc.kill(); } catch {} }
  const proc = spawn('script', ['-qfec', 'stty cols 1000; claude setup-token', '/dev/null'], { stdio: ['pipe', 'pipe', 'pipe'] });
  const L = { proc, out: '', url: null, token: null, state: 'starting', error: null };
  login = L;
  const onData = (d) => {
    L.out += d;
    const clean = stripAnsi(L.out);
    const tok = clean.match(/sk-ant-oat\d*-[\w-]+/);
    if (tok) {
      L.token = tok[0]; L.state = 'done';
      process.env.CLAUDE_CODE_OAUTH_TOKEN = L.token; authCache.at = 0;
      try { fs.writeFileSync(TOKEN_FILE, L.token, { mode: 0o600 }); } catch (e) { console.error('token save failed'); }
      try { proc.kill(); } catch {}
      return;
    }
    const url = clean.match(/https:\/\/[^\s]*oauth\/authorize[^\s]*/);
    if (url && !L.url) { L.url = url[0]; L.state = 'waiting'; }
  };
  proc.stdout.on('data', onData);
  proc.stderr.on('data', onData);
  proc.on('error', (e) => { L.state = 'failed'; L.error = String(e.message); });
  proc.on('close', () => {
    if (L.state === 'done') return;
    L.state = 'failed';
    const lines = stripAnsi(L.out).split('\n').map((x) => x.trim()).filter(Boolean);
    L.error = lines[lines.length - 1] || 'Login did not finish';
  });
}
let authCache = { at: 0, ok: false };
function loggedIn() {
  return new Promise((resolve) => {
    if (Date.now() - authCache.at < 5000) return resolve(authCache.ok);
    let out = '';
    const c = spawn(CLAUDE_BIN, ['auth', 'status', '--json'], { stdio: ['ignore', 'pipe', 'ignore'] });
    c.stdout.on('data', (d) => { out += d; });
    c.on('error', () => resolve(false));
    c.on('close', () => { let ok = false; try { ok = !!JSON.parse(out).loggedIn; } catch {} authCache = { at: Date.now(), ok }; resolve(ok); });
  });
}

// ---- Live browser: headless Chromium with a CDP port the agent also drives (via Playwright MCP) ----
const CDP = 'http://127.0.0.1:9222';
function startBrowser() {
  const bin = process.env.CHROME_PATH || 'chromium';
  const b = spawn(bin, ['--headless=new', '--no-sandbox', '--disable-gpu', '--remote-debugging-port=9222',
    '--remote-debugging-address=127.0.0.1', '--window-size=1280,800', '--user-data-dir=/tmp/chrome-profile', 'about:blank'],
    { stdio: 'ignore' });
  b.on('error', (e) => console.error('browser failed:', e.message));
  b.on('close', () => setTimeout(startBrowser, 3000)); // restart if it dies
}
if (!process.env.NO_BROWSER) startBrowser();

// Run CDP commands on the first open browser tab and return the results in order.
async function cdp(calls) {
  const targets = await (await fetch(CDP + '/json')).json();
  const page = targets.find((t) => t.type === 'page');
  if (!page) throw new Error('no page');
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    const out = []; let n = 0;
    const timer = setTimeout(() => { ws.close(); reject(new Error('cdp timeout')); }, 8000);
    const next = () => ws.send(JSON.stringify({ id: n + 1, method: calls[n][0], params: calls[n][1] || {} }));
    ws.onopen = next;
    ws.onmessage = (m) => {
      const d = JSON.parse(m.data); if (d.id !== n + 1) return;
      if (d.error) { clearTimeout(timer); ws.close(); return reject(new Error(d.error.message)); }
      out.push(d.result); n++;
      if (n === calls.length) { clearTimeout(timer); ws.close(); resolve(out); } else next();
    };
    ws.onerror = () => { clearTimeout(timer); reject(new Error('cdp error')); };
  });
}
let shot = { at: 0, buf: null, busy: false };
async function screenshot() {
  if (shot.buf && Date.now() - shot.at < 700) return shot.buf;
  if (shot.busy) return shot.buf;
  shot.busy = true;
  try {
    const [r] = await cdp([['Page.captureScreenshot', { format: 'jpeg', quality: 60 }]]);
    shot = { at: Date.now(), buf: Buffer.from(r.data, 'base64'), busy: false };
  } catch (e) { /* browser not ready yet */ }
  shot.busy = false;
  return shot.buf;
}
const KEYS = { Enter: 13, Backspace: 8, Tab: 9, Escape: 27, ArrowDown: 40, ArrowUp: 38 };
async function browserInput(b) {
  if (b.action === 'click') {
    const x = +b.x, y = +b.y; if (!(x >= 0 && y >= 0)) throw new Error('bad coords');
    await cdp([['Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }], ['Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 }], ['Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }]]);
  } else if (b.action === 'type') {
    await cdp([['Input.insertText', { text: String(b.text || '').slice(0, 500) }]]);
  } else if (b.action === 'key' && KEYS[b.key]) {
    const k = { key: b.key, windowsVirtualKeyCode: KEYS[b.key], nativeVirtualKeyCode: KEYS[b.key] };
    await cdp([['Input.dispatchKeyEvent', { type: 'rawKeyDown', ...k, ...(b.key === 'Enter' ? { text: '\r' } : {}) }], ['Input.dispatchKeyEvent', { type: 'keyUp', ...k }]]);
  } else throw new Error('bad action');
  shot.at = 0;
}

// ---- Scheduled tasks (run while the server is awake) ----
const SCHED_FILE = path.join(WORKSPACE, '.agent', 'schedules.json');
let schedules = [];
try { schedules = JSON.parse(fs.readFileSync(SCHED_FILE, 'utf8')); } catch {}
const saveSchedules = () => { try { fs.mkdirSync(path.dirname(SCHED_FILE), { recursive: true }); fs.writeFileSync(SCHED_FILE, JSON.stringify(schedules)); } catch {} };
function localParts(tz) {
  try {
    const f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date());
    const g = (t) => f.find((p) => p.type === t).value;
    return { day: `${g('year')}-${g('month')}-${g('day')}`, hhmm: `${g('hour')}:${g('minute')}` };
  } catch { return null; }
}
function runSchedule(sc) {
  sc.running = true; sc.lastAt = Date.now(); saveSchedules();
  swarm.acquire((release) => {
    let text = '';
    runClaude({
      prompt: sc.prompt, cwd: path.join(WORKSPACE, 'scheduled', sc.id),
      onEvent: (ev) => { if (ev.type === 'assistant') for (const c of ev.message.content || []) if (c.type === 'text' && c.text.trim()) text = c.text; if (ev.type === 'result' && ev.result) text = ev.result; },
      onClose: (code) => { release(); sc.running = false; sc.lastResult = (text || 'No output (exit ' + code + ')').slice(0, 4000); sc.lastAt = Date.now(); saveSchedules(); notify('Scheduled task finished', 'A scheduled task has finished.'); },
    });
  });
}
setInterval(() => {
  const now = Date.now();
  for (const sc of schedules) {
    if (sc.running) continue;
    if (sc.kind === 'every') { if (now - (sc.lastAt || sc.created) >= sc.minutes * 60000) runSchedule(sc); }
    else { const p = localParts(sc.tz); if (p && p.hhmm === sc.hhmm && sc.lastDay !== p.day) { sc.lastDay = p.day; runSchedule(sc); } }
  }
}, 30000);

const authed = (req) => req.headers.authorization === `Bearer ${TOKEN}`;
const readBody = (req) => new Promise((resolve) => {
  let b = ''; req.on('data', (c) => { b += c; if (b.length > 1e6) req.destroy(); });
  req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch { resolve({}); } });
});

function listFiles(dir, depth = 0, out = []) {
  if (depth > 3 || out.length > 400) return out;
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  entries.sort((a, b) => (b.isDirectory() - a.isDirectory()) || a.name.localeCompare(b.name));
  for (const e of entries) {
    if (e.name.startsWith('.') || e.name === 'node_modules') continue;
    const p = path.join(dir, e.name);
    out.push({ path: path.relative(WORKSPACE, p), dir: e.isDirectory() });
    if (e.isDirectory()) listFiles(p, depth + 1, out);
  }
  return out;
}

function chat(req, res, { message, sessionId }) {
  if (!message || typeof message !== 'string') { res.writeHead(400).end('message required'); return; }
  if (busy) { res.writeHead(409).end('agent is busy'); return; }
  busy = true;
  const t0 = Date.now();
  res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-cache' });
  current = runClaude({
    prompt: message, cwd: WORKSPACE, resume: sessionId,
    onEvent: (ev) => res.write(JSON.stringify(ev) + '\n'),
    onClose: (code) => {
      busy = false; current = null;
      if (Date.now() - t0 > 30000) notify('Agent finished', 'Your task is done.');
      res.write(JSON.stringify({ type: 'done', code }) + '\n'); res.end();
    },
  });
  res.on('close', () => { if (current && current.exitCode === null) current.kill('SIGTERM'); });
}

const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };

http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const P = url.pathname;

    // Live preview of the workspace; the key in the URL keeps it out of reach without the password.
    if (P.startsWith('/p/' + PREVIEW_KEY + '/') || P === '/p/' + PREVIEW_KEY) {
      let rel = decodeURIComponent(P.slice(('/p/' + PREVIEW_KEY).length)) || '/';
      let full = safePath(rel);
      if (full && fs.existsSync(full) && fs.statSync(full).isDirectory()) full = path.join(full, 'index.html');
      if (!full || !fs.existsSync(full)) return res.writeHead(404).end('Not found');
      res.writeHead(200, { 'Content-Type': mimeOf(full), 'Cache-Control': 'no-store' });
      return fs.createReadStream(full).pipe(res);
    }

    if (P.startsWith('/api/')) {
      if (!authed(req)) return res.writeHead(401).end('unauthorized');
      const M = req.method;
      if (P === '/api/chat' && M === 'POST') return chat(req, res, await readBody(req));
      if (P === '/api/status') {
        const l = login && { state: login.state, url: login.url, error: login.error, token: login.state === 'done' ? login.token : null };
        return json(res, 200, { loggedIn: await loggedIn(), busy, browser: !process.env.NO_BROWSER, login: l, previewKey: PREVIEW_KEY, ntfy: !!NTFY_TOPIC,
          usage: { runs: usage.runs, tokens: usage.tokens, costUsd: usage.costUsd, budget: TOKEN_BUDGET }, limits: { maxParallel: MAX_PARALLEL } });
      }
      if (P === '/api/auth/start' && M === 'POST') { loginStart(); return res.writeHead(204).end(); }
      if (P === '/api/auth/code' && M === 'POST') {
        const { code } = await readBody(req);
        if (!login || login.state !== 'waiting' || typeof code !== 'string' || !/^[\w#.\-]{4,600}$/.test(code.trim())) return res.writeHead(400).end('no login waiting or bad code');
        login.proc.stdin.write(code.trim() + '\r'); authCache.at = 0;
        return res.writeHead(204).end();
      }
      if (P === '/api/stop' && M === 'POST') { if (current) current.kill('SIGTERM'); return res.writeHead(204).end(); }

      // files
      if (P === '/api/files') return json(res, 200, listFiles(WORKSPACE));
      if (P === '/api/file') {
        const full = safePath(url.searchParams.get('path'));
        if (!full || !fs.existsSync(full) || !fs.statSync(full).isFile()) return res.writeHead(404).end('not found');
        const headers = { 'Content-Type': mimeOf(full) };
        if (url.searchParams.get('dl')) headers['Content-Disposition'] = `attachment; filename="${path.basename(full).replace(/"/g, '')}"`;
        else if (!/^image\//.test(headers['Content-Type'])) {
          const fd = fs.openSync(full, 'r'), buf = Buffer.alloc(200000), n = fs.readSync(fd, buf, 0, buf.length, 0); fs.closeSync(fd);
          res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Truncated': fs.statSync(full).size > n ? '1' : '0' });
          return res.end(buf.subarray(0, n));
        }
        res.writeHead(200, headers); return fs.createReadStream(full).pipe(res);
      }
      if (P === '/api/zip') {
        const z = spawn('zip', ['-r', '-q', '-', '.', '-x', '.agent/*'], { cwd: WORKSPACE });
        z.on('error', () => { if (!res.headersSent) res.writeHead(500).end('zip not installed'); });
        res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename="workspace.zip"' });
        return z.stdout.pipe(res);
      }

      // browser
      if (P === '/api/screen') {
        const buf = await screenshot();
        if (!buf) return res.writeHead(503).end('browser not ready');
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' });
        return res.end(buf);
      }
      if (P === '/api/browser' && M === 'POST') {
        try { await browserInput(await readBody(req)); return res.writeHead(204).end(); } catch (e) { return res.writeHead(400).end(String(e.message)); }
      }

      // swarm
      if (P === '/api/swarm' && M === 'POST') {
        const b = await readBody(req);
        if (!b.goal || typeof b.goal !== 'string') return res.writeHead(400).end('goal required');
        if (!(await loggedIn())) return res.writeHead(401).end('connect Claude first');
        return json(res, 200, swarm.view(swarm.create(b.goal, b.maxWorkers)));
      }
      if (P === '/api/swarms') return json(res, 200, swarm.list());
      let m = P.match(/^\/api\/swarm\/(\w+)(?:\/(stop)|\/worker\/(\d+)\/(stop|retry))?$/);
      if (m) {
        const sw = swarm.get(m[1]); if (!sw) return res.writeHead(404).end('no such swarm');
        if (M === 'POST' && m[2]) swarm.stopAll(sw);
        if (M === 'POST' && m[4]) (m[4] === 'stop' ? swarm.stopWorker : swarm.retryWorker)(sw, +m[3]);
        return json(res, 200, swarm.view(sw));
      }

      // schedules
      if (P === '/api/schedules' && M === 'GET') return json(res, 200, schedules.map(({ id, name, prompt, kind, hhmm, minutes, tz, lastAt, lastResult, running }) => ({ id, name, prompt, kind, hhmm, minutes, tz, lastAt, lastResult, running })));
      if (P === '/api/schedules' && M === 'POST') {
        const b = await readBody(req);
        if (!b.prompt || typeof b.prompt !== 'string' || schedules.length >= 20) return res.writeHead(400).end('bad schedule');
        const sc = { id: Date.now().toString(36), name: String(b.name || b.prompt).slice(0, 60), prompt: b.prompt.slice(0, 4000), created: Date.now(), kind: b.kind === 'every' ? 'every' : 'daily' };
        if (sc.kind === 'every') sc.minutes = Math.max(15, parseInt(b.minutes, 10) || 60);
        else { if (!/^\d\d:\d\d$/.test(b.hhmm || '') || !localParts(b.tz)) return res.writeHead(400).end('bad time'); sc.hhmm = b.hhmm; sc.tz = b.tz; }
        schedules.push(sc); saveSchedules();
        return res.writeHead(204).end();
      }
      m = P.match(/^\/api\/schedules\/(\w+)$/);
      if (m && M === 'DELETE') { schedules = schedules.filter((x) => x.id !== m[1]); saveSchedules(); return res.writeHead(204).end(); }
      return res.writeHead(404).end();
    }

    // static UI
    const file = path.join(PUBLIC, P === '/' ? 'index.html' : path.normalize(P));
    if (!file.startsWith(PUBLIC) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return res.writeHead(404).end();
    res.writeHead(200, { 'Content-Type': mimeOf(file) });
    fs.createReadStream(file).pipe(res);
  } catch (e) {
    console.error('request failed:', e.message);
    if (!res.headersSent) res.writeHead(500).end('server error'); else res.end();
  }
}).listen(PORT, () => console.log(`Agent UI on :${PORT}, workspace ${WORKSPACE}, ${MAX_PARALLEL} parallel`));
