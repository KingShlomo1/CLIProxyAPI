// Minimal web chat for a Claude Code agent running inside a sandbox. No dependencies.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const PORT = process.env.PORT || 3000;
const TOKEN = process.env.AGENT_TOKEN;
const WORKSPACE = process.env.WORKSPACE || path.join(process.env.HOME || '.', 'workspace');
const CLAUDE_BIN = process.env.CLAUDE_BIN || 'claude';
const PUBLIC = path.join(__dirname, 'public');
if (!TOKEN) { console.error('AGENT_TOKEN is required'); process.exit(1); }
fs.mkdirSync(WORKSPACE, { recursive: true });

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

let shot = { at: 0, buf: null, busy: false };
async function screenshot() {
  if (shot.buf && Date.now() - shot.at < 700) return shot.buf;
  if (shot.busy) return shot.buf;
  shot.busy = true;
  try {
    const targets = await (await fetch(CDP + '/json')).json();
    const page = targets.find((t) => t.type === 'page');
    if (!page) return shot.buf;
    const buf = await new Promise((resolve, reject) => {
      const ws = new WebSocket(page.webSocketDebuggerUrl);
      const timer = setTimeout(() => { ws.close(); reject(new Error('cdp timeout')); }, 5000);
      ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Page.captureScreenshot', params: { format: 'jpeg', quality: 60 } }));
      ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id === 1) { clearTimeout(timer); ws.close(); d.result ? resolve(Buffer.from(d.result.data, 'base64')) : reject(new Error('no screenshot')); } };
      ws.onerror = () => { clearTimeout(timer); reject(new Error('cdp error')); };
    });
    shot = { at: Date.now(), buf, busy: false };
  } catch (e) { /* browser not ready yet */ }
  shot.busy = false;
  return shot.buf;
}

const authed = (req) => req.headers.authorization === `Bearer ${TOKEN}`;
const readBody = (req) => new Promise((res) => {
  let b = ''; req.on('data', (c) => { b += c; if (b.length > 1e6) req.destroy(); });
  req.on('end', () => { try { res(JSON.parse(b || '{}')); } catch { res({}); } });
});

function listFiles(dir, depth = 0, out = []) {
  if (depth > 3 || out.length > 300) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.git') continue;
    const p = path.join(dir, e.name);
    out.push((e.isDirectory() ? '📁 ' : '📄 ') + path.relative(WORKSPACE, p));
    if (e.isDirectory()) listFiles(p, depth + 1, out);
  }
  return out;
}

function chat(req, res, { message, sessionId }) {
  if (!message || typeof message !== 'string') { res.writeHead(400).end('message required'); return; }
  if (busy) { res.writeHead(409).end('agent is busy'); return; }
  busy = true;
  res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-cache' });
  const args = ['-p', message, '--output-format', 'stream-json', '--verbose', '--dangerously-skip-permissions'];
  if (sessionId && /^[\w-]+$/.test(sessionId)) args.push('--resume', sessionId);
  const child = spawn(CLAUDE_BIN, args, { cwd: WORKSPACE, stdio: ['ignore', 'pipe', 'pipe'] });
  current = child;
  child.stdout.pipe(res, { end: false });
  child.stderr.on('data', (d) => res.write(JSON.stringify({ type: 'stderr', text: String(d) }) + '\n'));
  child.on('error', (e) => res.write(JSON.stringify({ type: 'stderr', text: String(e) }) + '\n'));
  child.on('close', (code) => { busy = false; current = null; res.write(JSON.stringify({ type: 'done', code }) + '\n'); res.end(); });
  res.on('close', () => { if (child.exitCode === null) child.kill('SIGTERM'); });
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname.startsWith('/api/')) {
    if (!authed(req)) { res.writeHead(401).end('unauthorized'); return; }
    if (url.pathname === '/api/chat' && req.method === 'POST') return chat(req, res, await readBody(req));
    if (url.pathname === '/api/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const l = login && { state: login.state, url: login.url, error: login.error, token: login.state === 'done' ? login.token : null };
      return res.end(JSON.stringify({ loggedIn: await loggedIn(), busy, browser: !process.env.NO_BROWSER, login: l }));
    }
    if (url.pathname === '/api/auth/start' && req.method === 'POST') { loginStart(); return res.writeHead(204).end(); }
    if (url.pathname === '/api/auth/code' && req.method === 'POST') {
      const { code } = await readBody(req);
      if (!login || login.state !== 'waiting' || typeof code !== 'string' || !/^[\w#.\-]{4,600}$/.test(code.trim())) return res.writeHead(400).end('no login waiting or bad code');
      login.proc.stdin.write(code.trim() + '\r');
      authCache.at = 0;
      return res.writeHead(204).end();
    }
    if (url.pathname === '/api/stop' && req.method === 'POST') { if (current) current.kill('SIGTERM'); return res.writeHead(204).end(); }
    if (url.pathname === '/api/files') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(listFiles(WORKSPACE)));
    }
    if (url.pathname === '/api/screen') {
      const buf = await screenshot();
      if (!buf) return res.writeHead(503).end('browser not ready');
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' });
      return res.end(buf);
    }
    return res.writeHead(404).end();
  }
  const file = path.join(PUBLIC, url.pathname === '/' ? 'index.html' : path.normalize(url.pathname));
  if (!file.startsWith(PUBLIC) || !fs.existsSync(file)) return res.writeHead(404).end();
  res.writeHead(200, { 'Content-Type': file.endsWith('.html') ? 'text/html' : file.endsWith('.jpg') ? 'image/jpeg' : 'text/plain' });
  fs.createReadStream(file).pipe(res);
}).listen(PORT, () => console.log(`Agent UI on :${PORT}, workspace ${WORKSPACE}`));
