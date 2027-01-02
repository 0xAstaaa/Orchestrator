import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import { openWindow } from '../src/accounts.mjs';
import { listenAnywhere } from '../src/proc.mjs';
import { createApp, listen } from '../src/server.mjs';
import { progressText } from '../src/side.mjs';
import { makeReader, plainCommand } from '../src/agents.mjs';
import { bins, setup, sub, plan, two } from './helpers.mjs';

async function app(t) {
  const signIns = [], opened = [];
  let a;
  // Registered before setup's own clean-up, so agents are gone before their folder is.
  t.after(async () => { await a.close(); for (const r of a.active.values()) { r.stop(); await r.finished; } a.server.closeAllConnections(); a.server.close(); });
  const x = setup(t, { git: false });
  const agents = async () => ({ claude: { ok: true, command: bins.claude }, codex: { ok: true, command: bins.codex }, kimi: { ok: false, problem: 'not installed' } });
  a = createApp({ home: x.home, agents, openSignIn: (...args) => signIns.push(args), openCommand: (...args) => opened.push(args), gh: [process.execPath, path.join(import.meta.dirname, 'fake-gh.mjs')], userHome: x.home });
  const { url } = await listen(a, 0);
  const get = async (p) => (await fetch(url + p)).json();
  const post = async (p, body = {}, headers = {}) => { const r = await fetch(url + p, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: url, ...headers }, body: JSON.stringify(body) }); return { code: r.status, ...(await r.json()) }; };
  // Reads the event stream until `until` matches, then disconnects.
  const watch = async (id, until, last) => {
    const stop = new AbortController();
    const res = await fetch(`${url}/api/runs/${id}/events`, { signal: stop.signal, headers: last ? { 'Last-Event-ID': String(last) } : {} });
    const seen = [];
    let buffer = '';
    try {
      for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
        buffer += chunk;
        const parts = buffer.split('\n\n');
        buffer = parts.pop();
        for (const p of parts) { const d = p.match(/^data: (.*)$/m); if (d && !p.startsWith('event: end')) { seen.push(JSON.parse(d[1])); if (until(seen.at(-1))) { stop.abort(); return seen; } } }
      }
    } catch (e) { if (!stop.signal.aborted) throw e; }
    return seen;
  };
  return { x, url, signIns, opened, get, post, watch, start: (p, o) => post('/api/runs', { folder: x.repo, task: JSON.stringify([p]), agreed: 'new', ...o }) };
}
const isAsk = (kind) => (e) => e.type === 'ask' && e.kind === kind;

