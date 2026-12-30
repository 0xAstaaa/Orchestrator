import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openDiscord, webhookAddress } from '../src/discord.mjs';
import { openGateway } from '../src/gateway.mjs';
import { UserError } from '../src/git.mjs';
import { createApp, listen } from '../src/server.mjs';
import { makeStory } from '../src/story.mjs';
import { bins, plan, setup, sub } from './helpers.mjs';

const URL1 = `https://discord.com/api/webhooks/123456789012345678/${'aB3_-'.repeat(12)}`, TOKEN = `${'aB3'.repeat(9)}.${'x1Y'.repeat(2)}.${'k_-9'.repeat(9)}`;
const until = async (fn) => { for (let i = 0; i < 2400; i++) { const v = await fn(); if (v) return v; await new Promise((r) => { setTimeout(r, 25); }); } throw new Error('It never happened.'); };
const answer = (status, body = {}) => ({ ok: status < 300, status, json: async () => body });
/** A Discord that notes what it gets, and gives the prepared answers first. */
const fake = (...answers) => {
  const got = [], sockets = [];
  let id = 100;
  const call = async (url, o) => {
    const p = new URL(url).pathname;
    if (p.endsWith('/applications/@me')) return o.headers.Authorization === `Bot ${TOKEN}` ? answer(200, { id: '7', name: 'My bot', owner: { id: '42' } }) : answer(401);
    if (p.endsWith('/users/@me/guilds')) return answer(200, [{ id: '1', name: 'Home' }]);
    if (p.endsWith('/channels')) return answer(200, [{ id: '55', name: 'tasks', type: 0 }, { id: '56', name: 'voice', type: 2 }]);
    got.push({ url, method: o.method, ...o.body });
    const a = answers.shift();
    if (a === 'down') throw new Error('no network');
    return a ?? answer(200, { id: String(id++) });
  };
  const socket = () => { const s = { sent: [], send: (m) => s.sent.push(JSON.parse(m)), close(code) { s.closed = code; setTimeout(() => s.onclose?.({ code }), 0); }, say: (m) => s.onmessage({ data: JSON.stringify(m) }) }; sockets.push(s); return s; };
  return { got, call, socket, sockets, posts: () => got.filter((m) => m.method === 'POST' && m.embeds), edits: () => got.filter((m) => m.method === 'PATCH') };
};
const quick = { gapMs: 10, cardMs: 60, retryMs: [20, 20] };
const names = { nameOf: (x) => ({ codex: 'Codex', claude: 'Claude' }[x] ?? x) };
const twoParts = { n: 2, type: 'plan', plan: { subtasks: [{ id: 'a', title: 'Make the page', agent: 'codex' }, { id: 'b', title: 'Write tests', agent: 'claude' }] } };

