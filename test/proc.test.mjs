import { spawn } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import { run, killAll, killLeftovers } from '../src/proc.mjs';

test('killAll stops a program and the programs it started', async () => {
  const child = "const c=require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},30000)']);console.log(c.pid);setTimeout(()=>{},30000)";
  const done = run(process.execPath, ['-e', child]);
  await new Promise((r) => setTimeout(r, 1500));
  killAll();
  const r = await done;
  assert.ok(r.ms < 15000);
  const pid = Number(r.stdout);
  assert.ok(pid > 0);
  await new Promise((r) => setTimeout(r, 300));
  assert.throws(() => process.kill(pid, 0), /ESRCH/);
});

test('ends only the programs of the given run', { skip: process.platform !== 'win32' }, async (t) => {
  const start = (id) => { const p = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)', `C:\\x\\runs\\${id}\\a`], { detached: true, stdio: 'ignore' }); t.after(() => p.kill()); return p; };
  const mine = start('20260101-0000-aaaa'), other = start('20260101-0000-bbbb');
  const gone = new Promise((resolve) => { mine.on('exit', resolve); });
  await new Promise((r) => { setTimeout(r, 500); });
  await killLeftovers('20260101-0000-aaaa');
  await gone;
  assert.equal(other.exitCode, null);
});