describe('server', { concurrency: 3 }, () => {
  it('sends every file the page needs', async (t) => {
    const a = await app(t);
    for (const [p, type] of [['/', 'text/html'], ['/app.js', 'text/javascript'], ['/logos.js', 'text/javascript'], ['/worker.js', 'text/javascript'], ['/style.css', 'text/css']]) { const r = await fetch(a.url + p); assert.deepEqual([r.status, r.headers.get('content-type').split(';')[0]], [200, type], p); }
    for (const [, file] of (await (await fetch(`${a.url}/app.js`)).text()).matchAll(/^import .* from '\.(\/[^']+)'/gm)) assert.equal((await fetch(a.url + file)).status, 200, file);
  });
  it('changes the model and the plan of a working task, and takes a question back', async (t) => {
    const a = await app(t), { id } = await a.start(plan(sub('a', 'claude', ['a.txt'], 'WAIT ../go\nARGS a.txt')), { auto: true, security: false, models: { claude: 'opus' } }), at = `/api/runs/${id}`;
    await a.watch(id, (e) => e.type === 'lane' && e.state === 'working');
    assert.equal((await a.post(`${at}/handover`, { lane: 'a', to: 'claude', model: '--evil x' })).code, 400);
    assert.equal((await a.post(`${at}/handover`, { lane: 'a', to: 'claude', model: 'haiku', rest: true })).code, 200);
    assert.equal((await a.post(`${at}/message`, { lane: 'supervisor', text: JSON.stringify({ add: [{ ...sub('b', 'claude', ['b.txt'], 'ARGS b.txt'), skills: [], model: '' }] }) })).code, 200);
    await a.watch(id, (e) => e.type === 'lane' && e.id === 'b' && e.state === 'done');
    fs.writeFileSync(path.join(a.x.home, 'runs', id, 'go'), '');
    const { n } = (await a.watch(id, isAsk('merge'))).at(-1);
    const refused = await a.post(`${at}/message`, { lane: 'supervisor', text: 'more' });
    assert.deepEqual([refused.code, /done with the parts/.test(refused.error)], [400, true]);
    await a.post(`${at}/answer`, { ask: n, yes: true });
    await a.watch(id, () => false);
    for (const f of ['a.txt', 'b.txt']) assert.match(a.x.read(f), /--model haiku/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(a.x.home, 'runs', id, 'run.json'), 'utf8')).options.models.claude, 'haiku');
  });
  it('goes on with other permissions, when the user chose them', async (t) => {
    const a = await app(t), { id } = await a.start(plan(sub('a', 'claude', ['.'], 'ARGS a.txt')), { permissions: { claude: 'safe' }, security: false });
    await a.watch(id, isAsk('plan'));
    await a.post(`/api/runs/${id}/stop`);
    const stopped = (await a.watch(id, () => false)).at(-1).n;
    assert.equal((await a.post(`/api/runs/${id}/continue`, { permissions: { claude: 'commands', codex: 'nonsense' } })).code, 200);
    await a.post(`/api/runs/${id}/answer`, { ask: (await a.watch(id, (e) => isAsk('git')(e) && e.n > stopped)).at(-1).n, yes: true }); // the project has no git yet
    const seen = await a.watch(id, (e) => isAsk('plan')(e) && e.n > stopped);
    assert.deepEqual(seen.findLast((e) => e.type === 'resume').permissions, { claude: 'commands', codex: 'safe' });
    await a.post(`/api/runs/${id}/answer`, { ask: seen.at(-1).n, yes: true });
    await a.post(`/api/runs/${id}/answer`, { ask: (await a.watch(id, isAsk('merge'))).at(-1).n, yes: true });
    await a.watch(id, () => false);
    assert.match(fs.readFileSync(path.join(a.x.repo, 'a.txt'), 'utf8'), /Write,Bash/);
  });
  it('forecasts what a plan uses, and explains a project', async (t) => {
    const a = await app(t), one = plan(sub('a', 'claude', ['a.txt'], 'WRITE a.txt A'));
    const { id } = await a.start(one, { auto: true, security: false });
    assert.equal((await a.get(`/api/runs/${id}/forecast?parts=claude`)).agents, null); // nothing to go by yet
    const q = (await a.watch(id, isAsk('merge'))).at(-1).n;
    await a.post(`/api/runs/${id}/answer`, { ask: q, yes: true });
    await a.watch(id, () => false);
    const ex = await a.post('/api/runs', { folder: a.x.repo, task: 'Explain this project', question: true, explain: true });
    const said = (await a.watch(ex.id, (e) => e.type === 'said')).at(-1);
    assert.equal(said.page.summary, 'A small project.');
    await a.watch(ex.id, () => false);
    const f = await a.get(`/api/runs/${ex.id}/forecast?parts=claude,codex,evil`);
    assert.deepEqual(f.agents.map((x) => [x.agent, x.parts, x.mid, x.guess]), [['claude', 1, 105, false], ['codex', 1, 105, true]]);
    // Asking more about it is a normal question, and the next task does not start as an explanation.
    const more = await a.post('/api/runs', { parent: ex.id, task: 'What is base.txt?', question: true });
    assert.equal((await a.watch(more.id, (e) => e.type === 'said')).at(-1).page, undefined);
    assert.equal((await a.get('/api/accounts')).last.explain, undefined);
    assert.deepEqual(await a.get(`/api/checks?folder=${encodeURIComponent(a.x.repo)}`), { state: 'none' });
  });
  it('merges finished parts early, and keeps templates without permissions', async (t) => {
    const a = await app(t);
    const { id } = await a.start(plan(sub('a', 'claude', ['a.txt'], 'WRITE a.txt A'), sub('b', 'claude', ['b.txt'], 'LIMIT claude\nWAIT ../go\nWRITE b.txt B')), { auto: true });
    await a.watch(id, (e) => e.type === 'ready' && e.parts.length > 0);
    assert.deepEqual((await a.post(`/api/runs/${id}/early`)).parts, [{ id: 'a', title: 'do a' }]);
    assert.ok(a.x.has('a.txt'));
    const again = await a.post(`/api/runs/${id}/early`);
    assert.deepEqual([again.code, /No other part/.test(again.error)], [400, true]);
    fs.writeFileSync(path.join(a.x.home, 'runs', id, 'go'), '');
    const seen = await a.watch(id, isAsk('merge'));
    assert.deepEqual(seen.filter((e) => e.type === 'ask').map((e) => e.kind), ['merge']); // the limit was no question
    assert.equal(seen.findLast((e) => e.type === 'safety').state, 'done'); // both are on unless switched off
    const made = await a.post('/api/templates', { name: 'Mine', task: 'Do it', folder: a.x.repo, fix: true, security: false, permissions: { claude: 'full' }, issue: { number: 3 } });
    const [saved] = (await a.get('/api/templates')).templates;
    assert.deepEqual([saved.id, saved.task, saved.options.fix, saved.options.security, saved.options.autoSwitch, saved.options.permissions, saved.options.issue, saved.folder], [made.id, 'Do it', true, false, true, undefined, undefined, undefined]);
    assert.equal((await a.post('/api/templates', { name: '', task: 'x' })).code, 400);
    await a.post(`/api/templates/${made.id}/remove`);
    assert.deepEqual((await a.get('/api/templates')).templates, []);
  });
  it('edits a plan, keeps work, tries it, sends it, continues it and follows it up', async (t) => {
    const a = await app(t);
    process.env.FAKE_GH_LOG = path.join(a.x.home, '..', 'gh.log');
    const { id } = await a.start(two, { fix: true });
    const answer = async (kind, body) => { const seen = await a.watch(id, (e) => isAsk(kind)(e) && e.n > last); last = seen.at(-1).n; return a.post(`/api/runs/${id}/answer`, { ask: last, ...body }); };
    let last = 0;
    const q = (await a.watch(id, isAsk('plan'))).at(-1).n;
    assert.equal((await a.get('/api/state')).runs[0].asking, 'plan');
    assert.match((await a.post(`/api/runs/${id}/answer`, { ask: q, yes: true, plan: { subtasks: [] } })).error, /would not work/);
    assert.match((await a.post(`/api/runs/${id}/message`, { lane: 'a', text: 'hi' })).error, /not being worked on/);
    assert.equal((await a.post(`/api/runs/${id}/try`, { command: 'x' })).code, 400);
    await answer('plan', { yes: true, plan: { subtasks: [two.subtasks[0]] } });
    await answer('merge', { yes: false });
    await a.watch(id, () => false);
    assert.equal((await a.get('/api/state')).runs[0].next, 'merge');

    assert.equal((await a.post(`/api/runs/${id}/try`, { command: 'npm start' })).code, 200);
    assert.match(a.opened[0][0], /merged$/);
    assert.equal(a.opened[0][1], 'npm start');
    assert.equal((await a.post(`/api/runs/${id}/github`, { action: 'push' })).code, 400);
    const bare = path.join(a.x.home, '..', 'bare.git');
    a.x.g('init', '-q', '--bare', bare);
    a.x.g('remote', 'add', 'origin', bare);
    assert.equal((await a.post(`/api/runs/${id}/github`, { action: 'pr' })).url, 'https://github.com/me/x/pull/1');
    assert.match(a.x.g('--git-dir', bare, 'branch'), /combined-/);
    assert.match(fs.readFileSync(process.env.FAKE_GH_LOG, 'utf8'), /"--base","main"[\s\S]*- do a/);

    const next = await a.post('/api/runs', { parent: id, task: JSON.stringify([plan(sub('c', 'codex', ['c.txt'], 'NEEDS a.txt\nWRITE c.txt C'))]) });
    assert.equal(next.code, 200);
    assert.equal((await a.watch(next.id, () => true))[0].parent.id, id);
    assert.equal((await a.post(`/api/runs/${id}/delete`)).code, 400);
    await a.post(`/api/runs/${next.id}/stop`);
    await a.watch(next.id, () => false);
    assert.equal((await a.post(`/api/runs/${id}/continue`)).code, 200);
    await answer('merge', { yes: true });
    await a.watch(id, () => false);
    assert.ok(a.x.has('a.txt') && !a.x.has('b.txt'));
    assert.equal((await a.post(`/api/runs/${id}/continue`)).code, 400);
    assert.equal((await a.post(`/api/runs/${id}/github`, { action: 'push' })).code, 200);
    assert.equal(a.x.g('--git-dir', bare, 'rev-parse', 'main'), a.x.g('rev-parse', 'main'));
    a.x.g('remote', 'remove', 'origin');
    assert.match((await a.post(`/api/runs/${id}/github`, { action: 'push', name: 'x y' })).error, /repository name/);
    assert.match((await a.post(`/api/runs/${id}/github`, { action: 'push', name: 'x' })).error, /told to fail/);
    assert.match(fs.readFileSync(process.env.FAKE_GH_LOG, 'utf8'), /"repo","create","x","--private"/);
    await a.post(`/api/runs/${id}/github`, { action: 'push', name: 'y', isPublic: true });
    assert.match(fs.readFileSync(process.env.FAKE_GH_LOG, 'utf8'), /"repo","create","y","--public"/);
  });
  it('gates a pull-request follow-up and updates that pull request instead of opening a new one', async (t) => {
    const a = await app(t);
    process.env.FAKE_GH_LOG = path.join(a.x.home, '..', 'gh.log');
    // A first task runs entirely on its own: auto approves the plan, and auto-merge takes it in once the test passes.
    const { id } = await a.start(plan(sub('a', 'claude', ['a.txt'], 'WRITE a.txt A')), { auto: true, autoMerge: true, security: false, findTests: false, test: 'node -e "process.exit(0)"' });
    await a.watch(id, () => false);
    assert.equal((await a.get('/api/state')).runs.find((r) => r.id === id).status, 'merged');
    const bare = path.join(a.x.home, '..', 'bare.git');
    a.x.g('init', '-q', '--bare', bare); a.x.g('remote', 'add', 'origin', bare); a.x.g('push', '-q', '-u', 'origin', 'main');
    // The follow-up comes from a pull request's review comments: a stranger's text, so it must still show the plan and ask before merging, although the parent ran on its own.
    const next = await a.post('/api/runs', { parent: id, issue: { number: 5, pull: 'pr-branch' }, task: JSON.stringify([plan(sub('c', 'claude', ['c.txt'], 'WRITE c.txt C'))]) });
    assert.deepEqual((await a.watch(next.id, (e) => e.type === 'run'))[0].issue, { number: 5, pull: 'pr-branch' });
    const pq = (await a.watch(next.id, isAsk('plan'))).at(-1).n;
    await a.post(`/api/runs/${next.id}/answer`, { ask: pq, yes: true });
    const mq = (await a.watch(next.id, isAsk('merge'))).at(-1).n;
    await a.post(`/api/runs/${next.id}/answer`, { ask: mq, yes: false }); // keep it, do not merge
    await a.watch(next.id, () => false);
    assert.equal((await a.get('/api/state')).runs.find((r) => r.id === next.id).status, 'kept');
    // Sending it updates the pull request's branch; it does not open a second pull request.
    process.env.FAKE_GH_PRS = JSON.stringify([{ url: 'https://github.com/me/x/pull/5' }]);
    const sent = await a.post(`/api/runs/${next.id}/github`, { action: 'pr' });
    // updatePullRequest returns the existing pull request's url (pull/5); openPullRequest would have returned the fake "pr create" url (pull/1). So this proves it updated rather than opened one.
    assert.equal(sent.url, 'https://github.com/me/x/pull/5');
    assert.match(a.x.g('--git-dir', bare, 'branch'), /pr-branch/); // the work was pushed to the pull request's branch
    delete process.env.FAKE_GH_PRS;
  });
  it('lists, writes and removes skills', async (t) => {
    const a = await app(t);
    assert.equal((await a.post('/api/skills', { name: 'My way', description: 'When', text: 'Do' })).id, 'my-way');
    const { skills } = await a.get('/api/skills');
    assert.deepEqual(skills, [{ id: 'my-way', name: 'my-way', description: 'When', from: 'Yours' }]);
    assert.equal((await a.get('/api/skills/my-way')).text.trim(), 'Do');
    assert.equal((await a.post('/api/skills/my-way/remove')).code, 200);
    assert.deepEqual((await a.get('/api/skills')).skills, []);
  });
  it('runs a task, and a reconnecting page sees everything once', async (t) => {
    const a = await app(t);
    const { id } = await a.start(two);
    const first = await a.watch(id, isAsk('plan'));
    assert.equal((await a.start(two)).code, 400);
    assert.equal((await a.post(`/api/runs/${id}/delete`)).code, 400);
    assert.equal((await a.post(`/api/runs/${id}/answer`, { ask: first.at(-1).n, yes: true })).code, 200);
    assert.equal((await a.post(`/api/runs/${id}/answer`, { ask: first.at(-1).n, yes: true })).code, 400);
    const more = await a.watch(id, isAsk('merge'), first.at(-1).n);
    await a.post(`/api/runs/${id}/answer`, { ask: more.at(-1).n, yes: true });
    const all = await a.watch(id, () => false);
    assert.deepEqual(all.map((e) => e.n), all.map((_, i) => i + 1));
    assert.equal(more[0].n, first.at(-1).n + 1);
    assert.equal(all.at(-1).status, 'merged');
    assert.ok(a.x.has('a.txt'));
    const c = all.find((e) => e.type === 'changes');
    assert.match((await a.get(`/api/runs/${id}/diff?from=${c.from}&to=${c.to}`)).text, /\+A/);
    assert.match((await a.get(`/api/runs/${id}/diff?from=--output=x&to=${c.to}`)).error, /does not exist/);
    assert.equal((await a.get('/api/state')).runs[0].status, 'merged');
    assert.equal((await a.post(`/api/runs/${id}/delete`)).code, 200);
    assert.deepEqual((await a.get('/api/state')).runs, []);
  });
  it('queues a task while the project is busy, and starts it afterwards', async (t) => {
    const a = await app(t);
    const { id } = await a.start(two);
    const q = await a.watch(id, isAsk('plan'));
    const f = await a.post('/api/files', { name: 'a.txt', data: 'aGk=' });
    assert.equal(f.size, 2);
    assert.ok((await a.start(two, { queue: true, files: [f.id] })).queued);
    const second = (await a.start(plan(sub('z', 'codex', ['z.txt'], 'WRITE z.txt Z')), { queue: true })).queued;
    assert.equal((await a.get('/api/state')).queue.length, 2);
    assert.equal((await a.post(`/api/queue/${second}/start`)).code, 400);
    assert.equal((await a.post(`/api/queue/${second}/remove`)).code, 200);
    await a.post(`/api/runs/${id}/answer`, { ask: q.at(-1).n, yes: false });
    await a.watch(id, () => false);
    let runs;
    for (let i = 0; i < 100 && (runs = (await a.get('/api/state')).runs).length < 2; i++) await new Promise((r) => setTimeout(r, 100));
    const next = runs.find((r) => r.id !== id);
    assert.deepEqual((await a.watch(next.id, (e) => e.type === 'run')).at(-1).files, ['a.txt']);
    assert.deepEqual((await a.get('/api/state')).queue, []);
    await a.watch(next.id, isAsk('plan'));
    assert.ok((await a.get('/api/stats')).claude.ms > 0);
  });
  it('goes on with the next stage after a merge, and can undo one', async (t) => {
    const a = await app(t);
    const last = plan(sub('z', 'codex', ['z.txt'], 'WRITE z.txt Z'));
    const first = { ...two, next_stages: [{ title: 'More', goal: JSON.stringify([last]) }] };
    const { id } = await a.start(first, { maxTokens: 5000000 });
    const answer = async (run, kind, from = 0) => { const q = (await a.watch(run, (e) => isAsk(kind)(e) && e.n > from)).at(-1); await a.post(`/api/runs/${run}/answer`, { ask: q.n, yes: true }); return q.n; };
    await answer(id, 'plan');
    await answer(id, 'merge');
    await a.watch(id, () => false);
    let next; // it starts a moment after the merge
    for (let i = 0; i < 200 && !(next = (await a.get('/api/state')).runs.find((r) => r.parent === id)); i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(next.stage, 2);
    assert.match(next.task, /^Stage 2: More/);
    const [run] = await a.watch(next.id, (e) => e.type === 'run');
    assert.deepEqual([run.stage, run.maxTokens], [{ n: 2 }, 5000000]);
    await a.watch(next.id, isAsk('plan'));
    assert.match((await a.post(`/api/runs/${id}/undo`)).error, /already running/);
    await answer(next.id, 'plan');
    await answer(next.id, 'merge');
    await a.watch(next.id, () => false);
    assert.ok(a.x.has('a.txt') && a.x.has('z.txt'));
    assert.equal((await a.post(`/api/runs/${id}/undo`)).code, 200);
    assert.ok(!a.x.has('a.txt') && a.x.has('z.txt')); // the later stage stays
    assert.equal((await a.get('/api/state')).runs.length, 2); // and nothing came after the last stage
    const old = (await a.get('/api/state')).runs.find((r) => r.id === id);
    assert.deepEqual([old.status, old.next], ['undone', null]);
  });
  it('runs a supervised task that ends with a report, and follows it up', async (t) => {
    const a = await app(t);
    const { id } = await a.start(plan(sub('look', 'codex', ['.'], 'SAY found it\nREFUSE')), { supervise: true });
    const answer = async (kind, body) => { const q = (await a.watch(id, isAsk(kind))).at(-1); return a.post(`/api/runs/${id}/answer`, { ask: q.n, ...body }); };
    await answer('plan', { yes: true });
    await answer('rejected', { choice: 'use' });
    assert.deepEqual((await a.watch(id, () => false)).find((e) => e.type === 'changes').warnings, ['You used work the supervisor had not accepted.']);
    const { runs: [r] } = await a.get('/api/state');
    assert.deepEqual([r.status, r.live, r.next], ['reported', false, null]);
    assert.equal((await a.post(`/api/runs/${id}/undo`)).code, 400);
    const b = await a.post('/api/runs', { parent: id, task: JSON.stringify([plan(sub('fix', 'codex', ['f.txt'], 'WRITE f.txt F'))]) });
    const [run] = await a.watch(b.id, (e) => e.type === 'run');
    assert.deepEqual([run.parent.id, run.supervise], [id, true]);
    assert.notEqual((await a.get('/api/accounts')).last?.supervise, true); // every new task chooses again
    await a.post(`/api/runs/${b.id}/stop`);
    await a.watch(b.id, () => false);
    while ((await a.get('/api/accounts')).accounts.some((x) => x.checking)) await new Promise((r) => setTimeout(r, 100)); // it works in the folder that goes now
  });
  it('asks, takes comments, and keeps notes and pictures', async (t) => {
    const a = await app(t);
    const { id } = await a.start({ ...two, questions: [{ question: 'Which?', options: ['A', 'B'] }] });
    const answer = async (kind, body, after = 0) => { const q = (await a.watch(id, (e) => isAsk(kind)(e) && e.n > after)).at(-1); await a.post(`/api/runs/${id}/answer`, { ask: q.n, ...body }); return q.n; };
    await answer('questions', { answers: ['B'] });
    await answer('plan', { yes: true });
    const n = await answer('merge', { comments: [{ file: 'a.txt', line: 1, text: 'WRITE a.txt nicer', remember: true }] });
    await answer('merge', { yes: true }, n);
    await a.watch(id, () => false);
    assert.equal(a.x.read('a.txt'), 'nicer');
    const { projects: [p] } = await a.get('/api/memory');
    assert.deepEqual([p.root, p.lessons.map((l) => l.text)], [a.x.repo, ['WRITE a.txt nicer']]);
    await a.post(`/api/memory/${p.lessons[0].id}`, { text: 'Be nice' });
    assert.equal((await a.post('/api/memory', { folder: a.x.repo, text: 'be NICE' })).code, 400);
    await a.post('/api/memory', { folder: a.x.repo, text: 'Use tabs' });
    await a.post(`/api/memory/${p.lessons[0].id}/remove`);
    assert.deepEqual((await a.get('/api/memory')).projects[0].lessons.map((l) => [l.text, l.by]), [['Use tabs', 'you']]);
    const dir = path.join(a.x.home, 'runs', id, 'pictures');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'aaaaaaaa-phone.png'), 'png');
    const res = await fetch(`${a.url}/api/runs/${id}/pictures/aaaaaaaa-phone.png`);
    assert.deepEqual([res.status, res.headers.get('content-type'), await res.text()], [200, 'image/png', 'png']);
    for (const f of ['..%2Frun.json', 'run.json', 'aaaaaaaa-tablet.png']) assert.equal((await fetch(`${a.url}/api/runs/${id}/pictures/${f}`)).status, 404);
  });
  it('answers a question beside a working task, and starts nothing by it', async (t) => {
    const a = await app(t);
    const { id } = await a.start(plan(sub('a', 'claude', ['a.txt'], 'SAY ready\nWAIT ../go')));
    const q = (await a.watch(id, isAsk('plan'))).at(-1);
    await a.post(`/api/runs/${id}/answer`, { ask: q.n, yes: true });
    await a.watch(id, (e) => e.text === 'ready');
    assert.ok((await a.start(two, { queue: true })).queued);
    const b = await a.post('/api/runs', { folder: a.x.repo, task: 'What is this?', question: true, queue: true });
    const seen = await a.watch(b.id, () => false);
    assert.match(seen.find((e) => e.type === 'said').text, /^Files: /);
    const s = await a.get('/api/state');
    assert.deepEqual([s.queue.map((x) => x.problem), s.runs.find((r) => r.id === b.id).status, s.runs.find((r) => r.id === id).live], [[undefined], 'reported', true]);
    const again = await a.post('/api/runs', { parent: b.id, task: 'And this?', question: true });
    assert.match((await a.watch(again.id, () => false)).find((e) => e.type === 'said').text, /what came before/);
    const plain = fs.mkdtempSync(path.join(a.x.home, 'plain-')), c = await a.post('/api/runs', { folder: plain, task: 'Empty?', question: true });
    await a.watch(c.id, () => false);
    assert.equal((await a.post(`/api/runs/${c.id}/delete`)).code, 200);
    assert.deepEqual(fs.readdirSync(plain), []);
    await a.post(`/api/queue/${s.queue[0].id}/remove`);
    await a.post(`/api/runs/${id}/stop`);
    await a.watch(id, () => false);
  });
  it('lists issues, always shows their plan, and closes them with the pull request', async (t) => {
    const a = await app(t);
    process.env.FAKE_GH_LOG = path.join(a.x.home, '..', 'gh.log');
    assert.match((await a.get(`/api/issues?folder=${encodeURIComponent(a.x.repo)}`)).error, /not connected/);
    const { id } = await a.start(two, { issue: { number: 12 }, auto: true, autoMerge: true });
    const answer = async (kind, yes) => { const q = (await a.watch(id, isAsk(kind))).at(-1); await a.post(`/api/runs/${id}/answer`, { ask: q.n, yes }); };
    await answer('plan', true);
    await answer('merge', false);
    await a.watch(id, () => false);
    const far = path.join(a.x.home, '..', 'far.git');
    a.x.g('init', '-q', '--bare', far);
    a.x.g('remote', 'add', 'origin', 'https://github.com/me/x.git');
    const { issues } = await a.get(`/api/issues?folder=${encodeURIComponent(a.x.repo)}`);
    assert.deepEqual([issues[0].number, issues[0].author, issues[0].labels], [12, 'someone', ['bug']]);
    a.x.g('config', `url.${far.replaceAll('\\', '/')}.insteadOf`, 'https://github.com/me/x.git');
    assert.equal((await a.post(`/api/runs/${id}/github`, { action: 'pr' })).code, 200);
    assert.match(fs.readFileSync(process.env.FAKE_GH_LOG, 'utf8'), /Closes #12/);
    // The issue's words are part of a follow-up too, so its plan is shown as well.
    const next = await a.post('/api/runs', { parent: id, task: JSON.stringify([two]) });
    assert.equal((await a.watch(next.id, (e) => e.type === 'ask')).at(-1).kind, 'plan');
    await a.post(`/api/runs/${next.id}/stop`);
    await a.watch(next.id, () => false);
  });
  it('runs scheduled tasks alone and carefully', async (t) => {
    const a = await app(t);
    const make = (p, o) => a.post('/api/schedule', { folder: a.x.repo, task: JSON.stringify([p]), every: 'day', at: '03:00', maxTokens: 1000000, ...o });
    assert.match((await make(two, { maxTokens: 0 })).error, /token limit/);
    assert.match((await make(two, { at: '25:00' })).error, /02:30/);
    assert.match((await make(two, { issue: { number: 1 } })).error, /cannot be scheduled/);
    const { id } = await make({ ...two, questions: [{ question: 'Which?', options: [] }] });
    assert.match((await a.post(`/api/schedule/${id}/start`)).error, /no git yet/);
    a.x.g('init', '-q', '-b', 'main'); a.x.g('config', 'user.name', 'Test'); a.x.g('config', 'user.email', 'test@example.com');
    a.x.write('base.txt', 'x'); a.x.g('add', '-A'); a.x.g('commit', '-qm', 'base');
    a.x.write('base.txt', 'unsaved');
    assert.match((await a.post(`/api/schedule/${id}/start`)).error, /unsaved changes/);
    assert.equal(a.x.read('base.txt'), 'unsaved');
    a.x.g('checkout', '--', 'base.txt');
    const { id: run } = await a.post(`/api/schedule/${id}/start`);
    assert.equal((await a.post(`/api/schedule/${id}/start`)).code, 400); // the one before still works
    const seen = await a.watch(run, () => false);
    assert.deepEqual(seen.filter((e) => e.type === 'answer').map((e) => e.yes), [false]); // only the merge was asked, and nobody said yes
    assert.equal((await a.get('/api/state')).runs.find((r) => r.id === run).status, 'kept');
    assert.ok(!a.x.has('a.txt'));
    // One that merges by itself goes on with its next stage, and nobody has to be there for that either.
    const last = plan(sub('z', 'codex', ['z.txt'], 'WRITE z.txt Z'));
    const { id: big } = await make({ ...two, next_stages: [{ title: 'More', goal: JSON.stringify([last]) }] }, { autoMerge: true, test: 'node -e "process.exit(0)"' });
    const { id: one } = await a.post(`/api/schedule/${big}/start`);
    await a.watch(one, () => false);
    const second = (await a.get('/api/state')).runs.find((r) => r.parent === one);
    const all = await a.watch(second.id, () => false);
    assert.ok(!all.some((e) => e.type === 'ask' && e.kind !== 'merge'));
    assert.ok(a.x.has('z.txt'));
    await a.post(`/api/schedule/${big}/remove`);
    const { tasks: [s] } = await a.get('/api/schedule');
    assert.equal(s.last.run, run);
    assert.ok(s.next > Date.now() && s.next < Date.now() + 25 * 3600000);
    await a.post(`/api/schedule/${id}/pause`, { paused: true });
    assert.equal((await a.get('/api/schedule')).tasks[0].paused, true);
    await a.post(`/api/schedule/${id}/remove`);
    assert.deepEqual((await a.get('/api/schedule')).tasks, []);
  });
  it('changes the agent in the middle of a task and between two', async (t) => {
    const a = await app(t);
    const { id } = await a.start(plan(sub('a', 'claude', ['a.txt'], 'ONCE ../half\nSAY ready\nSLEEP 60000')));
    const answer = async (kind, yes) => { const q = (await a.watch(id, isAsk(kind))).at(-1); await a.post(`/api/runs/${id}/answer`, { ask: q.n, yes }); };
    assert.match((await a.post(`/api/runs/${id}/handover`, { lane: 'a', to: 'codex' })).error, /not being worked on/);
    await answer('plan', true);
    await a.watch(id, (e) => e.text === 'ready');
    assert.match((await a.post(`/api/runs/${id}/handover`, { lane: 'a', to: 'kimi' })).error, /does not take part/);
    assert.equal((await a.post(`/api/runs/${id}/handover`, { lane: 'a', to: 'codex' })).code, 200);
    const seen = await a.watch(id, () => false);
    assert.deepEqual(seen.filter((e) => e.type === 'handover').map((e) => e.agent), ['codex']);
    assert.equal(seen.findLast((e) => e.type === 'usage' && e.lane === 'a').agent, 'codex');
    const q = await a.post('/api/runs', { folder: a.x.repo, task: 'One?', question: true });
    await a.watch(q.id, () => false);
    const next = await a.post('/api/runs', { parent: q.id, task: 'Two?', question: true, agent: 'codex' });
    assert.deepEqual((await a.watch(next.id, () => false)).filter((e) => e.type === 'said').map((e) => e.by), ['codex']);
  });
  it('answers from the side, without a trace in the task', async (t) => {
    const a = await app(t);
    const { id } = await a.start(plan(sub('a', 'claude', ['a.txt'], 'SAY ready\nWAIT ../go\nWRITE a.txt A')));
    const answer = async (kind) => { const q = (await a.watch(id, isAsk(kind))).at(-1); await a.post(`/api/runs/${id}/answer`, { ask: q.n, yes: true }); };
    await answer('plan');
    await a.watch(id, (e) => e.text === 'ready');
    const file = path.join(a.x.home, 'runs', id, 'events.jsonl'), before = fs.readFileSync(file, 'utf8');
    const settled = async () => { for (;;) { const s = await a.get(`/api/runs/${id}/side`); if (!s.busy) return s.talk; await new Promise((r) => setTimeout(r, 50)); } };
    assert.equal((await a.post(`/api/runs/${id}/side`, { text: ' ' })).code, 400);
    assert.equal((await a.post(`/api/runs/${id}/side`, { text: 'How far?' })).busy, true);
    assert.deepEqual((await settled()).map((s) => [s.answer, s.by]), [['How far? | working | , by claude: working | before: 0 | in repo', 'claude']]);
    await a.post(`/api/runs/${id}/side`, { text: 'Why?', agent: 'codex' });
    const two = await settled();
    assert.match(two[1].answer, /^Why\? .*before: 1/);
    assert.equal(two[1].by, 'codex');
    await a.post(`/api/runs/${id}/side`, { text: 'SLOW' });
    assert.match((await a.post(`/api/runs/${id}/side`, { text: 'And?' })).error, /Wait for the answer/);
    await a.post(`/api/runs/${id}/side`, { stop: true });
    assert.equal((await settled())[2].error, 'Stopped.');
    assert.equal(fs.readFileSync(file, 'utf8'), before); // the task has not noticed anything
    fs.writeFileSync(path.join(a.x.home, 'runs', id, 'go'), '');
    await a.post(`/api/runs/${id}/side`, { text: 'SLOW' }); // still thinking while the task ends, merges and clears its copies
    await answer('merge');
    const seen = await a.watch(id, () => false);
    assert.deepEqual([seen.at(-1).status, seen.filter((e) => e.type === 'note' && /still in use/.test(e.text)).length], ['merged', 0]);
    assert.equal((await a.post(`/api/runs/${id}/delete`)).code, 200);
    assert.ok(!fs.existsSync(path.join(a.x.home, 'runs', id)));
  });
  it('stops a working agent', async (t) => {
    const a = await app(t);
    const { id } = await a.start(plan(sub('a', 'claude', ['a.txt'], 'SAY ready\nSLEEP 60000')));
    const q = await a.watch(id, isAsk('plan'));
    await a.post(`/api/runs/${id}/answer`, { ask: q.at(-1).n, yes: true });
    await a.watch(id, (e) => e.text === 'ready');
    await a.post(`/api/runs/${id}/stop`);
    assert.equal((await a.watch(id, () => false)).at(-1).status, 'stopped');
  });
  it('stops while a question is open', async (t) => {
    const a = await app(t);
    const { id } = await a.start(two);
    await a.watch(id, isAsk('plan'));
    await a.post(`/api/runs/${id}/stop`);
    assert.equal((await a.watch(id, () => false)).at(-1).status, 'stopped');
  });
  it('refuses other websites', async (t) => {
    const a = await app(t);
    assert.equal((await a.post('/api/runs', {}, { Origin: 'https://evil.example' })).code, 403);
    assert.equal((await a.post('/api/runs', {}, { 'Content-Type': 'text/plain' })).code, 403);
    const code = await new Promise((r) => http.get(`${a.url}/api/state`, { headers: { Host: 'evil.example' } }, (res) => { res.resume(); r(res.statusCode); }));
    assert.equal(code, 403);
    assert.equal((await fetch(`${a.url}/../package.json`)).status, 404);
    assert.match((await a.get('/api/folders?path=drives')).folders.map((f) => f.path).join(), process.platform === 'win32' ? /C:/ : /^$/);
  });
});

