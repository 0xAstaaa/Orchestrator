import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { clean } from '../src/orchestrate.mjs';
import { setup, sub, plan, two } from './helpers.mjs';

describe('running a plan', { concurrency: 4 }, () => {
  it('gives a dependent task the earlier result', async (t) => {
    const x = setup(t);
    const r = await x.go(plan(sub('b', 'codex', ['b.txt'], 'NEEDS a.txt\nWRITE b.txt B', ['a']), sub('a', 'claude', ['a.txt'], 'WRITE a.txt A')));
    assert.equal(r.status, 'merged');
    assert.ok(x.has('b.txt'));
  });
  it('stops on a conflict, keeps both versions, and can be deleted', async (t) => {
    const x = setup(t);
    const r = await x.go(plan(sub('a', 'claude', ['a.txt'], 'ONCE x1\nWRITE base.txt ONE'), sub('b', 'codex', ['b.txt'], 'ONCE x2\nWRITE base.txt TWO')));
    assert.equal(r.status, 'conflict');
    assert.deepEqual(x.asked, ['plan']);
    assert.equal(x.read('base.txt'), 'base');
    assert.equal(x.g('show', 'codex-b:base.txt'), 'TWO');
    x.g('branch', 'claude-mine');
    await clean(r.runId, x.home);
    assert.equal(x.g('branch', '--format=%(refname:short)'), 'claude-mine\nmain');
  });
  it('reports a failure, skips what depends on it, and warns', async (t) => {
    const x = setup(t);
    const r = await x.go(plan(sub('a', 'claude', ['a.txt'], 'FAIL'), sub('b', 'codex', ['b.txt'], 'WRITE b.txt B'), sub('c', 'codex', ['c.txt'], 'WRITE c.txt C', ['a'])), { ask: async (k) => k === 'plan' });
    assert.equal(r.status, 'kept');
    assert.deepEqual(r.results.map((s) => s.status), ['failed', 'done', 'skipped']);
    assert.match(x.of('changes')[0].warnings.join(), /did not finish/);
    assert.ok(!x.has('b.txt'));
  });
  it('kills an agent that takes too long', async (t) => {
    const x = setup(t);
    const r = await x.go(plan(sub('a', 'claude', ['a.txt'], 'SLEEP 60000')), { timeoutMs: 5000 });
    assert.equal(r.status, 'failed');
    assert.match(r.results[0].error, /timed out/);
    // The time of the agent itself, so a busy computer that starts slowly does not count.
    const times = x.of('usage').filter((e) => e.kind === 'work').map((e) => e.ms);
    assert.ok(times.length && times.every((ms) => ms < 45000), String(times));
  });
  it('stops on request, keeps what was done, and starts nothing more', async (t) => {
    const x = setup(t);
    const control = new AbortController();
    let start; // from the moment of the request
    const r = await x.go(plan(sub('a', 'claude', ['a.txt'], 'WRITE a.txt A\nSAY ready\nSLEEP 60000'), sub('b', 'codex', ['b.txt'], 'WRITE b.txt B', ['a'])), {
      signal: control.signal, emit: (e) => { x.events.push(e); if (e.text === 'ready') { start = Date.now(); control.abort(); } },
    });
    assert.equal(r.status, 'stopped');
    assert.ok(Date.now() - start < 40000);
    assert.deepEqual(r.results.map((s) => s.status), ['failed']);
    assert.match(x.g('log', '-1', '--format=%s', 'claude-a'), /^Unfinished/);
    assert.ok(!x.has('a.txt'));
  });
  it('pauses at a usage limit, and the other agent can finish the part', async (t) => {
    for (const [agent, helper] of [['claude', 'codex'], ['codex', 'claude']]) {
      const x = setup(t);
      const r = await x.go(plan(sub('a', agent, ['.'], `WRITE a${agent}.txt A\nCOMMIT First half | Before the limit.\nLIMIT ${agent}\nWRITE b.txt B`)), { ask: async (k) => { x.asked.push(k); return k === 'limit' ? 'other' : true; } });
      assert.equal(r.status, 'merged');
      assert.deepEqual(x.asked, ['plan', 'limit', 'merge']);
      assert.equal(r.results[0].agent, helper);
      assert.ok(x.has('b.txt'));
      assert.equal(x.of('commit')[0].agent, agent);
      assert.ok(x.of('commit')[0].n < x.of('handover')[0].n);
    }
  });
  it('can stop a part at a usage limit', async (t) => {
    const r = await setup(t).go(plan(sub('a', 'codex', ['a.txt'], 'LIMIT codex')), { ask: async (k) => k !== 'limit' });
    assert.equal(r.status, 'failed');
    assert.match(r.results[0].error, /usage limit/);
  });
  it('passes on the chosen models and efforts', async (t) => {
    const x = setup(t);
    await x.go(plan(sub('a', 'claude', ['a.txt'], 'ARGS a.txt'), sub('b', 'codex', ['b.txt'], 'ARGS b.txt')), { models: { claude: 'opus', codex: 'gpt-x' }, efforts: { claude: 'low', codex: 'high' } });
    assert.match(x.read('a.txt'), /--model opus --effort low/);
    assert.match(x.read('b.txt'), /-m gpt-x -c model_reasoning_effort="high"/);
  });
  it('reports an agent that changed nothing', async (t) => {
    const r = await setup(t).go(plan(sub('a', 'codex', ['a.txt'], 'nothing')));
    assert.equal(r.status, 'failed');
    assert.equal(r.results[0].status, 'no-changes');
  });
  it('asks the planner again after a bad plan', async (t) => {
    const bad = plan(sub('a', 'claude', ['x'], 'WRITE a.txt A'), sub('b', 'codex', ['x'], 'WRITE b.txt B'));
    assert.equal((await setup(t).go([bad, two])).status, 'merged');
  });
  it('tests the combined work and swaps reviewers', async (t) => {
    const x = setup(t);
    const r = await x.go(two, { review: true, test: 'node -e "process.exit(require(\'fs\').existsSync(\'a.txt\')?7:0)"', ask: async (k) => k === 'plan' });
    assert.match(x.of('changes')[0].warnings.join(), /tests failed.*cross-check found/);
    assert.deepEqual(r.results.map((s) => s.review.issues[0]), ['checked by codex', 'checked by claude']);
  });
});
