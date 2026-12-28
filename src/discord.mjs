import fs from 'node:fs';
import path from 'node:path';
import { UserError } from './git.mjs';

const HOSTS = ['discord.com', 'discordapp.com', 'ptb.discord.com', 'canary.discord.com'];
/** The address of a webhook, checked. Whoever has it can write in the channel, so it is treated like a password. */
export function webhookAddress(text) {
  let u;
  try { u = new URL(String(text ?? '').trim()); } catch { /* reported below */ }
  if (!u || u.protocol !== 'https:' || !HOSTS.includes(u.host) || u.username || !/^\/api\/(v\d+\/)?webhooks\/\d{5,25}\/[\w-]{20,200}\/?$/.test(u.pathname)) throw new UserError('That is not a Discord webhook address. It starts with https://discord.com/api/webhooks/');
  const thread = u.searchParams.get('thread_id');
  return `https://${u.host}${u.pathname.replace(/\/$/, '')}${/^\d{5,25}$/.test(thread ?? '') ? `?thread_id=${thread}` : ''}`;
}

/** Titles are written by people and agents, so nothing in them may format, link or call anybody. */
const plain = (text, max = 90) => { const t = String(text ?? '').replace(/\s+/g, ' ').trim(); return (t.length > max ? `${t.slice(0, max - 1).trimEnd()}\u2026` : t).replace(/[\\*_~`|>#[\]()<:@-]/g, '\\$&'); };
const NEEDS = { git: 'your project needs a decision', plan: 'the plan is ready for you', merge: 'the result is ready to merge', pick: 'the versions are ready to compare', limit: 'an agent reached its usage limit', unfinished: 'a part is not finished', stuck: 'an agent is going in circles', budget: 'the token limit is reached', rejected: 'the supervisor does not accept a part', rounds: 'the supervisor wants to go on', questions: 'the planner has a question' };
const ENDS = { merged: '\u2705 Finished and merged', kept: '\u2705 Finished. The work is on its own branch, not merged', reported: '\u2705 Finished. The answer is ready', failed: '\u274c The task failed', conflict: '\u274c The agents\u2019 work clashed, so it was not combined', stopped: '\u23f9\ufe0f Stopped' };
const WHY = { flagged: 'was refused by its safety check', timeout: 'gave no answer in time', failed: 'failed twice' };

/**
 * Turns the events of one task into short lines: { text, main }. `main` marks the ones that matter to somebody who is away.
 * It says titles, names and what happened. Never errors, code, commands or folders, because those can hold private things.
 */
export function makeTeller({ nameOf, past = [], unattended = false }) {
  const titles = new Map([['supervisor', 'the supervision'], ['plan', 'the plan']]), told = new Set();
  let supervise = false;
  const learn = (e) => {
    if (e.type === 'run') supervise = Boolean(e.supervise);
    if (e.type === 'plan') for (const s of e.plan?.subtasks ?? []) titles.set(s.id, s.title);
    if (e.type === 'part') titles.set(e.sub.id, e.sub.title);
  };
  past.forEach(learn);
  const part = (id) => `\u201c${plain(titles.get(id) ?? id, 70)}\u201d`;
  const line = (e) => {
    if (e.type === 'run') return ['\u25b6\ufe0f Started'];
    if (e.type === 'resume') return ['\u25b6\ufe0f Continued'];
    if (e.type === 'ask') return !unattended && [`\ud83d\udd14 **Needs you:** ${NEEDS[e.kind] ?? 'there is a question'}${e.lane && titles.has(e.lane) ? ` (${part(e.lane)})` : ''}`, true];
    if (e.type === 'handover' && (e.from || e.limitOf || e.refused)) return [`\ud83d\udd01 ${e.refused ? `The supervisor refused ${part(e.lane)} ${e.refused} times` : `${plain(nameOf(e.from ?? e.limitOf))} ${e.limitOf ? 'reached its usage limit' : WHY[e.why] ?? 'stopped'}`}, so ${plain(nameOf(e.agent))} takes over${e.refused ? '' : ` ${part(e.lane)}`}`];
    if (e.type === 'lane' && e.id !== 'supervisor') {
      if (e.state === 'done' && !supervise) return [`\u2714\ufe0f ${part(e.id)} is finished`];
      if (e.state === 'failed' && e.error !== 'stopped') return [`\u26a0\ufe0f ${part(e.id)} did not finish`];
      if (e.state === 'conflict') return [`\u26a0\ufe0f ${part(e.id)} clashes with the other work`];
    }
    if (e.type === 'review' && e.supervisor && e.state === 'done') return [e.verdict === 'good' ? `\u2714\ufe0f ${part(e.lane)} is finished and accepted` : `\u21a9\ufe0f ${part(e.lane)} was sent back for changes`];
    if (e.type === 'test' && !e.lane && e.state !== 'running') return [`${e.state === 'passed' ? '\u2714\ufe0f The tests passed' : '\u26a0\ufe0f The tests failed'}`];
    if (e.type === 'early') return [`\u2714\ufe0f ${e.parts.length === 1 ? '1 part was' : `${e.parts.length} parts were`} merged early`];
    if (e.type === 'status' && ENDS[e.status]) return [ENDS[e.status], true];
    return null;
  };
  return (e) => {
    learn(e);
    const l = !told.has(e.n) && line(e);
    told.add(e.n);
    return l ? { text: l[0], main: Boolean(l[1]) } : null;
  };
}

const send = (url, body, signal) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), redirect: 'error', signal });

/**
 * Sends updates about tasks to a Discord channel of the user. Tasks never wait for it, and it can never make one fail.
 * `post(url, body, signal)` answers like fetch.
 */
export function openDiscord(home, { post = send, gapMs = 1500, retryMs = [5000, 30000, 120000] } = {}) {
  const file = path.join(home, 'discord.json');
  const read = () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; } };
  const write = (v) => { fs.mkdirSync(home, { recursive: true }); fs.writeFileSync(`${file}.new`, JSON.stringify(v, null, 2), { mode: 0o600 }); fs.renameSync(`${file}.new`, file); };
  let waiting = [], busy = null, problem, gone = false, sentAt, closing = false, wake = () => {}; // `gone`: Discord does not know the webhook any more
  const pause = (ms) => new Promise((resolve) => { const timer = setTimeout(resolve, ms); wake = () => { clearTimeout(timer); resolve(); }; });
  const message = (content) => ({ username: 'Orchestrator', content, allowed_mentions: { parse: [] }, flags: 4 });

  /** One message. Returns nothing when it arrived, or { wait } to try again, or { problem, gone }. */
  async function deliver(url, content) {
    let r;
    try { r = await post(url, message(content), AbortSignal.timeout(10000)); } catch { return { retry: true, problem: 'Discord could not be reached.' }; }
    if (r.ok) return null;
    if (r.status === 429) { const s = Number((await r.json().catch(() => ({}))).retry_after); return { wait: Math.min(300000, Math.max(1000, (s > 0 ? s : 5) * 1000)), problem: 'Discord asked to wait a moment.' }; }
    if ([401, 403, 404].includes(r.status)) return { gone: true, problem: 'Discord does not know this webhook any more. Connect a new one.' };
    return { retry: r.status >= 500, problem: `Discord did not take the message (${r.status}).` };
  }
  /** What waits, joined to as few messages as possible. */
  function nextMessage() {
    let content = '', title, n = 0;
    for (const l of waiting) {
      const more = `${l.title === title ? '' : `${content ? '\n' : ''}**${l.title}**\n`}${l.text}\n`;
      if (content && content.length + more.length > 1900) break;
      content += more; title = l.title; n++;
    }
    return { content, n };
  }
  async function work() {
    let failed = 0;
    while (waiting.length && !gone) {
      if (!closing) await pause(gapMs); // more often comes right after
      const { url } = read();
      if (!url) { waiting = []; return; }
      const { content, n } = nextMessage(), batch = waiting.slice(0, n), bad = await deliver(url, content);
      if (bad && url !== read().url) continue; // changed meanwhile, so that answer is about the old one
      const done = () => { waiting = waiting.filter((x) => !batch.includes(x)); failed = 0; };
      problem = bad?.problem;
      if (!bad) { done(); sentAt = Date.now(); continue; }
      if (bad.gone) { gone = true; waiting = []; return; }
      if (closing || !bad.wait && (!bad.retry || failed >= retryMs.length)) { done(); if (closing) return; continue; }
      await pause(bad.wait ?? retryMs[failed++]);
    }
  }
  const say = (title, text) => {
    if (gone || closing || !read().url) return;
    waiting.push({ title, text });
    if (waiting.length > 200) waiting.shift();
    busy ??= work().catch(() => {}).finally(() => { busy = null; });
  };
  return {
    /** Never the address itself: the page does not need it. */
    view: () => { const { url, level } = read(); return { on: Boolean(url), level: level ?? 'all', problem: url ? problem : undefined, gone: Boolean(url) && gone, sentAt }; },
    async connect(address, level) {
      const url = webhookAddress(address), bad = await deliver(url, 'Orchestrator is connected. Updates about your tasks will appear here.');
      if (bad) throw new UserError(bad.gone ? 'Discord does not know this webhook. Copy its address again.' : bad.problem);
      write({ url, level: level === 'main' ? 'main' : 'all' });
      gone = false; problem = undefined; sentAt = Date.now();
    },
    setLevel(level) { const now = read(); if (now.url) write({ ...now, level: level === 'main' ? 'main' : 'all' }); },
    async test() {
      const { url } = read();
      if (!url) throw new UserError('Connect a webhook first.');
      const bad = await deliver(url, 'This is a test message from Orchestrator.');
      if (bad?.gone) gone = true;
      problem = bad?.problem;
      if (bad) throw new UserError(bad.problem);
      gone = false; sentAt = Date.now();
    },
    disconnect() { fs.rmSync(file, { force: true }); waiting = []; gone = false; problem = undefined; sentAt = undefined; },
    /** Follow one task. Returns a function that takes its events. */
    follow(task, options) {
      const tell = makeTeller(options), title = plain(String(task).trim().split('\n')[0]);
      return (event) => { try { const l = tell(event); if (l && (l.main || read().level !== 'main')) say(title, l.text); } catch { /* an update that could not be written is no reason to stop */ } };
    },
    /** Send what still waits, but do not keep the app open for long. */
    async close(ms = 3000) { closing = true; wake(); let timer; await Promise.race([busy, new Promise((r) => { timer = setTimeout(r, ms); })]); clearTimeout(timer); },
  };
}