describe('accounts', () => {
  it('keeps each sign-in apart and shows its usage', async (t) => {
    const a = await app(t);
    const view = async () => { for (;;) { const v = await a.get('/api/accounts'); if (!v.accounts.some((x) => x.checking)) return v; await new Promise((r) => setTimeout(r, 100)); } };
    const { id } = await a.post('/api/accounts', { agent: 'claude', name: 'Work' });
    assert.equal((await a.post('/api/accounts', { agent: 'claude', name: 'work' })).code, 400);
    let v = await view();
    assert.deepEqual(v.accounts.map((x) => [x.id, x.status.signedIn]), [['claude-main', true], [id, false], ['codex-main', true]]);
    assert.deepEqual(v.accounts[0].status.windows, [{ name: '5 hours', used: 4, resets: 'Dec 24, 5pm' }, { name: 'Week', used: 19, resets: 'Dec 29, 1pm' }]);
    assert.deepEqual(v.accounts[2].status.windows.map((w) => [w.name, w.used]), [['5 hours', 3], ['Week', 15]]);
    assert.deepEqual(v.models.codex, [{ id: 'gpt-x', name: 'GPT X', efforts: ['ultra'] }, { id: 'gpt-y', name: 'GPT Y', efforts: [] }]);
    assert.deepEqual(v.models.claude, [{ id: 'opus', name: 'Opus 9', efforts: ['low', 'max'] }]);
    assert.match((await a.start(two, { accounts: { claude: id } })).error, /"Work" is not signed in/);
    assert.match((await a.start(two, { models: { claude: '--bad' } })).error, /not a model name/);
    await a.post(`/api/accounts/${id}/signin`);
    const [, args, env] = a.signIns[0];
    assert.deepEqual(args.slice(-2), ['auth', 'login']);
    assert.ok(env.CLAUDE_CONFIG_DIR.endsWith(id));
    fs.writeFileSync(path.join(env.CLAUDE_CONFIG_DIR, 'signed-in'), '');
    const run = await a.start(two, { accounts: { claude: id }, models: { claude: 'opus' } });
    assert.equal(run.code, 200);
    assert.equal((await a.watch(run.id, (e) => e.type === 'run')).at(-1).using.claude.account, 'Work');
    assert.equal((await a.post(`/api/accounts/${id}/remove`)).code, 400);
    await a.post(`/api/runs/${run.id}/stop`);
    await a.watch(run.id, () => false);
    v = await view();
    assert.equal(v.last.accounts.claude, id);
    assert.equal(v.last.models.claude, 'opus');
    assert.equal((await a.post(`/api/accounts/${id}/remove`)).code, 200);
    assert.ok(!fs.existsSync(env.CLAUDE_CONFIG_DIR));
    assert.equal((await a.post('/api/accounts/claude-main/remove')).code, 400);
  });
  it('notices agents added to the config, and starts tasks without the ones left out', async (t) => {
    const a = await app(t);
    const state = async () => { for (;;) { const s = await a.get('/api/state'); if (!s.agents.some((x) => x.checking)) return s; await new Promise((r) => setTimeout(r, 50)); } };
    assert.deepEqual((await state()).agents.map((x) => [x.id, x.ok]), [['claude', true], ['codex', true]]);
    const { file, presets } = await a.get('/api/config');
    assert.ok(presets.some((p) => p.id === 'deepseek' && p.key === 'DEEPSEEK_API_KEY'));
    assert.equal((await a.post('/api/config/add', { id: 'kimi' })).code, 200);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('"codex": {}', '"codex": {}, "odd": {}'));
    const s = await state();
    assert.deepEqual(s.agents.map((x) => [x.id, x.ok]), [['claude', true], ['codex', true], ['kimi', false]]);
    assert.match(s.problems[0], /"odd"/);
    assert.match((await a.start(two, { agents: ['claude', 'kimi'] })).error, /Kimi: not installed.*Leave it out/);
    assert.match((await a.start(two, { agents: [] })).error, /at least one/);
    const { id } = await a.start(two, { agents: ['claude'] });
    assert.deepEqual(Object.keys((await a.watch(id, (e) => e.type === 'run')).at(-1).using), ['claude']);
    await a.post(`/api/runs/${id}/stop`);
    await a.watch(id, () => false);
    // More permissions count for one task only.
    const more = await a.start(two, { agents: ['claude'], permissions: { claude: 'full' } });
    assert.equal((await a.watch(more.id, (e) => e.type === 'run')).at(-1).using.claude.permissions, 'full');
    await a.post(`/api/runs/${more.id}/stop`);
    await a.watch(more.id, () => false);
    assert.equal((await a.get('/api/accounts')).last.permissions, undefined);
    assert.equal((await a.post('/api/config/permissions', { id: 'claude', level: 'commands' })).code, 200);
    assert.equal((await state()).agents[0].level, 'commands');
  });
  it('opens sign-in windows with the account folder set', { skip: process.platform !== 'win32' }, async (t) => {
    const x = setup(t, { git: false });
    const script = path.join(x.home, 'a b.cjs'), out = path.join(x.home, 'out.txt');
    fs.mkdirSync(x.home);
    fs.writeFileSync(script, `require('fs').writeFileSync(${JSON.stringify(out)}, process.env.CODEX_HOME + process.argv[2])`);
    openWindow(process.execPath, [script, 'login'], { ...process.env, CODEX_HOME: 'here-' });
    for (let i = 0; i < 80 && !fs.existsSync(out); i++) await new Promise((r) => setTimeout(r, 100));
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(fs.readFileSync(out, 'utf8'), 'here-login');
  });
});

