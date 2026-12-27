import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { listenAnywhere } from '../src/proc.mjs';
import { openMemory } from '../src/memory.mjs';
import { findBrowser, takePictures } from '../src/pictures.mjs';
import { cleanPlan, cleanQuestions, editedPlan } from '../src/plan.mjs';
import { clockShift, nextTime } from '../src/schedule.mjs';
import { setup, sub, plan, two } from './helpers.mjs';

const answers = (x, a) => async (kind, _, e) => { x.asked.push(kind); return kind in a ? a[kind](e) : true; };
const once = (first, then) => { let n = 0; return (e) => (n++ ? then : typeof first === 'function' ? first(e) : first); };
const asks = [{ question: 'Which one?', options: ['Red', 'Blue'] }];

describe('working closer with the user', { concurrency: 3 }, () => {
  it('asks before it plans, once, and passes the answers on', async (t) => {
    const x = setup(t), p = { ...two, questions: asks };
    const r = await x.go([p, two], { mayAsk: true, ask: answers(x, { questions: () => ({ answers: ['Blue'] }), plan: once({ change: 'another' }, true) }) });
    assert.equal(r.status, 'merged', r.error);
    assert.deepEqual(x.asked, ['questions', 'plan', 'plan', 'merge']);
    assert.deepEqual(x.of('ask')[0].questions, asks);
    assert.match(x.of('plan')[0].plan.rewritten_task, /Which one\? Blue/);
    const run = JSON.parse(fs.readFileSync(path.join(x.home, 'runs', r.runId, 'run.json'), 'utf8'));
    assert.deepEqual(run.answers, [{ question: 'Which one?', answer: 'Blue' }]);
    const y = setup(t);
    await y.go(p, { mayAsk: true, yes: true, ask: answers(y, {}) });
    assert.deepEqual(y.asked, ['merge']);
    const z = setup(t);
    await z.go(p, { mayAsk: true, ask: answers(z, { questions: () => false }) }); // the user lets it decide
    assert.match(z.of('plan')[0].plan.rewritten_task, /decide yourself/);
  });
  it('works in comments on the result, and remembers what the user ticked', async (t) => {
    const x = setup(t);
    const comments = [{ file: 'b.txt', line: 1, side: 'new', code: 'B', text: 'WRITE b.txt better', remember: false }, { file: 'a.txt', line: 1, text: 'Always say please', remember: true }, { text: '  ' }];
    const r = await x.go(two, { test: 'node -e "process.exit(0)"', ask: answers(x, { merge: once({ comments }, true) }) });
    assert.equal(r.status, 'merged', r.error);
    assert.equal(x.read('b.txt'), 'better');
    assert.deepEqual([x.of('changes').length, x.of('test').filter((e) => e.state === 'passed').length], [2, 2]);
    assert.deepEqual(x.of('part').map((e) => e.sub.title), ['Change 2 things you asked for']);
    assert.deepEqual(openMemory(x.home).list(x.repo).map((l) => [l.text, l.by]), [['Always say please', 'you']]);
    assert.deepEqual(x.of('learned')[0].notes.map((l) => l.text), ['Always say please']);
    const z = setup(t); // what was open before the comments is still told
    await z.go(plan(sub('a', 'claude', ['a.txt'], 'WRITE a.txt A'), sub('b', 'codex', ['b.txt'], 'FAIL')), { review: true, ask: answers(z, { unfinished: () => false, merge: once({ comments: [{ file: 'a.txt', text: 'WRITE a.txt new' }] }, true) }) });
    const [before, after] = z.of('changes');
    assert.deepEqual([before.warnings.length, after.warnings], [3, before.warnings]);
    assert.ok(before.issues.length && before.issues.every((i) => after.issues.includes(i)));
    const y = setup(t);
    await y.go(two, { ask: answers(y, { merge: once({ comments: [{ file: 'a.txt', line: 1, text: 'Why is this here?' }] }, true) }) });
    assert.match(y.of('note').at(-1).text, /changed nothing\. Claude: finished/);
    assert.ok(y.has('a.txt'));
  });
  it('keeps comments when it is stopped while they are worked in', async (t) => {
    const x = setup(t), control = new AbortController();
    const o = { options: {}, ask: answers(x, { merge: once({ comments: [{ file: 'a.txt', text: 'WAIT ../go\n   WRITE a.txt new' }] }, true) }) };
    const s = await x.go(two, { ...o, signal: control.signal, emit: (e) => { x.events.push(e); if (e.type === 'lane' && e.id === 'fix-1') control.abort(); } });
    assert.equal(s.status, 'stopped');
    fs.writeFileSync(path.join(x.home, 'runs', s.runId, 'go'), '');
    const r = await x.go(two, { ...o, runId: s.runId, resume: true });
    assert.equal(r.status, 'merged', r.error);
    assert.equal(x.read('a.txt'), 'new');
  });
  it('learns from what the supervisor had to send back', async (t) => {
    const x = setup(t), o = { supervise: true };
    const a = { ...plan(sub('a', 'codex', ['a.txt', 'ok.txt'], 'WRITE a.txt A\nWANT ok.txt')), lessons: ['Always add ok.txt'] };
    const first = await x.go(a, o);
    assert.equal(first.status, 'merged', first.error);
    assert.deepEqual(openMemory(x.home).list(x.repo).map((l) => [l.text, l.by]), [['Always add ok.txt', 'Claude']]);
    const again = await x.go({ ...plan(sub('b', 'codex', ['b.txt'], 'WRITE b.txt B')), lessons: ['Nothing was sent back, so this is not kept'] }, o);
    const said = fs.readFileSync(path.join(x.home, 'runs', again.runId, 'prompts.log'), 'utf8').split('\n=====\n');
    for (const who of ['You plan work', 'You are working', 'You are the supervisor']) assert.ok(who === 'You plan work' || said.some((q) => q.startsWith(who) && q.includes('- Always add ok.txt')), who);
    assert.equal(openMemory(x.home).list(x.repo).length, 1);
    const y = setup(t); // a stranger wrote this one
    assert.equal((await y.go(a, { ...o, issue: { number: 1 } })).status, 'merged');
    assert.deepEqual(openMemory(y.home).all(), []);
  });
  it('uses the model the planner chose, for that agent only', async (t) => {
    const x = setup(t), m = (s, model) => ({ ...s, model });
    const modelChoices = { claude: [{ id: 'haiku', efforts: ['low'] }] };
    const p = plan(m(sub('a', 'claude', ['a.txt'], 'ARGS a.txt'), 'haiku'), m(sub('b', 'codex', ['b.txt'], 'ARGS b.txt'), 'haiku'), m(sub('c', 'claude', ['c.txt'], 'ARGS c.txt'), 'made-up'));
    assert.equal((await x.go(p, { modelChoices, models: { codex: 'gpt-x', claude: undefined }, efforts: { claude: 'max' } })).status, 'merged');
    assert.match(x.read('a.txt'), /--model haiku/);
    assert.ok(!x.read('a.txt').includes('--effort') && /--effort max/.test(x.read('c.txt'))); // haiku does not know that effort
    assert.match(x.read('b.txt'), /-m gpt-x/);
    assert.ok(!x.read('b.txt').includes('haiku') && !x.read('c.txt').includes('--model'));
    assert.deepEqual(x.of('lane').filter((e) => e.state === 'working').map((e) => [e.id, e.model]).sort(), [['a', 'haiku'], ['b', undefined], ['c', undefined]]);
    const y = setup(t); // another agent takes over, and does not get this one's model
    await y.go(plan(m(sub('a', 'claude', ['a.txt'], 'LIMIT claude\nARGS a.txt'), 'haiku')), { modelChoices, ask: async (kind) => (kind === 'limit' ? 'other' : true) });
    assert.ok(y.has('a.txt') && !y.read('a.txt').includes('haiku'));
  });
  it('gives a part to another agent in the middle of it', async (t) => {
    const x = setup(t), control = {}, seen = (type, f) => x.events.some((e) => e.type === type && f(e));
    const p = plan(sub('a', 'claude', ['a.txt', 'b.txt'], 'WRITE a.txt first\nCOMMIT First step | Done.\nONCE ../half\nWRITE draft.txt not committed\nSAY half way\nSLEEP 60000'), sub('b', 'codex', ['who.txt'], 'ARGS who.txt', ['a']));
    const r = await x.go(p, { control, options: {}, emit: (e) => {
      x.events.push(e);
      if (e.type === 'act' && e.text === 'half way') {
        assert.throws(() => control.handOver('a', 'kimi'), /does not take part/);
        control.handOver('b', 'claude'); // has not started yet
        setTimeout(() => control.handOver('a', 'codex'), 0);
      }
    } });
    assert.equal(r.status, 'merged', r.error);
    assert.deepEqual(x.of('handover').map((e) => [e.lane, e.agent]), [['b', 'claude'], ['a', 'codex']]);
    assert.ok(x.has('a.txt') && x.has('draft.txt')); // nothing of the first agent's work is lost
    assert.deepEqual(r.results.map((s) => s.agent), ['codex', 'claude']);
    assert.match(x.read('who.txt'), /--output-format/); // Claude's words
    assert.ok(!seen('ask', (e) => e.kind === 'unfinished') && !seen('act', (e) => /Stopped early/.test(e.text)));
    assert.throws(() => control.handOver('a', 'claude'), /not being worked on/);
  });
  it('changes the supervisor, also after a stop', async (t) => {
    const x = setup(t), control = {}, stop = new AbortController();
    const p = plan(sub('a', 'codex', ['a.txt', 'ok.txt'], 'WRITE a.txt A\nTHINK 60000\nWANT ok.txt'));
    const watch = setInterval(() => { if (x.events[0] && fs.existsSync(path.join(x.home, 'runs', x.events[0].runId, 'a-thinking'))) { clearInterval(watch); control.handOver('supervisor', 'codex'); } }, 50);
    const s = await x.go(p, { supervise: true, options: {}, control, signal: stop.signal, emit: (e) => { x.events.push(e); if (e.type === 'review' && e.state === 'done') stop.abort(); } });
    assert.equal(s.status, 'stopped');
    const r = await x.go(p, { supervise: true, options: {}, runId: s.runId, resume: true });
    assert.equal(r.status, 'merged', r.error);
    assert.deepEqual(x.of('handover').map((e) => [e.lane, e.agent]), [['supervisor', 'codex']]);
    assert.ok(x.of('review').slice(-1).every((e) => e.by === 'codex'));
    assert.ok(x.of('usage').filter((e) => e.lane === 'supervisor').slice(1).every((e) => e.agent === 'codex'));
  });
  it('answers a question without touching the folder', async (t) => {
    const x = setup(t, { git: false });
    fs.writeFileSync(path.join(x.repo, 'only.txt'), 'x');
    const r = await x.go([], { task: 'What is here?', question: true, options: { question: true }, ask: answers(x, {}) });
    assert.deepEqual([r.status, x.asked, x.of('said')[0].text], ['reported', [], 'Files: only.txt.']);
    assert.deepEqual(fs.readdirSync(x.repo), ['only.txt']);
    const next = await x.go([], { task: 'And now?', question: true, parent: r.runId });
    assert.match(x.of('said')[1].text, /I know what came before/);
    assert.equal(next.status, 'reported');
  });
  it('takes pictures of the page, and has what is broken repaired', { skip: !findBrowser() && 'no browser here' }, async (t) => {
    const x = setup(t);
    const p = { ...plan(sub('a', 'claude', ['index.html'], 'WRITE index.html <title>x</title>bad')), page_url: 'index.html', run_command: '' };
    const r = await x.go(p, { pictures: true, fix: true });
    assert.equal(r.status, 'merged', r.error);
    assert.match(x.read('index.html'), /good/);
    assert.deepEqual(x.of('look').map((e) => e.issues.length), [1, 0]);
    const done = x.of('pictures').filter((e) => e.state === 'done');
    assert.equal(done.length, 2); // before and after the repair
    for (const e of done) for (const f of e.pictures) assert.ok(!f.path && fs.statSync(path.join(x.home, 'runs', r.runId, 'pictures', f.file)).size > 500);
    const y = setup(t); // nobody saw the commands, so nothing is started
    await y.go(p, { findTests: true, pictures: true, yes: true });
    assert.equal(y.of('pictures').length, 0);
  });
  it('never takes pictures of another program, and leaves nothing running', { skip: !findBrowser() && 'no browser here' }, async (t) => {
    const x = setup(t), out = path.join(x.home, 'out');
    fs.mkdirSync(out, { recursive: true });
    const other = http.createServer((_, res) => res.end('other'));
    await listenAnywhere(other);
    const { port } = other.address(), page = `http://localhost:${port}/`;
    x.write('s.mjs', `import http from 'node:http'; http.createServer((q, r) => { r.setHeader('content-type', 'text/html'); r.end('<h1>mine</h1><img src=/none.png>'); if (q.url !== '/') return; }).listen(${port}, '127.0.0.1');`);
    const o = { dir: x.repo, page, command: 'node s.mjs', out, mark: 'aaaaaaaa' };
    await assert.rejects(takePictures(o), /another program already uses port/);
    await new Promise((r) => { other.close(r); });
    const { pictures } = await takePictures(o);
    assert.deepEqual(pictures.map((p) => [p.file, p.width]), [['aaaaaaaa-computer.png', 1280], ['aaaaaaaa-phone.png', 390]]);
    await assert.rejects(fetch(page)); // it was ended
    await assert.rejects(takePictures({ ...o, command: 'node -e "process.exit(1)"' }), /ended before the page was there/);
    await assert.rejects(takePictures({ ...o, command: 'docker compose up' }), /containers/);
    await assert.rejects(takePictures({ ...o, page: '../home' }), /not in the project/);
    await assert.rejects(takePictures({ ...o, page: 'http://example.com:80/' }), /must be on this computer/);
  });
});

