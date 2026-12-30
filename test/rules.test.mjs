import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { builtIn } from '../src/config.mjs';
import { claudeAllowed } from '../src/permissions.mjs';
import { isLocked, openRules, rulesText, withRules } from '../src/rules.mjs';
import { createApp, listen } from '../src/server.mjs';
import { openUpdate } from '../src/update.mjs';
import { bins, plan, setup, sub } from './helpers.mjs';

const until = async (fn) => { for (let i = 0; i < 2400; i++) { const v = await fn(); if (v) return v; await new Promise((r) => { setTimeout(r, 25); }); } throw new Error('It never happened.'); };

describe('project rules', { concurrency: 3 }, () => {
  it('knows what is locked', () => {
    const l = ['secrets', 'src/*.key', '**/generated', 'a+b.txt'];
    for (const f of ['secrets', 'secrets/x/y', 'SECRETS/x', 'src/a.key', 'generated/x', 'deep/er/generated/x', 'a+b.txt']) assert.ok(isLocked(l, f), f);
    for (const f of ['secrets2', 'my/secrets', 'src/x/a.key', 'src/akey', 'aab.txt']) assert.ok(!isLocked(l, f), f);
  });
  it('cleans what the user writes, and refuses what makes no sense', (t) => {
    const x = setup(t, { git: false }), r = openRules(x.home);
    assert.deepEqual(r.get(x.repo), { locked: [], sites: [], most: 'full', words: '' });
    r.set(x.repo, { locked: './a\\b/\nc', sites: 'https://Example.com/x, *.test.io', most: 'nonsense', words: ' W ' });
    assert.deepEqual([r.get(x.repo).locked, r.get(x.repo).sites, r.get(x.repo).most, r.get(x.repo).words], [['a/b', 'c'], ['example.com', '*.test.io'], 'full', 'W']);
    for (const bad of [{ locked: '../x' }, { locked: 'C:\\x' }, { sites: 'no website' }]) assert.throws(() => r.set(x.repo, bad), /is not/);
    fs.writeFileSync(path.join(x.home, 'rules.json'), '{broken');
    assert.throws(() => r.get(x.repo), /cannot be read/); // never as if there were none
  });
  it('undoes changes to locked files, however they were made, and keeps the rest', async (t) => {
    const x = setup(t);
    x.write('lock.txt', 'mine\n'); x.g('add', '-A'); x.g('commit', '-qm', 'lock');
    openRules(x.home).set(x.repo, { locked: ['lock.txt', 'new'] });
    const r = await x.go(plan(sub('a', 'claude', ['lock.txt', 'a.txt', 'new'], 'WRITE lock.txt changed\nWRITE a.txt A\nCOMMIT One | Two.\nWRITE lock.txt again\nWRITE new no'), sub('b', 'codex', ['b.txt'], 'WRITE b.txt B')));
    assert.equal(r.status, 'merged');
    assert.deepEqual([x.read('lock.txt'), x.read('a.txt'), x.read('b.txt'), x.has('new')], ['mine', 'A', 'B', false]);
    assert.ok(x.of('commit').every((c) => !c.files.some((f) => f.path === 'lock.txt') || /Put back/.test(c.subject)));
    assert.ok(x.of('note').some((e) => /lock (lock\.txt|new)/.test(e.text)));
  });
  it('holds agents to the most they may do, and tells all of them the rules', async (t) => {
    const x = setup(t), rules = { locked: ['x'], sites: ['a.com'], most: 'safe', words: '- Be slow' }, [claude, codex] = builtIn();
    const team = withRules([{ ...claude, permissions: 'full' }, codex], rules);
    assert.deepEqual(team.map((a) => [a.permissions, a.sites]), [['safe', ['a.com']], [undefined, ['a.com']]]);
    const mate = { id: 'mate', name: 'Mate', engine: 'command', args: [] };
    assert.throws(() => withRules([mate], rules), /Mate has it/);
    assert.equal(withRules([mate], rules, true).length + withRules([{ ...mate, sandbox: true }], { ...rules, most: 'commands' }).length, 2);
    assert.deepEqual(claudeAllowed('commands', ['a.com']), ['Bash', 'WebFetch(domain:a.com)']);
    assert.match(rulesText(rules), /undone: x\n.*except: a\.com\..*\n- Be slow/s);
    openRules(x.home).set(x.repo, rules);
    await x.go(plan(sub('a', 'claude', ['a.txt'], 'ARGS a.txt')), { agents: [{ ...claude, permissions: 'full' }, codex] });
    assert.ok(!/dangerously/.test(x.read('a.txt')));
  });
});