it('says refused steps in plain words, and leaves ordinary misses out', () => {
  const acts = [], read = makeReader('claude', { cwd: process.cwd(), act: (a) => acts.push([a.kind, a.text]), committed() {} });
  const back = (content) => read(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'x', is_error: true, content }] } }));
  back('Permission for this tool use was denied. It requires approval. What required approval: Claude requested permissions to read from C:\\Program Files, but you haven\'t granted it yet.');
  back('Path does not exist: C:\\x\\.git\\packed-refs. Note: your current working directory is C:\\x.');
  back('Something broke');
  read(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'y', name: 'Grep', input: { pattern: '.', path: 'src' } }] } }));
  assert.deepEqual(acts, [['problem', 'Not allowed here: read from C:\\Program Files. It goes on without it.'], ['problem', 'Something broke'], ['search', '. in src']]);
});
describe('reading agent output', () => {
  const read = (agent, ...msgs) => { const acts = []; let commits = 0; const r = makeReader(agent, { cwd: process.cwd(), act: (a) => acts.push(a), committed: () => commits++ }); msgs.forEach((m) => r(typeof m === 'string' ? m : JSON.stringify(m))); return { acts, commits }; };
  it('unwraps PowerShell', () => {
    assert.equal(plainCommand('"C:\\W\\powershell.exe" -Command \'npm test\''), 'npm test');
    assert.equal(plainCommand('"C:\\W\\powershell.exe" -Command "node -e \\"1\\""'), 'node -e "1"');
    assert.equal(plainCommand('npm test'), 'npm test');
  });
  it('claude edits and commits', () => {
    const use = (id, name, input) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
    const r = read('claude', 'not json', use('1', 'Edit', { file_path: 'src/a.js', old_string: 'x', new_string: 'y' }), use('2', 'mcp__work__commit', {}), { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: '2' }] } }, { type: 'assistant', message: { content: [{ type: 'thinking', thinking: '' }] } });
    assert.deepEqual(r, { acts: [{ kind: 'edit', text: 'src/a.js', detail: '-x\n+y' }], commits: 1 });
  });
  it('codex commands', () => {
    const r = read('codex', { type: 'item.completed', item: { id: 'i', type: 'command_execution', command: 'npm test', aggregated_output: 'ok\n', exit_code: 0 } });
    assert.deepEqual(r.acts, [{ kind: 'command', id: 'i', text: 'npm test', state: 'done', exit: 0, detail: 'ok' }]);
  });
});

