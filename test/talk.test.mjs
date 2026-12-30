import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { moreParts } from '../src/plan.mjs';
import { readRun } from '../src/orchestrate.mjs';
import { setup, plan, sub } from './helpers.mjs';

const until = async (fn) => { for (let i = 0; i < 2400; i++) { const v = await fn(); if (v) return v; await new Promise((r) => { setTimeout(r, 25); }); } throw new Error('It never happened.'); };
const dirOf = (x) => path.join(x.home, 'runs', x.events[0].runId);
const release = (x, name) => fs.writeFileSync(path.join(dirOf(x), name), '');
/** Starts a task and gives back what the page would use to steer it. */
const begin = async (x, p, o = {}) => {
  const control = {}, end = x.go(p, { control, ...o });
  end.catch(() => {});
  await until(() => x.of('lane').some((e) => e.state === 'working' && e.id !== 'supervisor'));
  return { control, end, tell: (v) => control.message('supervisor', typeof v === 'string' ? v : JSON.stringify(v)) };
};
const talked = (x, n = 1) => until(() => x.of('talk').length >= n);
const works = (x, id) => until(() => x.of('lane').some((e) => e.id === id && e.state === 'working'));
const ended = (x, id) => x.of('lane').findLastIndex((e) => e.id === id && e.state !== 'working');
const more = (id, agent, file, prompt, depends_on = []) => ({ ...sub(id, agent, [file], prompt, depends_on), skills: [], model: '' });

