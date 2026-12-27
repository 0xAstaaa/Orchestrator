import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { undoMerge } from '../src/orchestrate.mjs';
import { quickScan } from '../src/safety.mjs';
import { openTemplates } from '../src/templates.mjs';
import { setup, plan, sub } from './helpers.mjs';

const until = async (fn) => { for (let i = 0; i < 600; i++) { const v = await fn(); if (v) return v; await new Promise((r) => { setTimeout(r, 50); }); } throw new Error('It never happened.'); };
const release = (x, name = 'go') => fs.writeFileSync(path.join(x.home, 'runs', x.events[0].runId, name), '');

describe('another agent at a usage limit', { concurrency: 3 }, () => {
  it('goes on by itself, from the last commit', async (t) => {
    const x = setup(t);
    const r = await x.go(plan(sub('a', 'claude', ['.'], 'WRITE a.txt A\nCOMMIT First half | Before.\nLIMIT claude\nWRITE b.txt B')), { autoSwitch: true });
    assert.equal(r.status, 'merged', r.error);
    assert.deepEqual(x.asked, ['plan', 'merge']);
    const [h] = x.of('handover');
    assert.deepEqual([h.lane, h.agent, h.limitOf], ['a', 'codex', 'claude']);
    assert.ok(x.has('a.txt') && x.has('b.txt'));
  });
  it('asks once when nobody is left', async (t) => {
    const x = setup(t);
    const r = await x.go(plan(sub('a', 'claude', ['.'], 'LIMIT claude\nLIMIT codex\nWRITE b.txt B')), { autoSwitch: true, ask: async (k, _, e) => { x.asked.push(k); if (k === 'limit') assert.deepEqual(e.others, []); return k !== 'limit'; } });
    assert.equal(r.status, 'failed');
    assert.deepEqual(x.asked, ['plan', 'limit']);
    assert.equal(x.of('handover').length, 1);
  });
  it('still asks when it is switched off', async (t) => {
    const x = setup(t);
    await x.go(plan(sub('a', 'claude', ['.'], 'LIMIT claude\nWRITE b.txt B')), { ask: async (k) => { x.asked.push(k); return k === 'limit' ? 'other' : true; } });
    assert.deepEqual(x.asked, ['plan', 'limit', 'merge']);
  });
});

describe('merging finished parts early', { concurrency: 3 }, () => {
  const KEY = `ghp_${'a1B2'.repeat(9)}`;
  /** One part is done, the other waits for `go`. */
  const half = async (x, o = {}, first = 'WRITE a.txt A') => {
    const control = {}, end = x.go(plan(sub('a', 'claude', ['a.txt'], first), sub('b', 'codex', ['b.txt'], 'WAIT ../go\nWRITE b.txt B')), { control, ...o });
    end.catch(() => {});
    await until(() => x.of('ready').at(-1)?.parts.length);
    return { control, end };
  };
  it('puts them in the project while others work, and takes everything out again together', async (t) => {
    const x = setup(t), { control, end } = await half(x);
    assert.deepEqual((await control.mergeEarly()).parts, [{ id: 'a', title: 'do a' }]);
    assert.ok(x.has('a.txt') && !x.has('b.txt'));
    assert.deepEqual(x.of('ready').at(-1).parts, []);
    await assert.rejects(control.mergeEarly(), /No other part/);
    release(x);
    const r = await end;
    assert.equal(r.status, 'merged', r.error);
    assert.ok(x.has('b.txt'));
    assert.deepEqual(x.of('changes').at(-1).files.map((f) => f.path), ['b.txt']);
    await assert.rejects(control.mergeEarly(), /only while agents/);
    await undoMerge(r.runId, x.home);
    assert.ok(!x.has('a.txt') && !x.has('b.txt') && x.has('base.txt'));
  });
  it('survives a stop, and can be undone then or after going on', async (t) => {
    for (const again of [false, true]) {
      const x = setup(t), stop = new AbortController(), { control, end } = await half(x, { signal: stop.signal, options: {} });
      await control.mergeEarly();
      stop.abort();
      const r = await end;
      assert.equal(r.status, 'stopped');
      if (again) {
        x.write('mine.txt', 'mine'); x.g('add', '-A'); x.g('commit', '-qm', 'mine'); // what the user does meanwhile stays
        release(x);
        const next = await x.go([], { resume: true, runId: r.runId, options: {} });
        assert.equal(next.status, 'merged', next.error);
        assert.ok(x.has('b.txt'));
      }
      await undoMerge(r.runId, x.home);
      assert.ok(!x.has('a.txt') && !x.has('b.txt'));
      assert.equal(x.has('mine.txt'), again);
    }
  });
  it('does not touch a project that changed meanwhile', async (t) => {
    const x = setup(t), { control, end } = await half(x);
    x.write('a.txt', 'my own, not saved');
    await assert.rejects(control.mergeEarly(), /unsaved changes/);
    assert.equal(x.read('a.txt'), 'my own, not saved');
    fs.rmSync(path.join(x.repo, 'a.txt'));
    x.write('mine.txt', 'mine'); x.g('add', '-A'); x.g('commit', '-qm', 'mine');
    await assert.rejects(control.mergeEarly(), /New commits/);
    assert.ok(!x.has('a.txt'));
    release(x);
    assert.equal((await end).status, 'kept');
  });
  it('asks again before a key goes in, and still tells of it at the end', async (t) => {
    const x = setup(t), { control, end } = await half(x, { security: true }, `WRITE a.txt ${KEY}`);
    const { keys } = await control.mergeEarly();
    assert.deepEqual([keys.length, keys[0].file, x.has('a.txt')], [1, 'a.txt', false]);
    assert.ok(!JSON.stringify(keys).includes(KEY));
    await control.mergeEarly(true);
    assert.ok(x.has('a.txt'));
    release(x);
    await end;
    assert.equal(x.of('safety').at(-1).found[0].file, 'a.txt');
    assert.ok(x.of('changes').at(-1).warnings.some((w) => /password or key/.test(w)));
  });
  it('ends without a question when everything went in already', async (t) => {
    const x = setup(t), control = {};
    // The second part finds nothing to change, so nothing is left at the end.
    const end = x.go(plan(sub('a', 'claude', ['a.txt'], 'WRITE a.txt A'), sub('b', 'codex', ['b.txt'], 'WAIT ../go')), { control });
    await until(() => x.of('ready').at(-1)?.parts.length);
    await control.mergeEarly();
    release(x);
    const r = await end;
    assert.equal(r.status, 'merged', r.error);
    assert.deepEqual(x.asked, ['plan']);
    await undoMerge(r.runId, x.home);
    assert.ok(!x.has('a.txt'));
  });
  it('leaves out work after which the build is broken', async (t) => {
    const x = setup(t), control = {};
    const p = { ...plan(sub('a', 'claude', ['a.txt'], 'WRITE a.txt A'), sub('b', 'codex', ['b.txt'], 'WAIT ../go\nWRITE b.txt B', ['a'])), check_command: 'node -e "process.exit(1)"' };
    const end = x.go(p, { control, findTests: true });
    await until(() => x.of('check').some((e) => e.state === 'failed'));
    await until(() => x.of('lane').some((e) => e.id === 'b' && e.state === 'working'));
    await assert.rejects(control.mergeEarly(), /No other part/);
    release(x);
    await end;
  });
});

