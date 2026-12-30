import fs from 'node:fs';
import path from 'node:path';
import { openGateway } from './gateway.mjs';
import { UserError } from './git.mjs';
import { makeStory, nightEmbed } from './story.mjs';

const API = 'https://discord.com/api/v10';
const HOSTS = ['discord.com', 'discordapp.com', 'ptb.discord.com', 'canary.discord.com'];
const RIGHTS = 1024 + 2048 + 16384; // see the channel, send messages, show embeds
/** The address of a webhook, checked. Whoever has it can write in the channel, so it is treated like a password. */
export function webhookAddress(text) {
  let u;
  try { u = new URL(String(text ?? '').trim()); } catch { /* reported below */ }
  if (!u || u.protocol !== 'https:' || !HOSTS.includes(u.host) || u.username || !/^\/api\/(v\d+\/)?webhooks\/\d{5,25}\/[\w-]{20,200}\/?$/.test(u.pathname)) throw new UserError('That is not a Discord webhook address. It starts with https://discord.com/api/webhooks/');
  const thread = u.searchParams.get('thread_id');
  return `https://${u.host}${u.pathname.replace(/\/$/, '')}${/^\d{5,25}$/.test(thread ?? '') ? `?thread_id=${thread}` : ''}`;
}
const STYLE = { good: 3 };
/** Up to five buttons, in one row. The app finds the answer by its number, so nothing in Discord decides what an answer means. */
const buttons = (run, ask, answers) => [{ type: 1, components: answers.slice(0, 5).map(([label, , style], i) => ({ type: 2, style: STYLE[style] ?? 2, label: label.slice(0, 80), custom_id: `o:${run}:${ask}:${i}` })) }];

const request = (url, { method, headers, body }, signal) => fetch(url, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: body && JSON.stringify(body), redirect: 'error', signal });

/**
 * Sends updates about tasks to a Discord channel of the user, through a webhook, or through a bot whose buttons answer questions.
 * Tasks never wait for it, and it can never make one fail.
 * `call(url, { method, headers, body }, signal)` answers like fetch. `onAnswer(run, ask, answer)` gives an answer to a task, and throws when it is too late.
 */
