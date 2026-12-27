const main = document.getElementById('main');
let AGENTS = []; // ids from the config, in its order
let agentInfo = {}; // id -> { name, ok, problem, ... }
// Old tasks can name agents that are no longer in the config.
const NAMES = new Proxy({}, { get: (_, id) => agentInfo[id]?.name ?? (id ? String(id)[0].toUpperCase() + String(id).slice(1) : '') });
let state = { agents: [], problems: [], runs: [], projects: [] };
let book; // accounts, usage and models, as last read
let leave = () => {}; // tidies up the page being left

/* ---------- Building blocks ---------- */
const SVG = 'http://www.w3.org/2000/svg';
const svg = (tag, attrs = {}, ...children) => {
  const n = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) if (k.startsWith('on')) n.addEventListener(k.slice(2), v); else n.setAttribute(k, v);
  n.append(...children);
  return n;
};
const PATHS = {
  plus: 'M12 5v14M5 12h14', file: 'M7 3h7l4 4v14H7zM14 3v4h4', search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14M16 16l4 4', edit: 'M4 20h4L19 9l-4-4L4 16zM13 7l4 4',
  command: 'M4 6l6 6-6 6M12 18h8', problem: 'M12 4l9 16H3zM12 10v4M12 17v.01', check: 'M5 12.5l4.5 4.5L19 7.5', branch: 'M7 4v16M7 14c0-4 10-2 10-7M17 4.5v.01', folder: 'M3 6h6l2 2h10v11H3z',
  clock: 'M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16M12 8v4l3 2', close: 'M6 6l12 12M18 6L6 18', up: 'M12 19V5M6 11l6-6 6 6', down: 'M12 5v14M6 13l6 6 6-6', options: 'M4 8h10M18 8h2M4 16h2M10 16h10M16 6v4M8 14v4',
  theme: 'M12 4a8 8 0 1 0 0 16zM12 4a8 8 0 0 1 0 16', stop: 'M7 7h10v10H7z', team: 'M12 4a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5M12 9v5M5 19v-2.5a2.5 2.5 0 0 1 2.5-2.5h9a2.5 2.5 0 0 1 2.5 2.5V19', undo: 'M9 6L4 11l5 5M4 11h10a5 5 0 0 1 0 10h-3', clip: 'M19 11l-7.5 7.5a4.5 4.5 0 0 1-6.4-6.4L13 4.3a3 3 0 0 1 4.2 4.2l-7.7 7.7a1.5 1.5 0 0 1-2.1-2.1L14 7.500', bell: 'M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15zM10 20.5h4', play: 'M8 5l11 7-11 7z', skill: 'M5 4h11a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3zM5 17a3 3 0 0 1 3-3h11M9 8h6', send: 'M5 12h14M13 6l6 6-6 6', github: 'M7 4v16M7 6a2 2 0 1 0 0-.01M17 9v3c0 3-10 2-10 6M17 9a2 2 0 1 0 0-.01',
};
const icon = (name) => svg('svg', { class: 'icon', viewBox: '0 0 24 24', 'aria-hidden': 'true' }, svg('path', { d: PATHS[name] }));

/** Build an element. All text goes through textContent, because agents write some of it. */
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (k === 'data') Object.assign(node.dataset, v);
    else if (k in node) node[k] = v;
    else node.setAttribute(k, v);
  }
  node.append(...children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false));
  return node;
}
/** Text with `code` and **bold** shown as such. */
const rich = (text) => String(text).split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/).map((p, i) => (i % 2 ? el(p[0] === '`' ? 'code' : 'strong', {}, p.replace(/^(`|\*\*)|(`|\*\*)$/g, '')) : p));
const tokens = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n ?? 0));
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const duration = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor(s / 60) % 60}m`; };
const ago = (t) => { const m = Math.floor((Date.now() - t) / 60000); return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.floor(m / 60)} h ago` : new Date(t).toLocaleDateString([], { day: 'numeric', month: 'short' }); };
const base = (p) => String(p).split(/[\\/]/).filter(Boolean).at(-1) ?? p;
const resetText = (r) => (typeof r === 'number' ? new Date(r).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : r);
const counts = (f) => el('span', { className: 'counts' }, el('span', { className: 'good' }, `+${f.add}`), el('span', { className: 'bad' }, `\u2212${f.del}`));
const sum = (files) => files.reduce((a, f) => ({ add: a.add + f.add, del: a.del + f.del }), { add: 0, del: 0 });

async function api(path, body) {
  let res;
  try {
    res = await fetch(path, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
  } catch { throw new Error('Orchestrator is not running. Start it again, then reload this page.'); }
  const data = await res.json();
  if (!res.ok) throw new Error(data.error);
  return data;
}
let toastTimer;
function toast(message, ok) {
  const t = document.getElementById('toast');
  t.textContent = message;
  t.classList.toggle('ok', Boolean(ok));
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 8000);
}
const attempt = (fn) => async (...args) => { try { return await fn(...args); } catch (e) { toast(e.message); return undefined; } };

/** What a level of permissions means, as three short lines. */
const levelText = (l) => el('dl', { className: 'level small' }, [['Files', l.files], ['Commands', l.commands], ['Internet', l.internet]].map(([k, v]) => [el('dt', {}, k), el('dd', {}, v)]));
const levelName = (agent, id) => (agentInfo[agent]?.levels ?? []).find((l) => l.id === id)?.name ?? { safe: 'Safe', commands: 'Commands and internet', full: 'Full access', container: 'In a container' }[id];

/** A question in a dialog. Resolves to true, the typed text, { text, checked } when it has a checkbox, or null when cancelled. */
function dialog({ title, text, action, value, label, max = 40, check, link, options }) {
  return new Promise((resolve) => {
    const input = options ? el('select', { id: 'dialog-input' }, options.map(([v, name]) => el('option', { value: v }, name))) : label && el('input', { type: 'text', id: 'dialog-input', value: value ?? '', maxLength: max, required: true, spellcheck: false });
    const box = check && el('input', { type: 'checkbox' });
    let answer = null;
    const d = el('dialog', { onclose: () => { d.remove(); resolve(answer); }, 'aria-label': title },
      el('form', { method: 'dialog', onsubmit: () => { answer = box ? { text: input?.value, checked: box.checked } : input ? input.value : true; } }, el('h2', {}, title), text && el('p', { className: 'soft wrap' }, text),
        link && el('a', { href: link, target: '_blank', rel: 'noreferrer' }, link),
        input && el('div', { className: 'field' }, el('label', { htmlFor: 'dialog-input' }, label), input),
        box && el('label', { className: 'check' }, box, el('span', {}, check)),
        el('div', { className: 'row' }, el('button', { type: 'button', className: 'button', onclick: () => d.close() }, action ? 'Cancel' : 'Close'), action && el('button', { className: 'button main', type: 'submit' }, action))));
    document.body.append(d);
    d.showModal();
    if (!options) input?.select();
  });
}

/* ---------- Changes ---------- */
function parseDiff(text) {
  return text.split(/^(?=diff --git )/m).filter((p) => p.startsWith('diff --git ')).map((part) => {
    const lines = part.replace(/\n$/, '').split('\n');
    const file = { path: lines[0].match(/ b\/(.*)$/)?.[1] ?? lines[0], add: 0, del: 0, rows: [] };
    let a = 0, b = 0, inside = false;
    for (const l of lines) {
      const h = l.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/);
      if (h) { a = Number(h[1]); b = Number(h[2]); inside = true; file.rows.push(['hunk', '', '', `Line ${b}${h[3] ? `, ${h[3].trim()}` : ''}`]); }
      else if (!inside) { if (l.startsWith('Binary')) file.rows.push(['hunk', '', '', 'This is not a text file.']); }
      else if (l[0] === '+') { file.add++; file.rows.push(['add', '', b++, l.slice(1)]); }
      else if (l[0] === '-') { file.del++; file.rows.push(['del', a++, '', l.slice(1)]); }
      else if (l[0] === ' ') file.rows.push(['', a++, b++, l.slice(1)]);
    }
    return file;
  });
}
function codeRows(file) {
  const LIMIT = 1500;
  const row = ([kind, a, b, text]) => (kind === 'hunk' ? el('div', { className: 'hunk' }, text) : el('div', { className: kind }, el('span', {}, a), el('span', {}, b), `${kind === 'add' ? '+' : kind === 'del' ? '\u2212' : ' '} ${text}`));
  const box = el('div', { className: 'code' }, file.rows.slice(0, LIMIT).map(row));
  if (file.rows.length > LIMIT) {
    const more = el('button', { type: 'button', className: 'button', onclick: () => { more.remove(); box.append(...file.rows.slice(LIMIT).map(row)); } }, `Show ${file.rows.length - LIMIT} more lines`);
    return [box, more];
  }
  return [box];
}
/** File list on one side, the chosen file on the other. */
function changesView(diff) {
  const files = parseDiff(diff.text);
  if (!files.length) return el('p', { className: 'empty' }, 'No text changes to show.');
  const code = el('div', { className: 'sheet-code', tabIndex: 0, 'aria-label': 'Changed lines' });
  const show = (i) => {
    list.querySelectorAll('button').forEach((b, j) => b.setAttribute('aria-current', String(i === j)));
    code.replaceChildren(el('h3', {}, files[i].path), ...codeRows(files[i]));
    code.scrollTo(0, 0);
  };
  const list = el('nav', { 'aria-label': 'Changed files' }, files.map((f, i) => {
    const dir = f.path.split('/').slice(0, -1).join('/');
    return el('button', { type: 'button', title: f.path, onclick: () => show(i) }, el('span', { className: 'clip' }, base(f.path)), counts(f), dir && el('span', { className: 'dir small soft clip' }, dir));
  }), diff.cut && el('p', { className: 'small soft' }, 'Cut short because it is very long.'));
  show(0);
  return el('div', { className: 'changes' }, list, code);
}
const getDiff = (runId, from, to) => api(`/api/runs/${runId}/diff?from=${from}&to=${to}`);

const openCommit = attempt(async (runId, c) => {
  const body = el('div', { className: 'empty' }, el('span', { className: 'loading' }));
  const d = el('dialog', { className: `drawer ${tone(c.agent)}`, 'aria-label': c.subject, onclose: () => d.remove(), onclick: (e) => { if (e.target === d) d.close(); } },
    el('header', {}, el('h2', {}, c.subject), el('button', { type: 'button', className: 'icon-button', 'aria-label': 'Close', onclick: () => d.close() }, icon('close')),
      c.body && el('p', { className: 'wrap' }, rich(c.body)), el('p', { className: 'small soft' }, `${NAMES[c.agent]}, ${new Date(c.t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}, commit ${c.hash.slice(0, 8)}`)), body);
  document.body.append(d);
  d.showModal();
  try { body.replaceWith(changesView(await getDiff(runId, c.parent, c.hash))); } catch (e) { d.close(); throw e; }
});

/* ---------- Side ---------- */
const STATUS = {
  planning: 'Planning', 'approve-plan': 'Needs you', working: 'Building', testing: 'Testing', reviewing: 'Cross-checking', fixing: 'Fixing', combining: 'Combining', 'approve-pick': 'Needs you', 'approve-merge': 'Needs you',
  merged: 'Merged', kept: 'Kept separate', undone: 'Merge undone', reported: 'Finished with a report', declined: 'Cancelled', failed: 'Failed', conflict: 'Work clashed', stopped: 'Stopped', interrupted: 'Interrupted', planned: 'Planned only',
};
const RUNNING = ['planning', 'approve-plan', 'working', 'testing', 'reviewing', 'fixing', 'combining', 'approve-pick', 'approve-merge'];
const dotOf = (s) => (s.startsWith('approve') ? 'ask' : RUNNING.includes(s) ? 'live' : ['merged', 'reported'].includes(s) ? 'good' : ['failed', 'conflict'].includes(s) ? 'bad' : 'off');

