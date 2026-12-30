import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { callAgent } from '../src/agents.mjs';
import { builtIn } from '../src/config.mjs';
import { readRun } from '../src/orchestrate.mjs';
import { setup, sub, plan } from './helpers.mjs';

const one = (prompt, agent = 'codex') => plan(sub('a', agent, ['.'], prompt));
const moves = (x) => x.of('handover').map((h) => [h.lane, h.from, h.why ?? (h.limitOf ? 'limit' : ''), h.agent]);
/** The commands that made an agent stop are written in a file, one line for each call. */
const counting = (x) => { const file = path.join(x.home, '..', 'calls.log'), env = { ...process.env, FAKE_CALLS: file }; return { accounts: { claude: { env }, codex: { env } }, calls: () => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n') : []) }; };
const on = { autoSwitch: true };

describe('changing the agent by itself', { concurrency: 3 }, () => {
  it('gives a part that was flagged to another agent, which goes on from the last commit', async (t) => {
    const x = setup(t), { accounts, calls } = counting(x);
    const r = await x.go(one('WRITE a.txt A\nCOMMIT First half | Before.\nFLAG codex\nWRITE b.txt B'), { ...on, accounts });
    assert.equal(r.status, 'merged');
    assert.deepEqual([x.read('a.txt'), x.read('b.txt')], ['A', 'B']);
    assert.deepEqual(moves(x), [['a', 'codex', 'flagged', 'claude']]);
    assert.deepEqual(calls(), ['codex flagged']); // it was not asked again
    assert.deepEqual(x.asked, ['plan', 'merge']);
    assert.deepEqual(readRun(r.runId, x.home).flagged, { a: ['codex'] });
  });
  it('knows both ways in which Claude says so', async (t) => {
    for (const how of ['loud', 'quiet']) {
      const x = setup(t), r = await x.go(one(`FLAG claude ${how}\nWRITE a.txt A`, 'claude'), on);
      assert.deepEqual([r.status, moves(x)], ['merged', [['a', 'claude', 'flagged', 'codex']]], how);
    }
  });
  it('does not take what an agent says for a refusal', async (t) => {
    const x = setup(t), r = await x.go(one('SAY This was flagged for possible cybersecurity risk and may violate our Usage Policy.\nWRITE a.txt A'), on);
    assert.deepEqual([r.status, moves(x)], ['merged', []]);
  });
  it('asks once when every agent was flagged, and calls each only once', async (t) => {
    const x = setup(t), { accounts, calls } = counting(x);
    let asked;
    const r = await x.go(one('FLAG codex\nFLAG claude\nWRITE a.txt A'), { ...on, accounts, ask: async (k, _, e) => { x.asked.push(k); if (k === 'unfinished') { asked = e; return false; } return true; } });
    assert.equal(r.status, 'failed');
    assert.deepEqual(calls(), ['codex flagged', 'claude flagged']);
    assert.deepEqual(x.asked, ['plan', 'unfinished']);
    assert.deepEqual(asked.tried, [{ agent: 'codex', why: 'flagged' }, { agent: 'claude', why: 'flagged' }]);
  });
  it('lets the user try a flagged agent anyway', async (t) => {
    const x = setup(t), { accounts, calls } = counting(x);
    let times = 0;
    await x.go(one('FLAG codex\nFLAG claude'), { ...on, accounts, ask: async (k) => (k === 'unfinished' ? (times++ ? false : { to: 'codex' }) : true) });
    assert.deepEqual(calls(), ['codex flagged', 'claude flagged', 'codex flagged']);
    assert.equal(times, 2);
  });
  it('does not go back to a flagged agent when the other one is at its limit', async (t) => {
    const x = setup(t), { accounts, calls } = counting(x);
    await x.go(one('FLAG codex\nLIMIT claude\nWRITE a.txt A'), { ...on, accounts, ask: async (k, _, e) => { x.asked.push(k); if (k === 'limit') { assert.deepEqual(e.others, []); return false; } return true; } });
    assert.deepEqual(calls(), ['codex flagged']);
    assert.deepEqual(x.asked, ['plan', 'limit']);
  });
  it('gives the part of a silent agent to another one', async (t) => {
    const x = setup(t), { accounts, calls } = counting(x);
    const r = await x.go(one('HANG codex\nWRITE a.txt A'), { ...on, accounts, idleMs: 6000 });
    assert.deepEqual([r.status, moves(x), calls()], ['merged', [['a', 'codex', 'timeout', 'claude']], ['codex hung']]);
  });
  it('tries a broken agent once more, and then changes', async (t) => {
    const x = setup(t), { accounts, calls } = counting(x);
    const r = await x.go(one('FAIL codex\nWRITE a.txt A'), { ...on, accounts });
    assert.deepEqual([r.status, moves(x), calls(), x.asked], ['merged', [['a', 'codex', 'failed', 'claude']], ['codex failed', 'codex failed'], ['plan', 'merge']]);
  });
  it('changes a planner and a supervisor that are flagged', async (t) => {
    const x = setup(t), r = await x.go(one('WRITE a.txt A\nSAY FLAGPLAN claude'), on);
    assert.deepEqual([r.status, moves(x)], ['merged', [['plan', 'claude', 'flagged', 'codex'], ['supervisor', undefined, '', 'codex']]]); // the planner's column goes along
    const y = setup(t), s = await y.go(one('WRITE a.txt A\nSAY FLAGBOSS claude'), { ...on, supervise: true });
    assert.deepEqual([s.status, moves(y)], ['merged', [['supervisor', 'claude', 'flagged', 'codex']]]);
    assert.equal(readRun(s.runId, y.home).boss, 'codex');
  });
  it('says who was refused when nobody can plan', async (t) => {
    const x = setup(t), r = await x.go(one('SAY FLAGPLAN claude\nSAY FLAGPLAN codex'), on);
    assert.equal(r.status, 'failed');
    assert.match(r.error, /Claude was refused by its safety check, Codex was refused by its safety check/);
  });
  it('lets another agent do the security check', async (t) => {
    const x = setup(t), r = await x.go(one('WRITE a.txt A\nSAY FLAGEYE claude'), { ...on, security: true });
    assert.equal(r.status, 'merged');
    assert.deepEqual([x.of('safety').at(-1).by, x.of('safety').at(-1).error], ['codex', undefined]);
  });
  it('remembers a refusal when the task is continued', async (t) => {
    const x = setup(t), { accounts, calls } = counting(x), stop = new AbortController(), p = one('FLAG codex\nWAIT ../go\nWRITE a.txt A');
    const first = await x.go(p, { ...on, accounts, options: {}, signal: stop.signal, emit: (e) => { x.events.push(e); if (e.type === 'handover') setTimeout(() => stop.abort(), 1500); } });
    assert.equal(first.status, 'stopped');
    fs.writeFileSync(path.join(x.home, 'runs', first.runId, 'go'), '');
    const r = await x.go(p, { ...on, accounts, options: {}, runId: first.runId, resume: true });
    assert.deepEqual([r.status, calls()], ['merged', ['codex flagged']]);
  });
  it('only asks when switching is off, and leaves a comparison alone', async (t) => {
    const x = setup(t), { accounts, calls } = counting(x);
    const r = await x.go(one('FLAG codex\nWRITE a.txt A'), { accounts, ask: async (k) => { x.asked.push(k); return k === 'unfinished' ? { to: 'claude' } : true; } });
    assert.deepEqual([r.status, x.asked, calls()], ['merged', ['plan', 'unfinished', 'merge'], ['codex flagged']]);
    const y = setup(t);
    await y.go([], { ...on, compare: true, task: 'FLAG codex\nWRITE a.txt A', ask: async (k, _, e) => (k === 'pick' ? e.options[0] : true) });
    assert.deepEqual(moves(y), []);
    assert.deepEqual(y.of('lane').filter((e) => e.state === 'failed').length, 1);
  });
  it('tells a refusal from other errors of any program', async (t) => {
    const x = setup(t), workDir = path.join(x.home, 'w'), mate = path.join(x.home, 'mate.mjs');
    fs.mkdirSync(workDir, { recursive: true });
    fs.writeFileSync(mate, 'console.log(JSON.stringify({ type: "error", error: { data: { message: process.argv[2] } } })); process.exit(1);');
    const ask = async (text) => callAgent({ ...builtIn()[0], id: 'mate', name: 'Mate', engine: 'command', args: [mate, text, '{prompt}'] }, { command: [process.execPath], cwd: x.repo, prompt: 'x', workDir, name: 'm' });
    for (const text of ['Content Exists Risk', 'The response was filtered due to the prompt triggering a content management policy.', 'Your request was flagged as potentially violating our usage policy.']) { const r = await ask(text); assert.deepEqual([r.flagged, r.limit], [true, false], text); }
    for (const text of ['ECONNRESET', 'unknown flag --auto', 'You reached your usage limit']) assert.equal((await ask(text)).flagged, false, text);
  });
});
