import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspectFolder } from '../src/git.mjs';
import { setup, sub, plan, two } from './helpers.mjs';

describe('git', { concurrency: 4 }, () => {
  it('makes one described commit per step on a branch named after agent and task', async (t) => {
    const x = setup(t);
    const r = await x.go(plan(sub('dark-mode', 'claude', ['a.txt'], 'WRITE a.txt 1\nCOMMIT Add the switch | People asked for it.\nWRITE a.txt 2\nCOMMIT Remember the choice | It was lost on reload.'), sub('docs', 'codex', ['b.txt'], 'WRITE b.txt B\nCOMMIT Explain it | Helps newcomers.\nWRITE c.txt left over')));
    assert.equal(r.status, 'merged');
    assert.equal(x.g('log', '--reverse', '--format=%an: %s / %b', 'main~1^2~2..claude-dark-mode').replace(/\n+/g, '\n'), 'Test: Add the switch / People asked for it.\nTest: Remember the choice / It was lost on reload.');
    assert.equal(x.g('log', '--format=%an: %s', '-2', 'codex-docs'), 'Test: do docs\nTest: Explain it');
    assert.deepEqual(x.of('commit').filter((c) => c.lane === 'dark-mode').map((c) => [c.subject, c.body, c.files[0].path]), [['Add the switch', 'People asked for it.', 'a.txt'], ['Remember the choice', 'It was lost on reload.', 'a.txt']]);
    // Agent branches stay; temporary folders and the combined branch go.
    assert.equal(x.g('branch', '--format=%(refname:short)'), 'claude-dark-mode\ncodex-docs\nmain');
    assert.equal(x.g('worktree', 'list').split('\n').length, 1);
    assert.equal(x.g('status', '--porcelain'), '');
  });
  it('keeps every commit in the user’s name, even when an agent changes git’s settings', async (t) => {
    const x = setup(t);
    x.g('config', 'alias.st', 'status');
    const before = x.g('config', '--local', '--list');
    const r = await x.go(plan(sub('a', 'codex', ['a.txt'], 'RENAME agent\nWRITE a.txt A\nCOMMIT One | First.\nWRITE a.txt AA'), sub('b', 'claude', ['b.txt'], 'WRITE b.txt B', ['a'])));
    assert.equal(r.status, 'merged', r.error);
    assert.deepEqual([...new Set(x.g('log', '--all', '--format=%an <%ae>|%cn <%ce>').split('\n'))], ['Test <test@example.com>|Test <test@example.com>']);
    assert.equal(x.g('config', '--local', '--list'), before);
    assert.match(x.of('note').map((e) => e.text).join(), /Codex changed git settings of your project \(user\.name, user\.email, core\.editor\)/);
  });
  it('picks another name when the branch exists', async (t) => {
    const x = setup(t);
    x.g('branch', 'claude-a');
    assert.equal((await x.go(two)).results[0].branch, 'claude-a-2');
  });
  it('starts git by itself, without committing secrets or packages', async (t) => {
    const x = setup(t, { git: false });
    x.write('app.js', '1'); x.write('.env', 'SECRET=1');
    fs.mkdirSync(path.join(x.repo, 'node_modules')); x.write('node_modules/x.js', '1');
    assert.equal((await x.go(two)).status, 'merged');
    assert.deepEqual(x.asked, ['git', 'plan', 'merge']);
    assert.equal(x.g('ls-files'), 'a.txt\napp.js\nb.txt');
    assert.ok(x.has('.env') && x.has('node_modules/x.js') && !x.has('.gitignore'));
  });
  it('works in an empty folder, and asks nothing already agreed', async (t) => {
    const x = setup(t, { git: false });
    assert.equal((await x.go(two, { agreed: 'new' })).status, 'merged');
    assert.deepEqual(x.asked, ['plan', 'merge']);
  });
  it('leaves the folder alone until the plan is accepted', async (t) => {
    const x = setup(t, { git: false });
    assert.equal((await x.go(two, { ask: async (k) => k === 'git' })).status, 'declined');
    assert.ok(!x.has('.git'));
  });
  it('commits unsaved work only after asking', async (t) => {
    const x = setup(t);
    x.write('new.txt', 'x');
    assert.equal((await x.go(two, { ask: async () => false })).status, 'declined');
    assert.equal(x.g('status', '--porcelain'), '?? new.txt');
    assert.equal((await x.go(two)).status, 'merged');
    assert.deepEqual(x.asked, ['git', 'plan', 'merge']);
    assert.deepEqual(x.of('ask').find((e) => e.kind === 'git').changes, ['new.txt']);
    assert.equal(x.g('ls-files'), 'a.txt\nb.txt\nbase.txt\nnew.txt');
  });
  it('does not merge if the project moved on meanwhile', async (t) => {
    const x = setup(t);
    const r = await x.go(two, { ask: async (k) => { if (k === 'merge') x.g('commit', '-q', '--allow-empty', '-m', 'mine'); return true; } });
    assert.equal(r.status, 'kept');
    assert.ok(!x.has('a.txt'));
  });
  it('never overwrites a file edited meanwhile, and can try again', async (t) => {
    const x = setup(t);
    let tries = 0;
    const r = await x.go(two, { ask: async (k) => {
      if (k !== 'merge') return true;
      tries++;
      if (tries === 1) x.write('a.txt', 'MINE');
      else { assert.equal(x.read('a.txt'), 'MINE'); fs.rmSync(path.join(x.repo, 'a.txt')); }
      return true;
    } });
    assert.equal(tries, 2);
    assert.equal(r.status, 'merged');
    assert.equal(x.read('a.txt'), 'A');
  });
  it('never runs hooks an agent wrote', async (t) => {
    const x = setup(t);
    x.g('config', 'core.hooksPath', '.');
    assert.equal((await x.go(plan(sub('a', 'claude', ['.'], 'WRITE pre-commit exit 1\nWRITE post-merge exit 1')))).status, 'merged');
  });
  it('refuses folders that are too broad', async () => {
    for (const d of [os.homedir(), path.dirname(os.homedir()), path.parse(os.homedir()).root]) await assert.rejects(inspectFolder(d), /too broad/);
    await assert.rejects(inspectFolder(path.join(os.tmpdir(), 'no-such-folder')), /no folder/);
  });
});