it('tells the side chat what happened, and when', () => {
  const t = Date.UTC(2026, 0, 1), at = (min, e) => ({ t: t + min * 60000, ...e });
  const text = progressText([at(0, { type: 'run' }), at(1, { type: 'plan', plan: two }), at(2, { type: 'lane', id: 'a', state: 'working' }), at(3, { type: 'act', lane: 'a', kind: 'edit', text: 'a.txt' }), at(12, { type: 'lane', id: 'a', state: 'done', summary: 'Made it.' }), at(12.5, { type: 'ask', kind: 'merge' })], t + 15 * 60000);
  assert.match(text, /It is now 15 min after that/);
  assert.match(text, /waits for the user to answer a question \(merge\)/);
  assert.match(text, /"do a", by claude: done, from 2 min to 12 min\. [^]*It says: Made it\.[^]*3 min, edit: a\.txt/);
  assert.match(text, /"do b", by codex: not started\. /);
});
it('chooses a port that browsers accept, and tries another when it is taken', async (t) => {
  const one = http.createServer(), two = http.createServer(), three = http.createServer();
  t.after(() => { for (const s of [one, two, three]) s.close(); });
  const taken = await listenAnywhere(one), given = [taken, taken];
  let tries = 0; // in case something else has the next one
  assert.ok(taken >= 20000 && taken < 60000);
  const port = await listenAnywhere(two, () => given.pop() ?? (taken > 40000 ? taken - 10000 : taken + 10000) + tries++);
  assert.ok(port !== taken && two.address().port === port);
  await assert.rejects(listenAnywhere(three, () => taken), /EADDRINUSE/);
  assert.equal(three.listenerCount('error') + three.listenerCount('listening') <= 1, true); // nothing piles up
});
it('finds another port when a whole block is taken', async (t) => {
  const taken = [], home = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-port-')), first = 41000 + Math.floor(Math.random() * 3000);
  const a = createApp({ home, agents: async () => ({}) });
  t.after(() => { a.close(); a.server.close(); for (const s of taken) s.close(); fs.rmSync(home, { recursive: true, force: true }); });
  // A port that cannot be taken here is taken by something else, which is just as good.
  for (let p = first; p < first + 20; p++) await new Promise((r) => { const s = net.createServer((c) => c.destroy()); s.once('error', r); s.listen(p, '127.0.0.1', () => { taken.push(s); r(); }); });
  const { url, already } = await listen(a, first);
  const port = Number(new URL(url).port);
  assert.ok(!already && (port < first || port >= first + 20), url);
  assert.equal((await fetch(url)).status, 200);
});