describe('the quick security check', { concurrency: 3 }, () => {
  const diff = (file, ...lines) => `diff --git a/${file} b/${file}\n--- /dev/null\n+++ b/${file}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join('\n')}\n`;
  const kinds = (d) => quickScan(d).map((x) => `${x.kind} ${x.file}:${x.line}`);
  it('finds keys, unsafe code and new packages', () => {
    assert.deepEqual(kinds(diff('a.js', 'const a = 1;', "const password = 'hunter2hunter2';", 'box.innerHTML = name;', 'exec(`rm ${file}`);')), ['key a.js:2', 'code a.js:3', 'code a.js:4']);
    assert.deepEqual(kinds(diff('.env', 'A=1')), ['key .env:1']);
    assert.deepEqual(kinds(diff('b.py', 'subprocess.run(cmd, shell=True)', 'db.execute(f"SELECT name FROM users WHERE id = {uid}")')), ['code b.py:1', 'code b.py:2']);
    assert.deepEqual(quickScan(diff('package.json', '{', '  "name": "x",', '  "dependencies": {', '    "left-pad": "1.0.0"', '  },', '  "main": "a.js"', '}')).map((x) => x.text), ['left-pad']);
    assert.deepEqual(quickScan(diff('Cargo.toml', '[package]', 'name = "x"', '[dependencies]', 'serde = "1"')).map((x) => x.text), ['serde']);
  });
  it('stays quiet about what is harmless', () => {
    assert.deepEqual(kinds(diff('a.js', "const password = 'your-password-1';", "box.innerHTML = '';", 'const token = process.env.API_TOKEN;', '// eval(x) is bad', 'regex.exec(text);')), []);
    assert.deepEqual(kinds(diff('.env.example', 'KEY=')), []);
    assert.deepEqual(kinds(diff('package-lock.json', '"password": "abcdefghijk123"')), []);
    assert.deepEqual(kinds('diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1,2 +1,1 @@\n-eval(x)\n ok\n'), []); // taken out, not put in
  });
  it('keeps a task from being merged without a question', async (t) => {
    for (const [text, warning] of [['risky', /found something/], ['SECURITYFAILS', /not completed/], ['fine', null]]) {
      const x = setup(t);
      const r = await x.go(plan(sub('a', 'claude', ['a.txt'], `WRITE a.txt ${text}`)), { security: true, autoMerge: true, test: 'node -e ""', yes: true });
      assert.equal(r.status, 'merged', r.error);
      assert.deepEqual(x.asked, warning ? ['merge'] : [], text);
      if (warning) assert.ok(x.of('changes').at(-1).warnings.some((w) => warning.test(w)), text); else assert.deepEqual(x.of('changes').at(-1).warnings, []);
    }
  });
});

it('keeps templates, one for each name', (t) => {
  const x = setup(t, { git: false }), list = openTemplates(x.home);
  list.add('Fix bugs', 'Find bugs', { fix: true });
  const { id } = list.add('fix  BUGS', 'Find more bugs', {});
  assert.deepEqual(list.list().map((l) => [l.name, l.task]), [['fix BUGS', 'Find more bugs']]);
  assert.throws(() => list.add('', 'x', {}), /name/);
  assert.throws(() => list.add('x', ' ', {}), /Describe/);
  list.remove(id);
  assert.deepEqual(list.list(), []);
});
