import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { newParts, planProblems } from '../src/plan.mjs';
import { readStats } from '../src/stats.mjs';
import { setup, sub, plan } from './helpers.mjs';

const node = (code) => `node -e "${code}"`;
const answers = (x, a) => async (kind, _, e) => { x.asked.push(kind); return kind in a ? a[kind](e) : true; };
const prompts = (x) => fs.readFileSync(path.join(x.home, 'runs', x.events[0].runId, 'prompts.log'), 'utf8').split('\n=====\n');
const verdicts = (x) => x.of('review').filter((e) => e.state === 'done').map((e) => [e.lane, e.verdict]);
const o = { supervise: true, options: {} };

describe('supervised tasks', { concurrency: 3 }, () => {
  it('gives a part to another agent after three refusals, once', async (t) => {
    const x = setup(t), y = setup(t);
    const [r, s] = await Promise.all([
      x.go(plan(sub('a', 'claude', ['.'], 'WRITE a.txt A\nONLY codex')), { ...o, changeAgent: true, ask: answers(x, {}) }),
      // When that does not help either, the user is asked, and can choose who goes on.
      y.go(plan(sub('a', 'claude', ['.'], 'WRITE a.txt A\nREFUSE')), { ...o, changeAgent: true, ask: answers(y, { rejected: (e) => { y.refused = [...y.refused ?? [], [e.agent, e.times, e.others]]; return y.refused.length === 1 ? { to: 'claude' } : 'use'; } }) }),
    ]);
    assert.equal(r.status, 'merged', r.error);
    assert.deepEqual(x.asked, ['plan', 'merge']);
    assert.deepEqual(x.of('handover').map((e) => [e.agent, e.refused]), [['codex', 3]]);
    assert.equal(verdicts(x).filter(([, v]) => v === 'needs_changes').length, 4);
    assert.ok(prompts(x).some((q) => /sent back 3 times\. You take over/.test(q)));
    assert.equal(s.status, 'merged', s.error);
    assert.deepEqual(y.refused, [['codex', 6, ['claude']], ['claude', 9, ['codex']]]);
    assert.deepEqual(y.of('handover').map((e) => e.agent), ['codex', 'claude']);
  });
  it('says that it works again after a stop during the last look', async (t) => {
    const x = setup(t), stop = new AbortController(), p = { ...plan(sub('a', 'codex', ['a.txt'], 'WRITE a.txt A')), test_command: node('setTimeout(()=>{},1500)') };
    const r = await x.go(p, { ...o, findTests: true, signal: stop.signal, ask: answers(x, {}), emit: (e) => { x.events.push(e); if (e.type === 'test' && e.state === 'running') stop.abort(); } });
    assert.equal(r.status, 'stopped');
    const from = x.events.length, next = await x.go([], { ...o, resume: true, runId: r.runId, ask: answers(x, {}) }), after = x.events.slice(from);
    assert.equal(next.status, 'merged', next.error);
    const at = after.findIndex((e) => e.type === 'status' && e.status === 'working');
    assert.ok(at >= 0 && at < after.findIndex((e) => e.type === 'test'));
  });
  it('can give a part it sends back to an agent that is able to do it', async (t) => {
    const x = setup(t), r = await x.go(plan(sub('a', 'claude', ['.'], 'WRITE a.txt A\nGIVE codex ran.txt')), { ...o, ask: answers(x, {}) });
    assert.equal(r.status, 'merged', r.error);
    assert.deepEqual(verdicts(x), [['a', 'needs_changes'], ['a', 'good']]);
    assert.deepEqual(x.of('handover').map((e) => [e.lane, e.agent]), [['a', 'codex']]);
    assert.equal(x.read('ran.txt'), 'by-codex');
    assert.ok(x.has('a.txt')); // it went on in the same copy
    assert.match(prompts(x).find((q) => q.startsWith('You are the supervisor')), /"claude": reads and edits files, but cannot run commands/);
  });
  it('sends a part back with what to change, and tests it each time', async (t) => {
    const x = setup(t);
    const p = { ...plan(sub('a', 'codex', ['a.txt', 'ok.txt'], 'WRITE a.txt A\nWANT ok.txt'), sub('b', 'codex', ['b.txt'], 'NEEDS ok.txt\nWRITE b.txt B', ['a'])), test_command: node("process.exit(require('fs').existsSync('ok.txt')?0:1)") };
    const r = await x.go(p, { ...o, findTests: true, review: true, fix: true, ask: answers(x, {}) });
    assert.equal(r.status, 'merged', r.error);
    assert.deepEqual(verdicts(x), [['a', 'needs_changes'], ['a', 'good'], ['b', 'good']]);
    assert.deepEqual(x.of('check').filter((e) => e.state !== 'running').map((e) => [e.lane, e.state]), [['a', 'failed'], ['a', 'passed'], ['b', 'passed']]);
    assert.ok(x.has('ok.txt') && x.has('b.txt'));
    assert.deepEqual(x.asked, ['plan', 'merge']);
    assert.ok(x.of('review').every((e) => e.by === 'claude' && e.supervisor));
    const all = prompts(x);
    assert.ok(all.some((q) => /wants this changed:\n- WRITE ok\.txt yes/.test(q)));
    assert.ok(all.some((q) => q.startsWith('You are the supervisor') && /What you sent back last time:\n- WRITE ok/.test(q)));
    assert.ok(all.some((q) => q.startsWith('You are working') && /What the team did so far[^]*"do a", by codex: accepted/.test(q))); // b hears about a
    assert.equal(x.of('changes')[0].report, 'All done and checked.');
    assert.deepEqual([readStats(x.events).codex.checked, readStats(x.events).codex.clean, readStats(x.events).codex.parts], [2, 1, 2]);
  });
  it('hands out more work until it is finished, also after a stop', async (t) => {
    const x = setup(t);
    const p = { ...plan(sub('a', 'codex', ['a.txt'], 'WRITE a.txt A')), next_stages: [{ title: 'x', goal: 'y' }], rounds: [[{ ...sub('a', 'codex', ['c.txt'], 'NEEDS a.txt\nWRITE c.txt C'), skills: [] }], [{ ...sub('d', 'claude', ['d.txt'], 'WAIT ../go\nNEEDS c.txt\nWRITE d.txt D'), skills: [] }]] };
    const control = new AbortController();
    const s = await x.go(p, { ...o, signal: control.signal, emit: (e) => { x.events.push(e); if (e.type === 'lane' && e.id === 'd' && e.state === 'working') control.abort(); } });
    assert.equal(s.status, 'stopped');
    fs.writeFileSync(path.join(x.home, 'runs', s.runId, 'go'), ''); // before this, the part cannot finish, however fast the computer is
    const r = await x.go(p, { ...o, runId: s.runId, resume: true });
    assert.equal(r.status, 'merged', r.error);
    assert.ok(['a.txt', 'c.txt', 'd.txt'].every(x.has));
    assert.deepEqual(x.of('part').map((e) => [e.sub.id, e.round]), [['a-r2', 2], ['d', 3]]); // an id is never used twice
    assert.deepEqual(x.of('round').map((e) => e.finished), [false, false, true]);
    assert.deepEqual(r.plan.next_stages, []);
  });
  it('asks the user when a part is never accepted', async (t) => {
    const p = plan(sub('a', 'codex', ['a.txt'], 'WRITE a.txt A\nREFUSE'), sub('b', 'claude', ['b.txt'], 'WRITE b.txt B'));
    const x = setup(t), y = setup(t);
    const [r, s] = await Promise.all([
      x.go(p, { ...o, ask: answers(x, { rejected: (e) => { assert.deepEqual([e.times, e.issues], [3, ['This is still wrong.']]); return false; } }) }),
      y.go(p, { ...o, ask: answers(y, { rejected: () => 'use' }) }),
    ]);
    assert.equal(r.status, 'merged', r.error);
    assert.ok(!x.has('a.txt') && x.has('b.txt'));
    assert.deepEqual(x.of('changes')[0].warnings, ['Some parts did not finish.', 'No tests were run.']);
    assert.ok(s.status === 'merged' && y.has('a.txt'));
    assert.match(y.of('changes')[0].warnings.join(), /had not accepted/);
  });
  it('uses nothing the supervisor has not seen when it is stopped during a check', async (t) => {
    const x = setup(t);
    const p = plan(sub('a', 'codex', ['a.txt', 'ok.txt'], 'WRITE a.txt A\nTHINK 60000\nWANT ok.txt'));
    const control = new AbortController();
    const watch = setInterval(() => { if (x.events[0] && fs.existsSync(path.join(x.home, 'runs', x.events[0].runId, 'a-thinking'))) control.abort(); }, 50);
    const s = await x.go(p, { ...o, signal: control.signal });
    clearInterval(watch);
    assert.equal(s.status, 'stopped');
    assert.equal(x.g('log', '--format=%s', `combined-${s.runId}`), 'base');
    const before = x.of('commit').length;
    const r = await x.go(p, { ...o, runId: s.runId, resume: true });
    assert.equal(r.status, 'merged', r.error);
    assert.deepEqual(verdicts(x), [['a', 'needs_changes'], ['a', 'good']]);
    assert.equal(x.of('commit').length, before + 1); // finished work is checked, not done again
  });
  it('keeps the feedback when it is stopped while an agent changes its work', async (t) => {
    const x = setup(t);
    const p = plan(sub('a', 'codex', ['a.txt', 'ok.txt'], 'WRITE a.txt A\nWANT ok.txt'));
    const control = new AbortController();
    const s = await x.go(p, { ...o, signal: control.signal, emit: (e) => { x.events.push(e); if (e.type === 'lane' && e.id === 'a' && e.state === 'working' && x.of('review').length) control.abort(); } });
    assert.equal(s.status, 'stopped');
    const r = await x.go(p, { ...o, runId: s.runId, resume: true });
    assert.equal(r.status, 'merged', r.error);
    assert.ok(x.has('ok.txt'));
    assert.deepEqual(verdicts(x), [['a', 'needs_changes'], ['a', 'good']]);
  });
  it('takes no answer from the supervisor for a no, and can continue', async (t) => {
    const x = setup(t);
    const p = plan(sub('a', 'codex', ['a.txt'], 'WRITE a.txt A\nMUTE'));
    const s = await x.go(p, o);
    assert.equal(s.status, 'failed');
    assert.match(s.error, /supervisor \(Claude\) could not check/);
    const r = await x.go(p, { ...o, runId: s.runId, resume: true });
    assert.equal(r.status, 'merged', r.error);
  });
  it('ends with a report when nothing had to change, and still starts what waited', async (t) => {
    const x = setup(t);
    const r = await x.go(plan(sub('look', 'codex', ['.'], 'SAY I found a hole in base.txt'), sub('confirm', 'claude', ['.'], 'SAY It is real', ['look'])), { ...o, ask: answers(x, {}) });
    assert.equal(r.status, 'reported', r.error);
    assert.deepEqual(x.of('lane').filter((e) => e.state === 'no-changes').map((e) => e.id), ['look', 'confirm']);
    assert.deepEqual([x.of('changes')[0].files, x.of('changes')[0].report], [[], 'All done and checked.']);
    assert.deepEqual(x.asked, ['plan']);
    assert.equal(x.g('branch', '--list', 'combined-*'), '');
  });
  it('asks at the most rounds, never merges failing tests by itself, and passes on messages', async (t) => {
    const x = setup(t);
    const p = { ...plan(sub('a', 'codex', ['a.txt'], 'WRITE a.txt A')), endless: [{ ...sub('more', 'codex', ['.'], 'SAY nothing to do'), skills: [] }] };
    const control = {};
    const r = await x.go(p, { ...o, control, test: node('process.exit(1)'), autoMerge: true, emit: (e) => { x.events.push(e); if (e.type === 'round' && e.round === 1) control.message('supervisor', 'Keep it short'); }, ask: answers(x, { rounds: (e) => { assert.equal(e.rounds, 5); return false; }, merge: () => false }) });
    assert.equal(r.status, 'kept', r.error);
    assert.deepEqual(x.asked, ['plan', 'rounds', 'merge']);
    assert.deepEqual(x.of('changes')[0].warnings, ['The supervisor wanted to go on, but you ended it here.', 'The tests failed.']);
    assert.ok(prompts(x).some((q) => q.startsWith('You are the supervisor') && q.includes('- Keep it short')));
    assert.equal(x.of('delivered').length, 1);
  });
});

it('refuses new parts that cannot work', () => {
  const p = plan(sub('a', 'claude', ['a.txt'], 'x'));
  const two = newParts([sub('a', 'codex', ['b.txt'], 'x'), sub('c', 'codex', ['c.txt'], 'x', ['a'])], p, ['claude', 'codex'], 2);
  assert.deepEqual([two.problems, two.subtasks.map((s) => [s.id, s.depends_on])], [[], [['a-r2', []], ['c', ['a-r2']]]]);
  assert.match(newParts([], p, ['claude'], 2).problems[0], /1 to 4/);
  assert.match(newParts([sub('b', 'kimi', ['../x'], 'x')], p, ['claude'], 2).problems.join(), /unknown agent.*outside/);
  assert.match(planProblems(plan(sub('supervisor', 'claude', ['a'], 'x')), ['claude'])[0], /not a valid id/);
});