it('keeps only what a plan may hold', () => {
  assert.deepEqual(cleanQuestions([{ question: ' a\nb ', options: ['x', '', 'y', 'z', 'v', 'w'] }, {}, null]), [{ question: 'a b', options: ['x', 'y', 'z', 'v'] }]);
  assert.deepEqual(cleanQuestions('no'), []);
  const p = cleanPlan({ ...two, run_command: 'npm\nstart', page_url: ' http://localhost:1/ ', questions: asks });
  assert.deepEqual([p.run_command, p.page_url, p.questions], ['npm start', 'http://localhost:1/', []]);
  const e = editedPlan(p, { ...p, run_command: 'npm run dev', subtasks: [{ ...p.subtasks[0], model: 'haiku' }] });
  assert.deepEqual([e.run_command, e.subtasks[0].model], ['npm run dev', 'haiku']);
});
it('keeps a short memory per project', (t) => {
  const { home, repo } = setup(t), m = openMemory(home);
  assert.equal(m.add(repo, ' Use  tabs\n', 'you').text, 'Use tabs');
  assert.equal(m.add(repo, 'use TABS', 'Claude'), null);
  for (let i = 0; i < 60; i++) m.add(repo, `note ${i}`, 'Claude');
  assert.deepEqual([m.list(repo).length, m.list(repo)[0].text, m.list(path.join(repo, 'x')).length], [40, 'Use tabs', 0]);
  m.change(m.list(repo)[1].id, 'mine now');
  assert.equal(m.list(repo)[1].by, 'you');
  m.remove(m.list(repo)[0].id);
  assert.throws(() => m.remove('gone'), /already gone/);
  assert.equal(m.all()[0].root, repo);
});

