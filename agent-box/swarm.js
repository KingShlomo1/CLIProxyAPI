// Agent swarm: a lead agent splits a goal into sub-tasks, each worker runs as its own Claude Code
// process in its own folder, and a final lead run merges the results.
const fs = require('fs');
const path = require('path');
const { summarizeTool } = require('./public/tools.js');

module.exports = function createSwarm({ runClaude, maxParallel, budget, usage, notify }) {
  const swarms = new Map();
  let running = 0;
  const queue = [];

  // Shared slot pool: every Claude process (swarm, scheduled task) takes one slot.
  function acquire(fn) { queue.push(fn); pump(); }
  function pump() {
    while (running < maxParallel && queue.length) {
      running++;
      let released = false;
      queue.shift()(() => { if (!released) { released = true; running--; pump(); } });
    }
  }

  const terminal = (s) => ['done', 'failed', 'stopped', 'blocked'].includes(s);
  const dirName = (w) => `${w.i + 1}-${w.role}`;
  // Progress is an estimate: the agent can't know how far along it is, so it climbs with each tool call and never reaches 100% until done.
  const progress = (w) => w.status === 'done' ? 1 : w.status === 'running' ? Math.min(0.92, 1 - Math.exp(-w.steps / 8)) : ['failed', 'stopped', 'blocked'].includes(w.status) ? Math.min(0.92, 1 - Math.exp(-w.steps / 8)) : 0;
  const textOf = (ev) => (ev.message.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');

  const BUILTIN = ['coder', 'researcher', 'designer', 'writer', 'ops', 'reviewer'];
  const slug = (n) => String(n).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 16) || 'bee';

  function planPrompt(goal, max, bees) {
    const mine = bees.length ? `\nThe user has their own bees you may assign by writing the bee's exact name as the role:\n${bees.map((b) => `- ${b.name} (${b.job}${b.kind === 'drone' ? ', quick jobs only' : ''}): ${b.instructions.slice(0, 160)}`).join('\n')}\n` : '';
    return `You are the lead of an agent swarm. Do not use any tools. Split this goal into 2 to ${max} sub-tasks that separate workers can do, each in its own empty folder.${mine}\n` +
      `GOAL: ${goal}\n\nRespond with ONLY a JSON object, no prose:\n` +
      `{"tasks":[{"role":"coder|researcher|designer|writer|ops|reviewer|<one of the user's bee names>","title":"short title","prompt":"self-contained instructions for that worker","dependsOn":[]}]}\n` +
      `dependsOn lists 1-based numbers of EARLIER tasks whose output this task needs (for example a reviewer depends on the coder). Prefer independent tasks.`;
  }

  function parsePlan(text, max, bees) {
    const j = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
    return (j.tasks || []).slice(0, max).map((x, i) => {
      const raw = String(x.role || '').trim();
      const bee = bees.find((b) => b.name.toLowerCase() === raw.toLowerCase());
      const builtin = raw.toLowerCase().replace(/[^a-z]/g, '');
      return {
      bee: bee || null,
      role: bee ? slug(bee.name) : (BUILTIN.includes(builtin) ? builtin : 'worker'),
      label: bee ? bee.name : (BUILTIN.includes(builtin) ? builtin : 'worker'),
      title: String(x.title || 'Task ' + (i + 1)).slice(0, 80),
      prompt: String(x.prompt || x.title || '').slice(0, 4000),
      deps: (Array.isArray(x.dependsOn) ? x.dependsOn : []).map((n) => +n - 1).filter((n) => Number.isInteger(n) && n >= 0 && n < i),
    }; }).filter((t) => t.prompt);
  }

  function create(goal, maxWorkers, root, project, bees = []) {
    const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
    const max = Math.min(6, Math.max(2, parseInt(maxWorkers, 10) || 3));
    const sw = { id, goal: String(goal).slice(0, 2000), max, state: 'planning', error: null, workers: [], final: { status: 'idle', text: '', tools: [], child: null }, created: Date.now(), stale: false, planChild: null, project, bees };
    sw.base = path.join(root, 'swarm', id);
    swarms.set(id, sw);
    acquire((release) => {
      if (sw.state !== 'planning') return release();
      let result = '', last = '';
      sw.planChild = runClaude({
        prompt: planPrompt(sw.goal, max, bees), cwd: path.join(sw.base, '_plan'), extraArgs: ['--tools', ''], source: 'swarm-plan', project,
        onEvent: (ev) => { if (ev.type === 'assistant') last = textOf(ev); if (ev.type === 'result') result = ev.result || last; },
        onClose: () => {
          release(); sw.planChild = null;
          if (sw.state !== 'planning') return;
          try {
            const tasks = parsePlan(result || last, max, bees);
            if (!tasks.length) throw new Error('empty plan');
            sw.workers = tasks.map((t, i) => ({ ...t, i, status: 'waiting', tools: [], steps: 0, text: '', error: null, child: null, started: 0, ended: 0, dirAbs: path.join(sw.base, `${i + 1}-${t.role}`) }));
            sw.state = 'running';
            tick(sw);
          } catch (e) { sw.state = 'failed'; sw.error = 'The lead could not make a plan. Try rephrasing the goal.'; }
        },
      });
    });
    return sw;
  }

  function startWorker(sw, w, release) {
    if (w.status !== 'queued') return release();
    if (usage.tokens > budget) { w.status = 'failed'; w.error = 'Token budget reached'; release(); return tick(sw); }
    w.status = 'running'; w.started = Date.now(); w.ended = 0; w.tools = []; w.steps = 0; w.text = ''; w.error = null;
    const depNote = w.deps.length ? `\nOutputs of earlier workers you depend on (read-only): ${w.deps.map((d) => '../' + dirName(sw.workers[d])).join(', ')}` : '';
    const prompt = `You are the ${w.label} on a team working toward this goal: ${sw.goal}\nWork only inside your current folder and create your files there. Your task: ${w.prompt}${depNote}\nWhen done, end with a summary of at most 5 lines listing what you produced.`;
    w.child = runClaude({
      prompt, cwd: w.dirAbs, role: w.bee ? undefined : w.role, instructions: w.bee ? `You are ${w.bee.name}, a ${w.bee.job}. ${w.bee.instructions}` : undefined,
      limits: w.bee && w.bee.kind === 'drone' ? { maxSteps: 30, maxMinutes: 5 } : {}, useMemory: true, source: 'swarm-worker', project: sw.project,
      onEvent: (ev) => {
        if (ev.type === 'assistant') for (const c of ev.message.content || []) {
          if (c.type === 'text' && c.text.trim()) w.text = c.text.slice(-700);
          if (c.type === 'tool_use') { w.steps++; w.tools.push(summarizeTool(c.name, c.input)); if (w.tools.length > 40) w.tools.shift(); }
        }
        if (ev.type === 'result' && ev.is_error) w.error = String(ev.result || 'error').slice(0, 200);
      },
      onClose: (code) => {
        release(); w.child = null;
        if (w.status === 'running') { w.status = code === 0 && !w.error ? 'done' : 'failed'; if (w.status === 'failed' && !w.error) w.error = 'exited with code ' + code; }
        w.ended = Date.now();
        tick(sw);
      },
    });
  }

  function tick(sw) {
    if (['stopped', 'planning', 'failed'].includes(sw.state)) return;
    for (const w of sw.workers) {
      if (w.status !== 'waiting') continue;
      const deps = w.deps.map((d) => sw.workers[d].status);
      if (deps.some((s) => ['failed', 'stopped', 'blocked'].includes(s))) { w.status = 'blocked'; w.error = 'A task it depends on did not finish'; }
      else if (deps.every((s) => s === 'done')) { w.status = 'queued'; acquire((release) => startWorker(sw, w, release)); }
    }
    const open = sw.workers.some((w) => ['waiting', 'queued', 'running'].includes(w.status));
    if (!open && sw.final.status !== 'queued' && sw.final.status !== 'running') {
      if (sw.workers.some((w) => w.status === 'done')) { if (sw.final.status === 'idle' || sw.stale) merge(sw); }
      else { sw.state = 'failed'; sw.error = 'No worker finished.'; }
    }
  }

  function merge(sw) {
    sw.state = 'merging'; sw.stale = false;
    sw.final = { status: 'queued', text: '', tools: [], child: null };
    const f = sw.final;
    acquire((release) => {
      if (f.status !== 'queued') return release();
      f.status = 'running';
      const list = sw.workers.map((w) => `- ../${dirName(w)} (${w.role}, ${w.status}): ${w.title}\n  summary: ${w.text.replace(/\n/g, ' ').slice(0, 400)}`).join('\n');
      const prompt = `You are the lead of an agent swarm. GOAL: ${sw.goal}\nYour workers finished (or failed) in these sibling folders:\n${list}\n` +
        `Read what they produced, merge it into one final deliverable in your current folder, and fix gaps. Finish with a concise final answer for the user: what was built, where the files are, anything that failed.`;
      f.child = runClaude({
        prompt, cwd: path.join(sw.base, 'final'), useMemory: true, source: 'swarm-merge', project: sw.project,
        onEvent: (ev) => {
          if (ev.type === 'assistant') for (const c of ev.message.content || []) {
            if (c.type === 'text' && c.text.trim()) f.text = c.text;
            if (c.type === 'tool_use') { f.tools.push(summarizeTool(c.name, c.input)); if (f.tools.length > 40) f.tools.shift(); }
          }
          if (ev.type === 'result' && ev.result) f.text = ev.result;
        },
        onClose: (code) => {
          release(); f.child = null;
          if (f.status === 'running') f.status = code === 0 ? 'done' : 'failed';
          if (sw.state === 'merging') { sw.state = f.status === 'done' ? 'done' : 'failed'; if (sw.state === 'done') notify('Swarm finished', 'Your swarm has finished.'); }
        },
      });
    });
  }

  const get = (id) => swarms.get(id);

  function stopWorker(sw, n) {
    const w = sw.workers[n]; if (!w || terminal(w.status)) return;
    w.status = 'stopped'; w.ended = Date.now();
    if (w.child) w.child.kill('SIGTERM'); else tick(sw);
  }

  function retryWorker(sw, n) {
    const w = sw.workers[n]; if (!w || !terminal(w.status)) return;
    if (['running', 'queued', 'waiting'].includes(w.status)) return;
    Object.assign(w, { status: 'waiting', tools: [], steps: 0, text: '', error: null });
    for (const o of sw.workers) if (o.status === 'blocked') { o.status = 'waiting'; o.error = null; }
    sw.stale = true; sw.state = 'running';
    if (sw.final.status === 'done' || sw.final.status === 'failed' || sw.final.status === 'stopped') sw.final.status = 'idle';
    tick(sw);
  }

  function stopAll(sw) {
    sw.state = 'stopped';
    for (const w of sw.workers) { if (!terminal(w.status)) { w.status = 'stopped'; w.ended = Date.now(); } if (w.child) w.child.kill('SIGTERM'); }
    if (sw.planChild) sw.planChild.kill('SIGTERM');
    if (sw.final.child) sw.final.child.kill('SIGTERM');
    if (['queued', 'running', 'idle'].includes(sw.final.status)) sw.final.status = 'stopped';
  }

  const view = (sw) => ({
    id: sw.id, project: sw.project, goal: sw.goal, state: sw.state, error: sw.error, created: sw.created,
    workers: sw.workers.map((w) => ({ i: w.i, role: w.role, label: w.label, color: w.bee ? w.bee.color : null, kind: w.bee ? w.bee.kind : 'worker', progress: progress(w), steps: w.steps, title: w.title, status: w.status, tools: w.tools.slice(-5), text: w.text, error: w.error, deps: w.deps, started: w.started, ended: w.ended, dir: `swarm/${sw.id}/${dirName(w)}` })),
    final: { status: sw.final.status, text: sw.final.text, tools: sw.final.tools.slice(-5), dir: `swarm/${sw.id}/final` },
    active: running, queued: queue.length,
  });
  const list = () => [...swarms.values()].map((s) => ({ id: s.id, goal: s.goal, state: s.state, created: s.created })).sort((a, b) => b.created - a.created);

  return { create, get, view, list, stopWorker, retryWorker, stopAll, acquire };
};
