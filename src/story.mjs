/** Titles are written by people and agents, so nothing in them may format, link or call anybody. */
export const plain = (text, max = 90) => { const t = String(text ?? '').replace(/\s+/g, ' ').trim(); return (t.length > max ? `${t.slice(0, max - 1).trimEnd()}\u2026` : t).replace(/[\\*_~`|>#[\]()<:@-]/g, '\\$&'); };

const COLOR = { work: 0x4f8ff7, wait: 0xf2a33a, good: 0x3fb27f, bad: 0xe5534b, off: 0x8b919a };
const NEEDS = { git: 'Your project needs a decision', plan: 'The plan is ready for you', merge: 'The result is ready to merge', pick: 'The versions are ready to compare', limit: 'An agent reached its usage limit', unfinished: 'A part is not finished', stuck: 'An agent is going in circles', budget: 'The token limit is reached', rejected: 'The supervisor does not accept a part', rounds: 'The supervisor wants to go on', questions: 'The planner has a question' };
const ENDS = { merged: ['\u2705 Finished and merged', 'good'], kept: ['\u2705 Finished, not merged', 'good'], reported: ['\u2705 Finished', 'good'], failed: ['\u274c The task failed', 'bad'], conflict: ['\u274c The agents\u2019 work clashed', 'bad'], stopped: ['\u23f9\ufe0f Stopped', 'off'] };
const STEPS = { planning: 'Planning', 'approve-questions': 'Waiting for you', 'approve-plan': 'Waiting for you', 'approve-merge': 'Waiting for you', 'approve-pick': 'Waiting for you', working: 'Building', testing: 'Testing', reviewing: 'Checking', combining: 'Combining the work', fixing: 'Fixing', dueling: 'Agent duel', answering: 'Answering' };
const WHY = { flagged: 'was refused by its safety check', timeout: 'gave no answer in time', failed: 'failed twice' };
const ICON = { wait: '\u25ab\ufe0f', work: '\ud83d\udd35', check: '\ud83d\udd0d', back: '\u21a9\ufe0f', done: '\u2705', bad: '\u26a0\ufe0f' };
const SAYS = { wait: '', work: 'working', check: 'being checked', back: 'changing what was asked', done: '', bad: 'did not finish' };

export const tokensText = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)} million` : n >= 1000 ? `${Math.round(n / 1000)} thousand` : String(n));
const timeText = (ms) => { const m = Math.max(1, Math.round(ms / 60000)); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`; };
const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** The answers a question can get from Discord: [label, what the app understands, style]. Null when it has to be seen in the app first. */
function answersTo(e, { nameOf, commands, issue, keys }) {
  const to = (verb) => (e.others ?? []).slice(0, 2).map((a) => [`${verb} ${nameOf(a)}`, { to: a }]);
  switch (e.kind) {
    // Commands run with the user's own rights, and an issue can be written by anybody. Both are looked at in the app.
    case 'plan': return commands || issue ? null : [['Start', { yes: true }, 'good'], ['Cancel', { yes: false }]];
    case 'merge': return keys || issue ? null : [['Merge', { yes: true }, 'good'], ['Keep separate', { yes: false }]];
    case 'rounds': return [['Go on', { yes: true }, 'good'], ['End it here', { yes: false }]];
    case 'budget': return [['Go on', { yes: true }, 'good'], ['Stop here', { yes: false }]];
    case 'limit': return [...to('Use'), [e.resetsAt > e.t ? 'Wait for the reset' : 'Try again now', { choice: 'wait' }], ['Stop this part', { yes: false }]];
    case 'unfinished': return [['Continue', { choice: 'again' }, 'good'], ...to('Use'), ['Go on without it', { yes: false }]];
    case 'stuck': return [...to('Use'), ['Try another way', { choice: 'again' }], ['Stop this part', { yes: false }]];
    case 'rejected': return [...to('Use'), ['Try again', { choice: 'again' }], ['Use it anyway', { choice: 'use' }], ['Leave it out', { yes: false }]];
    default: return null;
  }
}

/**
 * Follows one task and turns it into Discord embeds.
 * `hear(event)` returns { card, posts }: `card` says that the status card changed, and each post is { embed, main, ask, answers }.
 * It says titles, names and what happened. Never errors, code, commands or folders, because those can hold private things.
 */
export function makeStory({ task, nameOf, past = [], unattended = false, now = Date.now }) {
  const title = plain(String(task).trim().split('\n')[0], 120), parts = new Map(), told = new Set(), asked = new Map();
  let supervise = false, step = 'Starting', round = 0, commits = 0, used = 0, first, last, end = null, commands = false, issue = false, changes = null, tests = null, waits = 0;
  const name = (a) => plain(nameOf(a), 40), part = (id) => `**${plain(parts.get(id)?.title ?? (id === 'supervisor' ? 'the supervision' : id === 'plan' ? 'the plan' : id), 70)}**`;
  const set = (id, state) => { const p = parts.get(id); if (p) p.state = state; };
  const learn = (e) => {
    if (e.t) { first ??= e.t; last = e.t; }
    if (e.type === 'run') { supervise = Boolean(e.supervise); issue = Boolean(e.issue); }
    if (e.type === 'resume') { end = null; asked.clear(); waits = 0; }
    if (e.type === 'plan') {
      parts.clear();
      for (const s of e.plan?.subtasks ?? []) parts.set(s.id, { title: s.title, agent: s.agent, state: 'wait' });
      commands = ['setup_command', 'check_command', 'test_command', 'run_command'].some((k) => e.plan?.[k]);
    }
    if (e.type === 'part') parts.set(e.sub.id, { title: e.sub.title, agent: e.sub.agent, state: 'wait' });
    if (e.type === 'changed') Object.assign(parts.get(e.sub.id) ?? {}, { title: e.sub.title, agent: e.sub.agent });
    if (e.type === 'dropped' || e.type === 'lane' && e.state === 'left') parts.delete(e.lane ?? e.id);
    if (e.type === 'handover' && parts.has(e.lane)) parts.get(e.lane).agent = e.agent;
    if (e.type === 'lane') set(e.id, { working: parts.get(e.id)?.state === 'back' ? 'back' : 'work', done: supervise ? 'check' : 'done', 'no-changes': supervise ? 'check' : 'done', failed: 'bad', skipped: 'bad', conflict: 'bad' }[e.state] ?? parts.get(e.id)?.state);
    if (e.type === 'review' && e.supervisor) set(e.lane, e.state === 'running' ? 'check' : e.verdict === 'good' ? 'done' : 'back');
    if (e.type === 'commit') commits++;
    if (e.type === 'usage') used += (e.input ?? 0) + (e.output ?? 0);
    if (e.type === 'round') round = e.round;
    if (e.type === 'changes') changes = e;
    if (e.type === 'test' && !e.lane && e.state !== 'running') tests = e.state;
    if (e.type === 'ask') { waits++; asked.set(e.n, e); }
    if (e.type === 'answer' && asked.delete(e.id)) waits--;
    if (e.type === 'status') { step = STEPS[e.status] ?? step; end = ENDS[e.status] ?? null; }
  };
  past.forEach(learn);

  const field = (label, value, inline = true) => ({ name: label, value: String(value), inline });
  const facts = () => [field('Time', timeText((last ?? now()) - (first ?? now()))), field('Tokens', used ? tokensText(used) : 'None yet'), field('Commits', commits)];
  const result = () => {
    if (!changes) return [];
    const add = changes.files.reduce((n, f) => n + f.add, 0), del = changes.files.reduce((n, f) => n + f.del, 0);
    return [field('Changes', `${count(changes.files.length, 'file')}\n+${add} \u2212${del}`), field('Tests', { passed: '\u2705 Passed', failed: '\u26a0\ufe0f Failed' }[tests] ?? 'None were run'), ...(changes.warnings?.length ? [field('Look at this', changes.warnings.slice(0, 6).map((w) => `\u2022 ${plain(w, 120)}`).join('\n'), false)] : [])];
  };
  const embed = (color, over) => ({ color: COLOR[color], footer: { text: 'Orchestrator' }, timestamp: new Date(now()).toISOString(), ...over });
  const small = (color, text) => embed(color, { description: text, author: { name: title.replace(/\\(.)/g, '$1').slice(0, 200) } });

  /** The status card: one message that is kept up to date while the task goes on. */
  const card = () => {
    const all = [...parts.values()], done = all.filter((p) => p.state === 'done').length, shown = all.slice(-12);
    const bar = all.length ? `${'\u25b0'.repeat(Math.round((done / all.length) * 12))}${'\u25b1'.repeat(12 - Math.round((done / all.length) * 12))}  **${done} of ${all.length}** parts finished` : 'The planner is reading the project.';
    const list = shown.map((p) => `${ICON[p.state]} ${plain(p.title, 80)} \u2014 ${name(p.agent)}${SAYS[p.state] ? `, *${SAYS[p.state]}*` : ''}`);
    return embed(end ? end[1] : waits && !unattended ? 'wait' : 'work', {
      title, description: `${bar}${list.length ? `\n\n${all.length > shown.length ? `*${all.length - shown.length} earlier parts*\n` : ''}${list.join('\n')}` : ''}`,
      fields: [field('Now', end ? end[0] : waits && !unattended ? '\ud83d\udd14 Waiting for you' : step), ...(round ? [field('Round', round + (end ? 0 : 1))] : []), ...facts()],
    });
  };

  const post = (e) => {
    if (e.type === 'ask') {
      if (unattended) return null;
      const answers = answersTo(e, { nameOf, commands, issue, keys: changes?.warnings?.some((w) => /password or key/i.test(w)) });
      const about = e.lane && parts.has(e.lane) ? `It is about ${part(e.lane)}.` : e.kind === 'plan' ? [...parts.values()].map((p) => `\u2022 ${plain(p.title, 80)} \u2014 ${name(p.agent)}`).join('\n') : e.kind === 'rounds' ? `It wants to do next:\n${(e.parts ?? []).map((p) => `\u2022 ${plain(p, 90)}`).join('\n')}` : e.kind === 'budget' ? `It has used ${tokensText(e.used)} tokens.` : '';
      return { main: true, ask: e.n, answers, embed: embed('wait', { title: `\ud83d\udd14 ${NEEDS[e.kind] ?? 'There is a question'}`, author: small('wait', '').author, description: about.slice(0, 2000) || undefined, fields: [...(e.kind === 'merge' ? result() : []), ...(e.kind === 'rejected' && e.cost ? [field('Tokens for this part', tokensText(e.cost))] : [])] }) };
    }
    if (e.type === 'handover' && (e.from || e.limitOf || e.refused)) return { embed: small('wait', `\ud83d\udd01 ${e.refused ? `The supervisor refused ${part(e.lane)} ${e.refused} times` : `${name(e.from ?? e.limitOf)} ${e.limitOf ? 'reached its usage limit' : WHY[e.why] ?? 'stopped'}`}. **${name(e.agent)}** takes over${e.refused ? '' : ` ${part(e.lane)}`}.`) };
    if (e.type === 'lane' && e.id !== 'supervisor') {
      if (e.state === 'done' && !supervise) return { embed: small('good', `\u2705 ${name(parts.get(e.id)?.agent ?? '')} finished ${part(e.id)}.`) };
      if (e.state === 'failed' && e.error !== 'stopped') return { embed: small('bad', `\u26a0\ufe0f ${part(e.id)} did not finish.`) };
      if (e.state === 'conflict') return { embed: small('bad', `\u26a0\ufe0f ${part(e.id)} clashes with the other work.`) };
    }
    if (e.type === 'review' && e.supervisor && e.state === 'done' && e.verdict === 'good') return { embed: small('good', `\u2705 ${name(parts.get(e.lane)?.agent ?? '')} finished ${part(e.lane)}, and the supervisor accepted it.`) };
    if (e.type === 'early') return { embed: small('good', `\ud83d\udce5 ${e.parts.length === 1 ? '1 part was' : `${e.parts.length} parts were`} merged early.`) };
    if (e.type === 'status' && ENDS[e.status]) return { main: true, embed: embed(ENDS[e.status][1], { title: ENDS[e.status][0], author: small('off', '').author, fields: [...result(), ...facts()] }) };
    return null;
  };
  return {
    card,
    /** Whether a question still waits for an answer. */
    open: (n) => asked.has(n),
    hear(e) {
      if (told.has(e.n)) return { posts: [] };
      told.add(e.n);
      const before = JSON.stringify([...parts.values()]) + step + end + waits;
      learn(e);
      const p = post(e);
      return { card: before !== JSON.stringify([...parts.values()]) + step + end + waits || ['run', 'resume', 'commit', 'usage'].includes(e.type), posts: p ? [p] : [], over: e.type === 'status' && Boolean(ENDS[e.status]), answered: e.type === 'answer' ? e.id : undefined };
    },
  };
}

const NIGHT = { merged: '\u2705 merged', kept: '\ud83d\udce6 waits for you to merge it', reported: '\u2705 answered', failed: '\u274c failed', conflict: '\u274c clashed', stopped: '\u23f9\ufe0f stopped' };
/** What a night shift did, for the morning. */
export function nightEmbed(n) {
  const did = n.jobs.filter((j) => j.state === 'done'), good = did.filter((j) => ['merged', 'kept', 'reported'].includes(j.status)).length, used = n.jobs.reduce((sum, j) => sum + (j.tokens ?? 0), 0);
  return { color: good === n.jobs.length ? COLOR.good : good ? COLOR.wait : COLOR.bad, title: '\u2600\ufe0f Your night shift is done', description: n.jobs.slice(0, 20).map((j) => `${plain(j.task.split('\n')[0], 90)}\n\u2514 ${j.state === 'done' ? NIGHT[j.status] ?? 'ended' : 'not done'}`).join('\n').slice(0, 4000), fields: [{ name: 'Finished', value: `${good} of ${n.jobs.length}`, inline: true }, { name: 'Tokens', value: used ? tokensText(used) : 'None', inline: true }], footer: { text: 'Orchestrator' }, timestamp: new Date().toISOString() };
}
