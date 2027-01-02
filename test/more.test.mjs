import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { readConfig } from '../src/config.mjs';
import { nextStep, readRun } from '../src/orchestrate.mjs';
import { run } from '../src/proc.mjs';
import { openQueue, openUploads } from '../src/queue.mjs';
import { addStats, readStats, usageTotals } from '../src/stats.mjs';
import { parseOutdated, upgradeTaskText, outdatedDeps } from '../src/deps.mjs';
import { trimRun } from '../src/storage.mjs';
import { bins, setup, sub, plan, two } from './helpers.mjs';

process.env.ORCH_DOCKER_BIN = path.join(import.meta.dirname, 'fake-docker.mjs');
const { sandboxLogin, sandboxState } = await import('../src/sandbox.mjs');

describe('freeing disk from finished runs', () => {
  it('frees a kept run\u2019s working copies but keeps its history and branches', async (t) => {
    const x = setup(t);
    const r = await x.go(plan(sub('a', 'claude', ['a.txt'], 'WRITE a.txt A')), { ask: async (k) => k !== 'merge' }); // keep it, do not merge
    assert.equal(r.status, 'kept', r.error);
    const runDir = path.join(x.home, 'runs', r.runId);
    const trees = (JSON.parse(fs.readFileSync(path.join(runDir, 'run.json'), 'utf8')).trees ?? []).filter((d) => fs.existsSync(d));
    assert.ok(trees.length >= 1); // the combined copy is still on disk
    const branches = () => x.g('branch', '--list').split('\n').filter(Boolean).length, before = branches();
    const res = await trimRun(r.runId, x.home);
    assert.ok(res.freed >= 1, 'freed a copy');
    for (const d of trees) assert.ok(!fs.existsSync(d), 'the copy is gone');
    assert.ok(fs.existsSync(path.join(runDir, 'events.jsonl')), 'history kept');
    assert.equal(JSON.parse(fs.readFileSync(path.join(runDir, 'run.json'), 'utf8')).trimmed, true);
    assert.equal(branches(), before); // branches kept, so the work is not lost
  });
  it('frees a part\u2019s copy as soon as it is merged, during the run', async (t) => {
    const x = setup(t);
    const r = await x.go(plan(sub('a', 'claude', ['a.txt'], 'WRITE a.txt A'), sub('b', 'codex', ['b.txt'], 'WAIT ../../../go\nWRITE b.txt B')), {
      emit: (e) => { x.events.push(e); if (e.type === 'lane' && e.id === 'a' && e.state === 'done') fs.writeFileSync(path.join(x.home, 'go'), ''); },
    });
    assert.equal(r.status, 'merged', r.error);
    // Part a's own copy was removed once it merged, so it is not among the run's trees at the end.
    const aTree = path.join(x.home, 'runs', r.runId, 'a');
    assert.ok(!fs.existsSync(aTree), 'the merged part\u2019s copy was freed');
  });
});

describe('dependency upgrades', () => {
  it('reads npm outdated into a list, dropping up-to-date and unparsable entries', () => {
    const out = parseOutdated(JSON.stringify({
      left: { current: '1.0.0', wanted: '1.2.0', latest: '2.0.0' },
      right: { current: '3.4.5', wanted: '3.4.5', latest: '3.4.5' }, // already the newest
      nope: 'garbage',
      fresh: { wanted: '0.1.0', latest: '0.2.0' }, // not installed yet
    }));
    assert.deepEqual(out, [
      { name: 'fresh', current: '(none)', wanted: '0.1.0', latest: '0.2.0', major: false },
      { name: 'left', current: '1.0.0', wanted: '1.2.0', latest: '2.0.0', major: true },
    ]);
    assert.deepEqual(parseOutdated('not json'), []);
  });
  it('builds a task that chains the parts, and warns when nothing can install', () => {
    const deps = [{ name: 'left', current: '1.0.0', wanted: '1.2.0', latest: '2.0.0', major: true }];
    const ok = upgradeTaskText({ manager: 'npm', deps });
    assert.match(ok, /one after another/);
    assert.match(ok, /left: 1\.0\.0 -> 2\.0\.0.*\[major\]/);
    assert.doesNotMatch(ok, /commands. permission/);
    assert.match(upgradeTaskText({ manager: 'npm', deps }, false), /commands. permission/);
    assert.equal(upgradeTaskText({ manager: 'npm', deps: [] }), ''); // nothing to do
    assert.match(upgradeTaskText({ manager: null, deps: [] }), /package manifest/); // generic text for other projects
  });
  it('sees an npm project only when it has a package.json, and parses what npm prints', async (t) => {
    const x = setup(t, { git: false });
    assert.deepEqual(await outdatedDeps(x.repo, async () => ({ stdout: '{}' })), { manager: null, deps: [] });
    fs.writeFileSync(path.join(x.repo, 'package.json'), '{"name":"p"}');
    const fake = async (cmd, a, o) => { assert.match(cmd, /npm outdated/); assert.ok(o.shell); return { stdout: JSON.stringify({ dep: { current: '1.0.0', wanted: '1.0.0', latest: '1.1.0' } }) }; };
    assert.deepEqual((await outdatedDeps(x.repo, fake)).deps, [{ name: 'dep', current: '1.0.0', wanted: '1.0.0', latest: '1.1.0', major: false }]);
  });
});

