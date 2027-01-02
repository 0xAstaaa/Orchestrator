import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { forecast, openRates, readCosts } from '../src/forecast.mjs';
import { failedLog, githubChecks, githubState, openPullFor, issueComments } from '../src/github.mjs';
import { findBrowser } from '../src/pictures.mjs';
import { setup, plan, sub } from './helpers.mjs';

describe('the usage forecast', () => {
  const usage = (lane, agent, input, kind = 'work') => ({ type: 'usage', lane, agent, kind, input, output: 0 }), done = (id) => ({ type: 'lane', id, state: 'done' });
  it('learns from finished parts only', () => {
    const c = readCosts([{ type: 'run', supervise: true }, usage('plan', 'claude', 9, 'plan'), usage('a', 'claude', 100), usage('a', 'codex', 300), done('a'), usage('b', 'codex', 50), { type: 'lane', id: 'b', state: 'failed' }, usage('supervisor', 'claude', 40, 'check'), usage('fix-1', 'codex', 7), done('fix-1')]);
    assert.deepEqual(c.parts, [{ agent: 'codex', tokens: 400 }]); // it did most of that part
    assert.equal(Math.round(c.check), 13);
    assert.equal(readCosts([{ type: 'run', question: true }]), null);
  });
  it('adds up the parts of a plan, and says what it is worth in a plan', () => {
    const costs = [{ parts: [{ agent: 'claude', tokens: 100 }, { agent: 'claude', tokens: 200 }, { agent: 'claude', tokens: 300 }], check: 10 }];
    assert.equal(forecast({ parts: ['claude'], costs: [] }), null);
    const [claude, kimi] = forecast({ parts: ['claude', 'claude', 'kimi'], costs, boss: 'claude', rate: (a, w) => (w === 'Week' ? 0.1 : null), windows: () => [{ name: 'Week', used: 70 }, { name: '5 hours', used: 1 }] });
    assert.deepEqual([claude.parts, claude.low, claude.mid, claude.high, claude.guess], [2, 315, 430, 560, false]);
    assert.deepEqual(claude.windows, [{ name: 'Week', used: 70, resets: undefined, adds: 43 }]);
    assert.deepEqual([kimi.parts, kimi.mid, kimi.guess], [1, 200, true]);
  });
  it('learns how much of a plan a token takes, but not across a reset', (t) => {
    const x = setup(t, { git: false }), r = openRates(x.home), w = (used, resets = 1) => [{ name: 'Week', used, resets }];
    r.note('k', w(10), w(12), 1000);
    assert.equal(r.rate('k', 'Week'), null); // two percent is too little to go by
    r.note('k', w(90), w(1, 2), 1000);
    r.note('k', undefined, w(5), 1000);
    r.note('k', w(12), w(20), 4000);
    assert.equal(r.rate('k', 'Week'), 10 / 5000);
    assert.equal(r.rate('other', 'Week'), null);
  });
});

describe('failed tests on GitHub', () => {
  it('finds them for the commit that was sent, with what they printed', async (t) => {
    const x = setup(t), gh = [process.execPath, path.join(import.meta.dirname, 'fake-gh.mjs')], bare = path.join(x.home, '..', 'bare');
    const say = (...runs) => { process.env.FAKE_GH_RUNS = JSON.stringify(runs.map(([status, conclusion, event = 'push'], i) => ({ databaseId: i + 1, status, conclusion, event, workflowName: 'Tests', url: 'https://github.com/me/x/actions/runs/1' }))); };
    process.env.FAKE_GH_LOG = path.join(x.home, '..', 'gh.log');
    assert.deepEqual(await githubChecks(x.repo, gh), { state: 'none' }); // nothing was sent
    assert.equal((await githubState(x.repo, gh)).unsent, true);
    execFileSync('git', ['init', '-q', '--bare', bare]);
    x.g('remote', 'add', 'origin', bare); x.g('push', '-q', '-u', 'origin', 'main'); x.g('remote', 'set-url', 'origin', 'https://github.com/me/x.git');
    say(['in_progress', null]); assert.equal((await githubChecks(x.repo, gh)).state, 'running');
    say(['completed', 'success'], ['completed', 'failure', 'pull_request']); assert.equal((await githubChecks(x.repo, gh)).state, 'passed'); // somebody else's
    say(['completed', 'success'], ['completed', 'failure']);
    const c = await githubChecks(x.repo, gh, true);
    assert.deepEqual([c.state, c.branch, c.ahead, c.names], ['failed', 'main', 0, ['Tests']]);
    assert.match(c.log, /Job "test \(linux\)":\nok 1\nnot ok 2 adds numbers\nError: Process completed/);
    assert.equal((await githubState(x.repo, gh)).unsent, false);
    x.write('more.txt', 'x'); x.g('add', '-A'); x.g('commit', '-qm', 'more');
    assert.deepEqual([(await githubState(x.repo, gh)).unsent, (await githubState(x.repo, gh)).ahead], [true, 1]);
    const asked = fs.readFileSync(process.env.FAKE_GH_LOG, 'utf8');
    assert.ok(asked.includes(x.g('rev-parse', 'HEAD~1')));
  });
  it('keeps a long log short', () => {
    const long = Array.from({ length: 5 }, (_, j) => Array.from({ length: 3000 }, (_, i) => `job ${j}\tstep\t2026-01-01T00:00:00.0Z line ${i} ${i === 2000 ? 'Error: here' : ''}`).join('\n')).join('\n'), short = failedLog(long);
    assert.ok(short.length < 7000 && short.includes('Error: here') && short.includes('line 2999') && short.includes('Also failed: job 3, job 4'));
  });
});