describe('what refused work costs', { concurrency: 3 }, () => {
  it('shows the supervisor only what is new, and asks before a dear part goes on', async (t) => {
    const x = setup(t), asked = [];
    const r = await x.go(plan(sub('a', 'claude', ['.'], 'WRITE first.txt FIRSTCONTENT\nWANT yes.txt\nREFUSE')), { supervise: true, partTokens: 200, ask: async (k, _, e) => { if (k !== 'rejected') return true; asked.push(e); return asked.length === 1 ? 'again' : 'use'; } });
    assert.equal(r.status, 'merged');
    assert.deepEqual(asked.map((e) => e.cost), [210, 420]); // each piece of work of the stand-in counts 105
    const checks = fs.readFileSync(path.join(x.home, 'runs', r.runId, 'prompts.log'), 'utf8').split('=====').filter((p) => /has finished a part/.test(p));
    assert.ok(checks[0].includes('+FIRSTCONTENT') && !checks[1].includes('+FIRSTCONTENT') && /since you looked last[\s\S]*yes\.txt/.test(checks[1]));
  });
  it('asks nothing when it is switched off', async (t) => {
    const x = setup(t), r = await x.go(plan(sub('a', 'claude', ['.'], 'WANT yes.txt')), { supervise: true });
    assert.deepEqual([r.status, x.asked.includes('rejected')], ['merged', false]);
  });
});

