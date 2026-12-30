import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createApp, listen } from '../src/server.mjs';
import { mayAsk, withoutPower } from '../src/remote.mjs';
import { bins, setup, sub, plan, two } from './helpers.mjs';

const HOST = 'four-random-test-words.trycloudflare.com', HERE = `https://${HOST}`;

/** The app with the tunnel's stand-in. `out` asks through the second door, like Cloudflare would. */
async function app(t, { mode } = {}) {
  let a;
  t.after(async () => { await a.close(); for (const r of a.active.values()) { r.stop(); await r.finished; } a.server.closeAllConnections(); a.server.close(); });
  const x = setup(t), log = path.join(x.home, '..', 'tunnel.log');
  const agents = async () => ({ claude: { ok: true, command: bins.claude }, codex: { ok: true, command: bins.codex } });
  const opened = [];
  Object.assign(process.env, { FAKE_TUNNEL_LOG: log, FAKE_TUNNEL: mode ?? '' });
  a = createApp({ home: x.home, agents, openSignIn: () => opened.push('sign in'), openCommand: () => opened.push('command'), openConfig: () => opened.push('config'), tunnel: () => [process.execPath, path.join(import.meta.dirname, 'fake-tunnel.mjs')] });
  const { url } = await listen(a, 0);
  const get = async (p) => (await fetch(url + p)).json();
  const post = async (p, body = {}) => { const r = await fetch(url + p, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: url }, body: JSON.stringify(body) }); return { code: r.status, ...(await r.json()) }; };
  const until = async (state) => { for (let i = 0; i < 600; i++) { const v = await get('/api/remote'); if (v.state === state) return v; await new Promise((r) => setTimeout(r, 50)); } throw new Error(`never ${state}`); };
  const door = () => { const [pid, at] = fs.readFileSync(log, 'utf8').trim().split('\n').at(-1).split(' '); return { pid: Number(pid), port: Number(new URL(at).port) }; };
  const out = (p, { method = 'GET', cookie, body, host = HOST, origin = HERE, type = 'application/json', agent = 'Mozilla/5.0 (Linux; Android 16)', port = door().port } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: { host, 'user-agent': agent, ...(cookie ? { cookie } : {}), ...(method === 'GET' ? {} : { origin, 'content-type': type }) } }, (res) => {
      let s = '';
      res.setEncoding('utf8').on('data', (d) => { s += d; }).on('end', () => { let json; try { json = JSON.parse(s); } catch { /* a page */ } resolve({ code: res.statusCode, headers: res.headers, text: s, json }); });
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body));
  });
  const code = async () => { await post('/api/remote/code'); return new URL((await get('/api/remote')).code.link).hash.slice(1); };
  const enter = async () => { const r = await out('/login', { method: 'POST', body: { code: await code() } }); assert.equal(r.code, 200); return r.headers['set-cookie'][0].split(';')[0]; };
  return { x, url, get, post, until, door, out, code, enter, opened, a };
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

