import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTeller, openDiscord, webhookAddress } from '../src/discord.mjs';
import { createApp, listen } from '../src/server.mjs';
import { bins, plan, setup, sub } from './helpers.mjs';

const URL1 = `https://discord.com/api/webhooks/123456789012345678/${'aB3_-'.repeat(12)}`;
const until = async (fn) => { for (let i = 0; i < 2400; i++) { const v = await fn(); if (v) return v; await new Promise((r) => { setTimeout(r, 25); }); } throw new Error('It never happened.'); };
const answer = (status, body = {}) => ({ ok: status < 300, status, json: async () => body });
/** A Discord that notes what it gets, and gives the prepared answers first. */
const fake = (...answers) => { const got = []; return { got, post: async (url, body) => { got.push({ url, ...body }); const a = answers.shift(); if (a === 'down') throw new Error('no network'); return a ?? answer(204); } }; };
const quick = { gapMs: 20, retryMs: [20, 20] };

describe('Discord', { concurrency: 3 }, () => {
  it('takes only addresses of Discord webhooks', () => {
    assert.equal(webhookAddress(` ${URL1}/?wait=true `), URL1);
    assert.equal(webhookAddress(`${URL1}?thread_id=123456`), `${URL1}?thread_id=123456`);
    for (const bad of ['', 'x', URL1.replace('https', 'http'), URL1.replace('discord.com', 'discord.com.evil.io'), URL1.replace('discord.com', '127.0.0.1'), URL1.replace('discord.com', 'discord.com:8080'), URL1.replace('discord.com', 'me@discord.com'), 'https://discord.com/api/users/@me']) assert.throws(() => webhookAddress(bad), /not a Discord webhook/, bad);
  });
  it('tells what happened, and no private things', () => {
    const tell = makeTeller({ nameOf: (x) => ({ codex: 'Codex', claude: 'Claude' }[x]) });
    const say = (e) => tell(e)?.text;
    say({ n: 1, type: 'run', supervise: false });
    say({ n: 2, type: 'plan', plan: { subtasks: [{ id: 'a', title: 'Login @everyone [x](http://evil.io) **page**' }] } });
    const moved = say({ n: 3, type: 'handover', lane: 'a', from: 'codex', agent: 'claude', why: 'flagged' });
    assert.match(moved, /Codex was refused by its safety check, so Claude takes over/);
    assert.ok(!moved.includes(' @everyone') && !moved.includes('](') && !moved.includes('**') && moved.includes('\\@everyone'));
    assert.match(say({ n: 4, type: 'lane', id: 'a', state: 'done' }), /is finished/);
    assert.ok(!say({ n: 5, type: 'lane', id: 'a', state: 'failed', error: 'C:\\secret' }).includes('secret'));
    assert.deepEqual(tell({ n: 6, type: 'ask', kind: 'merge' }), { text: '\ud83d\udd14 **Needs you:** the result is ready to merge', main: true });
    assert.equal(say({ n: 7, type: 'act', kind: 'command', text: 'x' }), undefined);
    assert.equal(makeTeller({ nameOf: String, unattended: true })({ n: 1, type: 'ask', kind: 'merge' }), null); // nobody can answer it
    const boss = makeTeller({ nameOf: String, past: [{ type: 'run', supervise: true }] });
    assert.equal(boss({ n: 1, type: 'lane', id: 'a', state: 'done' }), null); // finished means accepted there
    assert.match(boss({ n: 2, type: 'review', lane: 'a', supervisor: true, state: 'done', verdict: 'good' }).text, /accepted/);
  });
  it('joins what comes together, and calls nobody', async (t) => {
    const x = setup(t, { git: false }), d = fake(), box = openDiscord(x.home, { ...quick, post: d.post });
    await box.connect(URL1, 'all');
    const tell = box.follow('Build it\nwith secret details', { nameOf: String });
    tell({ n: 1, type: 'run' }); tell({ n: 2, type: 'status', status: 'merged' });
    await until(() => d.got.length === 2);
    assert.match(d.got[1].content, /^\*\*Build it\*\*\n.*Started\n.*Finished and merged\n$/);
    assert.deepEqual([d.got[1].allowed_mentions, d.got[1].flags], [{ parse: [] }, 4]);
    for (let i = 0; i < 100; i++) tell({ n: 10 + i, type: 'test', state: 'passed' });
    await until(() => d.got.slice(2).reduce((n, m) => n + m.content.split('tests passed').length - 1, 0) === 100);
    assert.ok(d.got.every((m) => m.content.length <= 2000));
    box.setLevel('main');
    const before = d.got.length;
    tell({ n: 200, type: 'test', state: 'passed' }); tell({ n: 201, type: 'ask', kind: 'plan' });
    await until(() => d.got.length > before);
    assert.ok(/Needs you/.test(d.got.at(-1).content) && !/tests/.test(d.got.at(-1).content));
  });
  it('waits when Discord says so, tries again, and stops when the webhook is gone', async (t) => {
    const x = setup(t, { git: false }), d = fake(answer(204), answer(429, { retry_after: 0.01 }), 'down', answer(500), answer(204), answer(404)), box = openDiscord(x.home, { ...quick, post: d.post });
    await box.connect(URL1);
    const tell = box.follow('T', { nameOf: String });
    tell({ n: 1, type: 'run' });
    await until(() => d.got.length === 5);
    assert.equal(new Set(d.got.slice(1).map((m) => m.content)).size, 1); // the same message until it arrived
    await until(() => !box.view().problem);
    tell({ n: 2, type: 'resume' });
    await until(() => box.view().gone);
    tell({ n: 3, type: 'resume' });
    await new Promise((r) => { setTimeout(r, 100); });
    assert.equal(d.got.length, 6);
    assert.ok(!JSON.stringify(box.view()).includes('webhooks/'));
  });
  it('keeps nothing when the first message does not arrive', async (t) => {
    const x = setup(t, { git: false }), box = openDiscord(x.home, { ...quick, post: fake(answer(404)).post });
    await assert.rejects(box.connect(URL1), /does not know this webhook/);
    assert.equal(box.view().on, false);
  });
  it('sends the last words when the app closes, and does not wait for a dead connection', async (t) => {
    const x = setup(t, { git: false }), d = fake(), box = openDiscord(x.home, { gapMs: 60000, post: d.post });
    await box.connect(URL1);
    box.follow('T', { nameOf: String })({ n: 1, type: 'status', status: 'stopped' });
    await box.close();
    assert.match(d.got[1].content, /Stopped/);
    let calls = 0;
    const dead = openDiscord(x.home, { gapMs: 1, post: () => (calls++ ? new Promise(() => {}) : answer(204)) });
    await dead.connect(URL1);
    dead.follow('T', { nameOf: String })({ n: 1, type: 'run' });
    const from = Date.now();
    await dead.close(300);
    assert.ok(Date.now() - from < 3000);
  });
  it('follows a task of the app, and never gives the address away', async (t) => {
    let a;
    t.after(async () => { await a.close(); for (const r of a.active.values()) { r.stop(); await r.finished; } a.server.closeAllConnections(); a.server.close(); });
    const x = setup(t), d = fake();
    a = createApp({ home: x.home, agents: async () => ({ claude: { ok: true, command: bins.claude }, codex: { ok: true, command: bins.codex } }), userHome: x.home, discord: { ...quick, post: d.post } });
    const { url } = await listen(a, 0), get = async (p) => (await fetch(url + p)).text();
    const post = async (p, body = {}) => { const r = await fetch(url + p, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: url }, body: JSON.stringify(body) }); return { code: r.status, text: await r.text() }; };
    assert.equal((await post('/api/discord/connect', { url: 'https://evil.io/x' })).code, 400);
    assert.equal((await post('/api/discord/test')).code, 400);
    const on = await post('/api/discord/connect', { url: URL1, level: 'all' });
    assert.deepEqual([on.code, JSON.parse(on.text).on], [200, true]);
    const { id } = JSON.parse((await post('/api/runs', { folder: x.repo, task: JSON.stringify([plan(sub('a', 'codex', ['a.txt'], 'FLAG codex\nWRITE a.txt A'))]), auto: true, security: false })).text);
    const all = () => d.got.map((m) => m.content).join('');
    await until(() => /Needs you:\*\* the result is ready to merge/.test(all()));
    assert.match(all(), /Started[\s\S]*Codex was refused by its safety check, so Claude takes over[\s\S]*is finished/);
    const secret = URL1.split('/').at(-1);
    for (const p of ['/api/discord', '/api/state', `/api/runs/${id}/log`]) assert.ok(!(await get(p)).includes(secret), p);
    assert.ok(!fs.readFileSync(path.join(x.home, 'runs', id, 'run.json'), 'utf8').includes(secret));
    assert.equal(JSON.parse((await post('/api/discord/off')).text).on, false);
    assert.ok(!fs.existsSync(path.join(x.home, 'discord.json')));
  });
});