it('works out the next time of a scheduled task', () => {
  const from = new Date(2026, 0, 2, 14, 0).getTime(), at = (o) => { const d = new Date(nextTime(o, from, 0)); return [d.getDate(), d.getHours(), d.getMinutes()]; }; // a Friday
  assert.deepEqual(at({ every: 'day', at: '02:30' }), [3, 2, 30]);
  assert.deepEqual(at({ every: 'day', at: '15:00' }), [2, 15, 0]);
  assert.deepEqual(at({ every: 'weekday', at: '02:30' }), [5, 2, 30]);
  assert.deepEqual(at({ every: 'week', at: '14:00', day: 5 }), [9, 14, 0]);
  assert.deepEqual(at({ every: 'hour', at: '00:15' }), [2, 14, 15]);
  // The clock on the wall can differ from Node's idea of it.
  const noon = new Date(2026, 0, 2, 12, 1);
  assert.deepEqual(['11:01:30,12', '12:00:59.10', ' 9:31:00,00', '', null].map((s) => clockShift(s, noon) / 60000), [-60, 0, -150, 0, 0]);
  assert.equal(clockShift('23:59:59', new Date(2026, 0, 2, 0, 0)), 0);
  assert.equal(new Date(nextTime({ every: 'day', at: '02:00' }, from, -3600000)).getHours(), 3); // 3 for Node is 2 on the wall
});