describe('talking to the planner during the work', { concurrency: 3 }, () => {
  it('adds a part that starts at once, while another one still works', async (t) => {
    const x = setup(t), r = await begin(x, plan(sub('a', 'claude', ['a.txt'], 'WAIT ../go\nWRITE a.txt A')));
    r.tell({ add: [more('b', 'codex', 'b.txt', 'WRITE b.txt B')] });
    await until(() => x.of('lane').some((e) => e.id === 'b' && e.state === 'done'));
    assert.ok(!x.of('lane').some((e) => e.id === 'a' && e.state === 'done'));
    release(x, 'go');
    assert.equal((await r.end).status, 'merged');
    assert.deepEqual([x.read('a.txt'), x.read('b.txt'), x.of('talk')[0].did.map((d) => d.what)], ['A', 'B', ['add']]);
    assert.throws(() => r.control.message('supervisor', 'more'), /done with the parts/);
  });
  it('lets a new part wait for open work it needs, or with the same files', async (t) => {
    const x = setup(t), r = await begin(x, plan(sub('a', 'claude', ['a.txt'], 'WAIT ../go\nWRITE a.txt A')));
    r.tell({ add: [more('b', 'codex', 'b.txt', 'NEEDS a.txt\nWRITE b.txt B', ['a']), more('c', 'codex', 'a.txt', 'NEEDS a.txt\nWRITE a.txt AA')] });
    await talked(x);
    release(x, 'go');
    assert.equal((await r.end).status, 'merged');
    assert.deepEqual([x.read('a.txt'), x.read('b.txt')], ['AA', 'B']);
    assert.deepEqual(x.of('part').map((e) => [e.sub.id, e.sub.depends_on, e.sub.after]), [['b', ['a'], []], ['c', [], ['a']]]);
  });
  it('changes and drops parts that have not started, and frees what waited for them', async (t) => {
    const x = setup(t);
    const r = await begin(x, plan(sub('a', 'claude', ['a.txt'], 'WAIT ../go\nWRITE a.txt A'), sub('b', 'codex', ['b.txt'], 'WRITE b.txt B', ['a']), sub('c', 'codex', ['c.txt'], 'WRITE c.txt C', ['b'])));
    r.tell({ drop: ['b'], change: [{ id: 'c', title: 'other', prompt: 'WRITE c.txt CHANGED', agent: 'claude', files: [] }] });
    await talked(x);
    release(x, 'go');
    assert.equal((await r.end).status, 'merged');
    assert.deepEqual([x.has('b.txt'), x.read('c.txt')], [false, 'CHANGED']);
    assert.equal(x.of('changed')[0].sub.agent, 'claude');
    assert.ok(!x.of('changes')[0].warnings.some((w) => /did not finish/.test(w)));
  });
  it('stops a part nobody wants any more, and passes a message to one that works', async (t) => {
    const x = setup(t);
    const r = await begin(x, plan(sub('a', 'claude', ['a.txt'], 'WRITE a.txt A\nWAIT ../never'), sub('b', 'codex', ['b.txt', 'm.txt'], 'WAIT ../go\nWRITE b.txt B\nCOMMIT One | Done.')));
    await works(x, 'b');
    r.tell({ drop: ['a'], tell: [{ id: 'b', message: 'WRITE m.txt M' }] });
    await talked(x);
    release(x, 'go');
    assert.equal((await r.end).status, 'merged');
    assert.deepEqual([x.has('a.txt'), x.read('b.txt'), x.read('m.txt')], [false, 'B', 'M']);
    assert.equal(x.of('lane').findLast((e) => e.id === 'a').state, 'left');
  });
  it('is heard when the last part ends in the same moment, and a failed answer harms nothing', async (t) => {
    const x = setup(t), r = await begin(x, plan(sub('a', 'claude', ['a.txt'], 'WAIT ../go\nWRITE a.txt A')));
    r.tell(`HOLD late ${JSON.stringify({ add: [more('b', 'codex', 'b.txt', 'WRITE b.txt B')] })}`);
    release(x, 'go');
    await until(() => ended(x, 'a') >= 0);
    r.tell('BREAK');
    release(x, 'late');
    assert.equal((await r.end).status, 'merged');
    assert.equal(x.read('b.txt'), 'B');
    assert.match(x.of('talk')[1].error, /could not answer/);
  });
  it('asks again when the answer cannot be used, and says so when it still cannot', async (t) => {
    const x = setup(t), r = await begin(x, plan(sub('a', 'claude', ['a.txt'], 'WAIT ../go\nWRITE a.txt A')));
    r.tell({ change: [{ id: 'nobody', title: '', prompt: 'x', agent: '', files: [] }] });
    await talked(x);
    assert.match(x.of('talk')[0].error, /"nobody" cannot be changed, because it is not a part/);
    release(x, 'go');
    assert.equal((await r.end).status, 'merged');
  });
  it('works with a supervisor, also with more than four parts', async (t) => {
    const x = setup(t), p = { ...plan(...['a', 'b', 'c', 'd'].map((k) => sub(k, 'claude', [`${k}.txt`], `${k === 'a' ? 'WAIT ../go\n' : ''}WRITE ${k}.txt ${k}`))) };
    const r = await begin(x, p, { supervise: true });
    r.tell({ add: [more('e', 'codex', 'e.txt', 'WRITE e.txt E')] });
    await until(() => x.of('review').some((e) => e.lane === 'e' && e.verdict === 'good'));
    release(x, 'go');
    assert.equal((await r.end).status, 'merged');
    assert.equal(x.read('e.txt'), 'E');
    assert.equal(x.of('round').length, 1);
  });
  it('lets the supervisor plan again when the user writes instead of answering whether to go on', async (t) => {
    const x = setup(t), prompts = path.join(x.home, '..', 'prompts.txt');
    let n = 0, r;
    const p = { ...plan(sub('a', 'claude', ['a.txt'], 'WRITE a.txt A')), endless: [more('z', 'codex', 'z.txt', 'WRITE z.txt Z')] };
    r = await begin(x, p, { supervise: true, accounts: { claude: { env: { ...process.env, FAKE_PROMPTS: prompts } } }, ask: (kind) => { x.asked.push(kind); if (kind !== 'rounds') return true; if (n++) return false; setTimeout(() => r.control.message('supervisor', 'Leave out the rest'), 50); return new Promise(() => {}); } });
    assert.equal((await r.end).status, 'merged');
    assert.equal(x.asked.filter((k) => k === 'rounds').length, 2);
    assert.deepEqual(x.of('answer').filter((e) => e.yes?.change).length, 1);
    assert.match(fs.readFileSync(path.join(dirOf(x), 'prompts.log'), 'utf8').split('=====').at(-2), /Leave out the rest/);
  });
  it('keeps what was changed when the task is continued, and hears what was not heard', async (t) => {
    const x = setup(t), stop = new AbortController(), p = plan(sub('a', 'claude', ['a.txt'], 'WAIT ../go\nWRITE a.txt A')), o = { options: {} };
    const r = await begin(x, p, { ...o, signal: stop.signal });
    r.tell({ add: [more('b', 'codex', 'b.txt', 'WRITE b.txt B', ['a'])] });
    await talked(x);
    r.tell(`HOLD late ${JSON.stringify({ add: [more('c', 'codex', 'c.txt', 'WRITE c.txt C')] })}`);
    await until(() => x.of('delivered').length === 2);
    stop.abort();
    const { runId } = await r.end;
    release(x, 'go'); release(x, 'late');
    assert.equal((await x.go(p, { ...o, control: {}, runId, resume: true })).status, 'merged');
    assert.deepEqual([x.read('b.txt'), x.read('c.txt')], ['B', 'C']);
  });
  it('checks new parts like a plan', () => {
    const p = plan(sub('a', 'claude', ['src/'], 'x'), sub('b', 'claude', ['docs/'], 'x')), open = new Set(['a']);
    assert.deepEqual(moreParts([], p, ['claude'], open), { subtasks: [], problems: [] });
    assert.deepEqual(moreParts([sub('n', 'claude', ['src/x.js'], 'x', ['b'])], p, ['claude'], open).subtasks[0], { ...sub('n', 'claude', ['src/x.js'], 'x', []), after: ['a'] });
    assert.equal(moreParts([sub('a', 'claude', ['x'], 'x')], p, ['claude'], open).subtasks[0].id, 'a-2');
    assert.ok(moreParts([sub('n', 'nobody', ['../x'], '', ['q'])], p, ['claude'], open).problems.length >= 4);
  });
});

