import { LOGOS } from './logos.js';

const W = 1280, H = 720, TONES = ['#f08a4b', '#5aa7f5', '#7fd1ae', '#d8b4fe', '#f5c451', '#ff8fa3'];
const FONT = '"Segoe UI Variable Display", "Segoe UI", system-ui, sans-serif';
export const KEPT = ['run', 'plan', 'part', 'lane', 'review', 'commit', 'handover', 'early', 'duel', 'usage', 'status', 'changed', 'dropped'];
const short = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
const span = (ms) => { const m = Math.round(ms / 60000); return m < 60 ? `${Math.max(1, m)} min` : `${Math.floor(m / 60)} h ${m % 60} min`; };

/**
 * Turns the history of a task into a film of a minute at most: scenes with the second they happen, and what they change.
 * Quiet hours are cut short, so every step gets its moment. Pure, so it can be checked without a screen.
 */
export function makeFilm(events, seconds = 42) {
  const lanes = [], find = (id) => lanes.find((l) => l.id === id), scenes = [], worked = [];
  let title = '', supervise = false, end = null, first, last;
  const add = (s) => find(s.id) ?? lanes.push({ id: s.id, title: s.title, agent: s.agent });
  for (const e of events) {
    const say = (what, x = {}) => scenes.push({ t: e.t, what, ...x });
    if (e.t) { first ??= e.t; last = e.t; }
    if (e.type === 'run') { title = e.task.split('\n')[0]; supervise = Boolean(e.supervise); }
    if (e.type === 'plan') { lanes.length = 0; e.plan.subtasks.forEach(add); }
    if (e.type === 'part') { add(e.sub); say('part', { lane: e.sub.id }); }
    if (e.type === 'changed') Object.assign(find(e.sub.id) ?? {}, { title: e.sub.title });
    if (e.type === 'handover' && find(e.lane)) say('agent', { lane: e.lane, agent: e.agent });
    if (e.type === 'lane' && find(e.id)) say(e.state === 'working' ? 'start' : ['done', 'no-changes'].includes(e.state) ? (supervise ? 'made' : 'done') : 'fail', { lane: e.id });
    if (e.type === 'review' && e.supervisor && e.state === 'done' && find(e.lane)) say(e.verdict === 'good' ? 'done' : 'back', { lane: e.lane });
    if (e.type === 'commit' && find(e.lane)) say('commit', { lane: e.lane, agent: e.agent, text: e.subject, files: e.files.length, add: e.files.reduce((n, f) => n + f.add, 0), del: e.files.reduce((n, f) => n + f.del, 0) });
    if (e.type === 'duel' && e.state !== 'running') say('duel', { hit: e.state === 'hit' });
    if (e.type === 'usage') say('tokens', { n: (e.input ?? 0) + (e.output ?? 0) });
    if (e.type === 'status' && ['merged', 'kept', 'reported', 'failed', 'conflict', 'stopped'].includes(e.status)) end = e.status;
    if (e.type === 'status' && e.status === 'merged') say('merged');
  }
  // Each pause counts for at most a little, and then everything is fitted into the film.
  let at = 0;
  for (const [i, s] of scenes.entries()) { const gap = i ? Math.max(0, s.t - scenes[i - 1].t) : 0; at += s.what === 'tokens' ? 0 : 0.15 + Math.min(1.2, Math.sqrt(gap / 60000)); s.at = at; }
  const length = Math.min(seconds, Math.max(8, at)), k = at ? length / at : 1;
  for (const s of scenes) s.at = 2.2 + s.at * k;
  for (const l of lanes) if (scenes.some((s) => s.lane === l.id && s.what === 'start')) worked.push(l);
  return { title, lanes: worked.slice(-10), scenes, end, took: (last ?? 0) - (first ?? 0), length: length + 2.2 + 4.5 };
}