describe('the story of a task', () => {
  it('has a card that shows how far it is', () => {
    const s = makeStory({ task: 'Build it\nwith secret details', ...names });
    s.hear({ n: 1, t: 1000, type: 'run', supervise: true }); s.hear({ ...twoParts, t: 2000 });
    s.hear({ n: 3, type: 'lane', id: 'a', state: 'working' }); s.hear({ n: 4, type: 'lane', id: 'a', state: 'done' });
    assert.match(s.card().description, /\*\*0 of 2\*\*[\s\S]*Make the page \u2014 Codex, \*being checked\*/); // finished means accepted here
    const { posts } = s.hear({ n: 5, type: 'review', lane: 'a', supervisor: true, state: 'done', verdict: 'good' });
    assert.match(posts[0].embed.description, /Codex finished \*\*Make the page\*\*, and the supervisor accepted it/);
    s.hear({ n: 6, t: 3700000, type: 'usage', input: 1500000, output: 0 });
    const c = s.card();
    assert.match(c.description, /\u25b0{6}\u25b1{6} {2}\*\*1 of 2\*\*/);
    assert.deepEqual([c.title, c.fields.find((f) => f.name === 'Tokens').value, c.fields.find((f) => f.name === 'Time').value], ['Build it', '1.5 million', '1 h 2 min']);
    assert.ok(!JSON.stringify(c).includes('secret'));
  });
  it('tells no private things, and nothing in a title can format or call', () => {
    const s = makeStory({ task: 'T', ...names });
    s.hear({ n: 1, type: 'plan', plan: { subtasks: [{ id: 'a', title: 'Login @everyone [x](http://evil.io) **page**', agent: 'codex' }] } });
    const [p] = s.hear({ n: 2, type: 'handover', lane: 'a', from: 'codex', agent: 'claude', why: 'flagged' }).posts;
    assert.match(p.embed.description, /Codex was refused by its safety check\. \*\*Claude\*\* takes over/);
    assert.ok(p.embed.description.includes('\\@everyone') && !p.embed.description.includes(']('));
    assert.ok(!JSON.stringify(s.hear({ n: 3, type: 'lane', id: 'a', state: 'failed', error: 'C:\\secret' }).posts).includes('secret'));
    assert.deepEqual(s.hear({ n: 4, type: 'act', kind: 'command', text: 'x' }).posts, []);
    assert.deepEqual(makeStory({ task: 'T', ...names, unattended: true }).hear({ n: 1, type: 'ask', kind: 'merge' }).posts, []); // nobody can answer it
  });
  it('offers answers, but not where something has to be read first', () => {
    const of = (e, before = []) => { const s = makeStory({ task: 'T', ...names }); before.forEach((x, i) => s.hear({ n: i + 1, ...x })); return s.hear({ n: 50, type: 'ask', ...e }).posts[0].answers?.map(([l]) => l) ?? null; };
    assert.deepEqual(of({ kind: 'merge' }), ['Merge', 'Keep separate']);
    assert.deepEqual(of({ kind: 'plan' }, [twoParts]), ['Start', 'Cancel']);
    assert.equal(of({ kind: 'plan' }, [{ type: 'plan', plan: { subtasks: [], test_command: 'npm test' } }]), null);
    assert.equal(of({ kind: 'merge' }, [{ type: 'changes', files: [], warnings: ['A password or key may be in the code.'] }]), null);
    assert.equal(of({ kind: 'merge' }, [{ type: 'run', issue: { number: 1 } }]), null);
    assert.equal(of({ kind: 'questions' }), null);
    assert.deepEqual(of({ kind: 'rejected', others: ['codex'] }), ['Use Codex', 'Try again', 'Use it anyway', 'Leave it out']);
    for (const kind of ['limit', 'unfinished', 'stuck', 'rejected']) assert.ok(of({ kind, others: ['a', 'b', 'c'] }).length <= 5, kind);
  });
});