describe('changing the model during the work', { concurrency: 3 }, () => {
  const modelIn = (x, f) => x.read(f).match(/(?:--model|-m) (\S+)/)?.[1];
  it('goes on from the last commit with the other model, only in that part', async (t) => {
    const x = setup(t), r = await begin(x, plan(sub('a', 'claude', ['a.txt', 'm.txt'], 'WRITE a.txt A\nCOMMIT First | Half.\nWAIT ../go\nARGS m.txt'), sub('b', 'claude', ['b.txt'], 'WAIT ../go\nARGS b.txt')), { models: { claude: 'opus' } });
    await until(() => x.of('commit').length);
    r.control.handOver('a', 'claude', { model: 'haiku' });
    release(x, 'go');
    assert.equal((await r.end).status, 'merged');
    assert.deepEqual([x.read('a.txt'), modelIn(x, 'm.txt'), modelIn(x, 'b.txt')], ['A', 'haiku', 'opus']);
    assert.deepEqual(x.of('handover'), []);
    assert.deepEqual(x.of('model').map((e) => [e.lane, e.agent, e.model, e.rest]), [['a', 'claude', 'haiku', false]]);
  });
  it('counts for the rest of the task, also after it is continued, and beats the planner\u2019s choice', async (t) => {
    const x = setup(t), stop = new AbortController(), options = { models: { claude: 'auto' }, efforts: { claude: 'max' } };
    const p = plan(sub('a', 'claude', ['a.txt'], 'WAIT ../go\nARGS a.txt'), { ...sub('b', 'claude', ['b.txt'], 'WAIT ../go2\nARGS b.txt', ['a']), model: 'sonnet' });
    const r = await begin(x, p, { options, signal: stop.signal, models: {}, efforts: { claude: 'max' }, modelChoices: { claude: [{ id: 'sonnet' }, { id: 'haiku' }] } });
    r.control.handOver('a', 'claude', { model: 'haiku', efforts: ['low'], rest: true });
    release(x, 'go');
    await works(x, 'b');
    stop.abort();
    const { runId } = await r.end, kept = readRun(runId, x.home).options;
    assert.deepEqual([kept.models.claude, kept.efforts.claude, options.models.claude], ['haiku', undefined, 'haiku']);
    release(x, 'go2');
    assert.equal((await x.go(p, { options: kept, models: kept.models, efforts: kept.efforts, runId, resume: true })).status, 'merged');
    assert.deepEqual([modelIn(x, 'a.txt'), modelIn(x, 'b.txt')], ['haiku', 'haiku']);
    assert.ok(!/--effort/.test(x.read('a.txt')));
  });
  it('is not passed on to another agent, and stays after the supervisor sent the part back', async (t) => {
    const x = setup(t), r = await begin(x, plan(sub('a', 'claude', ['a.txt', 'yes.txt'], 'WAIT ../go\nARGS a.txt\nWANT yes.txt')), { supervise: true, models: { claude: 'opus', codex: 'gpt' } });
    r.control.handOver('a', 'claude', { model: 'haiku' });
    release(x, 'go');
    assert.equal((await r.end).status, 'merged');
    assert.equal(modelIn(x, 'a.txt'), 'haiku');
    const y = setup(t), s = await begin(y, plan(sub('a', 'claude', ['a.txt'], 'WAIT ../go\nFLAG claude\nARGS a.txt')), { autoSwitch: true, models: { claude: 'opus', codex: 'gpt' } });
    s.control.handOver('a', 'claude', { model: 'haiku' });
    release(y, 'go');
    assert.equal((await s.end).status, 'merged');
    assert.equal(modelIn(y, 'a.txt'), 'gpt');
  });
  it('can be set for a waiting part, for another agent and for the planner', async (t) => {
    const x = setup(t), r = await begin(x, plan(sub('a', 'claude', ['a.txt'], 'WAIT ../go\nWRITE a.txt A'), sub('b', 'claude', ['b.txt'], 'ARGS b.txt', ['a'])));
    r.control.handOver('b', 'codex', { model: 'gpt-y' });
    r.control.handOver('supervisor', 'claude', { model: 'haiku' });
    release(x, 'go');
    assert.equal((await r.end).status, 'merged');
    assert.equal(modelIn(x, 'b.txt'), 'gpt-y');
    assert.deepEqual(readRun(x.events[0].runId, x.home).laneModels.supervisor, { agent: 'claude', model: 'haiku' });
  });
});