export function openDiscord(home, { call = request, socket, gapMs = 1500, cardMs = 15000, retryMs = [5000, 30000, 120000], onAnswer = () => { throw new UserError('Nothing waits for an answer.'); } } = {}) {
  const file = path.join(home, 'discord.json');
  const read = () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; } };
  const write = (v) => { fs.mkdirSync(home, { recursive: true }); fs.writeFileSync(`${file}.new`, JSON.stringify(v, null, 2), { mode: 0o600 }); fs.renameSync(`${file}.new`, file); };
  const isOn = (c) => Boolean(c.url || c.token && c.channel);
  let waiting = [], busy = null, problem, gone = false, sentAt, closing = false, wake = () => {}, gateway = null, lost; // `gone`: Discord does not know the webhook or bot any more
  const tasks = new Map(); // run -> { story, card: message id, dirty, cardAt, questions: ask -> { answers, id } }
  const pause = (ms) => new Promise((resolve) => { const timer = setTimeout(resolve, ms); wake = () => { clearTimeout(timer); resolve(); }; });

  /** One request. Returns { data }, or { wait } to try again, or { problem, gone, retry, missing }. */
  async function ask(url, { method = 'GET', body, token } = {}) {
    let r;
    try { r = await call(url, { method, body, headers: token ? { Authorization: `Bot ${token}` } : {} }, AbortSignal.timeout(10000)); } catch { return { retry: true, problem: 'Discord could not be reached.' }; }
    if (r.ok) return { data: await r.json().catch(() => null) };
    if (r.status === 429) { const s = Number((await r.json().catch(() => ({}))).retry_after); return { wait: Math.min(300000, Math.max(1000, (s > 0 ? s : 5) * 1000)), problem: 'Discord asked to wait a moment.' }; }
    if (r.status === 404 && method === 'PATCH') return { missing: true, problem: 'The message is gone.' }; // somebody deleted it
    if ([401, 403, 404].includes(r.status)) return { gone: true, problem: token ? 'The bot cannot write in that channel any more. Invite it again, or connect it anew.' : 'Discord does not know this webhook any more. Connect a new one.' };
    return { retry: r.status >= 500, problem: `Discord did not take the message (${r.status}).` };
  }
  /** Send a message, or change the one with this id. */
  const put = (c, message, id) => {
    const body = { allowed_mentions: { parse: [] }, ...message };
    if (c.token) return ask(`${API}/channels/${c.channel}/messages${id ? `/${id}` : ''}`, { method: id ? 'PATCH' : 'POST', body, token: c.token });
    const u = new URL(c.url);
    if (id) u.pathname += `/messages/${id}`; else { u.searchParams.set('wait', 'true'); body.username = 'Orchestrator'; }
    return ask(u.href, { method: id ? 'PATCH' : 'POST', body });
  };

  /** The next thing to send: changed questions first, then news, then the status cards. */
  function next(c) {
    const p = waiting[0];
    if (p?.close) return { message: { embeds: [p.embed], components: [] }, id: p.id, done: () => waiting.shift() };
    if (p?.ask) {
      const t = tasks.get(p.run), can = c.token && p.answers;
      const hint = p.answers && c.token ? '' : 'Open Orchestrator to answer.';
      const embed = { ...p.embed, description: [p.embed.description, hint].filter(Boolean).join('\n\n') || undefined };
      return { message: { embeds: [embed], ...(can ? { components: buttons(p.run, p.ask, p.answers) } : {}), ...(c.token && c.owner ? { content: `<@${c.owner}>`, allowed_mentions: { users: [c.owner] } } : {}) },
        done: (data) => { waiting.shift(); const q = t?.questions.get(p.ask); if (q) { q.id = data?.id; q.embed = embed; if (q.closed) shut(p.run, p.ask, q.closed); } } };
    }
    if (p) {
      let n = 1;
      while (n < 10 && waiting[n] && !waiting[n].ask && !waiting[n].close) n++;
      const batch = waiting.slice(0, n);
      return { message: { embeds: batch.map((x) => x.embed) }, done: () => { waiting.splice(0, n); } };
    }
    for (const t of tasks.values()) if (t.dirty && (closing || t.over || Date.now() - t.cardAt >= cardMs)) {
      return { message: { embeds: [t.story.card()] }, id: t.card, before: () => { t.dirty = false; }, again: () => { t.dirty = true; }, done: (data) => { t.cardAt = Date.now(); t.card ??= data?.id; if (t.over && !t.dirty) t.finished = true; }, missing: () => { t.card = undefined; t.dirty = true; } };
    }
    return null;
  }
  async function work() {
    let failed = 0, first = true;
    while (!gone) {
      const c = read();
      if (!isOn(c)) { waiting = []; return; }
      if (!closing) await pause(first ? Math.min(gapMs, 300) : gapMs); // more often comes right after
      first = false;
      const job = next(c);
      if (!job) {
        for (const [run, t] of tasks) if (t.finished) tasks.delete(run);
        const soon = [...tasks.values()].filter((t) => t.dirty).map((t) => t.cardAt + cardMs - Date.now());
        if (!soon.length || closing) return;
        await pause(Math.max(50, Math.min(...soon)));
        continue;
      }
      job.before?.();
      const r = await put(c, job.message, job.id);
      if (JSON.stringify(c) !== JSON.stringify(read()) && !r.data) continue; // changed meanwhile, so that answer is about the old one
      if (!r.problem) { problem = undefined; failed = 0; job.done(r.data); sentAt = Date.now(); continue; }
      if (r.missing) { if (job.missing) job.missing(); else job.done(); continue; }
      problem = r.problem;
      if (r.gone) { gone = true; waiting = []; return; }
      if (closing || !r.wait && (!r.retry || failed >= retryMs.length)) { job.done(); failed = 0; if (closing) return; continue; }
      job.again?.(); // it did not arrive
      await pause(r.wait ?? retryMs[failed++]);
    }
  }
  const start = () => { busy ??= work().catch(() => {}).finally(() => { busy = null; if (!closing && !gone && waiting.length) start(); }); };
  /** Take the buttons off a question, and say what became of it. */
  const shut = (run, n, text) => {
    const q = tasks.get(run)?.questions.get(n);
    if (!q || q.shut) return;
    if (!q.id) { q.closed = text; return; } // it is still on its way
    q.shut = true;
    waiting.unshift({ close: true, id: q.id, embed: { ...q.embed, color: 0x8b919a, description: [q.about, text].filter(Boolean).join('\n\n') } });
    start();
  };

  /** Somebody pressed a button. Only the owner of the bot may answer, wherever the message ends up. */
  async function pressed(i) {
    const c = read(), who = i.member?.user?.id ?? i.user?.id;
    const reply = (type, data) => ask(`${API}/interactions/${i.id}/${i.token}/callback`, { method: 'POST', body: { type, data } });
    const only = (content) => reply(4, { content, flags: 64, allowed_mentions: { parse: [] } });
    const [, run, n, k] = String(i.data?.custom_id ?? '').match(/^o:([\w-]{1,60}):(\d{1,9}):(\d)$/) ?? [];
    if (i.type !== 3 || !run) return;
    if (!who || who !== c.owner || i.channel_id && i.channel_id !== c.channel) { await only('Only the owner of this bot can answer.'); return; }
    const q = tasks.get(run)?.questions.get(Number(n)), choice = q?.answers?.[Number(k)];
    if (!choice || q.shut || q.closed) { await only('This question was already answered, or its task is no longer running.'); return; }
    q.shut = true; // before the task hears it, so it is not said twice
    try { await onAnswer(run, Number(n), choice[1]); } catch (e) { q.shut = false; await only(e instanceof UserError ? e.message : 'That did not work. Open Orchestrator to answer.'); return; }
    await reply(7, { embeds: [{ ...q.embed, color: 0x3fb27f, description: [q.about, `You chose: **${choice[0]}**`].filter(Boolean).join('\n\n') }], components: [], allowed_mentions: { parse: [] } });
  }
  const listen = () => {
    gateway?.close();
    gateway = null; lost = undefined;
    const { token, channel } = read();
    if (token && channel && !closing) gateway = openGateway({ token, socket, retryMs: retryMs[0], onPress: (i) => { pressed(i).catch(() => {}); }, onState: (p) => { lost = p; } });
  };
  listen();

  const hello = { embeds: [{ color: 0x4f8ff7, title: 'Orchestrator is connected', description: 'Each task gets a card here that stays up to date. You also get a message when something matters.', footer: { text: 'Orchestrator' } }] };
  const fresh = (c) => { write(c); gone = false; problem = undefined; sentAt = Date.now(); waiting = []; for (const t of tasks.values()) { t.card = undefined; t.dirty = true; } listen(); start(); };
  const levelOf = (l) => (l === 'main' ? 'main' : 'all');
  /** Who the bot is, and where it can write. */
  async function lookUp(token) {
    if (!/^[\w.-]{50,120}$/.test(token)) throw new UserError('That is not a bot token.');
    const get = async (p) => { const r = await ask(API + p, { token }); if (r.problem) throw new UserError(r.gone ? 'Discord does not accept this token. Copy it again.' : r.problem); return r.data; };
    const app = await get('/oauth2/applications/@me'), owner = app.team?.owner_user_id ?? app.owner?.id;
    if (!owner) throw new UserError('Discord did not say who owns this bot, so it could not know whose answers count.');
    const guilds = (await get('/users/@me/guilds')).slice(0, 20);
    const channels = (await Promise.all(guilds.map(async (g) => (await get(`/guilds/${g.id}/channels`)).filter((x) => x.type === 0).map((x) => ({ id: x.id, name: x.name, server: g.name }))))).flat();
    return { name: app.name, owner, channels, invite: `https://discord.com/oauth2/authorize?client_id=${app.id}&scope=bot&permissions=${RIGHTS}` };
  }
  return {
    /** Never the address or the token: the page does not need them. */
    view: () => { const c = read(), on = isOn(c); return { on, bot: Boolean(c.token), name: c.name, where: c.where, level: c.level ?? 'all', problem: on ? problem ?? lost : undefined, gone: on && gone, sentAt }; },
    async connect(address, level) {
      const c = { url: webhookAddress(address), level: levelOf(level) }, r = await put(c, hello);
      if (r.problem) throw new UserError(r.gone ? 'Discord does not know this webhook. Copy its address again.' : r.problem);
      fresh(c);
    },
    /** First look: keeps the token here and gives the channels to choose from. */
    async findBot(token) {
      const { owner: _, ...found } = await lookUp(String(token ?? '').trim());
      return found;
    },
    async connectBot(token, channel, level) {
      const t = String(token ?? '').trim(), found = await lookUp(t), where = found.channels.find((x) => x.id === String(channel));
      if (!where) throw new UserError('Choose a channel the bot can see.');
      const c = { token: t, channel: where.id, owner: found.owner, name: found.name, where: `#${where.name}, ${where.server}`, level: levelOf(level) }, r = await put(c, hello);
      if (r.problem) throw new UserError(r.gone ? 'The bot may not write in that channel. Give it the right to send messages there, or choose another one.' : r.problem);
      fresh(c);
    },
    setLevel(level) { const now = read(); if (isOn(now)) write({ ...now, level: levelOf(level) }); },
    async test() {
      const c = read();
      if (!isOn(c)) throw new UserError('Connect Discord first.');
      const r = await put(c, { embeds: [{ color: 0x3fb27f, title: 'It works', description: 'This is a test message from Orchestrator.', footer: { text: 'Orchestrator' } }] });
      if (r.gone) gone = true;
      problem = r.problem;
      if (r.problem) throw new UserError(r.problem);
      gone = false; sentAt = Date.now();
    },
    disconnect() { fs.rmSync(file, { force: true }); waiting = []; gone = false; problem = undefined; sentAt = undefined; listen(); },
    /** Follow one task. Returns a function that takes its events. */
    follow(run, task, options) {
      const t = { story: makeStory({ task, ...options }), dirty: false, cardAt: 0, questions: new Map() };
      tasks.set(run, t);
      return (event) => {
        try {
          const { card, posts, over, answered } = t.story.hear(event), c = read();
          if (!isOn(c) || gone || closing) return;
          if (card) t.dirty = true;
          if (over) { t.over = true; for (const n of t.questions.keys()) shut(run, n, 'The task has ended.'); }
          for (const p of posts) if (p.main || c.level !== 'main') {
            if (p.ask) t.questions.set(p.ask, { answers: p.answers, embed: p.embed, about: p.embed.description });
            waiting.push({ ...p, run });
          }
          if (answered) shut(run, answered, 'Answered.');
          if (waiting.length > 200) waiting.splice(0, waiting.length - 200);
          if (card || posts.length) start();
        } catch { /* an update that could not be written is no reason to stop */ }
      };
    },
    /** The report of a night shift. */
    night(n) {
      try {
        if (!isOn(read()) || gone || closing) return;
        waiting.push({ main: true, run: 'night', embed: nightEmbed(n) });
        start();
      } catch { /* the page has the report too */ }
    },
    /** Send what still waits, but do not keep the app open for long. */
    async close(ms = 3000) { closing = true; gateway?.close(); wake(); if (!busy && [...tasks.values()].some((t) => t.dirty)) start(); let timer; await Promise.race([busy, new Promise((r) => { timer = setTimeout(r, ms); })]); clearTimeout(timer); },
  };
}