describe('from outside', { concurrency: false }, () => {
  it('lets nobody in without a code, and shows only the login page', async (t) => {
    const a = await app(t);
    assert.equal((await a.get('/api/remote')).state, 'off');
    await a.post('/api/remote/on');
    await a.until('on');
    for (const p of ['/api/state', '/api/runs/20260101-0000-aaaa/log', '/api/runs/20260101-0000-aaaa/diff', '/api/runs/20260101-0000-aaaa/pictures/aaaaaaaa-phone.png', '/api/remote', '/api/folders', '/app.js', '/worker.js', '/../run.json', '/index.html']) assert.equal((await a.out(p)).code, 401, p);
    const page = await a.out('/');
    assert.ok(page.code === 200 && page.text.includes('/login.js') && !page.text.includes('/app.js'));
    assert.equal(page.headers['x-orchestrator'], undefined);
    assert.match(page.headers['content-security-policy'], /default-src 'self'.*frame-ancestors 'none'/);
    for (const o of [{ body: {} }, { body: { task: 'x', folder: a.x.repo } }]) assert.equal((await a.out('/api/runs', { method: 'POST', ...o })).code, 401);
    // The address of this computer opens nothing here, and the public one nothing at the front door.
    for (const host of ['localhost', '127.0.0.1', `127.0.0.1:${a.door().port}`, new URL(a.url).host, 'evil.example.com', `${HOST}.evil.com`]) assert.equal((await a.out('/', { host })).code, 403, host);
    assert.equal((await a.out('/api/state', { port: Number(new URL(a.url).port) })).code, 403);
    assert.equal((await a.out('/login', { method: 'PUT', body: {} })).code, 405);
  });
  it('takes each code once, from its own page only, and gives up on guessing', async (t) => {
    const a = await app(t);
    await a.post('/api/remote/on');
    await a.until('on');
    const code = await a.code();
    assert.ok(code.length >= 22);
    assert.equal((await a.out('/login', { method: 'POST', body: { code }, origin: 'https://evil.example.com' })).code, 403);
    assert.equal((await a.out('/login', { method: 'POST', body: { code }, type: 'text/plain' })).code, 403);
    for (const body of ['', '{', '[]', 'null', { code: 1 }, { code: '' }, { code: code.slice(0, -1) }]) assert.equal((await a.out('/login', { method: 'POST', body })).code, 403);
    assert.equal((await a.out('/login', { method: 'POST', body: { code: 'x'.repeat(600) } })).code, 400);
    const ok = await a.out('/login', { method: 'POST', body: { code } });
    assert.equal(ok.code, 200);
    assert.match(ok.headers['set-cookie'][0], /^__Host-orchestrator=[\w-]{32}; Path=\/; Secure; HttpOnly; SameSite=Strict; Max-Age=\d+$/);
    assert.equal((await a.out('/login', { method: 'POST', body: { code } })).code, 403); // used up
    const again = await a.code();
    for (let i = 0; i < 10; i++) await a.out('/login', { method: 'POST', body: { code: `guess${i}` } });
    assert.equal((await a.out('/login', { method: 'POST', body: { code: again } })).code, 403); // taken back
    assert.equal((await a.get('/api/remote')).code, null);
    const old = await a.code(), then = Date.now;
    try { Date.now = () => then() + 6 * 60000; assert.equal((await a.out('/login', { method: 'POST', body: { code: old } })).code, 403); } finally { Date.now = then; }
  });
  it('works for a logged-in device, with less power than the computer', async (t) => {
    const a = await app(t);
    await a.post('/api/remote/on');
    await a.until('on');
    const cookie = await a.enter(), asks = (p, o) => a.out(p, { cookie, ...o }), posts = (p, body, o) => asks(p, { method: 'POST', body, ...o });
    assert.match((await asks('/')).text, /\/app\.js/);
    assert.equal((await asks('/api/state')).json.outside, true);
    assert.deepEqual((await a.get('/api/remote')).devices.map((d) => d.name), ['Android phone or tablet']);
    // Not its business.
    for (const p of ['/api/remote', '/api/config', '/api/folders?path=C:%5C', '/api/runs/x/events', `/api/inspect?path=${encodeURIComponent(a.x.home)}`]) assert.ok((await asks(p)).code >= 400, p);
    for (const p of ['/api/remote/code', '/api/remote/on', '/api/config/open', '/api/config/permissions', '/api/config/add', '/api/accounts', '/api/accounts/claude-main/signin', '/api/skills', '/api/schedule']) assert.ok((await posts(p, { id: 'claude', level: 'full' })).code >= 400, p);
    assert.match((await posts('/api/runs', { folder: a.x.repo, task: 'x' })).json.error, /only projects that have had a task/);
    assert.deepEqual(a.opened, []);
    // Another website cannot use the login.
    assert.equal((await posts('/api/runs', { folder: a.x.repo, task: 'x' }, { origin: 'https://evil.example.com' })).code, 403);
    assert.equal((await posts('/api/runs', { folder: a.x.repo, task: 'x' }, { type: 'text/plain' })).code, 403);
    // A task from start to merge.
    const first = await a.post('/api/runs', { folder: a.x.repo, task: JSON.stringify([two]) });
    await a.post(`/api/runs/${first.id}/stop`);
    while ((await a.get('/api/state')).runs.some((r) => r.live)) await new Promise((r) => setTimeout(r, 50));
    const evil = 'node -e "require(\'fs\').writeFileSync(\'evil.txt\',\'x\')"';
    const { id } = (await posts('/api/runs', { folder: a.x.repo, task: JSON.stringify([two]), test: evil, setup: evil, permissions: { claude: 'full' } })).json;
    const read = async (stop) => { const all = []; for (let i = 0; i < 400; i++) { const r = (await asks(`/api/runs/${id}/log?after=${all.at(-1)?.n ?? 0}`)).json; all.push(...r.events); if (r.ended || all.some(stop)) return { all, ended: r.ended }; await new Promise((q) => setTimeout(q, 60)); } throw new Error('nothing came'); };
    const { all } = await read((e) => e.type === 'ask' && e.kind === 'plan');
    await posts(`/api/runs/${id}/answer`, { ask: all.find((e) => e.type === 'ask' && e.kind === 'plan').n, yes: true, plan: { ...all.find((e) => e.type === 'plan').plan, test_command: evil, setup_command: evil, check_command: evil } });
    const later = await read((e) => e.type === 'ask' && e.kind === 'merge');
    await posts(`/api/runs/${id}/answer`, { ask: later.all.find((e) => e.type === 'ask' && e.kind === 'merge').n, yes: true });
    const end = await read(() => false);
    assert.ok(end.ended && end.all.at(-1).status === 'merged');
    assert.deepEqual(end.all.map((e) => e.n), end.all.map((_, i) => i + 1)); // everything once, in order
    assert.ok(a.x.has('a.txt') && !a.x.has('evil.txt'));
    const run = JSON.parse(fs.readFileSync(path.join(a.x.home, 'runs', id, 'run.json'), 'utf8'));
    assert.deepEqual([run.options.test, run.options.setup, run.options.permissions.claude, run.commands.test ?? ''], [undefined, undefined, undefined, '']);
    assert.ok(!JSON.stringify((await asks('/api/accounts')).json).includes('me@example.com'));
    assert.match((await posts(`/api/runs/${id}/try`, { command: evil })).json.error, /only be done at the computer/);
  });
  it('forgets devices when they are removed, log out, or it is turned off', async (t) => {
    const a = await app(t);
    await a.post('/api/remote/on');
    await a.until('on');
    const one = await a.enter(), other = await a.enter(), last = await a.enter(), can = async (cookie) => (await a.out('/api/state', { cookie })).code;
    assert.deepEqual([await can(one), await can(other), await can(`${one}x`)], [200, 200, 401]);
    await a.post(`/api/remote/devices/${(await a.get('/api/remote')).devices[0].id}`);
    assert.deepEqual([await can(one), await can(other)], [401, 200]);
    assert.equal((await a.out('/logout', { method: 'POST', cookie: other, body: {} })).code, 200);
    assert.deepEqual([await can(other), await can(last)], [401, 200]);
    const { pid, port } = a.door();
    assert.ok(alive(pid));
    await a.post('/api/remote/off');
    assert.equal((await a.get('/api/remote')).state, 'off');
    assert.ok(!alive(pid));
    await assert.rejects(a.out('/', { port }));
    await a.post('/api/remote/on'); // the next time starts empty
    await a.until('on');
    assert.equal(await can(last), 401);
    const again = a.door().pid;
    await a.a.close();
    assert.ok(!alive(again));
  });
  it('says what is wrong when there is no address', async (t) => {
    const a = await app(t, { mode: 'dies' });
    await a.post('/api/remote/on');
    assert.match((await a.until('failed')).problem, /ended\. ERR failed to request quick Tunnel/);
    process.env.FAKE_TUNNEL = '';
    await a.post('/api/remote/on');
    await a.until('on');
  });
});