describe('starting again with a new version', { concurrency: 3 }, () => {
  const begin = async (t, o = {}) => {
    const apps = [];
    t.after(async () => { for (const a of apps) { await a.close(); for (const r of a.active.values()) { r.stop(); await r.finished; } a.server.closeAllConnections(); a.server.close(); } });
    const x = setup(t), again = [], make = async () => {
      const a = createApp({ home: x.home, agents: async () => ({ claude: { ok: true, command: bins.claude }, codex: { ok: true, command: bins.codex } }), userHome: x.home, onRestart: async () => { again.push(1); }, update: { version: 'v', ready: () => true, works: async () => true }, ...o });
      apps.push(a);
      const { url } = await listen(a, 0);
      return { a, get: async (p) => (await fetch(url + p)).json(), post: async (p, body = {}) => { const r = await fetch(url + p, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: url }, body: JSON.stringify(body) }); return { code: r.status, ...(await r.json()) }; } };
    };
    return { x, again, make, start: (one, p) => one.post('/api/runs', { folder: x.repo, task: JSON.stringify([p]), auto: true, security: false }) };
  };
  const events = (x, id) => fs.readFileSync(path.join(x.home, 'runs', id, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  it('waits for the next commit, and then goes on by itself', async (t) => {
    const { x, again, make, start } = await begin(t), one = await make();
    const { id } = await start(one, plan(sub('a', 'claude', ['.'], 'WAIT ../go\nWRITE a.txt A\nCOMMIT One | Half.\nWAIT ../go2\nWRITE b.txt B')));
    await until(() => events(x, id).some((e) => e.type === 'lane' && e.state === 'working'));
    assert.equal((await one.post('/api/restart', {})).code, 200);
    assert.deepEqual((await one.get('/api/state')).update, { can: true, waiting: true, now: false });
    assert.match((await start(one, plan(sub('z', 'claude', ['z'], 'x')))).error, /about to start again/);
    assert.equal(again.length, 0);
    fs.writeFileSync(path.join(x.home, 'runs', id, 'go'), '');
    await until(() => again.length);
    assert.equal(events(x, id).at(-1).status, 'stopped');
    const two = await make();
    fs.writeFileSync(path.join(x.home, 'runs', id, 'go2'), '');
    await two.a.carryOn();
    const ask = await until(() => events(x, id).find((e) => e.type === 'ask' && e.kind === 'merge'));
    await two.post(`/api/runs/${id}/answer`, { ask: ask.n, yes: true });
    await until(() => x.has('b.txt'));
    assert.equal(x.read('a.txt'), 'A');
    assert.ok(!fs.existsSync(path.join(x.home, 'restart.json')));
  });
  it('can be called off, and can also be done at once while a question is open', async (t) => {
    const { x, again, make, start } = await begin(t), one = await make();
    const { id } = await start(one, plan(sub('a', 'claude', ['.'], 'WAIT ../go\nWRITE a.txt A')));
    await until(() => events(x, id).some((e) => e.type === 'lane' && e.state === 'working'));
    await one.post('/api/restart', {}); await one.post('/api/restart/cancel', {});
    assert.deepEqual((await one.get('/api/state')).update, { can: true, waiting: false, now: false });
    fs.writeFileSync(path.join(x.home, 'runs', id, 'go'), '');
    await until(() => events(x, id).some((e) => e.type === 'ask' && e.kind === 'merge'));
    assert.equal(again.length, 0);
    await one.post('/api/restart', { now: true });
    await until(() => again.length);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(x.home, 'restart.json'), 'utf8')).runs, [{ id, unattended: false }]);
  });
  it('does not start again with files that cannot run', async (t) => {
    const { make } = await begin(t, { update: { version: 'v', ready: () => true, works: async () => false } }), one = await make();
    assert.match((await one.post('/api/restart', { now: true })).error, /cannot start/);
    const root = path.join(setup(t, { git: false }).home, 'app');
    for (const [d, f, s] of [['src', 'server.mjs', 'export const a = 1;'], ['bin', 'b.mjs', ''], ['web', 'w.js', '']]) { fs.mkdirSync(path.join(root, d), { recursive: true }); fs.writeFileSync(path.join(root, d, f), s); }
    const u = openUpdate({ root, everyMs: 0 });
    assert.deepEqual([u.ready(), await u.works()], [false, true]);
    fs.writeFileSync(path.join(root, 'src', 'server.mjs'), 'export const a = ;');
    assert.deepEqual([u.ready(), await u.works()], [true, false]);
    fs.writeFileSync(path.join(root, 'src', 'server.mjs'), 'export const a = 1;');
    assert.equal(u.ready(), false);
  });
  it('really starts again, at the same address, and ends when it is told to', async (t) => {
    const x = setup(t, { git: false }), port = 20000 + Math.floor(Math.random() * 40000), url = `http://127.0.0.1:${port}`;
    const p = spawn(process.execPath, [path.join(import.meta.dirname, '..', 'bin', 'orchestrate.mjs'), '--no-open', '--port', String(port)], { env: { ...process.env, ORCH_HOME: x.home }, stdio: ['ignore', 'pipe', 'inherit'] });
    let said = '';
    p.stdout.on('data', (d) => { said += d; });
    const ended = new Promise((r) => { p.on('close', r); });
    t.after(async () => { p.kill(); await ended; });
    const up = () => fetch(`${url}/api/state`).then((r) => r.json(), () => null);
    await until(up);
    assert.equal((await fetch(`${url}/api/restart`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: url }, body: '{"now":true}' })).status, 200);
    await until(() => said.split('is running at').length === 3);
    assert.ok(await until(up));
  });
});