const COLORS = [['#b34d12', '#f08a4b'], ['#1763b5', '#5aa7f5'], ['#0c766b', '#45c4b4'], ['#a02c6d', '#f07ab8'], ['#6d6200', '#d3c443'], ['#93372f', '#f58f84'], ['#37691f', '#93cd6c'], ['#51606f', '#adbccb']];
const toned = new Map();
/** The class that gives an agent its colour. Claude and Codex keep theirs; others get the next free one, or their own from the config. */
function tone(id) {
  const color = agentInfo[id]?.color, key = color ?? '';
  if (id && toned.get(id) !== key) {
    const taken = { claude: 0, codex: 1 }, rest = AGENTS.filter((a) => !(a in taken)), at = taken[id] ?? 2 + (Math.max(0, rest.indexOf(id)) % (COLORS.length - 2));
    const [light, dark] = color ? [`color-mix(in oklab, ${color}, black 25%)`, `color-mix(in oklab, ${color}, white 25%)`] : COLORS[at];
    document.styleSheets[0].insertRule(`.agent-${CSS.escape(id)} { --agent: light-dark(${light}, ${dark}); }`, document.styleSheets[0].cssRules.length);
    toned.set(id, key);
  }
  return `agent-${id}`;
}
async function look() {
  const before = new Map(state.runs.map((r) => [r.id, r]));
  state = await api('/api/state');
  const was = JSON.stringify(agentInfo);
  AGENTS = state.agents.map((a) => a.id);
  agentInfo = Object.fromEntries(state.agents.map((a) => [a.id, a]));
  if (JSON.stringify(agentInfo) !== was && book) loadBook();
  for (const r of state.runs) if (before.has(r.id)) tell(before.get(r.id), r);
  drawSide();
}
const refresh = attempt(look);
/** A Windows notification when a task needs the user and they are not looking at it. */
function tell(was, r) {
  if (localStorage.getItem('notify') !== 'on' || !('Notification' in window) || Notification.permission !== 'granted') return;
  const text = r.asking && r.asking !== was.asking ? { git: 'Your project needs a decision', plan: 'The plan is ready for you', merge: 'The result is ready for you', pick: 'The versions are ready to compare', limit: 'A usage limit was reached', unfinished: 'A part of the task is not finished', budget: 'The token limit is reached', rejected: 'The supervisor does not accept a part', rounds: 'The supervisor wants to go on' }[r.asking]
    : r.status !== was.status ? { failed: 'The task failed', conflict: 'The agents\u2019 work clashed' }[r.status] : null;
  if (!text || (!document.hidden && document.hasFocus() && location.hash === `#run/${r.id}`)) return;
  const n = new Notification(text, { body: r.task.slice(0, 140), tag: r.id, icon: '/icon.svg' });
  n.onclick = () => { window.focus(); location.hash = `run/${r.id}`; n.close(); };
}
let sideShown;
function drawSide() {
  const now = JSON.stringify([state.runs, state.queue, location.hash, Math.floor(Date.now() / 60000)]);
  if (now === sideShown) return; // redrawing would take the keyboard focus away
  sideShown = now;
  const page = (link, hash) => { if (location.hash === hash) link.setAttribute('aria-current', 'page'); else link.removeAttribute('aria-current'); };
  page(document.getElementById('skills-link'), '#skills');
  page(document.getElementById('usage'), '#accounts');
  const here = location.hash.replace('#run/', '');
  const waits = (state.queue ?? []).map((q) => el('li', { className: 'waits' }, el('span', { className: 'clip', title: q.task }, q.task), el('span', { className: `small clip ${q.problem ? 'bad' : 'soft'}`, title: q.problem ?? q.root }, q.problem ?? `Waiting for ${base(q.root)}`),
    el('span', { className: 'row small' }, el('button', { type: 'button', className: 'link', 'aria-label': `Start now: ${q.task}`, onclick: attempt(async () => { try { location.hash = `run/${(await api(`/api/queue/${q.id}/start`, {})).id}`; } finally { refresh(); } }) }, 'Start now'),
      el('button', { type: 'button', className: 'link', 'aria-label': `Remove from the queue: ${q.task}`, onclick: attempt(async () => { await api(`/api/queue/${q.id}/remove`, {}); refresh(); }) }, 'Remove'))));
  document.getElementById('runs').replaceChildren(...waits, ...(state.runs.length ? state.runs.map((r) => el('li', {},
    el('a', { href: `#run/${r.id}`, title: r.task, 'aria-current': r.id === here ? 'page' : null },
      el('span', { className: 'dot', data: { s: r.asking ? 'ask' : dotOf(r.status) } }), el('span', { className: 'clip' }, r.task),
      el('span', { className: `small clip ${r.asking ? '' : 'soft'}` }, `${r.asking ? 'Needs you' : STATUS[r.status] ?? r.status}, ${base(r.root)}, ${ago(r.created)}`)))) : [el('li', { className: 'small soft empty' }, 'Your tasks appear here.')]));
}
const busiest = (a) => [...(a?.status?.windows ?? [])].sort((x, y) => y.used - x.used)[0];
function meter(w, label) {
  const fill = el('i');
  fill.style.width = `${Math.min(100, Math.max(0, w.used))}%`;
  return el('div', { className: `meter ${w.used >= 100 ? 'full' : ''}`, role: 'meter', 'aria-label': label, 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': Math.round(w.used) }, fill);
}
const useText = (a) => {
  if (!a?.status) return 'Checking';
  if (!a.status.signedIn) return a.status.missing ? 'Not installed' : a.status.needsKey ? 'Needs a key' : 'Not signed in';
  if (a.status.noModel) return 'Choose a model';
  const w = busiest(a);
  return !w ? 'Ready' : w.used >= 100 ? 'Limit reached' : `${Math.round(w.used)}% used`;
};
const lastAccount = (agent) => { const mine = (book?.accounts ?? []).filter((a) => a.agent === agent); return mine.find((a) => a.id === book.last.accounts?.[agent]) ?? mine[0]; };
let bookTimer;
const watchers = new Set();
/** Keeps usage fresh for the side bar and any page showing it. */
async function loadBook(force) {
  clearTimeout(bookTimer);
  let wait = 60000;
  try {
    book = await api(`/api/accounts${force ? '?refresh=1' : ''}`);
    if (book.accounts.some((a) => a.checking)) wait = 1000;
    document.getElementById('usage').replaceChildren(...AGENTS.map((agent) => {
      const a = lastAccount(agent), w = busiest(a);
      return el('div', { className: `small ${tone(agent)}` }, el('div', { className: 'usage-top' }, el('strong', {}, NAMES[agent]), el('span', { className: 'soft' }, useText(a))), (w || agentInfo[agent]?.hasAccounts) && meter(w ?? { used: 0 }, `${NAMES[agent]} usage`));
    }));
    for (const w of watchers) w();
  } catch { /* shown by whatever the user does next */ }
  bookTimer = setTimeout(loadBook, wait);
}

/* ---------- Skills ---------- */
/** A searchable list of skills with a checkbox each. `chosen` is a Set that it changes. */
function skillPicker(chosen, changed) {
  let skills = [];
  const find = el('input', { type: 'text', placeholder: 'Search skills', 'aria-label': 'Search skills', oninput: () => draw() });
  const list = el('div', { className: 'folders skill-list' });
  const draw = () => {
    const words = find.value.toLowerCase().split(/\s+/).filter(Boolean);
    const hits = skills.filter((s) => words.every((w) => `${s.name} ${s.description}`.toLowerCase().includes(w))).sort((a, b) => chosen.has(b.id) - chosen.has(a.id));
    list.replaceChildren(...(hits.length ? hits.map((s) => el('label', { className: 'check', title: s.description }, el('input', { type: 'checkbox', checked: chosen.has(s.id), onchange: (e) => { if (e.target.checked) chosen.add(s.id); else chosen.delete(s.id); changed(); } }),
      el('span', { className: 'clip' }, s.name, el('span', { className: 'small soft' }, ` ${s.from}`)))) : [el('p', { className: 'small soft' }, skills.length ? 'No skill matches.' : 'No skills yet.')]));
  };
  return { parts: [find, list], load: async (folder) => { ({ skills } = await api(`/api/skills?folder=${encodeURIComponent(folder ?? '')}`)); draw(); } };
}

/** Write or change one of the user's own skills. */
async function editSkill(id) {
  const old = id ? await api(`/api/skills/${id}`) : {};
  return new Promise((resolve) => {
    const name = el('input', { type: 'text', id: 'skill-name', maxLength: 60, value: old.name ?? '', placeholder: 'our-style' });
    const about = el('input', { type: 'text', id: 'skill-about', maxLength: 500, value: old.description ?? '', placeholder: 'For every web page we make' });
    const text = el('textarea', { id: 'skill-text', className: 'skill-text', value: (old.text ?? '').trim(), placeholder: 'Write it as you would explain it to a new colleague. For example:\n\n- Use plain CSS, no frameworks.\n- Every button says what it does.' });
    const problem = el('p', { className: 'bad small', role: 'alert' });
    let saved = false;
    const field = (label, input) => el('div', { className: 'field' }, el('label', { htmlFor: input.id }, label), input);
    const d = el('dialog', { className: 'wide', 'aria-label': id ? 'Change skill' : 'New skill', onclose: () => { d.remove(); resolve(saved); } }, el('form', { noValidate: true, onsubmit: async (e) => {
      e.preventDefault();
      try { await api('/api/skills', { id, name: name.value, description: about.value, text: text.value }); saved = true; d.close(); } catch (err) { problem.textContent = err.message; }
    } }, el('h2', {}, id ? `Change ${old.name}` : 'New skill'), field('Name', name), field('When to use it', about), field('Instructions', text), problem,
    el('div', { className: 'row' }, el('button', { type: 'button', className: 'button', onclick: () => d.close() }, 'Cancel'), el('button', { type: 'submit', className: 'button main' }, 'Save skill'))));
    document.body.append(d);
    d.showModal();
  });
}

function showSkills() {
  document.title = 'Skills, Orchestrator';
  let skills = [], gone = false;
  const find = el('input', { type: 'text', placeholder: 'Search skills', 'aria-label': 'Search skills', oninput: () => draw() });
  const list = el('div', { className: 'skills' });
  const load = attempt(async () => { ({ skills } = await api('/api/skills')); if (!gone) draw(); });
  const change = (id) => attempt(async () => { if (await editSkill(id)) load(); });
  const draw = () => {
    const words = find.value.toLowerCase().split(/\s+/).filter(Boolean);
    const hits = skills.filter((s) => words.every((w) => `${s.name} ${s.description}`.toLowerCase().includes(w)));
    const groups = [['Yours', 'Your own'], ...[...new Set(skills.map((s) => s.from))].filter((f) => f !== 'Yours').map((f) => [f, f === 'Shared' ? 'Shared by several agents' : f === 'Claude plugins' ? 'From Claude plugins' : `Installed for ${f}`])];
    list.replaceChildren(...groups.flatMap(([from, title]) => {
      const mine = hits.filter((s) => s.from === from);
      if (!mine.length && (from !== 'Yours' || words.length)) return [];
      return [el('section', {}, el('h2', {}, title), mine.length ? el('ul', {}, mine.map((s) => el('li', {}, el('div', {}, el('h3', {}, s.name), el('details', { className: 'small soft' }, el('summary', { className: 'clip' }, s.description || 'No description'), el('p', { className: 'wrap' }, s.description))),
        from === 'Yours' && el('div', { className: 'row small' }, el('button', { type: 'button', className: 'link', 'aria-label': `Change ${s.name}`, onclick: change(s.id) }, 'Change'),
          el('button', { type: 'button', className: 'link', 'aria-label': `Delete ${s.name}`, onclick: attempt(async () => { if (await dialog({ title: `Delete ${s.name}?`, text: 'This deletes the skill and its files from this computer.', action: 'Delete skill' })) { await api(`/api/skills/${s.id}/remove`, {}); load(); } }) }, 'Delete')))))
        : el('p', { className: 'soft' }, 'Write down how you like things done once, and every agent can follow it.'))];
    }));
    if (words.length && !hits.length) list.replaceChildren(el('p', { className: 'soft' }, 'No skill matches.'));
  };
  main.replaceChildren(el('div', { className: 'page' }, el('header', {}, el('div', {}, el('h1', {}, 'Skills'), el('p', { className: 'soft' }, 'A skill is a set of instructions for one kind of work. Every agent can use every skill, no matter which agent it was installed for. New ones appear here by themselves.')),
    el('button', { type: 'button', className: 'button main', onclick: change() }, icon('plus'), 'New skill')), find, list));
  leave = () => { gone = true; };
  load();
}

/* ---------- New task ---------- */
const IDEAS = ['Build a to-do list web page with add, delete and a done filter', 'Read this project and write a clear README', 'Find untested code here and add tests for it'];
const EFFORTS = [['', 'Default'], ['low', 'Low'], ['medium', 'Medium'], ['high', 'High'], ['xhigh', 'Extra high'], ['max', 'Maximum'], ['ultra', 'Ultra'], ['persistent', 'Persistent']];
const effortName = (e) => EFFORTS.find(([v]) => v === e)?.[1] ?? e;

/**
 * Files for a task: a button to choose them, and pasting or dropping them on `target`.
 * Returns { button, list, ids() }.
 */
function attachments(target) {
  const files = [], list = el('ul', { className: 'attached', hidden: true });
  const input = el('input', { type: 'file', multiple: true, hidden: true, onchange: () => { add([...input.files]); input.value = ''; } });
  const draw = () => {
    list.hidden = !files.length;
    list.replaceChildren(...files.map((f) => el('li', {}, f.url ? el('img', { src: f.url, alt: '' }) : icon('file'), el('span', { className: 'clip small' }, f.id ? f.name : `Adding ${f.name}`),
      el('button', { type: 'button', className: 'icon-button', 'aria-label': `Remove ${f.name}`, onclick: () => { files.splice(files.indexOf(f), 1); draw(); } }, icon('close')))));
  };
  const add = (chosen) => chosen.forEach(async (file) => {
    if (files.length >= 10) { toast('A task can have up to 10 files.'); return; }
    if (file.size > 20 * 1024 * 1024) { toast(`${file.name} is larger than 20 MB.`); return; }
    const f = { name: file.name || 'image.png' };
    files.push(f);
    draw();
    try {
      const url = await new Promise((resolve, reject) => { const r = new FileReader(); r.onload = () => resolve(r.result); r.onerror = () => reject(new Error(`${f.name} could not be read.`)); r.readAsDataURL(file); });
      if (/^image\/(png|jpeg|gif|webp)$/.test(file.type)) f.url = url;
      Object.assign(f, await api('/api/files', { name: f.name, data: url.slice(url.indexOf(',') + 1) }));
    } catch (e) { files.splice(files.indexOf(f), 1); toast(e.message); }
    draw();
  });
  target.addEventListener('paste', (e) => { if (e.clipboardData.files.length) { e.preventDefault(); add([...e.clipboardData.files]); } });
  target.addEventListener('dragover', (e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); target.classList.add('drop'); } });
  target.addEventListener('dragleave', () => target.classList.remove('drop'));
  target.addEventListener('drop', (e) => { target.classList.remove('drop'); if (e.dataTransfer.files.length) { e.preventDefault(); add([...e.dataTransfer.files]); } });
  return { button: el('button', { type: 'button', className: 'icon-button clip-button', title: 'Attach files. You can also paste or drop them.', 'aria-label': 'Attach files', onclick: () => input.click() }, icon('clip'), input), list,
    ids: () => { if (files.some((f) => !f.id)) throw new Error('Wait until every file is added.'); return files.map((f) => f.id); } };
}