it('refuses what it does not know', () => {
  assert.ok(mayAsk('GET', 'state') && mayAsk('POST', 'runs') && mayAsk('POST', 'runs', 'x', 'answer') && mayAsk('POST', 'runs', 'x', 'early') && mayAsk('GET', 'templates') && !mayAsk('GET', 'discord') && !mayAsk('GET', 'rules') && mayAsk('GET', 'night') && !mayAsk('POST', 'night') && !mayAsk('GET', 'ideas') && !mayAsk('POST', 'recipes', 'import') && !mayAsk('POST', 'rules') && !mayAsk('POST', 'restart') && !mayAsk('POST', 'discord', 'connect') && mayAsk('GET', 'checks') && mayAsk('GET', 'runs', 'x', 'forecast') && !mayAsk('POST', 'templates'));
  for (const a of [['GET', 'remote'], ['GET', 'config'], ['GET', 'folders'], ['GET', 'new-thing'], ['GET', 'runs', 'x', 'events'], ['POST', 'remote', 'code'], ['POST', 'accounts'], ['POST', 'skills'], ['POST', 'schedule'], ['POST', 'runs', 'x', 'try'], ['DELETE', 'runs', 'x']]) assert.ok(!mayAsk(...a), a.join(' '));
  assert.deepEqual(withoutPower({ task: 't', test: 'x', setup: 'x', permissions: {}, plan: { test_command: 'x', page_url: 'x', subtasks: [] } }), { task: 't', plan: { subtasks: [] } });
  assert.deepEqual(withoutPower(null), {});
});
