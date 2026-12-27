import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { makeReader } from '../src/agents.mjs';
import { LIMITS, watchForCircles } from '../src/circles.mjs';
import { setup, plan, sub } from './helpers.mjs';

describe('noticing circles', () => {
  const bad = (text) => ({ kind: 'command', text, state: 'done', exit: 1 }), good = (text) => ({ kind: 'command', text, state: 'done', exit: 0 });
  const first = (steps, w = watchForCircles()) => steps.map((s) => w.step(s)).findIndex(Boolean);
  const many = (n, make) => Array.from({ length: n }, (_, i) => make(i));
  it('sees the same failure, many failures, the same look, and no commit for long', () => {
    assert.equal(first(many(9, (i) => bad(`npm test -- --seed ${i}`))), LIMITS.same - 1); // numbers make no difference
    assert.equal(first(many(20, (i) => bad(`try ${'x'.repeat(i)}`))), LIMITS.row - 1);
    assert.equal(first(many(30, () => ({ kind: 'read', text: 'a.js' }))), LIMITS.looks - 1);
    assert.equal(first(many(300, (i) => ({ kind: 'edit', text: `${'f'.repeat(i)}` }))), LIMITS.steps - 1);
  });
  it('sees what Claude types, and problems that come again', () => {
    const seen = [], read = makeReader('claude', { cwd: '.', act: (a) => seen.push(a), committed: () => {} });
    const use = (id, name, input) => read(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } })), result = (id, content, is_error) => read(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error }] } }));
    use('1', 'Bash', { command: 'npm test' }); result('1', [{ type: 'text', text: '3 failed' }], true);
    use('2', 'PowerShell', { command: 'ls' }); result('2', 'a.txt', false);
    use('3', 'Read', { file_path: 'a' }); result('3', 'something broke', true);
    assert.deepEqual(seen.map((a) => [a.kind, a.state, a.exit, a.detail ?? a.text]), [['command', 'running', null, 'npm test'], ['command', 'done', 1, '3 failed'], ['command', 'running', null, 'ls'], ['command', 'done', 0, 'a.txt'], ['read', undefined, undefined, 'a'], ['problem', undefined, undefined, 'something broke']]);
    assert.equal(first(many(9, () => ({ kind: 'problem', text: 'Not allowed here: x' }))), LIMITS.same - 1);
    assert.equal(first(many(9, (i) => ({ kind: 'problem', text: `Reconnecting... ${i}/9` }))), -1);
  });
  it('leaves normal work alone', () => {
    const w = watchForCircles();
    for (let i = 0; i < 30; i++) { // test, repair, test, commit
      assert.equal(first([bad('npm test'), { kind: 'edit', text: 'a.js' }, bad('npm test'), { kind: 'edit', text: 'a.js' }, { kind: 'say', text: 'Now it works.' }, { kind: 'command', text: 'npm test', state: 'running' }, good('npm test')], w), -1);
      w.progress();
    }
    assert.equal(first(many(19, () => ({ kind: 'edit', text: 'app.rs' }))), -1); // seen in a real task
  });
  it('is more patient after the user said so', () => {
    const w = watchForCircles();
    w.allow();
    assert.equal(first(many(30, () => bad('npm test')), w), LIMITS.same * 2 - 1);
  });
});

describe('an agent in circles', { concurrency: 3 }, () => {
  const work = (command = 'npm test') => plan(sub('a', 'claude', ['.'], `WRITE a.txt A\nCOMMIT First | Good so far.\nCIRCLE claude 60 ${command}\nWRITE b.txt B`));
  const answer = (x, ...says) => async (kind, _, e) => { x.asked.push(kind); if (kind !== 'stuck') return true; x.stuck = [...x.stuck ?? [], e]; return says.shift(); };
  it('is stopped, and another one goes on from its commit', async (t) => {
    const x = setup(t), r = await x.go(work(), { circles: true, ask: answer(x, { to: 'codex' }) });
    assert.equal(r.status, 'merged', r.error);
    assert.deepEqual(x.asked, ['plan', 'stuck', 'merge']);
    assert.match(x.stuck[0].why, /failed 5 times .*npm test/);
    assert.deepEqual([x.stuck[0].title, x.stuck[0].others, x.stuck[0].times], ['do a', ['codex'], 1]);
    assert.equal(x.of('handover').at(-1).agent, 'codex');
    assert.ok(x.has('a.txt') && x.has('b.txt'));
  });
  it('can try again in another way', async (t) => {
    const x = setup(t), r = await x.go(work(), { circles: true, ask: answer(x, 'again') });
    assert.equal(r.status, 'merged', r.error);
    assert.ok(x.has('b.txt'));
    assert.equal(x.of('handover').length, 0);
    assert.deepEqual(x.asked, ['plan', 'stuck', 'merge']);
  });
  it('can be ended for good, and what it committed is kept', async (t) => {
    const x = setup(t), r = await x.go(work('always bad'), { circles: true, ask: answer(x, false) });
    assert.equal(r.status, 'failed');
    assert.deepEqual(x.asked, ['plan', 'stuck']); // no second question about the same thing
    assert.match(r.results[0].error, /circles/);
    assert.match(x.g('log', '--all', '--format=%s'), /First/);
  });
  it('is left alone when this is switched off', async (t) => {
    const x = setup(t), r = await x.go(work(), { ask: answer(x) });
    assert.equal(r.status, 'merged', r.error);
    assert.deepEqual(x.asked, ['plan', 'merge']);
  });
});