describe('more features', { concurrency: 3 }, () => {
  it('lets an agent combine two versions of the same lines', async (t) => {
    const x = setup(t);
    const r = await x.go(plan(sub('a', 'claude', ['a.txt'], 'WRITE base.txt ONE\nWRITE a.txt A'), sub('b', 'codex', ['b.txt'], 'WRITE base.txt TWO\nWRITE b.txt B')));
    assert.equal(r.status, 'merged', r.error);
    assert.ok(x.has('a.txt') && x.has('b.txt'));
    assert.match(x.read('base.txt'), /^(ONE|TWO)$/);
    assert.deepEqual(x.of('part').map((e) => e.sub.id), ['clash-1']); // by the agent of the part that finished last
    assert.equal(x.of('part')[0].sub.agent, x.of('lane').findLast((e) => e.state === 'done' && 'ab'.includes(e.id)).id === 'a' ? 'claude' : 'codex');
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
  it('totals tokens by day, week, month and all time', () => {
    const now = new Date(2027, 0, 15, 12, 0, 0).getTime(), day = 86400000; // Friday 15 Jan 2027, noon
    const ev = [
      { t: now, input: 100, output: 10 },            // today
      { t: now - 2 * day, input: 50, output: 0 },    // this week (Mon 11th on), not today
      { t: now - 10 * day, input: 1000, output: 0 }, // this month, not this week
      { t: now - 40 * day, input: 7000, output: 0 }, // older: all-time only
      { t: now, input: 0, output: 0 },               // no tokens -> ignored
    ];
    const r = usageTotals(ev, now);
    assert.deepEqual([r.day, r.week, r.month, r.all], [110, 160, 1160, 8160]);
    assert.deepEqual(usageTotals([], now), { day: 0, week: 0, month: 0, all: 0, since: now });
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

describe('parts that stop early', { concurrency: 3 }, () => {
  const answers = (x, a) => async (kind, _, e) => { x.asked.push(kind); return kind in a ? a[kind](e) : true; };
  it('continues once by itself, from the last commit', async (t) => {
    const x = setup(t);
    const r = await x.go(plan(sub('a', 'claude', ['.'], 'WRITE a.txt A\nCOMMIT First | One.\nCRASH ../count 1\nWRITE b.txt B')));
    assert.equal(r.status, 'merged', r.error);
    assert.deepEqual(x.asked, ['plan', 'merge']);
    assert.ok(x.has('a.txt') && x.has('b.txt'));
    assert.ok(x.of('act').some((e) => /Starting again from its last commit/.test(e.text)));
    assert.equal(x.of('commit').filter((c) => c.subject === 'First').length, 1);
  });
  it('asks before going on, and then still starts what waited for it', async (t) => {
    const x = setup(t);
    const p = plan(sub('a', 'claude', ['.'], 'WRITE a.txt A\nCOMMIT First | One.\nCRASH ../count 2\nWRITE b.txt B'), sub('c', 'codex', ['c.txt'], 'NEEDS b.txt\nWRITE c.txt C', ['a']));
    const r = await x.go(p, { ask: answers(x, { unfinished: (e) => { assert.deepEqual([e.waiting, e.others], [['do c'], ['codex']]); return { to: 'codex' }; } }) });
    assert.equal(r.status, 'merged', r.error);
    assert.deepEqual(x.asked, ['plan', 'unfinished', 'merge']);
    assert.equal(r.results[0].agent, 'codex');
    assert.ok(x.has('c.txt'));
  });
  it('can finish the rest of a task that was already merged', async (t) => {
    const x = setup(t), o = { options: {}, ask: answers(x, { unfinished: () => false }) };
    const p = plan(sub('s', 'codex', ['s.txt'], 'WRITE s.txt S'), sub('a', 'claude', ['a.txt', 'b.txt'], 'WRITE a.txt A\nCOMMIT First | One.\nCRASH ../count 2\nWRITE b.txt B'), sub('c', 'codex', ['c.txt'], 'NEEDS b.txt\nNEEDS s.txt\nWRITE c.txt C', ['a', 's']));
    const first = await x.go(p, o);
    assert.equal(first.status, 'merged');
    assert.ok(x.has('s.txt') && !x.has('a.txt') && !x.has('c.txt'));
    assert.equal(nextStep(readRun(first.runId, x.home)), 'continue');
    x.write('mine.txt', 'mine'); x.g('add', '-A'); x.g('commit', '-qm', 'mine');
    const from = x.events.length, r = await x.go(p, { ...o, runId: first.runId, resume: true });
    assert.equal(r.status, 'merged', r.error);
    assert.ok(['s.txt', 'a.txt', 'b.txt', 'c.txt', 'mine.txt'].every(x.has));
    const later = x.events.slice(from);
    assert.deepEqual(later.filter((e) => e.type === 'lane' && e.state === 'working').map((e) => e.id), ['a', 'c']);
    assert.ok(!later.some((e) => e.type === 'commit' && e.subject === 'First'));
    assert.equal(nextStep(readRun(first.runId, x.home)), null);
  });
  it('builds a follow-up on unfinished work, and tells the planner', async (t) => {
    const x = setup(t), log = path.join(x.home, '..', 'prompts'), env = { ...process.env, FAKE_PROMPTS: log };
    const first = await x.go(plan(sub('s', 'codex', ['s.txt'], 'WRITE s.txt S'), sub('a', 'claude', ['a.txt'], 'WRITE a.txt A\nCOMMIT First | One.\nFAIL'), sub('c', 'codex', ['c.txt'], 'WRITE c.txt C', ['a'])), { options: {}, ask: answers(x, { unfinished: () => false }) });
    assert.equal(first.status, 'merged');
    const next = { parent: first.runId, accounts: { claude: { env }, codex: { env } } };
    await x.go(two, { ...next, ask: async () => false });
    assert.doesNotMatch(x.g('branch'), /combined-/);
    const r = await x.go(plan(sub('d', 'codex', ['d.txt'], 'NEEDS a.txt\nNEEDS s.txt\nWRITE d.txt D')), next);
    assert.equal(r.status, 'merged', r.error);
    assert.ok(x.has('a.txt') && x.has('d.txt'));
    const said = fs.readFileSync(log, 'utf8');
    assert.match(said, /do a: stopped before it was finished\. What it did so far is in the current directory/);
    assert.match(said, /do c: never started/);
    assert.match(said, /The computer runs \w+\. Installed: .*node/);
  });
});

it('starts programs in their folder, also for those that ask PWD', async (t) => {
  const x = setup(t, { git: false });
  const r = await run(process.execPath, ['-p', 'process.env.PWD + "|" + process.cwd()'], { cwd: x.repo, env: { ...process.env, PWD: '/elsewhere' } });
  assert.deepEqual(r.stdout.trim().split('|'), [x.repo, x.repo]);
});
it('ends a silent program, but never a busy one', async () => {
  const js = (code) => [process.execPath, ['-e', code]];
  const quiet = await run(...js('setTimeout(()=>{},20000)'), { idleMs: 1500 });
  assert.deepEqual([quiet.timedOut, quiet.idle], [true, true]);
  const busy = await run(...js('let n=0;const t=setInterval(()=>{console.log(n);if(++n>7)clearInterval(t)},400)'), { idleMs: 1500 });
  assert.deepEqual([busy.code, busy.timedOut], [0, false]);
});
it('keeps waiting tasks in order', (t) => {
  const x = setup(t, { git: false }), q = openQueue(x.home);
  const a = q.add({ task: 'a' }), b = q.add({ task: 'b' });
  q.putBack(q.take(a.id), 'why');
  assert.deepEqual(q.list().map((i) => [i.task, i.problem]), [['a', 'why'], ['b', undefined]]);
  assert.throws(() => q.take('zz'), /no longer waiting/);
  assert.equal(q.take(b.id).task, 'b');
});
