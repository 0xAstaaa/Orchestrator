import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { undoMerge } from '../src/orchestrate.mjs';
import { cleanPlan, editedPlan, nextStage } from '../src/plan.mjs';
import { recordText } from '../src/stats.mjs';
import { setup, sub, plan, two } from './helpers.mjs';

const node = (code) => `node -e "${code}"`;
const answers = (x, a) => async (kind, _, e) => { x.asked.push(kind); return kind in a ? a[kind](e) : true; };

describe('bigger and safer tasks', { concurrency: 3 }, () => {
  it('runs the commands from the plan, but only when the user has seen them', async (t) => {
    const p = { ...two, setup_command: node("require('fs').writeFileSync('left.txt','x')"), test_command: node("process.exit(require('fs').existsSync('a.txt')?0:1)") };
    const x = setup(t);
    assert.equal((await x.go(p, { findTests: true })).status, 'merged');
    assert.deepEqual(x.of('test').filter((e) => e.state !== 'running').map((e) => e.state), ['passed']);
    assert.deepEqual(x.of('changes')[0].warnings, []);
    assert.ok(!x.has('left.txt'));
    const y = setup(t);
    await y.go(p, { findTests: true, yes: true });
    assert.equal(y.of('test').length, 0);
    const z = setup(t);
    await z.go(p, { findTests: true, ask: answers(z, { plan: () => ({ plan: { ...p, test_command: '' } }) }) });
    assert.equal(z.of('commands')[0].test, '');
    assert.equal(z.of('test').length, 0);
  });
  it('checks the build before other parts start from it, and repairs it', async (t) => {
    const x = setup(t);
    const check = node("if(!require('fs').existsSync('ok.txt')){console.log('\\nWRITE ok.txt yes');process.exit(1)}").replace('\n', '\\n');
    const p = { ...plan(sub('a', 'claude', ['a.txt'], 'WRITE a.txt A'), sub('b', 'codex', ['b.txt'], 'NEEDS ok.txt\nWRITE b.txt B', ['a'])), check_command: check };
    const r = await x.go(p, { findTests: true, fix: true });
    assert.equal(r.status, 'merged', r.error);
    assert.deepEqual(x.of('check').filter((e) => e.state !== 'running').map((e) => [e.lane, e.state]), [['a', 'failed'], ['a', 'passed']]);
    assert.ok(x.has('ok.txt') && x.has('b.txt'));
  });
  it('starts a part as soon as what it needs is done', async (t) => {
    const x = setup(t);
    const r = await x.go(plan(sub('slow', 'claude', ['slow.txt'], 'WAIT ../quick-done\nWRITE slow.txt S'), sub('a', 'codex', ['a.txt'], 'WRITE a.txt A'), sub('b', 'codex', ['b.txt'], 'NEEDS a.txt\nWRITE b.txt B', ['a'])), {
      emit: (e) => { x.events.push(e); if (e.type === 'lane' && e.id === 'b' && e.state === 'done') fs.writeFileSync(path.join(x.home, 'runs', x.events[0].runId, 'quick-done'), ''); },
    });
    assert.equal(r.status, 'merged', r.error);
    assert.ok(['slow.txt', 'a.txt', 'b.txt'].every(x.has));
  });
  it('waits for running parts when another one breaks', async (t) => {
    const x = setup(t);
    const r = await x.go(plan(sub('a', 'claude', ['a.txt'], 'ONCE x1\nWRITE base.txt ONE'), sub('b', 'codex', ['b.txt'], 'ONCE x2\nWRITE base.txt TWO'), sub('c', 'codex', ['c.txt'], 'SLEEP 2500\nWRITE c.txt C')));
    assert.equal(r.status, 'conflict');
    assert.equal(x.of('lane').findLast((e) => e.id === 'c').state, 'done');
  });
  it('asks at the token limit, goes on with more, or stops so it can continue later', async (t) => {
    const p = plan(sub('a', 'claude', ['.'], 'WRITE a.txt A'), sub('b', 'claude', ['b.txt'], 'WRITE b.txt B', ['a']));
    p.subtasks[0].files = ['a.txt'];
    const x = setup(t); // every call of the stand-in uses 105 tokens
    const r = await x.go(p, { maxTokens: 200, ask: answers(x, {}) });
    assert.equal(r.status, 'merged', r.error);
    assert.deepEqual(x.asked, ['plan', 'budget', 'merge']);
    assert.deepEqual([x.of('ask')[1].used, x.of('ask')[1].allowed], [210, 200]);
    const y = setup(t);
    const s = await y.go(p, { maxTokens: 200, options: {}, ask: answers(y, { budget: () => false }) });
    assert.equal(s.status, 'stopped');
    const again = await y.go(p, { maxTokens: 200, options: {}, runId: s.runId, resume: true });
    assert.equal(again.status, 'merged', again.error);
    assert.ok(y.has('b.txt'));
  });
  it('stops an agent at its next commit when the limit is passed', async (t) => {
    const x = setup(t);
    const r = await x.go(plan(sub('a', 'claude', ['.'], 'SPEND 5000\nWRITE a.txt A\nCOMMIT One | First.\nONCE ../seen\nSLEEP 60000')), { maxTokens: 1000, ask: answers(x, {}) });
    assert.equal(r.status, 'merged', r.error);
    assert.deepEqual(x.asked, ['plan', 'budget', 'merge']);
    assert.ok(x.has('a.txt'));
  });
  it('loses nothing when it is stopped while a finished part waits for its turn', async (t) => {
    const x = setup(t);
    const check = node("if(!require('fs').existsSync('ok.txt')){console.log('\\nWRITE ok.txt yes');process.exit(1)}");
    const p = { ...plan(sub('a', 'claude', ['a.txt'], 'WAIT ../c-works\nWRITE a.txt A'), sub('b', 'codex', ['b.txt'], 'NEEDS a.txt\nWRITE b.txt B', ['a']), sub('c', 'codex', ['c.txt'], 'SAY hi\nWAIT ../a-done\nWRITE c.txt C')), check_command: check };
    const o = { findTests: true, fix: true, options: {}, maxTokens: 200 };
    const signal = (name) => fs.writeFileSync(path.join(x.home, 'runs', x.events[0].runId, name), '');
    const emit = (e) => { x.events.push(e); if (e.type === 'act' && e.lane === 'c') signal('c-works'); if (e.type === 'ask' && e.kind === 'budget') signal('a-done'); };
    // The repair of a's build asks at the limit. The answer comes when c is done, and it is no.
    const s = await x.go(p, { ...o, emit, ask: answers(x, { budget: async () => { while (!x.of('lane').some((e) => e.id === 'c' && e.state === 'done')) await new Promise((r) => setTimeout(r, 50)); return false; } }) });
    assert.equal(s.status, 'stopped');
    const again = await x.go(p, { ...o, maxTokens: 0, runId: s.runId, resume: true });
    assert.equal(again.status, 'merged', again.error);
    assert.ok(['a.txt', 'b.txt', 'c.txt', 'ok.txt'].every(x.has));
  });
  it('hands attached files on to the next stage', async (t) => {
    const x = setup(t), one = plan(sub('a', 'codex', ['a.txt'], 'WRITE a.txt A'));
    fs.mkdirSync(x.home, { recursive: true });
    fs.writeFileSync(path.join(x.home, 'design.txt'), 'blue');
    const r = await x.go(one, { files: [{ name: 'design.txt', path: path.join(x.home, 'design.txt') }] });
    await x.go(plan(sub('b', 'codex', ['b.txt'], 'WRITE b.txt B')), { parent: r.runId, stage: { n: 2, whole: 'x' } });
    assert.deepEqual(x.of('run').map((e) => e.files), [['design.txt'], ['design.txt']]);
  });
  it('undoes a merge as a new commit, and keeps later work', async (t) => {
    const x = setup(t);
    const r = await x.go(two);
    x.write('mine.txt', 'mine'); x.g('add', '-A'); x.g('commit', '-qm', 'mine');
    x.write('a.txt', 'unsaved');
    await assert.rejects(undoMerge(r.runId, x.home), /unsaved changes/);
    x.g('checkout', '--', 'a.txt');
    await undoMerge(r.runId, x.home);
    assert.ok(!x.has('a.txt') && !x.has('b.txt') && x.has('mine.txt'));
    assert.match(x.g('log', '-1', '--format=%an %s'), /^Test Undo: /);
    assert.equal(x.g('status', '--porcelain'), '');
    await assert.rejects(undoMerge(r.runId, x.home), /not merged/);
    const y = setup(t), s = await y.go(two);
    y.write('a.txt', 'changed since'); y.g('commit', '-qam', 'change');
    await assert.rejects(undoMerge(s.runId, y.home), /changed in the same places/);
    assert.equal(y.read('a.txt'), 'changed since');
    assert.equal(y.g('status', '--porcelain'), '');
  });
});

