import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fixPrompt } from '../src/plan.mjs';
import { findBrowser, takePictures } from '../src/pictures.mjs';
import { setup, plan, sub } from './helpers.mjs';

// Fails for every "fault" that has no "fixed" beside it.
const test = 'node -e "const f=require(\'fs\');const bad=[1,2,3,4].filter(i=>f.existsSync(\'fault\'+i)&&!f.existsSync(\'fixed\'+i));if(bad.length){console.log(bad);process.exit(1)}"';

describe('a second opinion on the plan', { concurrency: 3 }, () => {
  it('lets the planner improve the plan once, before the user sees it', async (t) => {
    const x = setup(t), first = plan(sub('a', 'claude', ['a.txt'], 'WRITE a.txt A\nCRITIC The page is missing.')), better = plan(sub('a', 'claude', ['a.txt'], 'WRITE a.txt BETTER'));
    const r = await x.go([first, better], { critic: true });
    assert.equal(r.status, 'merged');
    assert.equal(x.read('a.txt'), 'BETTER');
    assert.deepEqual(x.of('critique').map((e) => [e.state, e.by, e.issues, e.changed]), [['running', 'codex', undefined, undefined], ['done', 'codex', ['The page is missing.'], true]]);
    assert.equal(x.of('plan').length, 1);
  });
  it('keeps a sound plan, and asks nobody when there is only one agent', async (t) => {
    const x = setup(t);
    await x.go(plan(sub('a', 'claude', ['a.txt'], 'WRITE a.txt A')), { critic: true });
    assert.deepEqual([x.of('critique').at(-1).issues, x.of('critique').at(-1).changed, x.read('a.txt')], [[], undefined, 'A']);
  });
});

describe('the agent duel', { concurrency: 3 }, () => {
  const p = (n) => plan(sub('a', 'claude', ['.'], `WRITE a.txt A\nWRITE weak ${n}`));
  it('goes on until the attacker finds nothing more', async (t) => {
    const x = setup(t), r = await x.go(p(2), { duel: true, test });
    assert.equal(r.status, 'merged');
    assert.deepEqual(x.of('duel').map((e) => [e.round, e.state]), [[1, 'running'], [1, 'hit'], [2, 'running'], [2, 'hit'], [3, 'running'], [3, 'held']]);
    assert.ok(['fault1', 'fixed1', 'fault2', 'fixed2'].every((f) => x.has(f)));
    assert.deepEqual([x.of('duel')[0].by, x.of('duel')[0].against], ['codex', 'claude']);
    assert.ok(!x.of('changes').at(-1).warnings.includes('The tests failed.'));
  });
  it('ends at once when nothing breaks, also with a supervisor', async (t) => {
    const x = setup(t), r = await x.go(p(0), { duel: true, test, supervise: true });
    assert.deepEqual([r.status, x.of('duel').map((e) => e.state)], ['merged', ['running', 'held']]);
  });
  it('stops after three rounds', async (t) => {
    const x = setup(t), r = await x.go(p(9), { duel: true, test });
    assert.deepEqual([r.status, x.of('duel').filter((e) => e.state === 'hit').length], ['merged', 3]);
  });
});

describe('pointing at a page', () => {
  it('says where the user pointed', () => {
    assert.match(fixPrompt({ comments: [{ place: 'the element button.main', file: '', text: 'Make this bigger' }] }), /1\. the element button\.main\n {3}Make this bigger/);
  });
  it('knows what lies where in a picture', { skip: !findBrowser() && 'no browser' }, async (t) => {
    const x = setup(t, { git: false }), out = path.join(x.home, 'out');
    x.write('index.html', '<!doctype html><body style="margin:0"><main id="top"><button class="main big" style="position:absolute;left:100px;top:200px;width:120px;height:40px">Save  it</button><p style="display:none">no</p></main></body>');
    const { pictures } = await takePictures({ dir: x.repo, page: 'index.html', out, mark: '01234567' });
    const parts = JSON.parse(fs.readFileSync(`${pictures[0].path}.json`, 'utf8'));
    assert.deepEqual(parts.find((e) => e.text === 'Save it' && e.at.includes('button')), { x: 100, y: 200, w: 120, h: 40, at: 'main#top > button.main.big', text: 'Save it' });
    assert.ok(!parts.some((e) => e.at.endsWith('p')));
  });
});
