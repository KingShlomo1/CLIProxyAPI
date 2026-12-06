// The hive field: pixel bees fly from the hive to task hives. State comes from the swarm board; this only draws.
(function () {
  const cv = document.getElementById('field'); if (!cv) return;
  const ctx = cv.getContext('2d');
  const COL = { coder: '#f2c14e', researcher: '#6ab0ff', designer: '#e58fd0', writer: '#8fd694', ops: '#c9a27a', reviewer: '#ff8f6b', worker: '#f2c14e' };
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const mascot = new Image(); mascot.src = '/mascot.jpg';
  let S = null, ents = [], parts = [], pick = () => {}, raf = 0, last = 0, W = 0, H = 0, dpr = 1, theme = {}, fr = 0;
  let L = { hive: { x: 0, y: 0 }, t: [], fin: { x: 0, y: 0 } };
  const SPR = {
    up: ['..WW..WW..', '.WWWWWWWW.', '..YKYKYY..', 'EYYKYKYYYS', '..YKYKYY..', '...Y..Y...'],
    down: ['..........', '..........', '.WWYKYKYY.', 'EYYKYKYYYS', '.WWYKYKYY.', '...Y..Y...'],
  };
  const CH = (c, col) => ({ Y: col, K: '#2a2018', W: 'rgba(225,238,255,.9)', E: '#111', S: '#2a2018' }[c]);
  function sprite(rows, x, y, px, col, tint) {
    rows.forEach((r, j) => [...r].forEach((c, i) => { if (c === '.') return; ctx.fillStyle = tint || CH(c, col); ctx.fillRect(Math.round(x + (i - 5) * px), Math.round(y + (j - 3) * px), px, px); }));
  }
  function readTheme() { const cs = getComputedStyle(document.documentElement); theme = { bg: cs.getPropertyValue('--surface').trim() || '#1e1e20', line: cs.getPropertyValue('--line').trim() || '#333', text: cs.getPropertyValue('--text').trim() || '#eee', muted: cs.getPropertyValue('--muted').trim() || '#999' }; }
  function resize() { dpr = Math.min(2, devicePixelRatio || 1); W = cv.clientWidth; H = cv.clientHeight; if (!W) return; cv.width = W * dpr; cv.height = H * dpr; ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.imageSmoothingEnabled = false; layout(); }
  function layout() {
    const n = S ? S.workers.length : 0, cols = n > 3 ? 2 : 1, rows = Math.max(1, Math.ceil(n / cols));
    L.hive = { x: W * 0.14, y: H * 0.52 };
    L.t = (S ? S.workers : []).map((_, i) => ({ x: W * (cols === 2 ? 0.43 + 0.22 * (i % cols) : 0.56), y: H * (Math.floor(i / cols) + 1) / (rows + 1) }));
    L.fin = { x: W * 0.9, y: H * 0.52 };
  }
  function hexa(x, y, s, fill, line) { // procedural pixel hive
    const bands = [[-0.55, 0.55], [-0.75, 0.75], [-0.85, 0.85], [-0.8, 0.8]]; const bh = s * 0.3;
    bands.forEach((b, k) => { ctx.fillStyle = k % 2 ? line : fill; ctx.fillRect(Math.round(x + b[0] * s), Math.round(y - s * 0.55 + k * bh), Math.round((b[1] - b[0]) * s), Math.round(bh)); });
    ctx.fillStyle = '#2a2018'; ctx.fillRect(Math.round(x - s * 0.18), Math.round(y + s * 0.3), Math.round(s * 0.36), Math.round(s * 0.34));
  }
  function pot(x, y, s, t, glow) {
    if (glow && !reduce) { ctx.fillStyle = `rgba(255,200,60,${0.12 + 0.1 * Math.sin(t * 4)})`; ctx.beginPath(); ctx.arc(x, y, s * (0.95 + 0.08 * Math.sin(t * 4)), 0, 6.3); ctx.fill(); }
    ctx.fillStyle = '#d9962b'; ctx.fillRect(Math.round(x - s * 0.5), Math.round(y - s * 0.2), Math.round(s), Math.round(s * 0.7));
    ctx.fillStyle = '#f2c14e'; ctx.fillRect(Math.round(x - s * 0.5), Math.round(y - s * 0.4), Math.round(s), Math.round(s * 0.28));
    ctx.fillStyle = '#fff3c4'; ctx.fillRect(Math.round(x - s * 0.35), Math.round(y - s * 0.34), Math.round(s * 0.22), Math.round(s * 0.1));
    ctx.fillStyle = '#d9962b'; ctx.fillRect(Math.round(x + s * 0.1), Math.round(y + s * 0.5), 4, 6);
  }
  function bar(x, y, w, v, color) { ctx.fillStyle = theme.line; ctx.fillRect(Math.round(x - w / 2), Math.round(y), w, 5); ctx.fillStyle = color; ctx.fillRect(Math.round(x - w / 2), Math.round(y), Math.round(w * Math.max(0, Math.min(1, v))), 5); }
  function tag(text, x, y, color) { ctx.font = 'bold 9px ui-monospace,Menlo,monospace'; ctx.textAlign = 'center'; ctx.fillStyle = color || theme.text; ctx.fillText(String(text).slice(0, 11), Math.round(x), Math.round(y)); }
  function burst(x, y) { for (let i = 0; i < 16; i++) parts.push({ x, y, vx: (Math.random() - 0.5) * 140, vy: -40 - Math.random() * 120, life: 1 + Math.random() * 0.6 }); }

  function update(s) {
    const first = !S; S = s;
    while (ents.length < s.workers.length) ents.push({ x: 0, y: 0, prog: 0, prev: null, init: false });
    ents.length = s.workers.length; layout();
    s.workers.forEach((w, i) => {
      const e = ents[i];
      if (e.prev && e.prev !== 'done' && w.status === 'done' && !first) burst(L.t[i].x, L.t[i].y);
      e.prev = w.status;
      if (!e.init) { e.x = L.hive.x; e.y = L.hive.y; e.init = true; e.prog = w.status === 'done' ? 1 : w.progress; }
    });
    if (reduce) draw(performance.now() / 1000);
  }
  function colorOf(w) { return w.color || COL[w.role] || COL.worker; }

  function step(dt, t) {
    if (!S) return;
    S.workers.forEach((w, i) => {
      const e = ents[i], T = L.t[i]; if (!T) return;
      let tx, ty;
      if (w.status === 'running') { tx = T.x - 30 + Math.sin(t * 7 + i) * 9; ty = T.y + Math.cos(t * 5 + i * 2) * 7; }
      else if (w.status === 'failed' || w.status === 'blocked') { tx = T.x - 26; ty = T.y + 24; }
      else { tx = L.hive.x + 40 + (i % 3) * 30; ty = L.hive.y - 30 - Math.floor(i / 3) * 26 + (i % 2) * 14 + Math.sin(t * 2 + i) * 3; }
      const k = Math.min(1, dt * (w.status === 'running' ? 5 : 3)); e.x += (tx - e.x) * k; e.y += (ty - e.y) * k;
      e.prog += (w.progress - e.prog) * Math.min(1, dt * 2);
    });
    for (const p of parts) { p.x += p.vx * dt; p.y += p.vy * dt; p.vy += 260 * dt; p.life -= dt; }
    parts = parts.filter((p) => p.life > 0);
  }

  function draw(t) {
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = theme.bg; ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = theme.line; ctx.fillRect(0, Math.round(H - 14), W, 2);
    // home hive
    hexa(L.hive.x, L.hive.y, 46, '#e0a82e', '#b9831c'); tag('HIVE', L.hive.x, L.hive.y + 48, theme.muted);
    // queen (the lead agent), with the mascot as her sidekick
    const st = S ? S.state : 'idle';
    let qx = L.hive.x + 4, qy = L.hive.y - 52 + Math.sin(t * 2) * 3;
    if (st === 'planning') { qx = L.hive.x + Math.cos(t * 3) * 26; qy = L.hive.y - 50 + Math.sin(t * 3) * 14; }
    if (st === 'merging') { qx = L.fin.x - 34 + Math.sin(t * 7) * 8; qy = L.fin.y + Math.cos(t * 5) * 7 - 4; }
    const flap = reduce ? 0 : Math.floor(t * 12) % 2;
    sprite(SPR[flap ? 'up' : 'down'], qx, qy, 4, '#ffd24a');
    ctx.fillStyle = '#ffd24a'; ctx.fillRect(Math.round(qx - 6), Math.round(qy - 20), 12, 3); ctx.fillRect(Math.round(qx - 6), Math.round(qy - 24), 3, 4); ctx.fillRect(Math.round(qx - 1), Math.round(qy - 26), 3, 6); ctx.fillRect(Math.round(qx + 4), Math.round(qy - 24), 3, 4);
    tag('QUEEN', qx, qy + 28, theme.muted);
    if (mascot.complete && mascot.naturalWidth) { const mw = 40, mh = mw * mascot.naturalHeight / mascot.naturalWidth; ctx.drawImage(mascot, Math.round(L.hive.x + 26), Math.round(L.hive.y + 18 + Math.sin(t * 2) * 2), mw, mh); }
    if (!S) { tag('Give the hive a goal to wake the bees', W * 0.62, H * 0.5, theme.muted); return; }
    // task hives / honey pots
    S.workers.forEach((w, i) => {
      const T = L.t[i]; if (!T) return; const e = ents[i];
      if (w.status === 'done') { pot(T.x, T.y, 30, t, true); tag(w.title, T.x, T.y + 32, theme.text); }
      else {
        hexa(T.x, T.y, 33, w.status === 'failed' || w.status === 'blocked' ? '#8a5a52' : '#e0a82e', w.status === 'failed' || w.status === 'blocked' ? '#6b433d' : '#b9831c');
        const hp = 1 - e.prog; bar(T.x, T.y - 29, 34, hp, hp > 0.5 ? '#5cc38a' : hp > 0.25 ? '#e5b567' : '#ef6b6b');
        tag(w.title, T.x, T.y + 34, theme.text);
      }
    });
    // final hive (merge)
    const f = S.final || { status: 'idle' };
    if (f.status === 'done') pot(L.fin.x, L.fin.y, 40, t, true);
    else if (f.status !== 'idle') { hexa(L.fin.x, L.fin.y, 44, '#e0a82e', '#b9831c'); bar(L.fin.x, L.fin.y - 38, 44, f.status === 'running' ? 0.5 + 0.4 * Math.sin(t * 2) : 1, '#5cc38a'); }
    else { ctx.globalAlpha = 0.35; hexa(L.fin.x, L.fin.y, 40, '#8a8a8a', '#6a6a6a'); ctx.globalAlpha = 1; }
    tag('RESULT', L.fin.x, L.fin.y + 44, theme.muted);
    // bees
    S.workers.forEach((w, i) => {
      const e = ents[i]; const col = colorOf(w); const px = w.kind === 'drone' ? 2 : 3;
      if (w.status === 'failed' || w.status === 'blocked') { ctx.save(); ctx.translate(e.x, e.y); ctx.rotate(Math.PI / 2); ctx.translate(-e.x, -e.y); sprite(SPR.down, e.x, e.y, px, col, 'rgba(160,160,160,.9)'); ctx.restore(); tag('✕ ' + w.label, e.x, e.y - 14, '#ef6b6b'); return; }
      const flying = w.status === 'running'; const fl = reduce ? 0 : Math.floor(t * (flying ? 16 : 7) + i) % 2;
      sprite(SPR[fl ? 'up' : 'down'], e.x, e.y, px, col, w.status === 'stopped' ? 'rgba(150,150,150,.8)' : null);
      tag(w.label, e.x, e.y - 14 - (i % 3) * 9, theme.text);
    });
    // honey drops
    ctx.fillStyle = '#f2c14e'; parts.forEach((p) => ctx.fillRect(Math.round(p.x), Math.round(p.y), 4, 4));
  }

  function frame(ts) {
    raf = requestAnimationFrame(frame); const t = ts / 1000, dt = Math.min(0.05, t - last); last = t;
    if (!W) { resize(); if (!W) return; }
    if (fr++ % 90 === 0) readTheme();
    step(dt, t); draw(t);
  }
  function start() { if (raf) return; readTheme(); resize(); last = performance.now() / 1000; if (reduce) draw(last); else raf = requestAnimationFrame(frame); }
  function stop() { cancelAnimationFrame(raf); raf = 0; }
  function clear() { S = null; ents = []; parts = []; layout(); if (reduce) draw(performance.now() / 1000); }
  addEventListener('resize', () => { if (W) resize(); });

  cv.addEventListener('pointerdown', (e) => {
    if (!S) return; const r = cv.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top; let best = null, bd = 34;
    const hit = (px, py, what) => { const d = Math.hypot(px - x, py - y); if (d < bd) { bd = d; best = what; } };
    S.workers.forEach((w, i) => { hit(ents[i].x, ents[i].y, { type: 'worker', i }); if (L.t[i]) hit(L.t[i].x, L.t[i].y, { type: 'worker', i }); });
    hit(L.fin.x, L.fin.y, { type: 'final' }); hit(L.hive.x, L.hive.y, { type: 'hive' });
    if (best) pick(best);
  });
  window.Field = { update, start, stop, clear, onPick: (fn) => { pick = fn; } };
})();
