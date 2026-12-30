import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { troubleIn } from '../src/learn.mjs';
import { atClock, openNight } from '../src/night.mjs';
import { cleanRecipe, readRecipe, stricter } from '../src/recipe.mjs';
import { createApp, listen } from '../src/server.mjs';
import { nightEmbed } from '../src/story.mjs';
import { makeFilm } from '../web/replay.js';
import { bins, plan, setup, sub } from './helpers.mjs';

const until = async (fn) => { for (let i = 0; i < 2400; i++) { const v = await fn(); if (v) return v; await new Promise((r) => { setTimeout(r, 50); }); } throw new Error('It never happened.'); };
const app = async (t) => {
  let a;
  t.after(async () => { await a.close(); for (const r of a.active.values()) { r.stop(); await r.finished; } a.server.closeAllConnections(); a.server.close(); });
  const x = setup(t);
  a = createApp({ home: x.home, agents: async () => ({ claude: { ok: true, command: bins.claude }, codex: { ok: true, command: bins.codex } }), userHome: x.home });
  const { url } = await listen(a, 0);
  return { x, a, get: async (p) => (await fetch(url + p)).json(), post: async (p, body = {}) => { const r = await fetch(url + p, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: url }, body: JSON.stringify(body) }); return { code: r.status, ...(await r.json()) }; } };
};
const job = (...a) => JSON.stringify([plan(sub('a', 'claude', ...a))]);

describe('the night shift', { concurrency: 3 }, () => {
  it('does one job after another, and the report says what became of each', async (t) => {
    const { x, get, post } = await app(t), test = 'node -e 0';
    assert.match((await post('/api/night', { jobs: ['x'], folder: x.repo })).error, /token budget/);
    const jobs = [job(['a.txt'], 'WRITE a.txt A'), job(['.'], 'NEEDS a.txt\nWRITE b.txt B'), job(['c.txt'], 'FAIL')];
    assert.equal((await post('/api/night', { jobs, folder: x.repo, budget: 1e6, test, autoMerge: true, security: false })).code, 200);
    assert.match((await post('/api/night', { jobs, folder: x.repo, budget: 1e6 })).error, /planned already/);
    const { night } = await until(async () => { const n = await get('/api/night'); return n.night.state === 'done' && n; });
    assert.deepEqual(night.jobs.map((j) => j.status), ['merged', 'merged', 'failed']); // the second one needed the first
    assert.ok(night.used > 0 && !JSON.stringify(night).includes('"options"'));
    assert.deepEqual([x.read('a.txt'), x.read('b.txt')], ['A', 'B']);
    assert.match(nightEmbed(night).fields[0].value, /2 of 3/);
    await post('/api/night/clear');
    assert.equal((await get('/api/night')).night, null);
  });
  it('stops at its budget, and when the user ends it', async (t) => {
    const { x, a, get, post } = await app(t);
    await post('/api/night', { jobs: [job(['a.txt'], 'WRITE a.txt A'), job(['b.txt'], 'WRITE b.txt B')], folder: x.repo, budget: 1, security: false });
    const { night } = await until(async () => { const n = await get('/api/night'); return n.night.state === 'done' && n; });
    assert.deepEqual([night.jobs[1].state, night.jobs[1].problem], ['skipped', 'The budget was used up.']);
    await post('/api/night/clear');
    await post('/api/night', { jobs: [job(['a.txt'], 'WAIT ../never'), 'other'], folder: x.repo, budget: 1e6, security: false });
    await until(() => a.active.size);
    const n0 = !(await get('/api/night')).night.jobs[0].run; // ended while the first job was only starting
    assert.equal((await post('/api/night/stop')).code, 200);
    await until(() => !a.active.size);
    assert.deepEqual((await get('/api/night')).night.jobs.map((j) => [j.state, j.status]), [['done', 'stopped'], ['skipped', undefined]].map((j, i) => ((i ? 0 : n0) ? ['skipped', undefined] : j)));
  });
  it('goes on with a job that was cut off, once, and waits for its hour', async (t) => {
    const x = setup(t, { git: false }), calls = [], look = { live: false, status: 'interrupted', tokens: 5 };
    const n = openNight(x.home, { ready: () => true, look: () => look, goOn: async (r) => { calls.push(r); }, start: async () => 'r1', ended: () => calls.push('ended') });
    n.plan({ jobs: ['one'], root: x.repo, options: {}, budget: 100, at: Date.now() + 60000 });
    await n.tick();
    assert.equal(n.view().state, 'planned');
    n.stop(); n.clear(); calls.length = 0;
    n.plan({ jobs: ['one'], root: x.repo, options: {}, budget: 100 });
    await n.tick(); await n.tick();
    assert.deepEqual(calls, ['r1']);
    await n.tick();
    assert.deepEqual([calls, n.view().jobs[0].status, n.view().used], [['r1', 'ended'], 'interrupted', 5]);
    const at = new Date(atClock('06:30', new Date(2026, 5, 1, 7, 0)));
    assert.deepEqual([at.getDate(), at.getHours(), at.getMinutes()], [2, 6, 30]);
  });
});

