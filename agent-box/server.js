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
const MIME = { html: 'text/html', css: 'text/css', js: 'text/javascript', json: 'application/json', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', svg: 'image/svg+xml', webp: 'image/webp', txt: 'text/plain', md: 'text/plain', ico: 'image/x-icon', webmanifest: 'application/manifest+json' };
const mimeOf = (f) => MIME[path.extname(f).slice(1).toLowerCase()] || 'text/plain';

// Push notification through ntfy.sh (install the ntfy app and subscribe to your topic). Never includes task content.
function notify(title, message) {
  if (!NTFY_TOPIC) return;
  fetch('https://ntfy.sh/' + encodeURIComponent(NTFY_TOPIC), { method: 'POST', body: message, headers: { Title: title } }).catch(() => {});
}

// Resolve a user-supplied relative path inside a root, or null if it escapes.
function safePath(rel, root) {
  const base = path.resolve(root);
  const full = path.resolve(base, String(rel || '').replace(/^\/+/, ''));
  return full === base || full.startsWith(base + path.sep) ? full : null;
}

// ---- Small JSON store under WORKSPACE/.agent (schedules, skills, secrets, shares, hook, audit, usage) ----
const AGENT_DIR = path.join(WORKSPACE, '.agent');
fs.mkdirSync(AGENT_DIR, { recursive: true });
const storeFile = (n) => path.join(AGENT_DIR, n);
function readJson(n, d) { try { return JSON.parse(fs.readFileSync(storeFile(n), 'utf8')); } catch { return d; } }
function writeJson(n, v, mode) { try { fs.writeFileSync(storeFile(n), JSON.stringify(v), { mode: mode || 0o644 }); } catch (e) { console.error('save failed', n); } }

// ---- Projects: each space has its own folder (files + memory). Chat history lives in the browser. ----
const PROJECTS = path.join(WORKSPACE, 'projects');
const projName = (n) => (/^[\w-]{1,30}$/.test(n || '') ? n : 'main');
const wsOf = (n) => { const d = path.join(PROJECTS, projName(n)); fs.mkdirSync(d, { recursive: true }); return d; };
wsOf('main');
const projectOf = (req, url) => projName(req.headers['x-project'] || (url && url.searchParams.get('project')));

// ---- Secrets vault: names are shown, values never are. Passed to the agent as environment variables. ----
let secrets = readJson('secrets.json', {});
const SECRET_BLOCK = /^(PATH|HOME|USER|SHELL|PORT|WORKSPACE|AGENT_TOKEN|NTFY_TOPIC|NODE_.*|LD_.*|CLAUDE.*|ANTHROPIC.*|HTTPS?_PROXY|NO_PROXY)$/;
const redact = (t) => { for (const v of Object.values(secrets)) if (v && v.length >= 6) t = t.split(v).join('••••'); return t; };

// ---- Audit log and usage history ----
function audit(entry) {
  try {
    const f = storeFile('audit.jsonl');
    if (fs.existsSync(f) && fs.statSync(f).size > 5e6) fs.writeFileSync(f, fs.readFileSync(f, 'utf8').split('\n').slice(-3000).join('\n'));
    fs.appendFileSync(f, JSON.stringify({ t: Date.now(), ...entry }) + '\n');
  } catch {}
}
let days = readJson('usage-days.json', {});
let daysTimer = null;
function countDay(tokens) {
  const d = new Date().toISOString().slice(0, 10);
  days[d] = days[d] || { runs: 0, tokens: 0 };
  days[d].runs++; days[d].tokens += tokens;
  clearTimeout(daysTimer); daysTimer = setTimeout(() => writeJson('usage-days.json', days), 2000);
}

// ---- Kill switch ----
let locked = fs.existsSync(storeFile('locked'));
const liveChildren = new Set();

const { ROLES } = require('./roles.js');
const DEFAULT_STEPS = parseInt(process.env.MAX_STEPS, 10) || 150;
const DEFAULT_MINUTES = parseInt(process.env.MAX_MINUTES, 10) || 30;

function systemPrompt({ role, instructions, project, useMemory }) {
  const parts = [];
  if (ROLES[role]) parts.push(ROLES[role]);
  if (instructions) parts.push(String(instructions).slice(0, 2000));
  if (useMemory && project) {
    const mem = path.join(wsOf(project), '.agent', 'memory.md');
    let text = ''; try { text = fs.readFileSync(mem, 'utf8').slice(0, 6000); } catch {}
    parts.push(`You keep long-term notes about the user and this project in ${mem}. Their current contents:\n---\n${text || '(empty)'}\n---\nWhen you learn a lasting preference or fact, update that file with your edit tools (create it if missing, keep it under 40 short lines). Never write secrets in it.`);
  }
  const names = Object.keys(secrets);
  if (names.length) parts.push(`These environment variables hold API keys for your tools: ${names.join(', ')}. Use them from the shell. Never print, echo or write their values anywhere.`);
  return parts.join('\n\n');
}

// One place that starts Claude Code: parses stream-json, redacts secrets, audits tool calls, counts usage, enforces limits.
function runClaude({ prompt, cwd, resume, extraArgs = [], role, instructions, useMemory, project, source = 'chat', limits = {}, onEvent, onClose }) {
  fs.mkdirSync(cwd, { recursive: true });
  const args = ['-p', prompt, '--output-format', 'stream-json', '--verbose', '--dangerously-skip-permissions', ...extraArgs];
  const sys = systemPrompt({ role, instructions, project, useMemory });
  if (sys) args.push('--append-system-prompt', sys);
  if (resume && /^[\w-]+$/.test(resume)) args.push('--resume', resume);
  const child = spawn(CLAUDE_BIN, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...secrets } });
  liveChildren.add(child);
  const maxSteps = Math.min(500, Math.max(1, limits.maxSteps || DEFAULT_STEPS));
  const maxMs = Math.min(120, Math.max(1, limits.maxMinutes || DEFAULT_MINUTES)) * 60000;
  let steps = 0, stopped = false;
  const stop = (why) => { if (stopped) return; stopped = true; onEvent({ type: 'stderr', text: why }); child.kill('SIGTERM'); };
  const timer = setTimeout(() => stop('Stopped: this task hit its time limit.'), maxMs);
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d; let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      let line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!line.trim() || stopped) continue;
      if (Object.keys(secrets).length) line = redact(line);
      let ev; try { ev = JSON.parse(line); } catch { continue; }
      if (ev.type === 'assistant') for (const c of ev.message.content || []) if (c.type === 'tool_use') {
        steps++;
        audit({ source, project, tool: c.name, summary: summarizeTool(c.name, c.input), detail: String(c.input && (c.input.command || c.input.file_path || c.input.url || c.input.query || c.input.pattern) || '').slice(0, 300) });
      }
      if (ev.type === 'result') {
        const u = ev.usage || {}; const tok = (u.input_tokens || 0) + (u.output_tokens || 0) + (u.cache_creation_input_tokens || 0);
        usage.runs++; usage.costUsd += ev.total_cost_usd || 0; usage.tokens += tok; countDay(tok);
      }
      onEvent(ev);
      if (steps > maxSteps) stop('Stopped: this task hit its step limit (' + maxSteps + ').');
    }
  });
  child.stderr.on('data', (d) => onEvent({ type: 'stderr', text: redact(String(d)) }));
  child.on('error', (e) => onEvent({ type: 'stderr', text: String(e.message) }));
  child.on('close', (code) => { clearTimeout(timer); liveChildren.delete(child); onClose(code, steps); });
  return child;
}
const swarm = require('./swarm.js')({ runClaude, maxParallel: MAX_PARALLEL, budget: TOKEN_BUDGET, usage, notify });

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
const SCHED_FILE = path.join(AGENT_DIR, 'schedules.json');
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
      prompt: sc.prompt, cwd: path.join(wsOf(sc.project), 'scheduled', sc.id), useMemory: true, project: projName(sc.project), source: 'schedule',
      onEvent: (ev) => { if (ev.type === 'assistant') for (const c of ev.message.content || []) if (c.type === 'text' && c.text.trim()) text = c.text; if (ev.type === 'result' && ev.result) text = ev.result; },
      onClose: (code) => { release(); sc.running = false; sc.lastResult = (text || 'No output (exit ' + code + ')').slice(0, 4000); sc.lastAt = Date.now(); saveSchedules(); notify('Scheduled task finished', 'A scheduled task has finished.'); },
    });
  });
}
setInterval(() => {
  if (locked) return;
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

function listFiles(root, dir = root, depth = 0, out = []) {
  if (depth > 3 || out.length > 400) return out;
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  entries.sort((a, b) => (b.isDirectory() - a.isDirectory()) || a.name.localeCompare(b.name));
  for (const e of entries) {
    if (e.name.startsWith('.') || e.name === 'node_modules') continue;
    const p = path.join(dir, e.name);
    out.push({ path: path.relative(root, p), dir: e.isDirectory() });
    if (e.isDirectory()) listFiles(root, p, depth + 1, out);
  }
  return out;
}

const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
const SANDBOX = "sandbox allow-scripts allow-forms allow-popups"; // served pages never get access to the app's origin

// A background job run for webhooks, using the same slot pool as swarms.
let jobs = readJson('jobs.json', []);
function runJob(prompt, project) {
  const job = { id: Date.now().toString(36), prompt: String(prompt).slice(0, 4000), project, status: 'queued', result: '', at: Date.now() };
  jobs.unshift(job); jobs = jobs.slice(0, 30); writeJson('jobs.json', jobs);
  swarm.acquire((release) => {
    job.status = 'running'; let text = '';
    runClaude({
      prompt: job.prompt, cwd: path.join(wsOf(project), 'jobs', job.id), useMemory: true, project, source: 'webhook',
      onEvent: (ev) => { if (ev.type === 'assistant') for (const c of ev.message.content || []) if (c.type === 'text' && c.text.trim()) text = c.text; if (ev.type === 'result' && ev.result) text = ev.result; },
      onClose: (code) => { release(); job.status = code === 0 ? 'done' : 'failed'; job.result = (text || 'No output').slice(0, 4000); writeJson('jobs.json', jobs); notify('Webhook task finished', 'A webhook task has finished.'); },
    });
  });
  return job;
}
let hook = readJson('hook.json', null);
if (!hook) { hook = { secret: crypto.randomBytes(18).toString('hex') }; writeJson('hook.json', hook, 0o600); }
let hookCount = { at: 0, n: 0 };

// Stop everything and lock the app until the owner unlocks it.
function killAll() {
  locked = true; try { fs.writeFileSync(storeFile('locked'), '1'); } catch {}
  for (const c of [...liveChildren]) { try { c.kill('SIGKILL'); } catch {} }
  for (const x of swarm.list()) { const sw = swarm.get(x.id); if (sw) swarm.stopAll(sw); }
  if (login && login.proc) { try { login.proc.kill(); } catch {} }
  audit({ source: 'owner', tool: 'KILL', summary: 'kill switch pressed' });
}

function chat(req, res, b, project) {
  const { message, sessionId } = b;
  if (!message || typeof message !== 'string') { res.writeHead(400).end('message required'); return; }
  if (busy) { res.writeHead(409).end('agent is busy'); return; }
  const role = ROLES[b.role] && b.role !== 'reviewer' ? b.role : undefined;
  const cwd = wsOf(project);
  busy = true;
  const t0 = Date.now();
  let lastText = '', bigSteps = 0;
  res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' });
  const send = (o) => { try { res.write(JSON.stringify(o) + '\n'); } catch {} };
  const planFirst = !!b.planFirst;
  const prompt = planFirst ? `Do NOT do the task yet and do not use tools. Reply with a short numbered plan (at most 6 steps), then one line on anything risky, slow or expensive. The user will approve or edit it first.\n\nTask: ${message}` : message;
  current = runClaude({
    prompt, cwd, resume: sessionId, role, useMemory: true, project, source: 'chat',
    extraArgs: planFirst ? ['--tools', ''] : [], limits: { maxSteps: +b.maxSteps, maxMinutes: +b.maxMinutes },
    onEvent: (ev) => {
      if (ev.type === 'assistant') for (const c of ev.message.content || []) if (c.type === 'text' && c.text.trim()) lastText = c.text;
      if (ev.type === 'result' && ev.result) lastText = ev.result;
      send(planFirst && ev.type === 'assistant' ? { ...ev, plan: true } : ev);
    },
    onClose: (code, steps) => {
      bigSteps = steps;
      const finish = () => { busy = false; current = null; if (Date.now() - t0 > 30000) notify('Agent finished', 'Your task is done.'); send({ type: 'done', code }); res.end(); };
      if (b.selfCheck && !planFirst && !locked && steps >= 5 && code === 0) {
        send({ type: 'status', text: 'Reviewing the result…' });
        let review = '';
        current = runClaude({
          prompt: `The user asked: ${message}\n\nThe agent replied: ${lastText.slice(0, 3000)}\n\nInspect the files and outputs in the current folder, run quick checks, and report only real problems with the file and the fix. Start with LGTM if there are none. At most 8 lines.`,
          cwd, role: 'reviewer', project, source: 'self-check', limits: { maxSteps: 40, maxMinutes: 10 },
          onEvent: (ev) => { if (ev.type === 'assistant') for (const c of ev.message.content || []) if (c.type === 'text' && c.text.trim()) review = c.text; if (ev.type === 'result' && ev.result) review = ev.result; },
          onClose: () => { if (review) send({ type: 'review', text: review }); finish(); },
        });
      } else finish();
    },
  });
  res.on('close', () => { if (current && current.exitCode === null && !res.writableEnded) current.kill('SIGTERM'); });
}

// Built-in one-tap starters (templates). Your own saved skills are stored in .agent/skills.json.
const BUILTIN_SKILLS = [
  { id: 'b-landing', name: 'Build a landing page', role: 'designer', prompt: 'Build a polished, mobile-first landing page for a business I will describe next. Ask me for the name and what it sells in one short question, then build index.html with real copy.' },
  { id: 'b-csv', name: 'Analyze this CSV', role: 'ops', prompt: 'Analyze the spreadsheet I attached. Summarize what is in it, find the three most interesting patterns, flag bad data, and save a short report as report.md.' },
  { id: 'b-week', name: 'Plan my week', role: 'writer', prompt: 'Help me plan my week. Ask me for my goals and fixed commitments in one short question, then write a day-by-day plan to week-plan.md.' },
  { id: 'b-report', name: 'Write a weekly report', role: 'writer', prompt: 'Write my weekly report. Ask me what I did this week in one short question, then produce a clear report with Done, Next and Blockers sections in report.md.' },
  { id: 'b-research', name: 'Research and summarize', role: 'researcher', prompt: 'Research a topic I will give you next. Use several sources, then write a one-page summary with source links to summary.md.' },
  { id: 'b-review', name: 'Review my code', role: 'reviewer', prompt: 'Review the code in this folder. List real bugs and risks first, with file and fix, then small improvements.' },
];

http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const P = url.pathname;

    // Public webhook: other apps can send the agent a task. The secret in the URL is the key.
    let m = P.match(/^\/hook\/([\w]+)$/);
    if (m && req.method === 'POST') {
      if (m[1] !== hook.secret) return res.writeHead(404).end();
      if (locked) return res.writeHead(423).end('locked');
      if (!(await loggedIn())) return res.writeHead(409).end('agent not connected to Claude');
      const now = Date.now(); if (now - hookCount.at > 3600000) hookCount = { at: now, n: 0 };
      if (++hookCount.n > 30) return res.writeHead(429).end('too many requests');
      const b = await readBody(req);
      if (!b.prompt || typeof b.prompt !== 'string') return res.writeHead(400).end('prompt required');
      const job = runJob(b.prompt, projName(b.project)); audit({ source: 'webhook', tool: 'HOOK', summary: 'webhook task queued', project: job.project });
      return json(res, 202, { id: job.id });
    }

    // Read-only shared results: no login, but only the exact file or folder that was shared.
    m = P.match(/^\/s\/(\w+)(\/.*)?$/);
    if (m) {
      const sh = readJson('shares.json', {})[m[1]];
      if (!sh || sh.expires < Date.now()) return res.writeHead(404).end('This link has expired.');
      const root = safePath(sh.path, wsOf(sh.project)); if (!root || !fs.existsSync(root)) return res.writeHead(404).end('Not found');
      let full = root;
      if (fs.statSync(root).isDirectory()) { full = safePath(decodeURIComponent((m[2] || '/').replace(/^\//, '')), root); if (full && fs.existsSync(full) && fs.statSync(full).isDirectory()) full = path.join(full, 'index.html'); }
      else if (m[2] && m[2] !== '/') return res.writeHead(404).end();
      if (!full || !fs.existsSync(full) || !fs.statSync(full).isFile()) return res.writeHead(404).end('Not found');
      res.writeHead(200, { 'Content-Type': mimeOf(full) + (/^(text|application\/json)/.test(mimeOf(full)) ? '; charset=utf-8' : ''), 'Content-Security-Policy': SANDBOX, 'Cache-Control': 'no-store' });
      return fs.createReadStream(full).pipe(res);
    }

    // Live preview: /p/<key>/<project>/<path>
    m = P.match(new RegExp('^/p/' + PREVIEW_KEY + '/([\\w-]+)(/.*)?$'));
    if (m) {
      const root = wsOf(m[1]);
      let full = safePath(decodeURIComponent((m[2] || '/').replace(/^\//, '')), root);
      if (full && fs.existsSync(full) && fs.statSync(full).isDirectory()) full = path.join(full, 'index.html');
      if (!full || !fs.existsSync(full)) return res.writeHead(404).end('Not found');
      res.writeHead(200, { 'Content-Type': mimeOf(full), 'Cache-Control': 'no-store', 'Content-Security-Policy': SANDBOX });
      return fs.createReadStream(full).pipe(res);
    }

    if (P.startsWith('/api/')) {
      if (!authed(req)) return res.writeHead(401).end('unauthorized');
      const M = req.method; const project = projectOf(req, url); const root = wsOf(project);
      if (P === '/api/unlock' && M === 'POST') { locked = false; try { fs.unlinkSync(storeFile('locked')); } catch {} audit({ source: 'owner', tool: 'UNLOCK', summary: 'app unlocked' }); return res.writeHead(204).end(); }
      if (P === '/api/kill' && M === 'POST') { killAll(); return res.writeHead(204).end(); }
      if (P === '/api/status') {
        const l = login && { state: login.state, url: login.url, error: login.error, token: login.state === 'done' ? login.token : null };
        return json(res, 200, { loggedIn: await loggedIn(), busy, locked, browser: !process.env.NO_BROWSER, login: l, previewKey: PREVIEW_KEY, ntfy: !!NTFY_TOPIC, project,
          usage: { runs: usage.runs, tokens: usage.tokens, costUsd: usage.costUsd, budget: TOKEN_BUDGET }, limits: { maxParallel: MAX_PARALLEL, maxSteps: DEFAULT_STEPS, maxMinutes: DEFAULT_MINUTES } });
      }
      if (locked && ['/api/chat', '/api/swarm', '/api/schedules', '/api/auth/start'].includes(P) && M === 'POST') return res.writeHead(423).end('locked');
      if (P === '/api/chat' && M === 'POST') return chat(req, res, await readBody(req), project);
      if (P === '/api/auth/start' && M === 'POST') { loginStart(); audit({ source: 'owner', tool: 'LOGIN', summary: 'started Claude sign-in' }); return res.writeHead(204).end(); }
      if (P === '/api/auth/code' && M === 'POST') {
        const { code } = await readBody(req);
        if (!login || login.state !== 'waiting' || typeof code !== 'string' || !/^[\w#.\-]{4,600}$/.test(code.trim())) return res.writeHead(400).end('no login waiting or bad code');
        login.proc.stdin.write(code.trim() + '\r'); authCache.at = 0;
        return res.writeHead(204).end();
      }
      if (P === '/api/stop' && M === 'POST') { if (current) current.kill('SIGTERM'); return res.writeHead(204).end(); }

      // projects
      if (P === '/api/projects' && M === 'GET') { let l = []; try { l = fs.readdirSync(PROJECTS, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch {} return json(res, 200, l); }
      if (P === '/api/projects' && M === 'POST') { const { name } = await readBody(req); if (!/^[\w-]{1,30}$/.test(name || '')) return res.writeHead(400).end('use letters, numbers, - or _'); wsOf(name); return res.writeHead(204).end(); }

      // memory (per project)
      if (P === '/api/memory') {
        const f = path.join(root, '.agent', 'memory.md');
        if (M === 'PUT') { const b = await readBody(req); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, String(b.text || '').slice(0, 20000)); return res.writeHead(204).end(); }
        let t = ''; try { t = fs.readFileSync(f, 'utf8'); } catch {}
        return json(res, 200, { text: t });
      }

      // skills + templates
      if (P === '/api/skills' && M === 'GET') return json(res, 200, [...BUILTIN_SKILLS.map((x) => ({ ...x, builtin: true })), ...readJson('skills.json', [])]);
      if (P === '/api/skills' && M === 'POST') {
        const b = await readBody(req); const all = readJson('skills.json', []);
        if (!b.name || !b.prompt || all.length >= 50) return res.writeHead(400).end('bad skill');
        all.push({ id: 'u' + Date.now().toString(36), name: String(b.name).slice(0, 60), prompt: String(b.prompt).slice(0, 6000), role: ROLES[b.role] ? b.role : '' }); writeJson('skills.json', all);
        return res.writeHead(204).end();
      }
      m = P.match(/^\/api\/skills\/(\w+)$/);
      if (m && M === 'DELETE') { writeJson('skills.json', readJson('skills.json', []).filter((x) => x.id !== m[1])); return res.writeHead(204).end(); }

      // secrets vault (names only)
      if (P === '/api/secrets' && M === 'GET') return json(res, 200, Object.keys(secrets));
      if (P === '/api/secrets' && M === 'POST') {
        const { name, value } = await readBody(req);
        if (!/^[A-Z][A-Z0-9_]{1,40}$/.test(name || '') || SECRET_BLOCK.test(name) || typeof value !== 'string' || value.length < 1 || value.length > 4000) return res.writeHead(400).end('bad name or value');
        secrets[name] = value; writeJson('secrets.json', secrets, 0o600); audit({ source: 'owner', tool: 'SECRET', summary: 'saved secret ' + name });
        return res.writeHead(204).end();
      }
      m = P.match(/^\/api\/secrets\/([A-Z0-9_]+)$/);
      if (m && M === 'DELETE') { delete secrets[m[1]]; writeJson('secrets.json', secrets, 0o600); audit({ source: 'owner', tool: 'SECRET', summary: 'deleted secret ' + m[1] }); return res.writeHead(204).end(); }

      // uploads (images, PDFs, spreadsheets) go to the project's uploads/ folder
      if (P === '/api/upload' && M === 'POST') {
        const name = path.basename(url.searchParams.get('name') || 'file').replace(/[^\w.\- ]/g, '_').slice(0, 80) || 'file';
        const dir = path.join(root, 'uploads'); fs.mkdirSync(dir, { recursive: true });
        const chunks = []; let n = 0;
        for await (const c of req) { n += c.length; if (n > 15e6) return res.writeHead(413).end('file too large (15 MB max)'); chunks.push(c); }
        fs.writeFileSync(path.join(dir, name), Buffer.concat(chunks));
        return json(res, 200, { path: 'uploads/' + name });
      }

      // files
      if (P === '/api/files') return json(res, 200, listFiles(root));
      if (P === '/api/file') {
        const full = safePath(url.searchParams.get('path'), root);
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
        const z = spawn('zip', ['-r', '-q', '-', '.', '-x', '.agent/*'], { cwd: root });
        z.on('error', () => { if (!res.headersSent) res.writeHead(500).end('zip not installed'); });
        res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="${project}.zip"` });
        return z.stdout.pipe(res);
      }

      // read-only share links
      if (P === '/api/shares' && M === 'GET') { const all = readJson('shares.json', {}); return json(res, 200, Object.entries(all).filter(([, v]) => v.expires > Date.now()).map(([id, v]) => ({ id, ...v }))); }
      if (P === '/api/shares' && M === 'POST') {
        const b = await readBody(req); const full = safePath(b.path, root);
        if (!full || !fs.existsSync(full)) return res.writeHead(404).end('not found');
        const all = readJson('shares.json', {}); const id = crypto.randomBytes(16).toString('hex');
        all[id] = { project, path: path.relative(root, full), created: Date.now(), expires: Date.now() + Math.min(30, Math.max(1, +b.days || 7)) * 864e5 };
        writeJson('shares.json', all, 0o600); audit({ source: 'owner', tool: 'SHARE', summary: 'shared ' + all[id].path, project });
        return json(res, 200, { id, url: `/s/${id}/` });
      }
      m = P.match(/^\/api\/shares\/(\w+)$/);
      if (m && M === 'DELETE') { const all = readJson('shares.json', {}); delete all[m[1]]; writeJson('shares.json', all, 0o600); return res.writeHead(204).end(); }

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
        const mine = readJson('bees.json', []).filter((x) => !Array.isArray(b.bees) || b.bees.includes(x.id));
        return json(res, 200, swarm.view(swarm.create(b.goal, b.maxWorkers, root, project, mine)));
      }
      if (P === '/api/swarms') return json(res, 200, swarm.list());
      m = P.match(/^\/api\/swarm\/(\w+)(?:\/(stop)|\/worker\/(\d+)\/(stop|retry))?$/);
      if (m) {
        const sw = swarm.get(m[1]); if (!sw) return res.writeHead(404).end('no such swarm');
        if (M === 'POST' && m[2]) swarm.stopAll(sw);
        if (M === 'POST' && m[4]) (m[4] === 'stop' ? swarm.stopWorker : swarm.retryWorker)(sw, +m[3]);
        return json(res, 200, swarm.view(sw));
      }

      // custom bees (saved worker personas)
      if (P === '/api/bees' && M === 'GET') return json(res, 200, readJson('bees.json', []));
      if (P === '/api/bees' && M === 'POST') {
        const b = await readBody(req); const all = readJson('bees.json', []);
        const name = String(b.name || '').trim().slice(0, 20), job = String(b.job || '').trim().slice(0, 40), ins = String(b.instructions || '').trim().slice(0, 1500);
        if (!name || !ins || all.length >= 12 || all.some((x) => x.name.toLowerCase() === name.toLowerCase()) || ['coder', 'researcher', 'designer', 'writer', 'ops', 'reviewer'].includes(name.toLowerCase())) return res.writeHead(400).end('bad bee');
        all.push({ id: 'b' + Date.now().toString(36), name, job: job || name, color: /^#[0-9a-f]{6}$/i.test(b.color || '') ? b.color : '#f2c14e', kind: b.kind === 'drone' ? 'drone' : 'worker', instructions: ins });
        writeJson('bees.json', all); return res.writeHead(204).end();
      }
      m = P.match(/^\/api\/bees\/(\w+)$/);
      if (m && M === 'DELETE') { writeJson('bees.json', readJson('bees.json', []).filter((x) => x.id !== m[1])); return res.writeHead(204).end(); }

      // schedules
      if (P === '/api/schedules' && M === 'GET') return json(res, 200, schedules.map(({ id, name, prompt, kind, hhmm, minutes, tz, lastAt, lastResult, running, project: pj }) => ({ id, name, prompt, kind, hhmm, minutes, tz, lastAt, lastResult, running, project: pj })));
      if (P === '/api/schedules' && M === 'POST') {
        const b = await readBody(req);
        if (!b.prompt || typeof b.prompt !== 'string' || schedules.length >= 20) return res.writeHead(400).end('bad schedule');
        const sc = { id: Date.now().toString(36), name: String(b.name || b.prompt).slice(0, 60), prompt: b.prompt.slice(0, 4000), created: Date.now(), project, kind: b.kind === 'every' ? 'every' : 'daily' };
        if (sc.kind === 'every') sc.minutes = Math.max(15, parseInt(b.minutes, 10) || 60);
        else { if (!/^\d\d:\d\d$/.test(b.hhmm || '') || !localParts(b.tz)) return res.writeHead(400).end('bad time'); sc.hhmm = b.hhmm; sc.tz = b.tz; }
        schedules.push(sc); saveSchedules();
        return res.writeHead(204).end();
      }
      m = P.match(/^\/api\/schedules\/(\w+)$/);
      if (m && M === 'DELETE') { schedules = schedules.filter((x) => x.id !== m[1]); saveSchedules(); return res.writeHead(204).end(); }

      // webhook info, usage history, audit log
      if (P === '/api/hook' && M === 'GET') return json(res, 200, { path: '/hook/' + hook.secret, jobs });
      if (P === '/api/hook/rotate' && M === 'POST') { hook = { secret: crypto.randomBytes(18).toString('hex') }; writeJson('hook.json', hook, 0o600); return json(res, 200, { path: '/hook/' + hook.secret }); }
      if (P === '/api/usage-days') {
        const out = []; for (let i = 13; i >= 0; i--) { const d = new Date(Date.now() - i * 864e5).toISOString().slice(0, 10); out.push({ d, runs: (days[d] || {}).runs || 0, tokens: (days[d] || {}).tokens || 0 }); }
        return json(res, 200, out);
      }
      if (P === '/api/audit') {
        const q = (url.searchParams.get('q') || '').toLowerCase();
        let lines = []; try { lines = fs.readFileSync(storeFile('audit.jsonl'), 'utf8').split('\n').filter(Boolean).slice(-3000); } catch {}
        const out = []; for (let i = lines.length - 1; i >= 0 && out.length < 150; i--) { if (!q || lines[i].toLowerCase().includes(q)) { try { out.push(JSON.parse(lines[i])); } catch {} } }
        return json(res, 200, out);
      }
      return res.writeHead(404).end();
    }

    // static UI
    const file = path.join(PUBLIC, P === '/' ? 'index.html' : path.normalize(P));
    if (!file.startsWith(PUBLIC) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return res.writeHead(404).end();
    res.writeHead(200, { 'Content-Type': mimeOf(file) + (/^text|javascript/.test(mimeOf(file)) ? '; charset=utf-8' : ''), ...(P === '/sw.js' ? { 'Service-Worker-Allowed': '/' } : {}) });
    fs.createReadStream(file).pipe(res);
  } catch (e) {
    console.error('request failed:', e.message);
    if (!res.headersSent) res.writeHead(500).end('server error'); else res.end();
  }
}).listen(PORT, () => console.log(`Agent UI on :${PORT}, workspace ${WORKSPACE}, ${MAX_PARALLEL} parallel`));