/** Shows a film in a canvas. Returns { canvas, play(from), stop(), film, onTime }. `plainTitles` hides what the task is about. */
export function player(events, { nameOf, plainTitles = () => false }) {
  const film = makeFilm(events), canvas = document.createElement('canvas'), g = canvas.getContext('2d');
  canvas.width = W; canvas.height = H;
  const tones = new Map(), tone = (a) => { if (!tones.has(a)) tones.set(a, a === 'claude' ? TONES[0] : a === 'codex' ? TONES[1] : TONES[2 + (tones.size % 4)]); return tones.get(a); };
  const logos = new Map(Object.entries(LOGOS).map(([id, shapes]) => [id, shapes.map((d) => new Path2D(d))]));
  const text = (t, x, y, size, color, o = {}) => { g.font = `${o.weight ?? 600} ${size}px ${FONT}`; g.fillStyle = color; g.textAlign = o.align ?? 'left'; g.textBaseline = 'middle'; let s = String(t); if (o.max) while (s.length > 1 && g.measureText(s).width > o.max) s = `${s.slice(0, s.endsWith('\u2026') ? -2 : -1).trimEnd()}\u2026`; g.fillText(s, x, y); };
  const box = (x, y, w, h, r, color) => { g.beginPath(); g.roundRect(x, y, w, h, r); g.fillStyle = color; g.fill(); };
  const logo = (a, x, y, size, alpha = 1) => {
    g.save(); g.globalAlpha *= alpha; box(x, y, size, size, size * 0.24, `${tone(a)}2e`);
    const key = [...logos.keys()].find((k) => a.startsWith(k)), shapes = logos.get(key);
    if (shapes) { g.translate(x + size * 0.22, y + size * 0.22); g.scale((size * 0.56) / 24, (size * 0.56) / 24); g.fillStyle = tone(a); for (const s of shapes) g.fill(s, 'evenodd'); } else text(nameOf(a)[0], x + size / 2, y + size / 2, size * 0.45, tone(a), { align: 'center' });
    g.restore();
  };
  const ease = (x) => 1 - (1 - Math.min(1, Math.max(0, x))) ** 3;

  function draw(t) {
    const past = film.scenes.filter((s) => s.at <= t), hide = plainTitles();
    g.fillStyle = '#151619'; g.fillRect(0, 0, W, H);
    const intro = ease(t / 0.9), n = film.lanes.length, top = 150, rowH = Math.min(86, (H - top - 120) / Math.max(1, n)), left = 380, right = W - 80, tail = film.length - 4.5;
    g.globalAlpha = intro;
    text(hide ? 'A task for the agents' : film.title, 64, 62, 34, '#f1f2f4', { max: W - 128 });
    const sum = (what, key) => past.filter((s) => s.what === what).reduce((a, s) => a + s[key], 0), commits = past.filter((s) => s.what === 'commit').length;
    text(`${commits} commit${commits === 1 ? '' : 's'}    +${sum('commit', 'add')} \u2212${sum('commit', 'del')}    ${short(sum('tokens', 'n'))} tokens`, 64, 106, 20, '#a3a8b2', { weight: 400 });
    const x = (at) => left + ((at - 2.2) / (tail - 2.2)) * (right - left);
    film.lanes.forEach((l, i) => {
      const mine = past.filter((s) => s.lane === l.id), start = mine.find((s) => s.what === 'start'), y = top + rowH * i + rowH / 2, tile = Math.min(46, rowH - 14);
      const agent = mine.findLast((s) => s.what === 'agent')?.agent ?? l.agent, state = mine.findLast((s) => ['start', 'made', 'done', 'back', 'fail'].includes(s.what)), age = state ? t - state.at : 0;
      const shake = state?.what === 'back' && age < 0.5 ? Math.sin(age * 60) * 5 * (1 - age * 2) : 0;
      g.globalAlpha = intro * (start ? 1 : 0.35);
      logo(agent, 64 + shake, y - tile / 2, tile);
      text(hide ? `Part ${i + 1}` : l.title, 64 + tile + 16 + shake, y - (rowH > 60 ? 10 : 0), 19, '#f1f2f4', { max: left - tile - 110 });
      if (rowH > 60) text(nameOf(agent), 64 + tile + 16 + shake, y + 15, 15, '#a3a8b2', { weight: 400 });
      g.globalAlpha = intro;
      g.fillStyle = '#2a2d31'; g.fillRect(left, y - 1, right - left, 2);
      if (!start) return;
      const stop = ['done', 'fail'].includes(state.what) ? state.at : Math.min(t, tail);
      g.fillStyle = `${tone(agent)}55`; g.beginPath(); g.roundRect(x(start.at), y - 5, Math.max(10, x(stop) - x(start.at)), 10, 5); g.fill();
      for (const s of mine) {
        const born = ease((t - s.at) / 0.35), px = x(s.at);
        if (s.what === 'commit') { g.fillStyle = tone(s.agent ?? agent); g.beginPath(); g.arc(px, y, 7 * born + (t - s.at < 0.35 ? 5 * (1 - born) : 0), 0, 7); g.fill(); }
        if (s.what === 'back') { g.strokeStyle = '#ff8f85'; g.lineWidth = 3; g.beginPath(); g.arc(px, y, 11 * born, 0, 7); g.stroke(); }
        if (s.what === 'agent') { g.fillStyle = tone(s.agent); g.fillRect(px - 1.5, y - 15 * born, 3, 30 * born); }
      }
      if (state.what === 'done') { const b = ease(age / 0.4); g.fillStyle = '#6fcf97'; g.beginPath(); g.arc(x(state.at) + 4, y, 13 * b, 0, 7); g.fill(); g.strokeStyle = '#151619'; g.lineWidth = 3; g.beginPath(); g.moveTo(x(state.at) - 2, y); g.lineTo(x(state.at) + 2.5, y + 4.5); g.lineTo(x(state.at) + 10, y - 4.5); g.stroke(); }
      else if (state.what !== 'fail') { g.fillStyle = tone(agent); g.globalAlpha = intro * (0.55 + 0.45 * Math.sin(t * 6)); g.beginPath(); g.arc(x(stop), y, 5, 0, 7); g.fill(); g.globalAlpha = intro; }
    });
    // One line says what just happened.
    const now = past.findLast((s) => s.what !== 'tokens'), who = now && film.lanes.find((l) => l.id === now.lane), name = who && (hide ? `Part ${film.lanes.indexOf(who) + 1}` : `\u201c${who.title}\u201d`);
    const says = now && { commit: hide ? 'A new commit' : now.text, start: name && `${name} begins`, made: name && `The supervisor looks at ${name}`, done: name && `${name} is finished`, back: name && `${name} is sent back for changes`, fail: name && `${name} did not finish`, agent: name && `${nameOf(now.agent ?? '')} takes over ${name}`, part: name && `New work: ${name}`, duel: now.hit ? 'The attacker found a fault' : 'The attacker could not break it', merged: 'Everything comes together' }[now.what];
    if (says) { g.globalAlpha = intro * ease((t - now.at) / 0.25); text(says, 64, H - 54, 24, '#f1f2f4', { max: W - 128, weight: 500 }); }
    g.globalAlpha = 1;
    const out = (t - tail - 0.6) / 0.9;
    if (out > 0) {
      const a = ease(out); g.globalAlpha = a * 0.94; g.fillStyle = '#151619'; g.fillRect(0, 0, W, H); g.globalAlpha = a;
      const agents = [...new Set([...film.lanes.map((l) => l.agent), ...film.scenes.filter((s) => s.what === 'agent').map((s) => s.agent)])].slice(0, 6), size = 72;
      agents.forEach((ag, i) => logo(ag, W / 2 + (i - agents.length / 2) * (size + 20) + 10, 170 - 20 * (1 - a), size));
      text({ merged: 'Finished and merged', kept: 'Finished', reported: 'Finished', failed: 'Not finished', conflict: 'Not finished', stopped: 'Stopped' }[film.end] ?? 'Still going', W / 2, 310, 54, '#f1f2f4', { align: 'center' });
      const all = (key) => film.scenes.filter((s) => s.what === 'commit').reduce((v, s) => v + s[key], 0);
      text(`${film.lanes.length} parts   \u00b7   ${film.scenes.filter((s) => s.what === 'commit').length} commits   \u00b7   +${all('add')} \u2212${all('del')} lines   \u00b7   ${span(film.took)}`, W / 2, 380, 26, '#a3a8b2', { align: 'center', weight: 400 });
      text('Made with Orchestrator', W / 2, 560, 22, '#f1f2f4', { align: 'center' }); text('github.com/0xAstaaa/Orchestrator', W / 2, 594, 18, '#a3a8b2', { align: 'center', weight: 400 });
      g.globalAlpha = 1;
    }
  }
  let frame = 0, began = 0, at = 0, me;
  const tick = () => { at = Math.min(film.length, (performance.now() - began) / 1000); draw(at); me.onTime?.(at); if (at < film.length) frame = requestAnimationFrame(tick); else { frame = 0; me.onEnd?.(); } };
  me = {
    canvas, film,
    play(from = at >= film.length ? 0 : at) { cancelAnimationFrame(frame); began = performance.now() - from * 1000; tick(); },
    stop() { cancelAnimationFrame(frame); frame = 0; },
    show(t) { me.stop(); at = t; draw(t); me.onTime?.(t); },
    get playing() { return frame !== 0; },
    /** Plays it once from the start and gives the video. */
    record() {
      const type = ['video/mp4;codecs=avc1.42E01F', 'video/webm;codecs=vp9', 'video/webm'].find((m) => window.MediaRecorder?.isTypeSupported(m));
      if (!type || !canvas.captureStream) return Promise.reject(new Error('This browser cannot make a video. Use Chrome or Edge.'));
      return new Promise((resolve, reject) => {
        const rec = new MediaRecorder(canvas.captureStream(30), { mimeType: type, videoBitsPerSecond: 6e6 }), parts = [], before = me.onEnd;
        rec.ondataavailable = (e) => { if (e.data.size) parts.push(e.data); };
        rec.onerror = () => reject(new Error('The video could not be made.'));
        rec.onstop = () => { me.onEnd = before; resolve({ blob: new Blob(parts, { type }), end: type.startsWith('video/mp4') ? 'mp4' : 'webm' }); };
        me.onEnd = () => setTimeout(() => rec.stop(), 200);
        me.cancel = () => { me.stop(); rec.onstop = null; if (rec.state !== 'inactive') rec.stop(); me.onEnd = before; reject(new Error('')); };
        rec.start(1000);
        me.play(0);
      });
    },
  };
  draw(0);
  return me;
}