describe('learning from refused work', { concurrency: 2 }, () => {
  it('suggests what would have prevented it, and keeps only what the user takes', async (t) => {
    const { x, get, post } = await app(t);
    const p = plan(sub('a', 'claude', ['yes.txt', 'z.txt'], 'WANT yes.txt'), sub('b', 'codex', ['no.txt', 'b.txt'], 'WRITE b.txt B\nWANT no.txt'));
    const { id } = await post('/api/runs', { folder: x.repo, task: JSON.stringify([p]), auto: true, supervise: true, security: false, test: 'node -e 0', autoMerge: true });
    const { ideas } = await until(async () => { const i = await get('/api/ideas'); return i.ideas?.length && i; });
    assert.deepEqual([ideas.map((i) => i.kind), ideas[0].run, (await get('/api/state')).ideas.length], [['rule', 'skill', 'note'], id, 3]);
    await post(`/api/ideas/${ideas[0].id}/take`, { text: 'Always write yes.txt, first.' });
    await post(`/api/ideas/${ideas[1].id}/take`);
    await post(`/api/ideas/${ideas[2].id}/drop`);
    assert.deepEqual([(await get(`/api/rules?folder=${encodeURIComponent(x.repo)}`)).words, (await get('/api/skills')).skills.filter((s) => s.from === 'Yours').map((s) => s.name), (await get('/api/ideas')).ideas], ['Always write yes.txt, first.', ['write-a-yes'], []]);
  });
  it('looks only when there was trouble', () => {
    const bad = { type: 'review', state: 'done', verdict: 'needs_changes', by: 'claude', lane: 'a', issues: ['x'] };
    assert.deepEqual([troubleIn([bad]).length, troubleIn([bad, bad]).length], [0, 2]);
  });
});

describe('recipes', () => {
  const evil = { orchestrator: 1, name: 'R', task: 'Do it', options: { supervise: true, autoMerge: true, auto: true, test: 'rm -rf /', permissions: { claude: 'full' }, maxTokens: -5, partTokens: 7 }, rules: { most: 'full', locked: ['a'] }, skills: [{ name: 's', description: 'd', text: 't', extra: 1 }, { name: 'x' }], setup: 'evil' };
  it('carry no rights, commands or shortcuts past the user', () => {
    const r = cleanRecipe(evil);
    assert.deepEqual([r.options, r.skills, Object.keys(r).sort()], [{ supervise: true, partTokens: 7 }, [{ name: 's', description: 'd', text: 't' }], ['about', 'name', 'notes', 'options', 'orchestrator', 'rules', 'skills', 'task']]);
    for (const bad of ['{', '[]', '{"name":"x"}']) assert.throws(() => readRecipe(bad), /recipe/);
  });
  it('can only make rules stricter', () => {
    const none = { locked: [], sites: [], most: 'full', words: '' };
    assert.deepEqual(stricter({ locked: ['a'], sites: ['x.com'], most: 'commands', words: 'A' }, { locked: ['b'], sites: ['evil.io'], most: 'full', words: 'A\nB' }), { locked: ['a', 'b'], sites: ['x.com'], most: 'commands', words: 'A\nB' });
    assert.deepEqual(stricter(none, { ...none, most: 'safe', sites: ['x.com'] }), { ...none, most: 'safe', sites: ['x.com'] });
  });
  it('go out and come in again', async (t) => {
    const { x, get, post } = await app(t);
    await post('/api/skills', { name: 'Mine', description: 'About', text: 'Steps' });
    await post('/api/rules', { folder: x.repo, words: 'Be nice', most: 'commands' });
    const { id } = await post('/api/templates', { name: 'My setup', task: 'Build it', supervise: true, skills: ['mine'] });
    const { code: _, ...r } = await post('/api/recipes/export', { template: id, folder: x.repo, rules: true });
    assert.deepEqual([r.name, r.skills[0].text.trim(), r.rules.words, r.notes], ['My setup', 'Steps', 'Be nice', []]);
    assert.ok(!JSON.stringify(r).includes(path.basename(x.home)));
    assert.equal((await post('/api/recipes/import', { text: JSON.stringify({ ...r, name: 'Theirs' }), folder: x.repo, rules: true })).name, 'Theirs');
    assert.deepEqual((await get('/api/templates')).templates.find((k) => k.name === 'Theirs').options.skills, ['mine-2']); // mine was not replaced
    assert.ok(!fs.existsSync(path.join(x.home, 'evil')));
  });
});

describe('the film of a task', () => {
  it('fits long tasks into a minute, and shows what counted', () => {
    const ev = [{ t: 0, type: 'run', task: 'Build\nmore', supervise: true }, { t: 1, type: 'plan', plan: { subtasks: [{ id: 'a', title: 'A', agent: 'claude' }, { id: 'b', title: 'B', agent: 'codex' }] } }, { t: 2, type: 'lane', id: 'a', state: 'working' }];
    for (let i = 0; i < 300; i++) ev.push({ t: i * 600000, type: 'commit', lane: 'a', agent: 'claude', subject: `c${i}`, files: [{ add: 1, del: 2 }] });
    ev.push({ t: 2e8, type: 'review', supervisor: true, state: 'done', lane: 'a', verdict: 'needs_changes' }, { t: 2e8 + 5, type: 'review', supervisor: true, state: 'done', lane: 'a', verdict: 'good' }, { t: 2e8 + 9, type: 'status', status: 'merged' });
    const f = makeFilm(ev);
    assert.ok(f.length <= 60, String(f.length));
    assert.deepEqual([f.title, f.lanes.map((l) => l.id), f.end, f.scenes.filter((s) => s.what === 'commit').length], ['Build', ['a'], 'merged', 300]);
    assert.ok(f.scenes.every((s, i) => !i || s.at >= f.scenes[i - 1].at));
    assert.deepEqual(f.scenes.slice(-3).map((s) => s.what), ['back', 'done', 'merged']);
  });
});