describe('Discord', { concurrency: 3 }, () => {
  it('takes only addresses of Discord webhooks', () => {
    assert.equal(webhookAddress(` ${URL1}/?wait=true `), URL1);
    assert.equal(webhookAddress(`${URL1}?thread_id=123456`), `${URL1}?thread_id=123456`);
    for (const bad of ['', 'x', URL1.replace('https', 'http'), URL1.replace('discord.com', 'discord.com.evil.io'), URL1.replace('discord.com', '127.0.0.1'), URL1.replace('discord.com', 'discord.com:8080'), URL1.replace('discord.com', 'me@discord.com'), 'https://discord.com/api/users/@me']) assert.throws(() => webhookAddress(bad), /not a Discord webhook/, bad);
  });
  it('keeps one card up to date, and joins other news', async (t) => {
    const x = setup(t, { git: false }), d = fake(), box = openDiscord(x.home, { ...quick, ...d });
    await box.connect(URL1, 'all');
    const tell = box.follow('r1', 'Build it', names);
    tell({ n: 1, type: 'run' }); tell(twoParts);
    await until(() => d.posts().length === 2);
    const card = d.posts()[1];
    assert.match(card.url, /wait=true/);
    for (const [i, id] of ['a', 'b'].entries()) tell({ n: 10 + i, type: 'lane', id, state: 'done' });
    tell({ n: 20, type: 'status', status: 'merged' });
    await until(() => d.edits().length && d.edits().at(-1).embeds[0].color === 0x3fb27f);
    assert.match(d.edits().at(-1).url, /\/messages\/101$/);
    assert.equal(d.posts()[2].embeds.length, 3); // two parts and the end, in one message
    assert.ok(d.got.every((m) => m.allowed_mentions.parse.length === 0));
    box.setLevel('main');
    const n = d.posts().length, other = box.follow('r2', 'Other', names);
    other({ n: 1, type: 'run' }); other(twoParts); other({ n: 3, type: 'lane', id: 'a', state: 'done' }); other({ n: 4, type: 'ask', kind: 'merge' });
    await until(() => d.posts().length >= n + 2);
    const ask = d.posts().find((m) => /ready to merge/.test(m.embeds[0].title));
    assert.ok(/Open Orchestrator to answer/.test(ask.embeds[0].description) && !ask.components);
    assert.ok(!d.posts().slice(n).some((m) => /finished \*\*/.test(m.embeds[0].description)));
    other({ n: 5, type: 'answer', id: 4, yes: true });
    await until(() => d.edits().some((m) => /Answered/.test(m.embeds[0].description)));
  });
  it('makes a new card when somebody deleted it', async (t) => {
    const x = setup(t, { git: false }), d = fake(), box = openDiscord(x.home, { ...quick, ...d, call: async (u, o) => (o.method === 'PATCH' && u.includes('/messages/101') ? answer(404) : d.call(u, o)) });
    await box.connect(URL1);
    const tell = box.follow('r', 'T', names);
    tell({ n: 1, type: 'run' });
    await until(() => d.posts().length === 2);
    tell({ n: 2, type: 'commit' });
    await until(() => d.posts().length === 3);
    assert.equal(box.view().gone, false);
  });
  it('waits when Discord says so, tries again, and stops when the webhook is gone', async (t) => {
    const x = setup(t, { git: false }), d = fake(answer(200), answer(429, { retry_after: 0.01 }), 'down', answer(500), answer(200, { id: '9' }), answer(404), answer(404)), box = openDiscord(x.home, { ...quick, ...d });
    await box.connect(URL1);
    const tell = box.follow('r', 'T', names);
    tell({ n: 1, type: 'run' });
    await until(() => d.got.length === 5 && !box.view().problem);
    tell({ n: 2, type: 'resume' });
    await until(() => box.view().gone);
    const n = d.got.length;
    tell({ n: 3, type: 'resume' });
    await new Promise((r) => { setTimeout(r, 100); });
    assert.equal(d.got.length, n);
    assert.ok(!JSON.stringify(box.view()).includes('webhooks/'));
  });
  it('keeps nothing when the first message does not arrive', async (t) => {
    const x = setup(t, { git: false }), box = openDiscord(x.home, { ...quick, ...fake(answer(404)) });
    await assert.rejects(box.connect(URL1), /does not know this webhook/);
    assert.equal(box.view().on, false);
  });
  it('sends the last words when the app closes, and does not wait for a dead connection', async (t) => {
    const x = setup(t, { git: false }), d = fake(), box = openDiscord(x.home, { ...d, gapMs: 60000 });
    await box.connect(URL1);
    box.follow('r', 'T', names)({ n: 1, type: 'status', status: 'stopped' });
    await box.close();
    assert.ok(d.posts().some((m) => /Stopped/.test(m.embeds[0].title)));
    let calls = 0;
    const dead = openDiscord(x.home, { gapMs: 1, call: () => (calls++ ? new Promise(() => {}) : answer(200)) });
    await dead.connect(URL1);
    dead.follow('r', 'T', names)({ n: 1, type: 'run' });
    const from = Date.now();
    await dead.close(300);
    assert.ok(Date.now() - from < 3000);
  });
  it('answers with the buttons of a bot, only for its owner, and only once', async (t) => {
    const x = setup(t, { git: false }), d = fake(), given = [];
    const box = openDiscord(x.home, { ...quick, ...d, onAnswer: (...a) => { if (a[1] === 9) throw new UserError('Too late.'); given.push(a); } });
    t.after(() => box.close());
    await assert.rejects(box.findBot('short'), /not a bot token/);
    await assert.rejects(box.findBot(TOKEN.replace('a', 'b')), /does not accept this token/);
    const found = await box.findBot(TOKEN);
    assert.deepEqual([found.channels, found.owner, /permissions=19456/.test(found.invite)], [[{ id: '55', name: 'tasks', server: 'Home' }], undefined, true]);
    await assert.rejects(box.connectBot(TOKEN, '56'), /Choose a channel/);
    await box.connectBot(TOKEN, '55', 'all');
    assert.ok(!JSON.stringify(box.view()).includes(TOKEN));
    const s = d.sockets[0];
    s.say({ op: 10, d: { heartbeat_interval: 60000 } });
    assert.deepEqual([s.sent[0].op, s.sent[0].d.intents], [2, 0]); // it asks to read nothing
    const tell = box.follow('20261229-1156-c8f9', 'T', names);
    tell({ n: 1, type: 'run' }); tell({ n: 8, type: 'ask', kind: 'merge' }); tell({ n: 9, type: 'ask', kind: 'rounds', parts: ['More'] });
    const ask = await until(() => d.posts().find((m) => /ready to merge/.test(m.embeds[0].title)));
    await until(() => d.posts().some((m) => /wants to go on/.test(m.embeds[0].title)));
    assert.deepEqual([ask.components[0].components.map((b) => b.label), ask.allowed_mentions], [['Merge', 'Keep separate'], { users: ['42'] }]);
    const press = (custom_id, user = '42', channel_id = '55') => s.say({ op: 0, t: 'INTERACTION_CREATE', d: { id: '1', token: 'tok', type: 3, channel_id, member: { user: { id: user } }, data: { custom_id } } });
    const said = async (fn) => { const n = d.got.length; fn(); return until(() => d.got.slice(n).find((m) => m.url.endsWith('/callback'))); };
    const { custom_id } = ask.components[0].components[0];
    assert.match((await said(() => press(custom_id, '666'))).data.content, /Only the owner/);
    assert.match((await said(() => press(custom_id, '42', '99'))).data.content, /Only the owner/);
    assert.match((await said(() => press(custom_id.replace(':8:', ':9:')))).data.content, /Too late/);
    assert.deepEqual(given, []);
    const done = await said(() => press(custom_id));
    assert.deepEqual([done.type, done.data.components, given], [7, [], [['20261229-1156-c8f9', 8, { yes: true }]]]);
    assert.match(done.data.embeds[0].description, /You chose: \*\*Merge\*\*/);
    assert.match((await said(() => press(custom_id))).data.content, /already answered/);
    assert.match((await said(() => press('o:other:1:0'))).data.content, /already answered/);
    assert.equal(given.length, 1);
  });
  it('keeps the connection of the bot alive, and gives up when the token is wrong', async () => {
    const d = fake(), states = [], g = openGateway({ token: 'T', onPress: () => {}, onState: (...a) => states.push(a), socket: d.socket, retryMs: 5 });
    const [a] = d.sockets;
    a.say({ op: 10, d: { heartbeat_interval: 20 } });
    a.say({ op: 0, s: 3, t: 'READY', d: { session_id: 's', resume_gateway_url: 'wss://x' } });
    await until(() => a.sent.some((m) => m.op === 1));
    await until(() => d.sockets.length === 2); // it got no answer to its sign of life
    d.sockets[1].say({ op: 10, d: { heartbeat_interval: 60000 } });
    assert.deepEqual(d.sockets[1].sent[0], { op: 6, d: { token: 'T', session_id: 's', seq: 3 } });
    d.sockets[1].onclose({ code: 4004 });
    assert.match(states.at(-1)[0], /does not accept the token/);
    await new Promise((r) => { setTimeout(r, 50); });
    assert.equal(d.sockets.length, 2);
    g.close();
  });
  it('merges a task of the app from Discord, and never gives the token away', async (t) => {
    let a;
    t.after(async () => { await a.close(); for (const r of a.active.values()) { r.stop(); await r.finished; } a.server.closeAllConnections(); a.server.close(); });
    const x = setup(t), d = fake();
    a = createApp({ home: x.home, agents: async () => ({ claude: { ok: true, command: bins.claude }, codex: { ok: true, command: bins.codex } }), userHome: x.home, discord: { ...quick, call: d.call, socket: d.socket } });
    const { url } = await listen(a, 0), get = async (p) => (await fetch(url + p)).text();
    const post = async (p, body = {}) => { const r = await fetch(url + p, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: url }, body: JSON.stringify(body) }); return { code: r.status, text: await r.text() }; };
    assert.equal((await post('/api/discord/connect', { url: 'https://evil.io/x' })).code, 400);
    assert.equal((await post('/api/discord/test')).code, 400);
    assert.equal(JSON.parse((await post('/api/discord/find', { token: TOKEN })).text).name, 'My bot');
    const on = JSON.parse((await post('/api/discord/bot', { token: TOKEN, channel: '55', level: 'all' })).text);
    assert.deepEqual([on.on, on.bot, on.where], [true, true, '#tasks, Home']);
    const { id } = JSON.parse((await post('/api/runs', { folder: x.repo, task: JSON.stringify([plan(sub('a', 'codex', ['a.txt'], 'FLAG codex\nWRITE a.txt A'))]), auto: true, security: false })).text);
    const ask = await until(() => d.posts().find((m) => m.components));
    assert.ok(d.posts().some((m) => m.embeds.some((e) => /safety check\. \*\*Claude\*\* takes over/.test(e.description))));
    d.sockets[0].say({ op: 0, t: 'INTERACTION_CREATE', d: { id: '1', token: 'tok', type: 3, channel_id: '55', user: { id: '42' }, data: { custom_id: ask.components[0].components[0].custom_id } } });
    await until(() => x.has('a.txt'));
    for (const p of ['/api/discord', '/api/state', `/api/runs/${id}/log`]) assert.ok(!(await get(p)).includes(TOKEN), p);
    assert.equal(JSON.parse((await post('/api/discord/off')).text).on, false);
    assert.ok(!fs.existsSync(path.join(x.home, 'discord.json')));
  });
});