describe('pull request review comments and issue comments', () => {
  const gh = [process.execPath, path.join(import.meta.dirname, 'fake-gh.mjs')];
  const connect = (x) => { const bare = path.join(x.home, '..', 'bare'); process.env.FAKE_GH_LOG = path.join(x.home, '..', 'gh.log'); execFileSync('git', ['init', '-q', '--bare', bare]); x.g('remote', 'add', 'origin', bare); x.g('push', '-q', '-u', 'origin', 'main'); x.g('remote', 'set-url', 'origin', 'https://github.com/me/x.git'); };
  it('finds the open pull request whose head is this commit, with its unresolved comments', async (t) => {
    const x = setup(t); connect(x);
    const oid = '1234567';
    process.env.FAKE_GH_PRS = JSON.stringify([
      { number: 7, title: 'Other', url: 'u7', headRefName: 'b7', headRefOid: 'deadbee', isCrossRepository: false },
      { number: 6, title: 'Fork', url: 'u6', headRefName: 'b6', headRefOid: oid, isCrossRepository: true },
      { number: 5, title: 'Fix it', url: 'u5', headRefName: 'combined-run', headRefOid: oid, isCrossRepository: false },
    ]);
    process.env.FAKE_GH_GQL = JSON.stringify({ data: { repository: { pullRequest: {
      reviewThreads: { nodes: [
        { isResolved: true, path: 'a.txt', line: 1, comments: { nodes: [{ body: 'done already', author: { login: 'zed' } }] } },
        { isResolved: false, path: 'b.txt', line: 4, comments: { nodes: [{ body: 'rename this', author: { login: 'ann' } }] } },
      ] },
      comments: { nodes: [{ body: 'looks close', author: { login: 'ben' } }] },
    } } } });
    const pr = await openPullFor(x.repo, gh, oid);
    assert.deepEqual([pr.number, pr.head, pr.title], [5, 'combined-run', 'Fix it']); // the non-fork one whose head is this commit
    assert.deepEqual(pr.threads, [{ path: 'b.txt', line: 4, body: 'rename this', author: 'ann' }]); // the resolved thread is left out
    assert.deepEqual(pr.comments, [{ body: 'looks close', author: 'ben' }]);
    assert.equal(await openPullFor(x.repo, gh, 'abcdef0'), null); // no pull request points at this commit
    delete process.env.FAKE_GH_PRS; delete process.env.FAKE_GH_GQL;
  });
  it('reads an issue\u2019s comments, skipping the empty ones', async (t) => {
    const x = setup(t); connect(x);
    process.env.FAKE_GH_COMMENTS = JSON.stringify([{ body: 'Please also handle null.', user: { login: 'alice' } }, { body: '  ', user: { login: 'bob' } }]);
    assert.deepEqual(await issueComments(x.repo, gh, 12), [{ body: 'Please also handle null.', author: 'alice' }]);
    delete process.env.FAKE_GH_COMMENTS;
  });
});

it('explains a project, and changes nothing', async (t) => {
  const x = setup(t), r = await x.go([], { task: 'Explain this project', question: true, explain: true });
  assert.equal(r.status, 'reported', r.error);
  const [said] = x.of('said');
  assert.deepEqual(said.page, { summary: 'A small project.', how: 'It has files.', parts: [{ name: 'base.txt', path: 'base.txt', does: 'Holds text.' }], run: [{ what: 'Start it', command: 'node a.mjs' }], first: ['base.txt'], care: [] });
  assert.match(said.text, /base\.txt/);
  assert.equal(x.g('status', '--porcelain'), '');
});

describe('the live preview', { skip: !findBrowser() && 'no browser here' }, () => {
  it('shows the page after a finished part, while others still work', async (t) => {
    const x = setup(t), control = {}, until = async (fn) => { for (let i = 0; i < 900; i++) { if (fn()) return; await new Promise((r) => { setTimeout(r, 100); }); } throw new Error('It never happened.'); };
    const p = { ...plan(sub('a', 'claude', ['index.html'], 'WRITE index.html <title>x</title>hello'), sub('b', 'codex', ['b.txt'], 'WAIT ../go\nWRITE b.txt B')), page_url: 'index.html', run_command: '' };
    const end = x.go(p, { preview: true, control });
    await until(() => x.of('preview').length);
    const [e] = x.of('preview'), dir = path.join(x.home, 'runs', x.events[0].runId);
    assert.deepEqual([e.state, e.parts, e.pictures.map((s) => s.width)], ['done', ['do a'], [1280, 390]]);
    assert.ok(e.pictures.every((s) => !s.path && fs.statSync(path.join(dir, 'pictures', s.file)).size > 500));
    assert.ok(!x.has('index.html')); // the project itself was not touched
    fs.writeFileSync(path.join(dir, 'go'), '');
    const r = await end;
    assert.equal(r.status, 'merged', r.error);
    assert.equal(x.of('pictures').length, 0); // those at the end are another choice
    assert.ok(!fs.existsSync(path.join(dir, 'preview')));
    assert.equal(x.g('worktree', 'list').split('\n').length, 1);
  });
  it('says why there is no picture, and the task goes on', async (t) => {
    const x = setup(t), p = { ...plan(sub('a', 'claude', ['a.txt'], 'WRITE a.txt A')), page_url: 'gone.html', run_command: '' };
    const r = await x.go(p, { preview: true });
    assert.equal(r.status, 'merged', r.error);
    assert.ok(x.of('preview').every((e) => e.state === 'failed' && /not in the project/.test(e.error)));
  });
});