function showForm() {
  document.title = 'New task, Orchestrator';
  let agreed, checking = 0, typing;
  const problem = el('p', { className: 'bad', role: 'alert' });
  const task = el('textarea', { id: 'task', 'aria-label': 'Task', placeholder: 'Describe what to build or change. Your agents will split it and work side by side.', onkeydown: (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); form.requestSubmit(); } } });

  // A small button that opens a panel; Escape or a click elsewhere closes it.
  const panels = [];
  const pick = (label, name, className, ...content) => {
    const pop = el('div', { className: `pop ${className ?? ''}`, hidden: true, role: 'group', 'aria-label': name }, content);
    const chip = el('button', { type: 'button', className: 'chip', 'aria-expanded': 'false', 'aria-label': name, onclick: () => toggle(pop.hidden) }, label);
    const toggle = (open) => {
      if (open) panels.forEach((p) => p.toggle(false));
      pop.hidden = !open;
      chip.setAttribute('aria-expanded', String(open));
      if (open) { const over = pop.getBoundingClientRect().right - innerWidth + 16; pop.style.left = ''; if (over > 0) pop.style.left = `${-over}px`; pop.querySelector('input, select, button')?.focus(); }
    };
    const box = el('div', { className: 'pick' }, chip, pop);
    panels.push({ box, pop, chip, toggle });
    return { box, toggle };
  };
  const outside = (e) => { for (const p of panels) if (!p.pop.hidden && !p.box.contains(e.target) && e.target.isConnected) p.toggle(false); };
  const escape = (e) => { if (e.key === 'Escape') for (const p of panels) if (!p.pop.hidden) { p.toggle(false); p.chip.focus(); } };
  document.addEventListener('pointerdown', outside);
  document.addEventListener('keydown', escape);

  /* Skills */
  const chosenSkills = new Set(), autoSkills = el('input', { type: 'checkbox', checked: true, onchange: () => drawSkills() }), skillLabel = el('span', {}, 'Skills');
  const drawSkills = () => { skillLabel.textContent = [chosenSkills.size ? plural(chosenSkills.size, 'skill') : '', autoSkills.checked ? 'auto' : ''].filter(Boolean).join(' + ').replace(/^auto$/, 'Skills: auto') || 'Skills'; };
  const skillBox = skillPicker(chosenSkills, drawSkills);
  const skillPick = pick([icon('skill'), skillLabel], 'Skills', 'wide', el('label', { className: 'check' }, autoSkills, el('span', {}, 'Use all my skills where they fit', el('span', { className: 'small soft block' }, 'The planner picks from every skill on this computer. Or choose below which ones must be used.'))), skillBox.parts, el('a', { className: 'small', href: '#skills' }, 'Write your own skill'));

  /* Folder */
  const folder = el('input', { id: 'folder', type: 'text', placeholder: 'C:\\Users\\you\\my-project', spellcheck: false, value: state.projects[0] ?? '' });
  const folderLabel = el('span', { className: 'clip' });
  const notice = el('p', { className: 'notice small soft', 'aria-live': 'polite' });
  const list = el('div', { className: 'folders', hidden: true });
  const inspect = async () => {
    const turn = ++checking, value = folder.value.trim();
    agreed = undefined;
    folderLabel.textContent = value ? base(value) : 'Choose a folder';
    skillBox.load(value).catch(() => {});
    notice.className = 'notice small soft';
    if (!value) { notice.textContent = 'Any project folder works, even an empty one. Git is set up for you.'; return; }
    try {
      const f = await api(`/api/inspect?path=${encodeURIComponent(value)}`);
      if (turn !== checking) return;
      agreed = f.state;
      const outer = f.root.toLowerCase() !== value.replace(/[\\/]+$/, '').replaceAll('/', '\\').toLowerCase() ? `Part of the project ${f.root}. ` : '';
      notice.textContent = outer + ({
        ready: `${base(f.root)} is ready. Work starts from the branch ${f.branch}.`,
        new: `${base(f.root)} has no git yet. It is set up once you accept the plan, with a first commit of your files.`,
        empty: `${base(f.root)} has no commits yet. A first one is made once you accept the plan.`,
        unsaved: `${plural(f.count, 'unsaved change')} in ${base(f.root)} will be committed first, once you accept the plan: ${f.changes.slice(0, 4).join(', ')}${f.count > 4 ? ' and more' : ''}.`,
      })[f.state];
    } catch (e) { if (turn === checking) { notice.className = 'notice small bad'; notice.textContent = e.message; } }
  };
  folder.addEventListener('input', () => { clearTimeout(typing); typing = setTimeout(inspect, 350); });
  const choose = (p) => { folder.value = p; list.hidden = true; folderPick.toggle(false); inspect(); drawGo(); };
  const browse = attempt(async (path) => {
    const f = await api(`/api/folders?path=${encodeURIComponent(path)}`);
    list.hidden = false;
    list.replaceChildren(
      f.path && el('button', { type: 'button', onclick: () => choose(f.path) }, icon('check'), el('strong', {}, `Use ${base(f.path)}`)),
      f.parent && el('button', { type: 'button', onclick: () => browse(f.parent) }, icon('up'), 'Up one level'),
      ...f.folders.map((d) => el('button', { type: 'button', onclick: () => browse(d.path) }, icon('folder'), d.name)));
    list.replaceChildren(...[...list.childNodes].filter((n) => n.nodeType === 1));
    list.scrollTop = 0;
    list.querySelector('button')?.focus();
  });
  const folderPick = pick([icon('folder'), folderLabel], 'Project folder', 'wide',
    el('div', { className: 'field' }, el('label', { htmlFor: 'folder' }, 'Project folder'), folder),
    state.projects.length > 0 && el('div', { className: 'folders' }, state.projects.map((p) => el('button', { type: 'button', title: p, onclick: () => choose(p) }, icon('clock'), base(p)))),
    el('button', { type: 'button', className: 'button', onclick: () => browse(folder.value.trim()) }, icon('folder'), 'Browse this computer'), list);

  /* Each agent: take part or not, account, model and effort */
  let picks = {}, built = [], first = true;
  const agentBox = el('div', { className: 'agent-picks' });
  const leftOut = new Set(JSON.parse(localStorage.getItem('left out') ?? '[]'));
  const OTHER = ' other';
  function buildPicks() {
    for (const a of built) panels.splice(panels.findIndex((p) => p.box === picks[a].box), 1);
    picks = {};
    built = [...AGENTS];
    for (const agent of built) {
      const p = picks[agent] = { on: el('input', { type: 'checkbox', checked: !leftOut.has(agent) }), account: el('select', { id: `${agent}-account` }), model: el('select', { id: `${agent}-model` }), effort: el('select', { id: `${agent}-effort` }), level: el('select', { id: `${agent}-level` }), means: el('div'), label: el('span', { className: 'clip' }), use: el('p', { className: 'small soft' }) };
      const field = (key, name) => el('div', { className: 'field' }, el('label', { htmlFor: `${agent}-${key}` }, name), p[key]);
      p.draw = () => {
        const text = (s) => s.selectedOptions[0]?.textContent, info = agentInfo[agent], off = !p.on.checked || info?.ok === false && !info.checking;
        p.label.replaceChildren(el('b', {}, NAMES[agent]), off ? (p.on.checked ? ' not ready' : ' off') : ` ${p.model.value ? text(p.model) : book?.accounts.find((x) => x.id === p.account.value)?.status?.noModel ? 'needs a model' : 'default'}${p.effort.value ? `, ${text(p.effort).toLowerCase()}` : ''}`, !off && p.level.value && !['safe', 'container'].includes(p.level.value) ? el('span', { className: p.level.value === 'full' || agent !== 'codex' ? 'risky' : '' }, `, ${text(p.level).toLowerCase()}`) : '');
        const l = info?.levels?.find((x) => x.id === p.level.value);
        p.means.replaceChildren(...(l ? [levelText(l)] : []));
        p.box.classList.toggle('off', off);
        const a = book?.accounts.find((x) => x.id === p.account.value);
        p.use.textContent = info?.problem ? `${info.problem[0].toUpperCase()}${info.problem.slice(1)}.` : a?.status?.noModel && !p.model.value ? `${a.status.problem.replace(' when you start a task', ' below')}` : a ? `${a.name}: ${useText(a).toLowerCase()}` : '';
      };
      p.box = pick(p.label, `${NAMES[agent]} settings`, '', el('label', { className: 'check' }, p.on, el('span', {}, `Use ${NAMES[agent]} in this task`)), field('account', 'Account'), p.use, field('model', 'Model'), field('effort', 'Thinking effort'), field('level', 'Permissions in this task'), p.means, el('a', { className: 'small', href: '#accounts' }, 'Manage agents')).box;
      // Every task starts from the agent's own setting. More than that is never remembered.
      p.level.append(...(agentInfo[agent]?.levels ?? []).map((l) => el('option', { value: l.id }, l.name)));
      p.level.value = p.own = agentInfo[agent]?.level;
      p.level.disabled = p.level.options.length < 2;
      p.box.classList.add(tone(agent));
      p.on.addEventListener('change', () => { if (p.on.checked) leftOut.delete(agent); else leftOut.add(agent); localStorage.setItem('left out', JSON.stringify([...leftOut])); p.draw(); });
      p.model.addEventListener('focus', () => { p.before = p.model.value; });
      p.model.addEventListener('change', async () => {
        if (p.model.value === OTHER) {
          const name = (await dialog({ title: `Another ${NAMES[agent]} model`, text: 'Type its name exactly as the agent knows it.', label: 'Model', max: 120, action: 'Use this model' }))?.trim();
          if (name) p.model.prepend(el('option', { value: name }, name));
          p.model.value = name || p.before || '';
        }
        p.before = p.model.value;
        p.model.blur();
        drawEffort(agent);
        p.draw();
      });
      for (const s of [p.account, p.effort, p.level]) s.addEventListener('change', p.draw);
    }
    agentBox.replaceChildren(...built.map((a) => picks[a].box));
    const plans = AGENTS.filter((a) => agentInfo[a].canPlan), old = planner.value;
    planner.replaceChildren(el('option', { value: '' }, 'Automatic'), ...plans.map((a) => el('option', { value: a }, NAMES[a])));
    planner.value = plans.includes(old) ? old : '';
  }
  /** The levels the chosen model offers; with the default model, every level any of them has. */
  const drawEffort = (agent) => {
    const p = picks[agent], models = book?.models[agent] ?? [], one = models.find((m) => m.id === p.model.value);
    const levels = one ? one.efforts ?? [] : [...new Set(models.flatMap((m) => m.efforts ?? []))];
    fill(p.effort, [['', 'Default'], ...(levels.length ? levels : agentInfo[agent]?.hasAccounts ? ['low', 'medium', 'high'] : []).map((e) => [e, effortName(e)])], book?.last.efforts?.[agent], one && levels);
    p.effort.closest('.field').hidden = p.effort.options.length < 2;
  };
  const fill = (select, options, value, only) => {
    if (document.activeElement === select) return;
    let keep = first ? value ?? '' : select.value;
    if (only && !only.includes(keep)) keep = '';
    if (keep && !options.some(([v]) => v === keep)) options = [...options, [keep, keep]];
    select.replaceChildren(...options.map(([v, text]) => el('option', { value: v }, text)));
    select.value = keep;
  };
  const drawPicks = () => {
    if (!book) return;
    drawGo();
    if (built.join() !== AGENTS.join() || built.some((a) => picks[a].own !== agentInfo[a].level)) { const chosen = built.length > 0; buildPicks(); if (chosen) first = true; }
    for (const agent of built) {
      const p = picks[agent];
      fill(p.account, book.accounts.filter((a) => a.agent === agent).map((a) => [a.id, a.name]), lastAccount(agent)?.id);
      p.account.closest('.field').hidden = p.account.options.length < 2;
      fill(p.model, [['', 'Default'], ...(book.models[agent] ?? []).map((m) => [m.id, m.name]), [OTHER, 'Another model']], book.last.models?.[agent]);
      drawEffort(agent);
      p.draw();
    }
    if (first) {
      const l = book.last;
      review.checked = Boolean(l.review); fix.checked = l.fix !== false; auto.checked = Boolean(l.auto); autoMerge.checked = Boolean(l.autoMerge); findTests.checked = l.findTests !== false; limit.value = l.maxTokens ? String(l.maxTokens / 1e6) : ''; autoSkills.checked = l.autoSkills !== false;
      for (const id of l.skills ?? []) chosenSkills.add(id);
      drawSkills(); drawOptions(); skillBox.load(folder.value.trim()).catch(() => {});
    }
    first = false;
  };
  watchers.add(drawPicks);

  /* Options */
  const review = el('input', { type: 'checkbox' }), fix = el('input', { type: 'checkbox', checked: true }), auto = el('input', { type: 'checkbox' }), split = el('input', { type: 'radio', name: 'mode', checked: true }), supervise = el('input', { type: 'radio', name: 'mode' }), compare = el('input', { type: 'radio', name: 'mode' }), autoMerge = el('input', { type: 'checkbox' }), findTests = el('input', { type: 'checkbox', checked: true });
  const limit = el('input', { id: 'limit', type: 'text', inputMode: 'decimal', placeholder: 'No limit', spellcheck: false });
  const limitTokens = () => Math.round(Number(limit.value.trim().replace(',', '.')) * 1e6);
  const test = el('input', { id: 'test', type: 'text', placeholder: 'Found by itself, or type one', spellcheck: false });
  const setup = el('input', { id: 'setup', type: 'text', placeholder: 'Found by itself, or type one', spellcheck: false });
  const planner = el('select', { id: 'planner' });
  buildPicks();
  built.forEach((a) => picks[a].draw());
  const optionLabel = el('span', {}, 'Options');
  const drawOptions = () => { const n = [review.checked, auto.checked, autoMerge.checked, !findTests.checked, limit.value.trim(), test.value.trim(), setup.value.trim(), planner.value].filter(Boolean).length; optionLabel.textContent = n ? `Options (${n} set)` : 'Options'; };
  for (const x of [review, auto, autoMerge, findTests, limit, test, setup, planner]) x.addEventListener('input', drawOptions);
  const checks = el('div', { className: 'checks' }, el('label', { className: 'check' }, review, el('span', {}, 'Have each agent check the other\u2019s work')),
    el('label', { className: 'check' }, fix, el('span', {}, 'Fix problems the tests or checks find', el('span', { className: 'small soft block' }, 'Up to two rounds, before you are asked to merge.'))));
  const modeLabel = el('span', {}, 'Split the work');
  const drawMode = () => { modeLabel.textContent = supervise.checked ? 'Supervised team' : compare.checked ? 'Compare agents' : 'Split the work'; checks.hidden = supervise.checked; };
  for (const x of [split, supervise, compare]) x.addEventListener('change', () => { drawMode(); drawGo(); });
  const mode = pick([icon('team'), modeLabel], 'How the agents work', '',
    el('label', { className: 'check' }, split, el('span', {}, 'Split the work', el('span', { className: 'small soft block' }, 'One AI plans, and each agent does its own part.'))),
    el('label', { className: 'check' }, supervise, el('span', {}, 'Supervised team', el('span', { className: 'small soft block' }, 'The AI that plans also leads. It checks and tests each finished part, sends it back with what to change, and hands out more work until the task is done. Uses more of your plans, so a token limit in Options is a good idea.'))),
    el('label', { className: 'check' }, compare, el('span', {}, 'Compare agents', el('span', { className: 'small soft block' }, 'Each agent does the whole task, and you pick the best result. Uses more of your plans.'))));
  const options = pick([icon('options'), optionLabel], 'Options', '',
    checks,
    el('label', { className: 'check' }, auto, el('span', {}, 'Start without showing me the plan')),
    el('label', { className: 'check' }, autoMerge, el('span', {}, 'Merge without asking when everything passes', el('span', { className: 'small soft block' }, 'Only when tests ran, and only if nothing is left open.'))),
    el('label', { className: 'check' }, findTests, el('span', {}, 'Find the project\u2019s tests and build check', el('span', { className: 'small soft block' }, 'You see the commands in the plan before they run. Not used when you skip the plan.'))),
    el('div', { className: 'field' }, el('label', { htmlFor: 'test' }, 'Test command'), test, el('p', { className: 'small soft' }, 'Runs the agents\u2019 new code with your normal permissions, before you decide.')),
    el('div', { className: 'field' }, el('label', { htmlFor: 'setup' }, 'Setup command'), setup, el('p', { className: 'small soft' }, 'Runs in each copy first. Copies start without node_modules and .env files.')),
    el('div', { className: 'field' }, el('label', { htmlFor: 'limit' }, 'Ask me at this many million tokens'), limit, el('p', { className: 'small soft' }, 'Counts everything read and written, repeated reading included. Agents that report only at the end of a part are checked between parts.')),
    el('div', { className: 'field' }, el('label', { htmlFor: 'planner' }, 'Who plans and supervises'), planner));

  const go = el('button', { className: 'button main', type: 'submit', title: 'Ctrl+Enter' }, 'Plan this task');
  const read = (key) => Object.fromEntries(built.map((a) => [a, picks[a][key].value]));
  const box = el('div', { className: 'box' }, task), files = attachments(box);
  box.append(files.list, el('div', { className: 'box-bar' }, files.button, folderPick.box, agentBox, skillPick.box, mode.box, options.box, go));
  /** A project works on one task at a time, so the next one waits. */
  function drawGo() {
    const root = folder.value.trim().toLowerCase(), busy = state.runs.some((r) => r.live && root && r.root.toLowerCase() === root);
    if (!go.disabled) go.textContent = busy ? 'Add to queue' : compare.checked ? 'Compare agents' : 'Plan this task';
  }
  folder.addEventListener('input', drawGo);
  const form = el('form', { noValidate: true, onsubmit: async (e) => {
    e.preventDefault();
    problem.textContent = '';
    if (!task.value.trim()) { problem.textContent = 'Describe the task first.'; task.focus(); return; }
    if (!folder.value.trim()) { folderPick.toggle(true); return; }
    if (limit.value.trim() && !(limitTokens() > 0)) { problem.textContent = 'The token limit must be a number of millions, such as 2 or 0.5.'; options.toggle(true); limit.focus(); return; }
    go.disabled = true;
    go.textContent = 'Starting';
    try {
      const { id, queued } = await api('/api/runs', { queue: true, files: files.ids(), compare: compare.checked, supervise: supervise.checked, autoMerge: autoMerge.checked, findTests: findTests.checked, maxTokens: limit.value.trim() ? limitTokens() : 0, task: task.value, folder: folder.value, agreed, test: test.value, setup: setup.value, review: review.checked, fix: fix.checked, auto: auto.checked, skills: [...chosenSkills], autoSkills: autoSkills.checked, agents: built.filter((a) => picks[a].on.checked && agentInfo[a]?.ok !== false), planner: planner.value, accounts: read('account'), models: read('model'), efforts: read('effort'), permissions: read('level') });
      sessionStorage.removeItem('draft');
      if (queued) { await refresh(); route(); toast('Added to the queue. It starts when the task before it is done.', true); return; }
      location.hash = `run/${id}`;
    } catch (err) { problem.textContent = err.message; go.disabled = false; drawGo(); }
  } }, el('h1', {}, 'What should they build?'),
  el('div', {}, box),
  el('div', {}, notice, problem),
  el('div', { className: 'ideas' }, IDEAS.map((t) => el('button', { type: 'button', onclick: () => { task.value = t; task.focus(); } }, icon('plus'), t))));

  // An unsent task survives a look at another page.
  task.value = sessionStorage.getItem('draft') ?? '';
  task.addEventListener('input', () => sessionStorage.setItem('draft', task.value));
  leave = () => { watchers.delete(drawPicks); document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', escape); };
  main.replaceChildren(el('div', { className: 'compose' }, form));
  drawPicks();
  inspect();
  task.focus();
}