it('works out the next stage from a plan', () => {
  const p = { ...two, next_stages: [{ title: 'Reports', goal: 'Show profit.' }, { title: 'Printing', goal: 'Print bills.' }] };
  const s = nextStage(p, undefined, 'Build a shop');
  assert.deepEqual(s.stage, { n: 2, whole: 'Build a shop' });
  assert.match(s.task, /^Stage 2: Reports\n\nShow profit\.\n\nPlanned after this stage:\n- Printing: Print bills\.[\s\S]*Build a shop$/);
  assert.equal(nextStage({ ...p, next_stages: [p.next_stages[1]] }, s.stage, s.task).stage.whole, 'Build a shop');
  assert.equal(nextStage(two, undefined, 'x'), null);
  assert.equal(nextStage(p, { n: 12, whole: 'x' }, 'x'), null);
  const e = editedPlan({ ...p, test_command: 'npm test' }, { ...p, test_command: ' npm  run\ntest ', next_stages: [] });
  assert.deepEqual([e.test_command, e.next_stages], ['npm run test', []]);
  assert.deepEqual([cleanPlan({ test_command: 'npm test\n\u200bdel x' }).test_command, cleanPlan({}).setup_command, cleanPlan({}).next_stages], ['npm test del x', '', []]);
  assert.equal(editedPlan(p, { subtasks: p.subtasks, next_stages: [{ title: 'Sneaky' }] }).next_stages.length, 2);
});
it('tells the planner how agents did, once there is enough to say', () => {
  assert.equal(recordText({ a: { parts: 10, failed: 1, checked: 5, clean: 4, tried: 0, ms: 1200000 }, b: { parts: 2, failed: 2 } }, ['a', 'b']), '- "a": 10 parts, 10% failed, 80% passed the first cross-check, 2 min per part');
});
