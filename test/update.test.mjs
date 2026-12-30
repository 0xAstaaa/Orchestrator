import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { newestCopy, openUpdate, packageCommit } from '../src/update.mjs';
import { setup } from './helpers.mjs';

const HERE = path.join(import.meta.dirname, '..');
const until = async (fn) => { for (let i = 0; i < 2400; i++) { const v = await fn(); if (v) return v; await new Promise((r) => { setTimeout(r, 25); }); } throw new Error('It never happened.'); };
const g = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'core.autocrlf=false', ...a], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
/** Stands in for GitHub: the app itself in a repository, to which new versions can be added. */
function github(t) {
  const x = setup(t, { git: false }), there = path.join(x.home, '..', 'there');
  fs.mkdirSync(x.home, { recursive: true });
  for (const d of ['bin', 'src', 'web']) fs.cpSync(path.join(HERE, d), path.join(there, d), { recursive: true });
  g(there, 'init', '-q', '-b', 'main'); g(there, 'add', '-A'); g(there, 'commit', '-qm', 'First');
  const publish = (file, text, subject) => { fs.appendFileSync(path.join(there, file), text); g(there, 'add', '-A'); g(there, 'commit', '-qm', subject); return g(there, 'rev-parse', 'HEAD'); };
  const clone = () => { const dir = path.join(x.home, '..', 'mine'); g(x.home, 'clone', '-q', there, dir); return dir; };
  /** As npm leaves it: the files without git, and a note of the commit beside them. */
  const pack = (commit = g(there, 'rev-parse', 'HEAD')) => {
    const mods = path.join(x.home, '..', 'node_modules'), dir = path.join(mods, 'agents-orchestrator');
    for (const d of ['bin', 'src', 'web']) fs.cpSync(path.join(there, d), path.join(dir, d), { recursive: true });
    fs.writeFileSync(path.join(mods, '.package-lock.json'), JSON.stringify({ packages: { 'node_modules/agents-orchestrator': { resolved: `git+ssh://git@github.com/me/x.git#${commit}` } } }));
    return dir;
  };
  return { ...x, there, publish, clone, pack };
}

describe('new versions on GitHub', { concurrency: 2 }, () => {
  it('finds and installs them in a clone, but never over changes or broken files', async (t) => {
    const x = github(t), mine = x.clone(), u = openUpdate({ root: mine, home: x.home, everyMs: 0 });
    await u.check();
    assert.equal(u.news(), null);
    x.publish('web/style.css', '\n/* new */\n', 'Nicer colours');
    await u.check();
    assert.deepEqual(u.news(), { count: 1, changes: ['Nicer colours'] });
    assert.ok(!fs.readFileSync(path.join(mine, 'web/style.css'), 'utf8').includes('/* new */')); // only a notice so far
    fs.appendFileSync(path.join(mine, 'web/app.js'), '// mine');
    await assert.rejects(u.fetch(), /changed on this computer/);
    g(mine, 'checkout', '-q', '--', '.');
    await u.fetch();
    assert.ok(fs.readFileSync(path.join(mine, 'web/style.css'), 'utf8').includes('/* new */'));
    assert.deepEqual([u.ready(), u.news()], [true, null]);
    const good = g(mine, 'rev-parse', 'HEAD');
    x.publish('src/server.mjs', '\nthis is broken(\n', 'Oops');
    await u.check();
    await assert.rejects(u.fetch(), /cannot start on this computer/);
    assert.equal(g(mine, 'rev-parse', 'HEAD'), good);
    assert.ok(!fs.readdirSync(x.home).some((f) => f.startsWith('app-')));
    fs.writeFileSync(path.join(mine, 'own.txt'), 'x'); g(mine, 'add', '-A'); g(mine, 'commit', '-qm', 'Own work');
    await u.check();
    assert.equal(u.news(), null); // somebody works on it here
  });
  it('gives an npx copy a new one in the home folder, and uses the newest', async (t) => {
    const x = github(t), old = g(x.there, 'rev-parse', 'HEAD'), mine = x.pack(), u = openUpdate({ root: mine, home: x.home, source: x.there });
    assert.equal(packageCommit(mine), old);
    await u.check();
    assert.deepEqual([u.news(), newestCopy(x.home, mine)], [null, mine]);
    x.publish('web/style.css', '\n/* new */\n', 'Nicer');
    await u.check();
    assert.ok(u.news());
    await u.fetch();
    assert.equal(newestCopy(x.home, mine), path.join(x.home, 'app'));
    x.publish('web/style.css', '\n/* newer */\n', 'Nicest'); // and npx has got that one by itself
    assert.equal(newestCopy(x.home, x.pack()), mine);
  });
  it('stays quiet without internet, or when nobody knows the version', async (t) => {
    const x = github(t), mine = x.pack('unknown'), u = openUpdate({ root: mine, home: x.home, source: x.there });
    x.publish('web/style.css', 'x', 'New');
    await u.check();
    assert.equal(u.news(), null);
    const dir = x.clone(), v = openUpdate({ root: dir, home: x.home });
    g(dir, 'remote', 'set-url', 'origin', path.join(x.home, 'nowhere'));
    await v.check();
    assert.equal(v.news(), null);
  });
  it('does all of it with the running app: notice, download, start, same address', async (t) => {
    const x = github(t), mine = x.clone(), port = 20000 + Math.floor(Math.random() * 40000), url = `http://127.0.0.1:${port}`;
    x.publish('web/style.css', '\n/* new */\n', 'Nicer colours');
    const p = spawn(process.execPath, [path.join(mine, 'bin', 'orchestrate.mjs'), '--no-open', '--port', String(port)], { env: { ...process.env, ORCH_HOME: x.home }, stdio: ['ignore', 'pipe', 'inherit'] }), ended = new Promise((r) => { p.on('close', r); });
    p.stdout.resume();
    t.after(async () => { p.kill(); await ended; });
    const state = () => fetch(`${url}/api/state`).then((r) => r.json()).catch(() => null);
    const before = await until(async () => { const s = await state(); return s?.update && s; });
    assert.deepEqual([before.update.changes, before.update.can], [['Nicer colours'], true]);
    const r = await fetch(`${url}/api/restart`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: url }, body: '{"now":true}' });
    assert.equal(r.status, 200, await r.text());
    await until(async () => { const s = await state(); return s && s.version !== before.version; });
    assert.ok((await (await fetch(`${url}/style.css`)).text()).includes('/* new */'));
  });
});