/* ---------- Accounts ---------- */
function showAccounts() {
  document.title = 'Agents, Orchestrator';
  let shown = '', fast;
  const wrong = el('div', { className: 'wrong', role: 'alert' });
  const again = el('button', { type: 'button', className: 'button', onclick: () => loadBook(true) }, 'Check again');
  const books = el('div', { className: 'books' });
  main.replaceChildren(el('div', { className: 'page' }, el('header', {}, el('div', {}, el('h1', {}, 'Agents'), el('p', { className: 'soft' }, 'The coding agents in your config, with their accounts, usage and models. Checking costs nothing.')),
    el('div', { className: 'row' }, again, el('button', { type: 'button', className: 'button', onclick: attempt(async () => { await api('/api/config/open', {}); toast('The config opened in your editor. Changes show here as soon as you save.', true); }) }, icon('edit'), 'Edit config'), el('button', { type: 'button', className: 'button main', onclick: attempt(() => addAgent()) }, icon('plus'), 'Add agent'))), wrong, books));
  async function addAgent() {
    const { presets, file } = await api('/api/config');
    const row = (p) => el('li', {}, el('div', {}, el('h3', {}, p.name), el('p', { className: 'small soft' }, [p.through ? `Runs through ${p.through}\u2019s program` : p.found ? 'Found on this computer' : 'Not installed on this computer', p.key && `needs ${p.key}`].filter(Boolean).join(', '))),
      el('button', { type: 'button', className: 'button', 'aria-label': `Add ${p.name}`, onclick: attempt(async () => { await api('/api/config/add', { id: p.id }); d.close(); await look(); await loadBook(); toast(`${p.name} is in your config now.`, true); }) }, 'Add'));
    const d = el('dialog', { 'aria-label': 'Add an agent', onclose: () => d.remove() }, el('form', { method: 'dialog' }, el('h2', {}, 'Add an agent'), presets.length ? el('ul', { className: 'presets' }, presets.sort((a, b) => b.found - a.found).map(row)) : el('p', { className: 'soft' }, 'Every agent Orchestrator knows is already in your config.'),
      el('p', { className: 'small soft wrap' }, `Any other program works too. Describe it in ${file}. The README shows how.`), el('div', { className: 'row' }, el('button', { type: 'submit', className: 'button' }, 'Close'))));
    document.body.append(d);
    d.showModal();
  }

  const change = (path, body) => attempt(async () => { await api(path, body); await loadBook(); })();
  const add = async (agent) => { const name = await dialog({ title: `Add a ${NAMES[agent]} account`, text: 'You sign in next, in the official window.', label: 'Name', value: 'Work', action: 'Add account' }); if (name) change('/api/accounts', { agent, name }); };
  const signIn = attempt(async (a) => {
    await api(`/api/accounts/${a.id}/signin`, {});
    toast('A window opened. Finish signing in there and in your browser. This page updates by itself.', true);
    clearInterval(fast);
    const until = Date.now() + 300000;
    fast = setInterval(() => { if (Date.now() > until || book.accounts.every((x) => x.status?.signedIn || x.status?.missing || x.status?.needsKey)) clearInterval(fast); else loadBook(true); }, 5000);
  });
  const rename = async (a) => { const name = await dialog({ title: `Rename ${a.name}`, label: 'Name', value: a.name, action: 'Rename' }); if (name) change(`/api/accounts/${a.id}/rename`, { name }); };
  const remove = async (a) => { if (await dialog({ title: `Remove ${a.name}?`, text: 'This signs it out here and takes it off this list. The account itself is not affected.', action: 'Remove account' })) change(`/api/accounts/${a.id}/remove`, {}); };

  /** What an agent may do from now on, written to the config. */
  const allowed = (agent) => {
    const info = agentInfo[agent], now = info?.choices?.find((l) => l.id === info.level);
    if (!now) return null;
    const select = el('select', { id: `${agent}-allowed`, onchange: attempt(async () => {
      const to = info.choices.find((l) => l.id === select.value);
      const sure = !['full', 'commands'].includes(to.id) || await dialog({ title: `Give ${NAMES[agent]} ${to.name.toLowerCase()} from now on?`, text: `Files: ${to.files}.\nCommands: ${to.commands}.\nInternet: ${to.internet}.\n\nThis applies to every new task. For a single task, choose it on the New task page instead.`, action: `Give ${to.name.toLowerCase()}` });
      if (!sure) { select.value = now.id; return; }
      await api('/api/config/permissions', { id: agent, level: to.id });
      await look();
      await loadBook();
    }) }, info.choices.map((l) => el('option', { value: l.id }, l.name)));
    select.value = now.id;
    return el('div', { className: 'allowed' }, el('div', { className: 'field' }, el('label', { htmlFor: select.id }, 'Permissions'), select), levelText(now));
  };
  const card = (a) => {
    const s = a.status;
    return el('article', { className: 'account' },
      el('div', { className: 'account-top' }, el('div', {}, agentInfo[a.agent]?.hasAccounts && el('h3', {}, a.name), el('p', { className: 'small soft wrap' }, s?.signedIn ? [s.email, s.plan && `${s.plan[0].toUpperCase()}${s.plan.slice(1)} plan`].filter(Boolean).join(', ') : s ? s.problem ?? 'Not signed in' : 'Checking')),
        el('div', { className: 'row small' }, s && !s.signedIn && !s.missing && !s.needsKey && a.canSignIn && el('button', { type: 'button', className: 'button main', onclick: () => signIn(a) }, 'Sign in'), agentInfo[a.agent]?.hasAccounts && el('button', { type: 'button', className: 'link', 'aria-label': `Rename ${a.name}`, onclick: () => rename(a) }, 'Rename'), !a.main && el('button', { type: 'button', className: 'link', 'aria-label': `Remove ${a.name}`, onclick: () => remove(a) }, 'Remove'))),
      s?.signedIn && (s.windows?.length ? el('div', { className: 'windows' }, s.windows.map((w) => el('div', { className: 'window' }, el('p', { className: `figure ${w.used >= 100 ? 'bad' : ''}` }, `${Math.round(w.used)}%`), meter(w, `${w.name} used`), el('p', { className: 'small' }, w.name === 'Week' ? 'of this week' : w.name.startsWith('Week') ? w.name : `of ${w.name}`), w.resets && el('p', { className: 'small soft' }, `Resets ${resetText(w.resets)}`)))) : el('p', { className: 'soft small' }, s.problem ?? (agentInfo[a.agent]?.hasAccounts ? 'No usage figures were reported.' : 'Ready. This agent does not report its usage.'))));
  };
  const draw = () => {
    if (!book) return;
    again.disabled = book.accounts.some((a) => a.checking);
    const now = JSON.stringify([book.accounts.map(({ checking, at, ...a }) => a), agentInfo, book.models, state.problems]);
    if (now === shown) return;
    shown = now;
    wrong.replaceChildren(...state.problems.map((p) => el('p', {}, icon('problem'), el('span', { className: 'wrap' }, p))));
    const record = (a) => { const s = stats[a]; return s?.parts ? el('p', { className: 'small soft' }, [plural(s.parts, 'part'), s.failed && `${s.failed} failed`, s.checked && `${Math.round((s.clean / s.checked) * 100)}% passed the first cross-check`, s.tried && `picked ${s.picked} of ${plural(s.tried, 'time')}`, s.ms > 0 && `${duration(s.ms / s.parts)} per part`, s.input + s.output > 0 && `${tokens((s.input + s.output) / s.parts)} tokens per part`].filter(Boolean).join(', ')) : null; };
    books.replaceChildren(...AGENTS.map((agent) => el('section', { className: `book ${tone(agent)}` }, el('header', {}, el('div', {}, el('h2', {}, NAMES[agent]), el('p', { className: 'small soft' }, [agentInfo[agent]?.version && `Version ${agentInfo[agent].version}`, book.models[agent]?.length && plural(book.models[agent].length, 'model')].filter(Boolean).join(', ')), record(agent)), agentInfo[agent]?.hasAccounts && el('button', { type: 'button', className: 'button', onclick: () => add(agent) }, icon('plus'), 'Add account')), allowed(agent), book.accounts.filter((a) => a.agent === agent).map(card))));
  };
  let stats = {};
  api('/api/stats').then((s) => { stats = s; shown = ''; draw(); }).catch(() => {});
  watchers.add(draw);
  leave = () => { watchers.delete(draw); clearInterval(fast); };
  draw();
  loadBook();
}

