import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { orchestrate } from '../src/orchestrate.mjs';

const fake = path.join(import.meta.dirname, 'fake-agent.mjs');
export const bins = { claude: [process.execPath, fake, 'claude'], codex: [process.execPath, fake, 'codex'] };
export const sub = (id, agent, files, prompt, depends_on = []) => ({ id, title: `do ${id}`, agent, prompt, files, depends_on });
export const plan = (...subtasks) => ({ rewritten_task: 'goal', reasoning: 'because', subtasks });
export const two = plan(sub('a', 'claude', ['a.txt'], 'WRITE a.txt A'), sub('b', 'codex', ['b.txt'], 'WRITE b.txt B'));

export function setup(t, { git = true } = {}) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'orch-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const repo = path.join(dir, 'repo'), home = path.join(dir, 'home');
  fs.mkdirSync(repo);
  const g = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const write = (f, s) => fs.writeFileSync(path.join(repo, f), s);
  if (git) {
    g('init', '-q', '-b', 'main'); g('config', 'user.name', 'Test'); g('config', 'user.email', 'test@example.com');
    write('base.txt', 'base\n'); g('add', '-A'); g('commit', '-qm', 'base');
  }
  const events = [], asked = [];
  const go = (plans, o = {}) => orchestrate({
    task: JSON.stringify([plans].flat()), repo, home, bins, emit: (e) => events.push(e), ask: async (kind) => { asked.push(kind); return true; }, ...o,
  });
  const of = (type) => events.filter((e) => e.type === type);
  return { repo, home, g, go, write, events, asked, of, has: (f) => fs.existsSync(path.join(repo, f)), read: (f) => fs.readFileSync(path.join(repo, f), 'utf8').trim() };
}
