import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { readConfig } from '../src/config.mjs';
import { nextStep, readRun } from '../src/orchestrate.mjs';
import { openQueue, openUploads } from '../src/queue.mjs';
import { addStats, readStats } from '../src/stats.mjs';
import { bins, setup, sub, plan, two } from './helpers.mjs';

process.env.ORCH_DOCKER_BIN = path.join(import.meta.dirname, 'fake-docker.mjs');
const { sandboxLogin, sandboxState } = await import('../src/sandbox.mjs');

describe('more features', { concurrency: 3 }, () => {
  it('lets an agent combine two versions of the same lines', async (t) => {
    const x = setup(t);
    const r = await x.go(plan(sub('a', 'claude', ['a.txt'], 'WRITE base.txt ONE\nWRITE a.txt A'), sub('b', 'codex', ['b.txt'], 'WRITE base.txt TWO\nWRITE b.txt B')));
    assert.equal(r.status, 'merged', r.error);
    assert.ok(x.has('a.txt') && x.has('b.txt'));
    assert.match(x.read('base.txt'), /^(ONE|TWO)$/);
    assert.deepEqual(x.of('part').map((e) => [e.sub.id, e.sub.agent]), [['clash-1', 'codex']]);
    assert.ok(x.of('status').some((e) => e.status === 'combining'));
    assert.equal(x.g('status', '--porcelain'), '');
  });
  it('compares whole results, and merges only the one picked', async (t) => {
    const x = setup(t);
    const r = await x.go([], { task: 'ARGS who.txt\nWRITE new.txt N', compare: true, test: 'node -e "process.exit(0)"', ask: async (kind, _, e) => { x.asked.push(kind); return kind === 'pick' ? e.options[1] : true; } });
    assert.equal(r.status, 'merged', r.error);
    assert.deepEqual(x.asked, ['pick', 'merge']);
    const { options } = x.of('compare')[0];
    assert.deepEqual(options.map((o) => [o.agent, o.passed, o.files.length]), [['claude', true, 2], ['codex', true, 2]]);
    assert.match(x.read('who.txt'), /^exec /);
    assert.deepEqual(x.of('lane').filter((e) => e.state === 'not-picked').map((e) => e.id), ['try-claude']);
    assert.match(x.g('branch', '--format=%(refname:short)'), /claude-try-claude/);
    const s = readStats(x.events);
    assert.deepEqual([s.claude.tried, s.claude.picked, s.codex.picked], [1, 0, 1]);
    assert.equal(s.codex.input, 0);
    assert.ok(s.claude.input > 0 && s.claude.ms > 0);
    assert.equal(addStats([s, s]).claude.parts, 2);
  });
  it('can pick later, after stopping at the question', async (t) => {
    const x = setup(t), o = { task: 'WRITE new.txt N', compare: true, options: {} };
    const first = await x.go([], { ...o, ask: async () => false });
    assert.equal(first.status, 'stopped');
    assert.equal(nextStep(readRun(first.runId, x.home)), 'continue');
    const working = x.of('lane').length;
    const r = await x.go([], { ...o, runId: first.runId, resume: true, ask: async (k, _, e) => (k === 'pick' ? e.options[0] : true) });
    assert.equal(r.status, 'merged', r.error);
    assert.equal(x.of('lane').slice(working).filter((e) => e.state === 'working').length, 0);
  });
  it('merges by itself only when a test passed and nothing is open', async (t) => {
    const x = setup(t);
    assert.equal((await x.go(two, { autoMerge: true, test: 'node -e "process.exit(0)"' })).status, 'merged');
    assert.deepEqual(x.asked, ['plan']);
    const y = setup(t);
    await y.go(two, { autoMerge: true });
    assert.deepEqual(y.asked, ['plan', 'merge']);
  });
  it('gives attached files to the planner and the agents', async (t) => {
    const x = setup(t), up = openUploads(x.home), log = path.join(x.home, '..', 'prompts');
    const ids = [up.add('shot.png', Buffer.from('a').toString('base64')), up.add('../..\\shot.png', Buffer.from('b').toString('base64'))].map((f) => f.id);
    const files = up.find(ids), env = { ...process.env, FAKE_PROMPTS: log };
    assert.deepEqual(files.map((f) => f.name), ['shot.png', '2-shot.png']);
    await x.go(plan(sub('a', 'claude', ['a.txt'], 'ARGS a.txt'), sub('b', 'codex', ['b.txt'], 'ARGS b.txt')), { files, accounts: { claude: { env }, codex: { env } } });
    assert.match(fs.readFileSync(log, 'utf8'), /The user attached these files[\s\S]*files\/2-shot\.png/);
    assert.match(x.read('a.txt'), /Read\(\/\/?.*\/files\/\*\*\)/);
    assert.match(x.read('b.txt'), /--image=\S*2-shot\.png/);
    assert.throws(() => up.find(['../../x']), /gone/);
    assert.throws(() => up.add('x', ''), /empty/);
  });
  it('runs an agent in a container, and takes in its commits as the user\u2019s', async (t) => {
    const x = setup(t), control = {};
    fs.mkdirSync(x.home, { recursive: true });
    fs.writeFileSync(path.join(x.home, 'config.json'), JSON.stringify({ agents: { claude: {}, mate: { args: ['go'], sandbox: true, env: { SECRET: 'hush' } } } }));
    const { agents, problems } = readConfig(x.home);
    assert.deepEqual(problems, []);
    const { command } = await sandboxState(agents[1]);
    assert.ok(sandboxLogin(command, { login: ['login'] }).includes('-it'));
    const r = await x.go(plan(sub('m', 'mate', ['.'], 'SAY one\nWAIT ../go\nWRITE m.txt M\nCOMMIT Add m\nWRITE rest.txt R')), {
      agents, bins: { ...bins, mate: command }, planner: 'mate', review: true, control,
      emit: (e) => { x.events.push(e); if (e.text === 'one') { control.message('m', 'WRITE told.txt T'); setTimeout(() => fs.writeFileSync(path.join(x.home, 'runs', e.runId ?? x.events[0].runId, 'go'), ''), 4000); } },
    });
    assert.equal(r.status, 'merged', r.error);
    assert.ok(x.has('m.txt') && x.has('told.txt') && x.has('rest.txt'));
    assert.equal(x.g('log', '--all', '--format=%an %cn').split('\n').filter((l) => l !== 'Test Test').length, 0);
    assert.doesNotMatch(x.g('log', '--all', '--format=%B'), /co-authored|generated with/i);
    const dir = path.join(x.home, 'runs', r.runId), used = fs.readFileSync(path.join(dir, 'm.box', 'docker.json'), 'utf8');
    assert.doesNotMatch(used, /hush/);
    assert.ok(!used.includes(JSON.stringify(x.repo).slice(1, -1)), 'the project itself is not shared');
    assert.match(fs.readFileSync(path.join(dir, 'plan-1.box', 'docker.json'), 'utf8'), /:\/work:ro/);
  });
});

it('keeps waiting tasks in order', (t) => {
  const x = setup(t, { git: false }), q = openQueue(x.home);
  const a = q.add({ task: 'a' }), b = q.add({ task: 'b' });
  q.putBack(q.take(a.id), 'why');
  assert.deepEqual(q.list().map((i) => [i.task, i.problem]), [['a', 'why'], ['b', undefined]]);
  assert.throws(() => q.take('zz'), /no longer waiting/);
  assert.equal(q.take(b.id).task, 'b');
});