/* ---------- What an agent does, as a list ---------- */
const DOING = { read: 'Reading', search: 'Searching for', edit: 'Editing', command: 'Running' };
const firstLine = (s) => String(s).split('\n').find((l) => l.trim()) ?? '';

function makeFeed(label) {
  const list = el('ol', { className: 'feed', tabIndex: 0, 'aria-label': label });
  const latest = el('button', { type: 'button', className: 'button latest', hidden: true, onclick: () => { list.scrollTop = list.scrollHeight; } }, icon('down'), 'Latest');
  const node = el('div', { className: 'feed-wrap' }, list, latest);
  const running = new Map();
  let follow = true, looks = null, owner;
  list.addEventListener('scroll', () => { follow = list.scrollHeight - list.scrollTop - list.clientHeight < 60; latest.hidden = follow; });
  const settle = () => { if (follow) list.scrollTop = list.scrollHeight; };
  new ResizeObserver(settle).observe(list);
  const add = (item) => { looks = null; list.append(item); settle(); };

  const step = (cls, lead, title, tail, detail) => {
    const line = [lead, el('span', { className: 'clip' }, title), tail && el('span', { className: 'tail' }, tail)];
    return el('li', {}, detail ? el('details', { className: `step ${cls}` }, el('summary', {}, line), detail) : el('div', { className: `step ${cls}` }, el('div', {}, line)));
  };
  const act = (e) => {
    const who = owner && e.agent && e.agent !== owner ? `${NAMES[e.agent]}: ` : '';
    if (e.kind === 'say') { add(el('li', { className: 'say' }, who && el('strong', {}, who), rich(e.text))); return; }
    if (e.kind === 'read' || e.kind === 'search') {
      // Looking around comes in bursts, so a burst is one line that opens.
      if (!looks || looks.who !== who) {
        looks = { who, items: el('ul', { className: 'small' }), title: el('span', { className: 'clip' }), read: 0, search: 0 };
        const l = looks;
        const item = el('li', {}, el('details', { className: 'step' }, el('summary', {}, icon('search'), l.title), l.items));
        list.append(item);
      }
      looks[e.kind]++;
      looks.items.append(el('li', {}, e.kind === 'read' ? e.text : ['Searched for ', el('code', {}, e.text)]));
      const { read, search } = looks;
      looks.title.textContent = who + (read + search === 1 ? (read ? `Read ${e.text}` : `Searched for ${e.text}`) : [read && `Read ${plural(read, 'file')}`, search && `${read ? 'searched' : 'Searched'} ${search === 1 ? 'once' : `${search} times`}`].filter(Boolean).join(', '));
      settle();
      return;
    }
    let item;
    if (e.kind === 'edit') {
      const rows = e.detail ? e.detail.split('\n') : [];
      const f = { add: rows.filter((l) => l[0] === '+').length, del: rows.filter((l) => l[0] === '-').length };
      item = step('', icon('edit'), [who, 'Edited ', el('code', {}, e.text)], rows.length ? counts(f) : null, rows.length ? el('pre', { className: 'code snippet', tabIndex: 0 }, rows.map((l) => el('div', { className: l[0] === '+' ? 'add' : l[0] === '-' ? 'del' : '' }, l || ' '))) : null);
    } else if (e.kind === 'command') {
      const busy = e.state === 'running', failed = !busy && e.exit !== 0;
      item = step(failed ? 'bad' : '', busy ? el('span', { className: 'spin' }) : icon('command'), [who, el('code', {}, firstLine(e.text))], busy ? 'Running' : failed ? 'Failed' : null,
        busy && !e.text.includes('\n') ? null : el('pre', { className: 'wrap', tabIndex: 0 }, `${e.text}${e.detail ? `\n\n${e.detail}` : ''}`));
    } else item = step('bad', icon('problem'), [who, firstLine(e.text)], null, el('pre', { className: 'wrap' }, e.text));
    const key = e.id && `${e.agent}${e.id}`;
    if (key && running.has(key)) { running.get(key).replaceWith(item); settle(); } else add(item);
    if (key) { if (e.state === 'done') running.delete(key); else running.set(key, item); }
  };
  return { node, list, add, act, setOwner: (a) => { owner = a; } };
}

/* ---------- The score ---------- */
const TICK = { read: 4, search: 4, say: 7, command: 10, edit: 13, problem: 13 };
function makeScore(lanes, onCommit, now) {
  const ROW = 36, names = el('ul', { className: 'score-names small' }), sheet = svg('svg', { class: 'sheet', role: 'group', 'aria-label': 'Timeline of each part' });
  const holder = el('div', {}, sheet);
  const node = el('section', { className: 'score', 'aria-label': 'Timeline' }, names, holder);
  let waiting = false, end;
  const draw = () => {
    waiting = false;
    const width = holder.clientWidth;
    if (!width) return;
    const all = [...lanes.values()], begun = all.filter((l) => l.started);
    const t0 = Math.min(...begun.map((l) => l.started), now()), t1 = Math.max(end ?? now(), t0 + 60000);
    const x = (t) => 8 + ((Math.min(t, t1) - t0) / (t1 - t0)) * (width - 24);
    const height = ROW * all.length + 20;
    sheet.setAttribute('height', height);
    sheet.setAttribute('viewBox', `0 0 ${width} ${height}`);
    const focused = document.activeElement?.dataset?.hash;
    names.replaceChildren(...all.map((l) => el('li', { className: tone(l.agent), title: l.sub.title }, el('i'), el('span', { className: 'clip' }, l.sub.title))));
    sheet.replaceChildren(...all.map((l, i) => {
      const y = ROW * i + ROW / 2, g = svg('g', { class: tone(l.agent) }, svg('line', { class: 'staff', x1: 0, x2: width, y1: y, y2: y }));
      if (l.started) {
        const stop = l.ended ?? end ?? now(), seen = new Set();
        g.append(svg('line', { class: 'span', x1: x(l.started), x2: x(stop), y1: y, y2: y }));
        const d = l.acts.map(([t, kind]) => { const p = Math.round(x(t) / 2) * 2, h = TICK[kind] ?? 4, k = `${p}${h}`; if (seen.has(k)) return ''; seen.add(k); return `M${p} ${y - h}v${h * 2}`; }).join('');
        if (d) g.append(svg('path', { class: 'ticks', d }));
        if (!l.ended && !end) g.append(svg('circle', { class: 'head', cx: x(stop), cy: y, r: 4 }));
        for (const c of l.commits) {
          const open = () => onCommit(c);
          g.append(svg('circle', { class: `note ${tone(c.agent)}`, cx: x(c.at), cy: y, r: 7, tabindex: 0, role: 'button', 'aria-label': `Commit: ${c.subject}`, 'data-hash': c.hash, onclick: open, onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } } }, svg('title', {}, c.subject)));
        }
      }
      return g;
    }), svg('text', { x: 0, y: height - 4 }, 'Start'), svg('text', { x: width, y: height - 4, 'text-anchor': 'end' }, duration((end ?? now()) - t0)));
    if (focused) sheet.querySelector(`[data-hash="${focused}"]`)?.focus();
  };
  const later = () => { if (!waiting) { waiting = true; setTimeout(draw, 60); } };
  new ResizeObserver(later).observe(holder);
  return { node, later, finish: (t) => { end = t; later(); } };
}

