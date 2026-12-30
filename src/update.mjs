import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { UserError } from './git.mjs';
import { run } from './proc.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const SOURCE = 'https://github.com/0xAstaaa/Orchestrator.git';
/** The app ends with this code when it wants to be started again. The program that keeps it (bin) does so. */
export const AGAIN = 75;

// No hooks, and never a question on a screen that nobody sees.
const SAFE = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'];
const ENV = () => ({ ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' });
const git = (dir, ...args) => run('git', [...SAFE, ...args], { cwd: dir, env: ENV(), timeoutMs: 180000 });
const isClone = (root) => fs.existsSync(path.join(root, '.git'));
const copyIn = (home) => path.join(home, 'app');

/** The commit a copy without git was made from. npm (and npx) notes it beside the package. Null when nobody knows. */
export function packageCommit(root) {
  try {
    const { packages } = JSON.parse(fs.readFileSync(path.join(root, '..', '.package-lock.json'), 'utf8'));
    return packages[`node_modules/${path.basename(root)}`]?.resolved?.match(/#([0-9a-f]{40})$/)?.[1] ?? null;
  } catch { return null; }
}

/** The copy of the app to run: the one an update has put in the home folder, unless the one started here is newer. */
export function newestCopy(home, root = ROOT) {
  const mine = copyIn(home), own = !isClone(root) && packageCommit(root);
  if (!own || !fs.existsSync(path.join(mine, 'bin', 'orchestrate.mjs'))) return root;
  return spawnSync('git', [...SAFE, 'merge-base', '--is-ancestor', own, 'HEAD'], { cwd: mine, windowsHide: true, timeout: 10000 }).status === 0 ? mine : root;
}

/** Whether the files in a folder can be loaded at all. Half an update must not end the app. */
async function loads(root) {
  const list = ['bin', 'src'].flatMap((d) => { try { return fs.readdirSync(path.join(root, d)).filter((f) => f.endsWith('.mjs')).map((f) => path.join(root, d, f)); } catch { return []; } });
  const load = `await import(${JSON.stringify(pathToFileURL(path.join(root, 'src', 'server.mjs')).href)})`;
  const checks = await Promise.all([...list.map((f) => run(process.execPath, ['--check', f], { timeoutMs: 30000 })), run(process.execPath, ['--input-type=module', '-e', load], { timeoutMs: 30000 })]);
  return checks.every((r) => r.code === 0);
}

/**
 * Notices new versions: files that were changed on this computer since the app started, and new commits on GitHub.
 * Nothing is downloaded into use before the user asks for it.
 */
export function openUpdate({ root = ROOT, home, source = SOURCE, everyMs = 5000 } = {}) {
  const files = () => ['bin', 'src', 'web'].flatMap((d) => { try { return fs.readdirSync(path.join(root, d), { withFileTypes: true }).filter((f) => f.isFile()).map((f) => path.join(root, d, f.name)); } catch { return []; } }).sort();
  const quick = () => files().map((f) => { const s = fs.statSync(f, { throwIfNoEntry: false }); return `${f}:${s?.mtimeMs}:${s?.size}`; }).join('|');
  const full = () => { const h = crypto.createHash('sha256'); for (const f of files()) try { h.update(`${path.basename(f)}\0`).update(fs.readFileSync(f)); } catch { h.update('gone'); } return h.digest('hex').slice(0, 16); };
  const version = full();
  let look = quick(), at = Date.now(), now = version, found = null, fetched = false;

  async function check() {
    if (isClone(root)) {
      if ((await git(root, 'fetch', '-q', '--no-tags')).code !== 0) return; // no internet: it is tried again later
      // Only when everything here is on GitHub too. Somebody who works on the app itself merges by hand.
      if ((await git(root, 'merge-base', '--is-ancestor', 'HEAD', '@{upstream}')).code !== 0) { found = null; return; }
      const r = await git(root, 'log', '--no-merges', '--format=%s', 'HEAD..@{upstream}'), list = r.stdout.trim().split('\n').filter(Boolean);
      found = r.code === 0 && list.length ? { count: list.length, changes: list.slice(0, 12).map((l) => l.slice(0, 140)) } : null;
      return;
    }
    const own = home && packageCommit(root);
    if (!own) return;
    const r = await git(home, 'ls-remote', source, 'HEAD'), there = r.stdout.match(/^[0-9a-f]{40}/)?.[0];
    if (r.code === 0 && there) found = there === own ? null : { changes: [] };
  }
  /** Try the new files in a folder of their own first. Only when they can start do they take the place of the old ones. */
  async function pull(dir) {
    if ((await git(dir, 'status', '--porcelain', '--untracked-files=no')).stdout.trim()) throw new UserError('Files of Orchestrator were changed on this computer, so the update could overwrite your work. Save or undo those changes, then update.');
    if ((await git(dir, 'fetch', '-q', '--no-tags')).code !== 0) throw new UserError('GitHub could not be reached. Try again later.');
    const trial = path.join(home, `app-trial-${process.pid}`);
    try {
      if ((await git(dir, 'worktree', 'add', '-q', '--force', '--detach', trial, '@{upstream}')).code !== 0) throw new UserError('The new version could not be unpacked, so nothing was changed.');
      if (!(await loads(trial))) throw new UserError('The new version cannot start on this computer, so nothing was changed.');
    } finally { await git(dir, 'worktree', 'remove', '--force', trial); }
    const r = await git(dir, 'merge', '-q', '--ff-only', '@{upstream}');
    if (r.code !== 0) throw new UserError('The new version could not be put in place, so nothing was changed.');
  }
  async function download() {
    const mine = copyIn(home), fresh = `${mine}-new-${process.pid}`;
    if (isClone(mine)) { await pull(mine); return; }
    try {
      if ((await git(home, 'clone', '-q', source, fresh)).code !== 0) throw new UserError('GitHub could not be reached. Try again later.');
      if (!(await loads(fresh))) throw new UserError('The new version cannot start on this computer, so nothing was changed.');
      fs.renameSync(fresh, mine);
    } finally { fs.rmSync(fresh, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
  }
  return {
    version,
    check,
    /** What GitHub has that is not here: { count, changes }, or null. */
    news: () => found,
    /** Whether other files wait to be used. */
    ready() {
      if (Date.now() - at >= everyMs) { at = Date.now(); const q = quick(); if (q !== look) { look = q; now = full(); } }
      return now !== version || fetched;
    },
    /** Get the version from GitHub. Afterwards the app has to start again. */
    async fetch() { if (isClone(root)) await pull(root); else await download(); found = null; fetched = true; },
    works: () => loads(root),
  };
}