/* ---------- One task ---------- */
function showRun(id) {
  const lanes = new Map(), questions = new Map(), tests = new Map();
  let run = {}, stage = 'planning', over = false, live = false, planned, changes, last = 0, view = 'plan', titles = {}, base0, draft, editing = false, compared, extra = [];
  const used = new Map(); // agent -> { ms, input, output } for this task
  let skew = 0; // time the task spent interrupted, left out of the timeline
  const now = () => Date.now() - skew;

  const title = el('h1', { className: 'clip' }, 'Opening');
  const status = el('p', { className: 'status small soft', role: 'status' });
  const stop = el('button', { className: 'button', type: 'button', hidden: true, onclick: attempt(async () => {
    if (await dialog({ title: 'Stop the agents?', text: 'Commits made so far are kept on their branches.', action: 'Stop agents' })) { stop.disabled = true; await api(`/api/runs/${id}/stop`, {}); }
  }) }, icon('stop'), 'Stop agents');
  const remove = el('button', { className: 'button', type: 'button', hidden: true, onclick: attempt(async () => {
    if (!(await dialog({ title: 'Delete this task?', text: 'This removes its history here and the branches the agents made. Work already merged stays in your project.', action: 'Delete task' }))) return;
    await api(`/api/runs/${id}/delete`, {});
    await refresh();
    location.hash = 'new';
  }) }, 'Delete task');
  /** Carrying on uses the choices of before. When an agent's own model is gone, ask for another. Null when the user cancels. */
  async function pickModels() {
    const models = {};
    const open = Object.entries(run.using ?? {}).filter(([agent, u]) => !u.model && agentInfo[agent] && !agentInfo[agent].hasAccounts).map(([agent]) => agent);
    // Right after the app starts, an agent may not have been checked yet.
    for (let i = 0; i < 25 && open.some((a) => !lastAccount(a)?.status); i++) { await loadBook(); await new Promise((r) => { setTimeout(r, 800); }); }
    for (const [agent, u] of Object.entries(run.using ?? {})) {
      const gone = lastAccount(agent)?.status?.noModel;
      if (!gone || u.model) continue;
      const choice = await dialog({ title: `Choose a model for ${NAMES[agent]}`, text: `It is set to ${gone}, which is not available on this computer.`, label: 'Model', options: (book.models[agent] ?? []).map((m) => [m.id, m.name]), action: 'Use this model' });
      if (!choice) return null;
      models[agent] = choice;
    }
    return models;
  }
  const goOn = el('button', { className: 'button main', type: 'button', hidden: true, onclick: attempt(async () => {
    goOn.disabled = true;
    try { const models = await pickModels(); if (models) { await api(`/api/runs/${id}/continue`, { models }); route(); } } finally { goOn.disabled = false; }
  }) });
  const tryIt = el('button', { className: 'button', type: 'button', hidden: true, onclick: attempt(async () => {
    const key = `try ${run.root}`;
    const command = await dialog({ title: 'Try the result', text: 'This opens a new window and runs the command with your normal permissions. It runs code the agents wrote.', label: 'Command', max: 1000, value: localStorage.getItem(key) ?? planned?.run_command ?? '', action: 'Run it' });
    if (!command) return;
    localStorage.setItem(key, command);
    await api(`/api/runs/${id}/try`, { command });
    toast('Started in a new window.', true);
  }) }, icon('play'), 'Try it');
  const undo = el('button', { className: 'button', type: 'button', hidden: true, onclick: attempt(async () => {
    if (!(await dialog({ title: 'Undo this merge?', text: 'This takes the task\u2019s changes out of your project again, as one new commit. Your later work stays, and the agents\u2019 branches too.', action: 'Undo merge' }))) return;
    undo.disabled = true;
    try { await api(`/api/runs/${id}/undo`, {}); await refresh(); route(); toast('The merge was undone.', true); } finally { undo.disabled = false; }
  }) }, icon('undo'), 'Undo merge');
  const github = el('button', { className: 'button', type: 'button', hidden: true, onclick: attempt(async () => {
    github.disabled = true;
    try { await sendToGithub(); } finally { github.disabled = false; }
  }) }, icon('github'), 'Send to GitHub');
  async function sendToGithub() {
    const g = await api(`/api/runs/${id}/github`);
    if (!g.ready) { await dialog({ title: 'GitHub is not connected yet', text: g.problem === 'missing' ? 'Install the GitHub program, then run this in a terminal: gh auth login' : 'Run this in a terminal and follow its steps, then try again: gh auth login', link: g.problem === 'missing' ? 'https://cli.github.com' : null }); return; }
    if (!g.github) { toast(`This project is connected to ${g.remote}, which is not GitHub.`); return; }
    let body;
    if (stage === 'kept') {
      if (!g.remote) { toast('This project is not on GitHub yet. Merge the work first, then send it.'); return; }
      if (await dialog({ title: 'Open a pull request?', text: `This sends the unmerged work to ${g.remote} and opens a pull request for it.`, action: 'Open pull request' })) body = { action: 'pr' };
    } else if (g.remote) {
      if (await dialog({ title: `Send ${g.branch} to GitHub?`, text: `Every commit on ${g.branch} goes to ${g.remote}.`, action: 'Send commits' })) body = { action: 'push' };
    } else {
      const a = await dialog({ title: 'Put this project on GitHub', text: `This makes a new private repository in your account and sends the branch ${g.branch} with all its commits.`, label: 'Repository name', max: 100, value: g.name, check: 'Make it public, so anyone can see it', action: 'Create and send' });
      if (a) body = { action: 'push', name: a.text, isPublic: a.checked };
    }
    if (!body) return;
    toast('Sending to GitHub.', true);
    const { url } = await api(`/api/runs/${id}/github`, body);
    document.getElementById('toast').hidden = true;
    await dialog({ title: body.action === 'pr' ? 'The pull request is open' : 'Your project is on GitHub', link: url });
  }
  const stages = el('ol', { className: 'stages', 'aria-label': 'Progress' });
  const views = { plan: el('div', { className: 'view' }), agents: el('div', { className: 'view agents' }), result: el('div', { className: 'view' }) };
  const tabs = Object.fromEntries([['plan', 'Plan'], ['agents', 'Agents'], ['result', 'Result']].map(([k, name]) => [k, el('button', { type: 'button', role: 'tab', id: `tab-${k}`, 'aria-controls': `view-${k}`, onclick: () => show(k) }, name)]));
  const tablist = el('div', { className: 'tabs', role: 'tablist', onkeydown: (e) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
    if (!step) return;
    const open = Object.keys(tabs).filter((k) => !tabs[k].disabled);
    const next = open[(open.indexOf(view) + step + open.length) % open.length];
    show(next);
    tabs[next].focus();
  } }, Object.values(tabs));
  for (const [k, v] of Object.entries(views)) { v.id = `view-${k}`; v.setAttribute('role', 'tabpanel'); v.setAttribute('aria-labelledby', `tab-${k}`); }
  const notes = el('div', { className: 'notes small', 'aria-live': 'polite', hidden: true });
  const ask = el('div', { 'aria-live': 'assertive' });

  const show = (k) => {
    view = k;
    for (const [name, v] of Object.entries(views)) { v.hidden = name !== k; tabs[name].setAttribute('aria-selected', String(name === k)); tabs[name].tabIndex = name === k ? 0 : -1; }
    if (k === 'agents') score?.later();
    if (k === 'result') loadResult();
  };
  const openTabs = () => { tabs.agents.disabled = !base0; tabs.result.disabled = !changes && !compared; };

  /* Planning */
  const planFeed = makeFeed('What the planner is doing');
  const planNow = el('h2', {}, 'Reading your project');
  const planSpin = el('span', { className: 'loading' });
  views.plan.append(el('div', { className: 'thinking' }, el('header', {}, planSpin, planNow), planFeed.node));

  const score = makeScore(lanes, (c) => openCommit(id, c), now);
  const laneBox = el('div', { className: 'lanes' });

  const drawStages = () => {
    const steps = [['planning', 'Plan'], ['working', run.supervise ? 'Build and check' : 'Build'], run.test && !run.supervise && ['testing', 'Test'], run.review && ['reviewing', 'Check'], run.compare && ['approve-pick', 'Pick'], stage !== 'reported' && ['approve-merge', 'Merge']].filter(Boolean);
    const at = stage === 'approve-plan' ? 0 : stage === 'combining' ? 1 : stage === 'fixing' ? steps.findIndex(([k]) => k === (run.review ? 'reviewing' : 'testing')) : ['merged', 'reported'].includes(stage) ? steps.length : steps.findIndex(([k]) => k === stage);
    const reached = at >= 0 ? at : changes ? steps.length - 1 : base0 ? 1 : 0;
    stages.replaceChildren(...steps.map(([, name], i) => { const s = i < reached ? 'done' : i === reached && !over ? 'now' : ''; return el('li', { data: { s }, 'aria-current': s === 'now' ? 'step' : null }, s === 'done' ? icon('check') : el('i', { className: 'pip' }), el('span', {}, name)); }));
  };
  const setNow = (lane, text) => { lane.now.textContent = text; lane.now.title = text; };
  const drawMeta = (lane) => {
    const done = lane.ended ?? (over ? last : now());
    lane.clock.textContent = lane.started ? duration(done - lane.started) : 'Not started';
    lane.count.textContent = plural(lane.commits.length, 'commit');
    lane.spent.textContent = lane.tokens ? `${tokens(lane.tokens)} tokens` : '';
    lane.spent.hidden = !lane.tokens;
    if (lane.leads) lane.count.hidden = lane.branch.parentNode.hidden = true;
    lane.pulse.hidden = lane.state !== 'working' || over;
    lane.form.hidden = over || !base0 || !['working', 'waiting', 'idle'].includes(lane.state);
  };
  const tick = setInterval(() => { if (!over) { for (const l of lanes.values()) if (l.state === 'working') drawMeta(l); if (view === 'agents') score.later(); } }, 1000);

  /** One column on the Agents tab. Parts come from the plan; fixes are added as they start. */
  function addLane(s) {
    const lane = { sub: s, agent: s.agent, state: 'waiting', acts: [], commits: [], unread: [], who: el('b', {}, NAMES[s.agent]), now: el('span', { className: 'clip' }), pulse: el('i', { className: 'pulse' }), clock: el('span'), count: el('span'), spent: el('span', { title: 'Tokens read and written, repeated reading included' }), tokens: 0, branch: el('span', { className: 'clip' }, `${s.agent}-${s.id}`), feed: makeFeed(`What ${NAMES[s.agent]} is doing: ${s.title}`) };
    lane.feed.setOwner(s.agent);
    lane.words = el('input', { type: 'text', placeholder: s.id === 'supervisor' ? 'Message the supervisor' : `Message ${NAMES[s.agent]}`, 'aria-label': `Message for ${s.title}`, maxLength: 4000 });
    lane.form = el('form', { className: 'lane-say', hidden: true, onsubmit: attempt(async (e) => { e.preventDefault(); if (!lane.words.value.trim()) return; await api(`/api/runs/${id}/message`, { lane: s.id, text: lane.words.value }); lane.words.value = ''; }) },
      lane.words, el('button', { className: 'icon-button', type: 'submit', 'aria-label': 'Send message' }, icon('send')));
    lane.node = el('article', { className: `lane ${tone(s.agent)}`, 'aria-label': s.title }, el('header', { className: 'lane-head' },
      el('div', { className: 'lane-title' }, lane.who, el('h3', { className: 'clip', title: s.title }, s.title)), el('p', { className: 'now' }, lane.pulse, lane.now),
      el('div', { className: 'meta small soft' }, el('span', {}, icon('clock'), lane.clock), lane.count, lane.spent, el('span', { className: 'branch' }, icon('branch'), lane.branch))), lane.feed.node, lane.form);
    lane.leads = s.id === 'supervisor';
    if (lane.leads) lane.node.classList.add('leads');
    lane.round = s.round ?? 1;
    setNow(lane, lane.leads ? 'Waits for the first finished part' : s.depends_on.length ? `Starts after ${s.depends_on.map((d) => titles[d] ?? d).join(' and ')}` : 'Ready to start');
    lanes.set(s.id, lane);
    drawMeta(lane);
    // The newest work of a supervised task stands next to the supervisor.
    const older = [...lanes.values()].find((l) => l !== lane && !l.leads && l.round < lane.round);
    if (older && !lane.leads) laneBox.insertBefore(lane.node, [...laneBox.children].find((n) => [...lanes.values()].some((l) => l.node === n && !l.leads && l.round < lane.round))); else laneBox.append(lane.node);
  }

  /** The Plan tab. While the plan waits for an OK, its parts can be changed. */
  function drawPlan() {
    const shown = editing ? draft : planned;
    const names = Object.fromEntries(shown.subtasks.map((s) => [s.id, s.title]));
    const skillText = (s) => (s.skills?.length ? `Uses the skills ${s.skills.join(', ')}` : '');
    const controls = (s) => {
      const field = (label, key, tag = 'input') => { const f = el(tag, { id: `${s.id}-${key}`, value: key === 'files' ? s.files.join(', ') : s[key], spellcheck: false, ...(tag === 'input' ? { type: 'text' } : {}), oninput: () => { s[key] = key === 'files' ? f.value.split(',').map((x) => x.trim()).filter(Boolean) : f.value; } }); return el('div', { className: 'field' }, el('label', { htmlFor: f.id }, label), f); };
      const box = el('div', { className: 'part-edit', hidden: !s.open }, field('Title', 'title'), field('Instructions', 'prompt', 'textarea'), field('Files it may change', 'files'));
      const who = el('select', { 'aria-label': `Who does ${s.title}`, onchange: () => { s.agent = who.value; drawPlan(); } }, [...new Set([...Object.keys(run.using ?? {}), s.agent])].map((a) => el('option', { value: a, selected: a === s.agent }, NAMES[a])));
      return [el('div', { className: 'row part-tools' }, who,
        el('button', { type: 'button', className: 'button', 'aria-expanded': String(Boolean(s.open)), onclick: () => { s.open = !s.open; drawPlan(); } }, icon('edit'), s.open ? 'Done' : 'Edit'),
        el('button', { type: 'button', className: 'button', onclick: attempt(async () => {
          const chosen = new Set(s.skills), picker = skillPicker(chosen, () => {});
          await picker.load(run.root);
          await new Promise((done) => {
            const d = el('dialog', { 'aria-label': 'Skills', onclose: () => { d.remove(); done(); } }, el('form', { method: 'dialog' }, el('h2', {}, `Skills for ${s.title}`), picker.parts, el('div', { className: 'row' }, el('button', { className: 'button main', type: 'submit' }, 'Done'))));
            document.body.append(d);
            d.showModal();
          });
          s.skills = [...chosen];
          drawPlan();
        }) }, icon('skill'), 'Skills'),
        draft.subtasks.length > 1 && el('button', { type: 'button', className: 'button', 'aria-label': `Remove ${s.title}`, onclick: () => { draft.subtasks = draft.subtasks.filter((x) => x !== s); for (const x of draft.subtasks) x.depends_on = x.depends_on.filter((d) => d !== s.id); drawPlan(); } }, icon('close'), 'Remove')), box];
    };
    const partOf = (s) => el('li', { className: `part ${tone(s.agent)}` }, el('p', {}, el('b', {}, NAMES[s.agent])), el('h3', {}, s.title),
      s.depends_on.length > 0 && el('p', { className: 'small' }, `Starts after ${s.depends_on.map((d) => names[d] ?? d).join(' and ')}`),
      el('p', { className: 'small soft wrap' }, `Changes ${s.files.join(', ')}`), skillText(s) && el('p', { className: 'small soft wrap' }, skillText(s)),
      ...(editing ? controls(s) : []), !s.open && el('details', { className: 'small' }, el('summary', {}, 'Full instructions'), el('div', { className: 'wrap' }, rich(s.prompt))));
    const parts = shown.subtasks.map(partOf);
    const rounds = editing ? [] : [...new Set(extra.map((s) => s.round))].map((n) => [el('h2', {}, `Round ${n}, from the supervisor`), el('ol', { className: 'parts' }, extra.filter((s) => s.round === n).map((s) => { names[s.id] = s.title; return partOf(s); }))]);
    const COMMANDS = [['setup_command', 'Setup'], ['check_command', 'Build check between parts'], ['test_command', 'Tests']];
    const commands = editing ? el('div', { className: 'commands' }, el('h2', {}, 'Commands'), el('p', { className: 'small soft' }, 'Run in the agents\u2019 copies with your normal permissions. They run code the agents wrote. Empty a field to leave it out.'),
      COMMANDS.map(([key, name]) => { const f = el('input', { type: 'text', id: key, value: draft[key] ?? '', placeholder: 'None', spellcheck: false, oninput: () => { draft[key] = f.value; } }); return el('div', { className: 'field' }, el('label', { htmlFor: key }, name), f); }))
      : COMMANDS.some(([key]) => shown[key]) && el('div', { className: 'commands' }, el('h2', {}, 'Commands'), COMMANDS.filter(([key]) => shown[key]).map(([key, name]) => el('p', { className: 'small wrap' }, `${name}: `, el('code', {}, shown[key]))));
    const later = shown.next_stages ?? [], all = planned.next_stages ?? [];
    const only = el('input', { type: 'checkbox', checked: !later.length, onchange: () => { draft.next_stages = only.checked ? [] : all; drawPlan(); } });
    const stages = all.length > 0 && el('div', { className: 'later' }, el('h2', {}, `Then ${plural(all.length, 'more stage')}`), el('p', { className: 'small soft' }, 'This is a big task, so it is built in stages. Each one starts after you merge the one before, and shows you its own plan.'),
      el('ol', { className: later.length ? '' : 'gone', start: (run.stage?.n ?? 1) + 1 }, all.map((s) => el('li', {}, el('strong', {}, s.title), el('p', { className: 'small soft wrap' }, s.goal)))), editing && el('label', { className: 'check' }, only, el('span', {}, 'Stop after this stage')));
    const wish = el('input', { type: 'text', id: 'wish', placeholder: 'Use fewer parts, and no database' });
    views.plan.replaceChildren(el('div', { className: 'plan' },
      el('div', {}, el('h2', {}, 'What will be built'), el('p', { className: 'wrap' }, rich(planned.rewritten_task)),
        el('details', {}, el('summary', {}, 'Your original request'), el('p', { className: 'wrap soft' }, run.task)), el('details', {}, el('summary', {}, 'What the planner looked at'), planFeed.node), stages, commands,
        editing && el('form', { className: 'wish', onsubmit: (e) => { e.preventDefault(); if (wish.value.trim()) answerPlan({ change: wish.value }); } }, el('div', { className: 'field' }, el('label', { htmlFor: 'wish' }, 'Want a different plan? Say what to change'), wish), el('button', { className: 'button', type: 'submit' }, 'Plan again'))),
      el('div', {}, el('h2', {}, shown.subtasks.length === 1 ? 'One part' : `${shown.subtasks.length} parts`), el('p', { className: 'wrap soft' }, rich(planned.reasoning)), run.supervise && el('p', { className: 'wrap soft' }, `${NAMES[run.planner]} supervises: it checks and tests each part when it is finished, and hands out more work if the task needs it.`), el('ol', { className: 'parts' }, parts), rounds.flat())));
  }
  const planBody = () => { const clean = { ...draft, subtasks: draft.subtasks.map(({ open, ...s }) => s) }; return JSON.stringify(clean) === JSON.stringify(planned) ? { yes: true } : { yes: true, plan: clean }; };
  const answerPlan = (body) => reply([...questions.values()].find((q) => q.kind === 'plan'), body)();

  /** What can be done once the task is over. */
  function drawAfter() {
    const r = state.runs.find((x) => x.id === id);
    const done = ['merged', 'kept'].includes(stage), ready = done || stage === 'reported';
    goOn.hidden = !over || !r?.next;
    goOn.textContent = r?.next === 'merge' ? 'Merge now' : stage === 'merged' ? 'Finish the rest' : 'Continue';
    tryIt.hidden = !done && stage !== 'approve-merge';
    github.hidden = !done;
    undo.hidden = !over || stage !== 'merged';
    if (!over || !ready || ask.querySelector('.follow')) return;
    const words = el('textarea', { rows: 1, 'aria-label': 'Follow-up', placeholder: 'What should change or come next?', onkeydown: (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); form.requestSubmit(); } } });
    const send = el('button', { className: 'button main', type: 'submit' }, 'Plan follow-up');
    const form = el('form', { className: 'follow', onsubmit: attempt(async (e) => {
      e.preventDefault();
      if (!words.value.trim() || send.disabled) return;
      send.disabled = true;
      try { const models = await pickModels(); if (models) location.hash = `run/${(await api('/api/runs', { parent: id, task: words.value, files: files.ids(), models })).id}`; } finally { send.disabled = false; }
    }) }), files = attachments(form);
    form.append(files.button, el('div', { className: 'follow-words' }, files.list, words), send);
    ask.replaceChildren(form);
  }

  let resultLoaded = false;
  const facts = el('div', { className: 'facts' }), diffBox = el('div', { className: 'empty' }, el('span', { className: 'loading' }));
  const loadResult = attempt(async () => {
    if (!changes && compared) { drawCompare(); return; }
    if (resultLoaded || !changes) return;
    resultLoaded = true;
    const total = sum(changes.files);
    const reviews = [...lanes.values()].map((l) => l.review).filter((r) => r?.state === 'done');
    const issues = changes.issues?.length ?? reviews.reduce((n, r) => n + (r.issues?.length ?? 0), 0);
    const fixed = Boolean(changes.issues) && !issues && reviews.some((r) => r.verdict === 'needs_changes');
    if (changes.report) facts.replaceChildren(el('details', { className: 'report', open: true }, el('summary', {}, 'What the supervisor reports'), el('div', { className: 'wrap', tabIndex: 0 }, rich(changes.report)))); else facts.replaceChildren();
    facts.append(el('p', {}, el('strong', {}, `${plural(changes.files.length, 'file')} changed`), counts(total)),
      ...[...tests.values()].filter((t) => !t.lane).map((t) => el('p', { className: t.state === 'failed' ? 'bad' : '' }, icon(t.state === 'failed' ? 'problem' : 'check'), el('code', {}, t.command), t.state)),
      ...(reviews.length && !run.supervise ? [el('p', {}, icon(issues ? 'problem' : 'check'), issues ? `Cross-check found ${plural(issues, 'problem')}, listed under each agent` : fixed ? 'The problems the cross-check found were fixed' : 'Cross-check found no problems')] : []),
      ...changes.warnings.filter((w) => !/^The (tests|cross)/.test(w)).map((w) => el('p', { className: /No tests/.test(w) ? 'soft' : 'bad' }, w)),
      ...(used.size ? [el('details', {}, el('summary', { className: 'small' }, 'Time and tokens'), el('table', { className: 'small' }, el('thead', {}, el('tr', {}, ['Agent', 'Time', 'Tokens read', 'Tokens written'].map((h) => el('th', {}, h)))),
        el('tbody', {}, [...used].map(([a, u]) => el('tr', {}, el('th', {}, NAMES[a]), el('td', {}, duration(u.ms)), el('td', {}, u.input ? tokens(u.input) : 'Not reported'), el('td', {}, u.output ? tokens(u.output) : 'Not reported'))))))] : []),
      ...[...tests.values()].filter((t) => t.output && !t.lane).map((t) => el('details', { open: t.state === 'failed' }, el('summary', { className: 'small' }, `Output of ${t.command}`), el('pre', { className: 'wrap', tabIndex: 0 }, t.output))));
    if (!changes.files.length) { views.result.firstChild.lastChild.replaceWith(el('p', { className: 'empty' }, 'No files were changed.')); return; }
    try { const box = changesView(await getDiff(id, changes.from, changes.to)); views.result.firstChild.lastChild.replaceWith(box); } catch (e) { diffBox.replaceChildren(e.message); }
  });
  const resultNode = el('div', { className: 'result' }, facts, diffBox);
  views.result.append(resultNode);

  /** Compare mode: one column per version, with what helps to choose. */
  function drawCompare() {
    views.result.replaceChildren(el('div', { className: 'versions' }, compared.options.map((o) => {
      const total = sum(o.files), lane = lanes.get(o.id), t = [...tests.values()].find((x) => x.lane === o.id);
      return el('article', { className: `version ${tone(o.agent)}` }, el('header', {}, el('h2', {}, NAMES[o.agent]), counts(total)),
        el('ul', { className: 'small' }, el('li', {}, plural(o.files.length, 'file')), lane?.started && el('li', {}, duration((lane.ended ?? last) - lane.started)), lane?.tokens > 0 && el('li', {}, `${tokens(lane.tokens)} tokens`),
          t && el('li', { className: o.passed ? 'good' : 'bad' }, o.passed ? 'Tests passed' : 'Tests failed')),
        el('div', { className: 'wrap summary' }, rich(o.summary ?? '')),
        el('div', { className: 'row' }, el('button', { type: 'button', className: 'button', onclick: () => openCommit(id, { agent: o.agent, subject: `${NAMES[o.agent]}\u2019s version`, parent: o.from, hash: o.to, t: compared.t }) }, 'See changes'),
          t?.output && el('details', { className: 'small' }, el('summary', {}, 'Test output'), el('pre', { className: 'wrap', tabIndex: 0 }, t.output))));
    })));
  }

  const draw = {
    run(e) {
      run = e;
      title.textContent = e.task;
      title.title = e.task;
      planNow.textContent = e.compare ? 'Getting the agents ready' : `${NAMES[e.planner]} is reading your project`;
    },
    status(e) {
      stage = e.status;
      over = !RUNNING.includes(stage);
      const text = {
        planning: 'Planning', 'approve-plan': 'The plan is ready for you', working: 'Agents are building', testing: 'Testing the combined work', reviewing: 'The agents are checking each other', combining: 'Two parts changed the same lines, and an agent is combining them', 'approve-pick': 'The versions are ready to compare', fixing: 'Fixing what the checks found', 'approve-merge': 'The result is ready for you',
        merged: `Merged into ${e.branch}`, undone: 'The merge was undone. The agents\u2019 branches are still there', reported: 'Finished. Nothing had to change in your project', kept: `Not merged. The combined work is on the branch ${e.branch}`, declined: 'Cancelled. Your project was not changed',
        interrupted: 'Interrupted because Orchestrator was closed. Commits made so far are on the agents\u2019 branches', stopped: 'Stopped. Commits made so far are on the agents\u2019 branches',
      }[stage] ?? STATUS[stage];
      const using = Object.keys(run.using ?? {}).map((a) => { const u = run.using[a]; const bits = [u?.account !== 'Main account' && u?.account, u?.model, u?.effort && `${u.effort} effort`, ['commands', 'full'].includes(u?.permissions) && levelName(a, u.permissions).toLowerCase()].filter(Boolean); return bits.length ? `${NAMES[a]}: ${bits.join(', ')}` : ''; }).filter(Boolean);
      status.replaceChildren(...[run.parent && el('a', { href: `#run/${run.parent.id}`, title: run.parent.task }, run.stage ? `Stage ${run.stage.n} of a bigger task` : 'Follow-up to an earlier task'), run.parent && '. ', `${text}.`, e.error && ` ${e.error}`, run.root && ` ${run.root}`, using.length && `. ${using.join('. ')}`].filter(Boolean));
      status.className = `status small ${['failed', 'conflict'].includes(stage) ? 'bad' : 'soft'}`;
      stop.hidden = over;
      stop.disabled = false;
      remove.hidden = !over;
      if (over) {
        questions.clear();
        drawAsk();
        planSpin.hidden = true;
        if (!planned) planNow.textContent = 'What the planner did';
        const lead = lanes.get('supervisor');
        if (lead?.state === 'idle') setNow(lead, ['merged', 'kept', 'reported'].includes(stage) ? 'Finished' : 'Stopped');
        for (const l of lanes.values()) { if (['working', 'waiting'].includes(l.state)) { l.state = 'off'; setNow(l, stage === 'stopped' ? 'Stopped' : 'Did not finish'); } drawMeta(l); }
        score.finish(Math.max(...[...lanes.values()].map((l) => l.ended ?? last), 0) || last);
      }
      drawStages();
      drawAfter();
      if (stage === 'fixing') resultLoaded = false;
      if (['working', 'fixing', 'combining'].includes(stage)) show('agents');
      if (['approve-merge', 'approve-pick', 'reported'].includes(stage)) show('result');
      if (live) refresh();
    },
    plan(e) {
      planned = e.plan;
      titles = Object.fromEntries(planned.subtasks.map((s) => [s.id, s.title]));
      lanes.clear();
      laneBox.replaceChildren();
      extra = [];
      drawPlan();
      if (run.supervise) addLane({ id: 'supervisor', title: 'Supervisor', agent: run.planner, depends_on: [], files: [] });
      planned.subtasks.forEach(addLane);
      views.agents.replaceChildren(score.node, laneBox);
      show('plan');
    },
    resume(e) {
      questions.clear();
      over = false;
      score.finish(undefined);
      drawAsk();
    },
    part(e) {
      titles[e.sub.id] = e.sub.title;
      const s = e.round ? { ...e.sub, round: e.round } : e.sub;
      addLane(s);
      if (e.round) { extra.push(s); drawPlan(); }
    },
    round(e) {
      const lead = lanes.get('supervisor');
      if (e.finished) { lead.state = 'done'; setNow(lead, 'The task is finished'); drawMeta(lead); }
      lead.feed.add(el('li', {}, el('div', { className: `review ${tone(e.by)}` }, el('h3', {}, e.finished ? 'The task is finished' : `Round ${e.round} is done, and there is more to do`), el('div', { className: 'wrap' }, rich(e.report)),
        e.parts.length > 0 && el('ul', { className: 'bullets' }, e.parts.map((p) => el('li', {}, p))))));
    },
    message(e) {
      const lane = lanes.get(e.lane), note = el('span', { className: 'small soft block' }, lane.leads ? 'Read before the next check' : 'Arrives with the next commit');
      lane.unread.push(note);
      lane.feed.add(el('li', { className: 'mine' }, el('span', { className: 'wrap' }, e.text), note));
    },
    delivered(e) { const lane = lanes.get(e.lane); for (const n of lane.unread.splice(0)) n.textContent = `${NAMES[lane.agent]} has read this`; },
    lanes(e) { base0 = e.base; openTabs(); for (const l of lanes.values()) drawMeta(l); },
    lane(e) {
      const lane = lanes.get(e.id);
      lane.state = e.state;
      if (lane.leads) {
        if (e.state === 'working') { lane.started ??= e.at; lane.ended = undefined; } else lane.ended = e.at;
        setNow(lane, e.text ?? 'Waits for the next finished part');
        drawMeta(lane);
        score.later();
        return;
      }
      if (e.branch) lane.branch.textContent = e.branch;
      lane.branch.title = lane.branch.textContent;
      if (e.state === 'working') { lane.started ??= e.at; lane.ended = undefined; lane.now.classList.remove('bad'); setNow(lane, lane.review?.supervisor && lane.review.verdict === 'needs_changes' ? 'Changing what the supervisor asked for' : 'Starting'); } else {
        if (lane.started) lane.ended ??= e.at;
        setNow(lane, { done: 'Finished', failed: `Failed: ${e.error}`, 'no-changes': 'Finished without changing anything', skipped: `Skipped: ${e.error}`, conflict: `Finished, but ${e.error}`, 'not-picked': 'Finished, but another version was picked' }[e.state]);
        lane.now.classList.toggle('bad', ['failed', 'conflict'].includes(e.state));
        if (e.extra?.length) lane.feed.add(el('li', { className: 'say small soft' }, `Also changed files outside the plan: ${e.extra.join(', ')}`));
      }
      drawMeta(lane);
      score.later();
    },
    act(e) {
      if (e.lane === 'plan') { planFeed.act(e); return; }
      const lane = lanes.get(e.lane);
      lane.feed.act(e);
      if (lane.state !== 'working') return;
      lane.acts.push([e.at, e.kind]);
      if (e.kind !== 'problem') setNow(lane, e.kind === 'say' ? firstLine(e.text) : e.state === 'done' ? 'Thinking' : `${DOING[e.kind]} ${firstLine(e.text)}`);
    },
    pause(e) {
      const text = e.until > e.t ? `Paused until ${resetText(e.until)}` : 'Trying again';
      if (e.lane === 'plan') planNow.textContent = text; else setNow(lanes.get(e.lane), text);
    },
    handover(e) {
      if (e.lane === 'plan') { planNow.textContent = `${NAMES[e.agent]} is reading your project`; return; }
      const lane = lanes.get(e.lane);
      if (e.agent !== lane.agent) {
        lane.feed.add(el('li', { className: 'say' }, el('strong', {}, `${NAMES[e.agent]} takes over from here.`)));
        lane.agent = e.agent;
        lane.node.className = `lane ${tone(e.agent)}`;
        lane.who.textContent = NAMES[e.agent];
        lane.feed.setOwner(e.agent);
      }
      setNow(lane, 'Continuing');
      score.later();
    },
    commit(e) {
      const lane = lanes.get(e.lane);
      lane.commits.push(e);
      lane.feed.add(el('li', { className: tone(e.agent) }, el('button', { type: 'button', className: `commit ${live ? 'fresh' : ''}`, onclick: () => openCommit(id, e) }, el('i'), el('strong', {}, e.subject), e.body && el('span', { className: 'small wrap' }, rich(e.body)), el('span', { className: 'stat small soft' }, plural(e.files.length, 'file'), counts(sum(e.files))))));
      const card = lane.feed.list.lastElementChild.firstElementChild;
      setTimeout(() => card.classList.remove('fresh'), 1500); // or it would flash again whenever this tab is shown
      if (lane.state === 'working') setNow(lane, `Committed: ${e.subject}`);
      drawMeta(lane);
      score.later();
    },
    note(e) { notes.hidden = false; notes.append(el('p', { className: 'wrap' }, e.text)); },
    test(e) { tests.set(`${e.lane ?? ''} ${e.command}`, e); },
    usage(e) {
      const u = used.get(e.agent) ?? { ms: 0, input: 0, output: 0 };
      u.ms += e.ms ?? 0; u.input += e.input ?? 0; u.output += e.output ?? 0;
      used.set(e.agent, u);
      const lane = (e.kind === 'work' || e.lane === 'supervisor') && lanes.get(e.lane);
      if (lane) { lane.tokens += (e.input ?? 0) + (e.output ?? 0); drawMeta(lane); }
    },
    compare(e) { compared = e; openTabs(); },
    commands(e) { run.test = e.test; drawStages(); },
    check(e) {
      const lane = lanes.get(e.lane), say = (cls, lead, text) => el('details', { className: `step ${cls}` }, el('summary', {}, lead, el('span', { className: 'clip' }, text)), el('pre', { className: 'wrap', tabIndex: 0 }, `${e.command}${e.output ? `\n\n${e.output}` : ''}`));
      const item = el('li', {}, e.state === 'running' ? say('', el('span', { className: 'spin' }), e.test ? 'Running the tests' : 'Checking that everything still builds') : e.state === 'passed' ? say('', icon('check'), e.test ? 'Tests passed' : 'Everything still builds') : say('bad', icon('problem'), e.test ? 'Tests failed' : 'The build check failed'));
      if (lane.checking) lane.checking.replaceWith(item); else lane.feed.add(item);
      lane.checking = e.state === 'running' ? item : null;
    },
    review(e) {
      const lane = lanes.get(e.lane), by = NAMES[e.by];
      lane.review = e;
      if (e.supervisor) {
        const good = e.verdict === 'good', text = e.state === 'running' ? 'The supervisor is testing and checking this' : good ? 'Accepted by the supervisor' : `Sent back by the supervisor with ${plural(e.issues.length, 'point')}`;
        setNow(lane, text);
        if (e.state === 'running') return;
        const points = () => e.issues.length > 0 && el('ul', { className: 'bullets' }, e.issues.map((i) => el('li', { className: 'wrap' }, rich(i))));
        lane.feed.add(el('li', {}, el('div', { className: `review ${tone(e.by)}` }, el('h3', {}, text), points())));
        lanes.get('supervisor').feed.add(el('li', {}, el('details', { className: `step ${good ? '' : 'bad'}` }, el('summary', {}, icon(good ? 'check' : 'undo'), el('span', { className: 'clip' }, `${good ? 'Accepted' : 'Sent back'}: ${lane.sub.title}`)), points() || el('p', { className: 'small soft' }, 'Nothing had to change.'))));
        return;
      }
      const box = el('div', { className: `review ${tone(e.by)}` }, el('h3', {}, e.state === 'running' ? `${by} is checking this work` : { good: `${by} checked this and found no problems`, needs_changes: `${by} found ${plural(e.issues.length, 'problem')}`, failed: `${by} could not check this` }[e.verdict]),
        e.issues?.length > 0 && el('ul', { className: 'bullets' }, e.issues.map((i) => el('li', { className: 'wrap' }, rich(i)))));
      if (e.state === 'done') lane.feed.add(el('li', {}, box)); else setNow(lane, `${by} is checking this work`);
      if (e.state === 'done') setNow(lane, { good: `Finished, and ${by} found no problems`, needs_changes: `Finished, and ${by} found ${plural(e.issues.length, 'problem')}`, failed: `Finished. ${by} could not check it` }[e.verdict]);
    },
    changes(e) { changes = e; resultLoaded = false; views.result.replaceChildren(resultNode); openTabs(); },
    ask(e) {
      questions.set(e.n, e);
      if (e.kind === 'plan') { draft = structuredClone(planned); editing = true; drawPlan(); }
      drawAsk();
    },
    answer(e) {
      const q = questions.get(e.id);
      questions.delete(e.id);
      if (q?.kind === 'plan') { editing = false; drawPlan(); if (e.change) views.plan.prepend(el('div', { className: 'thinking again' }, el('header', {}, el('span', { className: 'loading' }), el('h2', {}, 'Making a new plan')), el('p', { className: 'wrap soft' }, e.change))); }
      drawAsk();
    },
  };

  const reply = (e, body) => attempt(async () => {
    const all = ask.querySelectorAll('button');
    all.forEach((b) => { b.disabled = true; });
    try { await api(`/api/runs/${id}/answer`, { ask: e.n, ...(typeof body === 'function' ? body() : body) }); } catch (err) { all.forEach((b) => { b.disabled = false; }); throw err; }
  });
  /** Says who can reach more than its own copy, before anything starts. */
  const wide = () => { const who = Object.entries(run.using ?? {}).filter(([a, u]) => u.permissions === 'full' || (u.permissions === 'commands' && a !== 'codex')).map(([a]) => NAMES[a]); return who.length ? `${who.join(' and ')} can run commands outside ${who.length > 1 ? 'their' : 'its'} copy of the project. ` : ''; };
  function drawAsk() {
    const e = [...questions.values()][0];
    document.title = `${e ? 'Needs you: ' : ''}${(run.task ?? 'Task').slice(0, 60)}, Orchestrator`;
    if (!e) { ask.replaceChildren(); return; }
    const yes = { yes: true }, no = { yes: false }, unsaved = e.state === 'unsaved';
    const [text, detail, ...buttons] = {
      git: () => [unsaved ? 'Commit your unsaved changes first?' : 'Set up git in this folder?', unsaved ? `${plural(e.count, 'file')}: ${e.changes?.join(', ')}` : 'The agents need it to work on separate branches. Your files stay as they are.', [unsaved ? 'Commit and continue' : 'Set up git', yes], ['Cancel', no]],
      plan: () => ['Start the agents with this plan?', `${wide()}${run.supervise ? 'The supervisor can hand out more work later, with the same permissions and commands. ' : ''}You can still change the parts above. ${wide() ? '' : 'Your project stays as it is until you merge.'}`, ['Start agents', planBody], ['Cancel', no]],
      merge: () => [`Merge this into ${e.branch}?`, 'The agents\u2019 branches stay, so you can look back at each commit.', [`Merge into ${e.branch}`, yes], ['Keep separate', no]],
      pick: () => ['Which version do you want?', 'The other versions stay on their own branches.', ...e.options.map((o) => [`Use ${NAMES[compared?.options.find((x) => x.id === o)?.agent] || o}\u2019s`, { pick: o }]), ['Stop here', no]],
      budget: () => [`This task has used ${tokens(e.used)} tokens`, `Your limit was ${tokens(e.allowed)}. When you stop, the work so far is kept and you can continue later.`, [`Go on for ${tokens(e.more)} more`, yes], ['Stop here', no]],
      rejected: () => [`The supervisor does not accept \u201c${e.title}\u201d`, `It was sent back ${plural(e.times, 'time')}. Still open: ${e.issues.join(' ')}`.slice(0, 700), ['Let them try again', { choice: 'again' }], ['Use it anyway', { choice: 'use' }], ['Leave it out', no]],
      rounds: () => [`The supervisor wants to go on after ${plural(e.rounds, 'round')}`, `${e.report} Next: ${e.parts.join(', ')}.`.slice(0, 700), [`Go on, up to ${e.more} more rounds`, yes], ['End it here', no]],
      unfinished: () => [`\u201c${e.title}\u201d is not finished`, `${NAMES[e.agent]}: ${e.error}. Its commits are safe.${e.waiting?.length ? ` Without it, ${e.waiting.join(' and ')} cannot start.` : ''}`,
        ['Continue this part', { choice: 'again' }], ...(e.others ?? []).slice(0, 2).map((a) => [`Let ${NAMES[a]} finish it`, { to: a }]), ['Go on without it', no]],
      limit: () => [`${NAMES[e.agent]} has reached its usage limit`, `${e.account ? `Account: ${e.account}. ` : ''}${e.resetsAt ? `It resets ${resetText(e.resetsAt)}. ` : ''}Work done so far is safe. Waiting only works while Orchestrator stays open.`,
        ...(e.others ?? [e.agent === 'claude' ? 'codex' : 'claude']).slice(0, 3).map((a) => [`Let ${NAMES[a]} finish it`, { to: a }]), [e.resetsAt > Date.now() ? 'Wait for the reset' : 'Try again now', { choice: 'wait' }], ['Stop this part', no]],
    }[e.kind]();
    ask.replaceChildren(el('div', { className: 'ask' }, el('div', {}, el('h2', {}, text), el('p', { className: 'small wrap' }, detail)),
      el('div', { className: 'row' }, buttons.map(([label, body], i) => el('button', { type: 'button', className: `button ${i ? '' : 'main'}`, onclick: reply(e, body) }, label)))));
  }

  main.replaceChildren(el('div', { className: 'run' }, el('header', { className: 'run-head' }, title, status, el('div', { className: 'row actions' }, goOn, tryIt, github, undo, stop, remove)),
    el('div', { className: 'bar' }, tablist, stages), ...[el('div', { className: 'views' }, Object.values(views))], el('div', { className: 'dock' }, notes, ask)));
  openTabs();
  show('plan');
  drawStages();

  let ended = 0;
  const source = new EventSource(`/api/runs/${id}/events`);
  source.onmessage = (m) => {
    const e = JSON.parse(m.data);
    live = Date.now() - e.t < 5000;
    if (e.type === 'resume' && last) skew += e.t - (last + skew);
    e.at = e.t - skew;
    if (e.status !== 'interrupted') { last = e.at; ended = e.t; }
    draw[e.type]?.(e);
  };
  source.addEventListener('end', () => { 
    const watched = stage === 'merged' && Date.now() - ended < 60000;
    live = false;
    source.close();
    refresh().then(() => {
      // The next stage of a big task has just started: go there, because it will need an OK.
      const next = watched && state.runs.find((r) => r.parent === id && r.stage && r.live);
      if (next && location.hash === `#run/${id}`) { location.hash = `run/${next.id}`; toast(`Stage ${next.stage} has started.`, true); } else drawAfter();
    });
  });
  let lost = null;
  source.onerror = () => {
    if (over) { source.close(); return; }
    lost ??= [...status.childNodes];
    status.className = 'status small bad';
    status.textContent = source.readyState === EventSource.CLOSED ? 'This task could not be opened. It may have been deleted.' : 'Lost the connection. Trying again.';
  };
  source.onopen = () => { if (lost) { if (!over) { status.replaceChildren(...lost); status.className = 'status small soft'; } lost = null; } };
  leave = () => { source.close(); clearInterval(tick); };
}

/* ---------- Start ---------- */
const themeButton = document.getElementById('theme');
const THEMES = { auto: 'Theme: same as Windows', light: 'Theme: light', dark: 'Theme: dark' };
function setTheme(t) {
  if (t === 'auto') delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = t;
  localStorage.setItem('theme', t);
  themeButton.title = THEMES[t];
  themeButton.setAttribute('aria-label', `${THEMES[t]}. Change it`);
}
themeButton.append(icon('theme'));
themeButton.addEventListener('click', () => { const all = Object.keys(THEMES); setTheme(all[(all.indexOf(localStorage.getItem('theme')) + 1) % all.length]); toast(themeButton.title, true); });
setTheme(Object.hasOwn(THEMES, localStorage.getItem('theme') ?? '') ? localStorage.getItem('theme') : 'auto');
document.getElementById('new-task').append(icon('plus'), 'New task');
document.getElementById('skills-link').append(icon('skill'), 'Skills');

const bell = document.getElementById('bell');
const drawBell = () => {
  const on = localStorage.getItem('notify') === 'on' && window.Notification?.permission === 'granted';
  bell.title = on ? 'Notifications are on' : 'Notifications are off';
  bell.setAttribute('aria-label', bell.title);
  bell.setAttribute('aria-pressed', String(on));
};
bell.append(icon('bell'));
bell.addEventListener('click', async () => {
  if (!('Notification' in window)) { toast('This browser cannot show notifications.'); return; }
  if (bell.getAttribute('aria-pressed') === 'true') localStorage.setItem('notify', 'off');
  else if (await Notification.requestPermission() === 'granted') { localStorage.setItem('notify', 'on'); toast('You will be notified when a task needs you. Keep this page open, in the background is fine.', true); }
  else { toast('Your browser blocks notifications for this page. Allow them in its address bar, then try again.'); return; }
  drawBell();
});
drawBell();

function route() {
  leave();
  leave = () => {};
  const id = location.hash.match(/^#run\/([\w-]+)$/)?.[1];
  if (id) showRun(id); else if (location.hash === '#accounts') showAccounts(); else if (location.hash === '#skills') showSkills(); else showForm();
  drawSide();
}
addEventListener('hashchange', route);
await refresh();
route();
loadBook();
new Worker('/worker.js').onmessage = () => look().catch(() => {}); // a stopped app is reported by whatever the user does next
