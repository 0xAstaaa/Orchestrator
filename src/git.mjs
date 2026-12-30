import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run } from './proc.mjs';

export class UserError extends Error {}

/** Hooks are off: a hook file changed by an agent must never run outside its sandbox. */
export async function tryGit(cwd, ...args) {
  return run('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'gc.auto=0', '-c', 'core.quotePath=false', ...args], { cwd });
}

export async function git(cwd, ...args) {
  const r = await tryGit(cwd, ...args);
  if (r.code !== 0) throw new Error(`git ${args.find((a) => !a.startsWith('-') && !a.includes('=')) ?? ''} failed: ${(r.stderr || r.stdout).trim()}`);
  return r.stdout.trim();
}

/**
 * Every commit belongs to the user: the name from the config, or else the one git already uses.
 * There is no fallback, because a commit must never carry the name of an agent or of this program.
 */
async function identity(cwd, author) {
  if (author) return ['-c', `user.name=${author.name}`, '-c', `user.email=${author.email}`];
  const strict = ['-c', 'user.useConfigOnly=true'];
  if ((await tryGit(cwd, ...strict, 'var', 'GIT_AUTHOR_IDENT')).code === 0) return strict;
  throw new UserError('Git does not know your name yet, and every commit is made in your name. Run git config --global user.name "Your name" and the same for user.email, or set "commits" in the config.');
}
export const checkIdentity = identity;

/** Who the user is right now, as { name, email }. Asked before any agent starts, because an agent can change git's settings. */
export async function whoIsUser(cwd, author) {
  const e = await identityEnv(cwd, author);
  return { name: e.GIT_AUTHOR_NAME, email: e.GIT_AUTHOR_EMAIL };
}

// Copies share the settings of the project they come from, so a change made in one would stay in the user's project.
const GUARDED = /^(user|author|committer|core|commit|gpg|alias|credential|filter|include|includeif)\./;
/** The project's own git settings that nobody but the user may change. */
export async function readSettings(root) {
  const { stdout } = await tryGit(root, 'config', '--local', '--list', '-z');
  const all = new Map();
  for (const line of stdout.split('\0').filter(Boolean)) {
    const at = line.indexOf('\n'), key = at < 0 ? line : line.slice(0, at);
    if (GUARDED.test(key)) all.set(key, [...all.get(key) ?? [], at < 0 ? null : line.slice(at + 1)]);
  }
  return all;
}
/** Put them back as they were. Returns the names of those that had changed. */
export async function restoreSettings(root, before) {
  const now = await readSettings(root), changed = [...new Set([...before.keys(), ...now.keys()])].filter((k) => JSON.stringify(before.get(k)) !== JSON.stringify(now.get(k)));
  for (const k of changed) {
    if (now.has(k)) await tryGit(root, 'config', '--local', '--unset-all', k);
    for (const v of before.get(k) ?? []) await tryGit(root, 'config', '--local', '--add', k, v ?? 'true');
  }
  return changed;
}

/** The same, as environment variables for a program that commits by itself. */
export async function identityEnv(cwd, author) {
  const m = (await git(cwd, ...await identity(cwd, author), 'var', 'GIT_AUTHOR_IDENT')).match(/^(.*) <(.*)> \d+ [+-]\d{4}$/);
  return { GIT_AUTHOR_NAME: m[1], GIT_AUTHOR_EMAIL: m[2], GIT_COMMITTER_NAME: m[1], GIT_COMMITTER_EMAIL: m[2] };
}

/** A commit message without the credit lines that agents like to add for themselves. */
export function cleanMessage(message) {
  return String(message).split('\n').filter((l) => !/^\s*co-authored-by:|^\s*(\W*\s*)?(generated|created|made|written) (with|by) .*(claude|codex|gpt|gemini|kimi|deepseek|qwen|opencode|copilot|cursor|\bai\b)/i.test(l)).join('\n').trim();
}

const same = (a, b) => path.relative(a, b) === '';

/** Folders where "commit everything" would sweep up far more than a project. */
function tooBroad(dir) {
  const home = os.homedir();
  return !path.relative(dir, home).startsWith('..') && path.parse(dir).root === path.parse(home).root
    || path.parse(dir).root === dir
    || ['Desktop', 'Documents', 'Downloads', 'AppData'].some((d) => same(path.join(home, d), dir))
    || /^[a-z]:\\(windows|program files|program files \(x86\)|programdata)(\\|$)/i.test(dir);
}

/** What the tool would have to do before agents can work in this folder. */
export async function inspectFolder(input) {
  const dir = path.resolve(input);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new UserError(`There is no folder at ${dir}.`);
  const top = await tryGit(dir, 'rev-parse', '--show-toplevel');
  if (top.code === -1) throw new UserError('Git is not installed. Get it from https://git-scm.com, then try again.');
  const root = top.code === 0 ? path.resolve(top.stdout.trim()) : dir;
  if (tooBroad(root)) throw new UserError(`${root} is too broad to use as a project. Choose the project's own folder.`);
  if (top.code !== 0) return { root, state: 'new', branch: 'main', changes: [] };
  if ((await tryGit(root, 'rev-parse', '--verify', 'HEAD')).code !== 0) return { root, state: 'empty', branch: (await git(root, 'symbolic-ref', '--short', 'HEAD')), changes: [] };
  const branch = await tryGit(root, 'symbolic-ref', '--short', 'HEAD');
  if (branch.code !== 0) throw new UserError('This project is not on a branch. Switch to one, then try again.');
  const status = (await tryGit(root, 'status', '--porcelain')).stdout.trimEnd();
  const changes = status ? status.split('\n').map((l) => l.slice(3)) : [];
  return { root, state: changes.length ? 'unsaved' : 'ready', branch: branch.stdout.trim(), changes };
}

const KEEP_OUT = ['node_modules/', '.venv/', 'venv/', '__pycache__/', 'dist/', 'build/', 'target/', '.next/', '.env', '.env.*', '!.env.example', '*.pem', '*.key', '*.pfx', '*.log'];

/** Make the folder ready: start git if needed, and commit unsaved work. The caller must have the user's OK. */
export async function prepareFolder(info, author) {
  const { root, state } = info;
  if (state === 'new') await git(root, 'init', '-q', '-b', 'main');
  if (state === 'new' || state === 'empty') {
    // Kept in .git, so no file is added to the project itself.
    const common = path.resolve(root, await git(root, 'rev-parse', '--git-common-dir'));
    fs.mkdirSync(path.join(common, 'info'), { recursive: true });
    fs.appendFileSync(path.join(common, 'info', 'exclude'), `\n# Added by Orchestrator\n${KEEP_OUT.join('\n')}\n`);
  }
  if (state !== 'ready') {
    await git(root, 'add', '-A');
    await git(root, ...await identity(root, author), 'commit', '-q', '--allow-empty', '-m', state === 'unsaved' ? 'Save my changes before the agents start' : 'Start of the project');
  }
  return { root, branch: info.branch, head: await git(root, 'rev-parse', 'HEAD') };
}

/** `name`, or `name-2`, `name-3`... when that branch already exists. */
export async function freeBranch(root, name) {
  for (let i = 1; ; i++) {
    const candidate = i === 1 ? name : `${name}-${i}`;
    if ((await tryGit(root, 'show-ref', '--verify', '--quiet', `refs/heads/${candidate}`)).code !== 0) return candidate;
  }
}

export async function addWorktree(root, dir, branch, from) {
  await git(root, 'worktree', 'add', '-q', '-b', branch, dir, from);
  const link = fs.readFileSync(path.join(dir, '.git'), 'utf8');
  return { dir, branch, base: await git(dir, 'rev-parse', 'HEAD'), link };
}

/** A copy only to look at, without a branch. It is moved to `commit` when it exists already. `keep` are folders that stay. */
export async function lookAt(root, dir, commit, keep = []) {
  if (!fs.existsSync(path.join(dir, '.git'))) { await git(root, 'worktree', 'add', '-q', '--force', '--detach', dir, commit); return; }
  await git(dir, 'checkout', '-q', '--force', '--detach', commit);
  await git(dir, 'clean', '-fdq', ...keep.flatMap((k) => ['-e', k]));
}

/** Open a branch again whose copy was removed. */
export async function reopenWorktree(root, dir, branch) {
  await git(root, 'worktree', 'add', '-q', '--force', dir, branch);
  return { dir, branch, link: fs.readFileSync(path.join(dir, '.git'), 'utf8') };
}

/** Commit everything in an agent's copy. Returns the new commit, or null if nothing changed. */
/** A replaced .git link could point git at settings that run programs. */
export function checkLink(tree) {
  let link;
  try { link = fs.readFileSync(path.join(tree.dir, '.git'), 'utf8'); } catch { /* missing: handled below */ }
  if (link !== tree.link) throw new Error('the agent changed its .git link, so its work was not used');
}
export async function commitAll(tree, message, author) {
  checkLink(tree);
  await git(tree.dir, 'add', '-A');
  // A merge that is being finished is saved even when it changes nothing.
  const merging = (await tryGit(tree.dir, 'rev-parse', '-q', '--verify', 'MERGE_HEAD')).code === 0;
  if (!merging && (await tryGit(tree.dir, 'diff', '--cached', '--quiet')).code === 0) return null;
  await git(tree.dir, ...await identity(tree.dir, author), 'commit', '-q', '-m', cleanMessage(message));
  return git(tree.dir, 'rev-parse', 'HEAD');
}

export async function changedFiles(cwd, from, to) {
  const out = await git(cwd, 'diff', '--numstat', '--no-renames', from, to);
  return out ? out.split('\n').map((l) => { const [add, del, ...f] = l.split('\t'); return { path: f.join('\t'), add: Number(add) || 0, del: Number(del) || 0 }; }) : [];
}

export async function merge(cwd, branch, message, author) {
  return tryGit(cwd, ...await identity(cwd, author), 'merge', '--no-ff', '-q', '-m', message, branch);
}

/** Commits after `from`, oldest first. */
export async function commitsSince(cwd, from) {
  const out = await git(cwd, 'log', '--first-parent', '--reverse', '--format=%H%x1f%s%x1f%b%x1e', `${from}..HEAD`);
  return out.split('\x1e').map((c) => c.trim()).filter(Boolean).map((c) => { const [hash, subject, body] = c.split('\x1f'); return { hash, subject, body: (body ?? '').trim() }; });
}

/**
 * Agents that commit by themselves could still sign as someone else. Write such commits again in the user's name,
 * with the same content and dates. Returns Map(old hash -> new hash), empty when nothing had to change.
 */
export async function ownCommits(tree, author) {
  const who = await identity(tree.dir, author);
  const ident = async (kind) => (await git(tree.dir, ...who, 'var', kind)).replace(/ \d+ [+-]\d{4}$/, '');
  const [me, committer] = [await ident('GIT_AUTHOR_IDENT'), await ident('GIT_COMMITTER_IDENT')];
  const out = await git(tree.dir, 'log', '--reverse', '--topo-order', '--format=%H%x1f%P%x1f%T%x1f%an <%ae>%x1f%cn <%ce>%x1f%ad%x1f%B%x1e', '--date=raw', `${tree.base}..HEAD`);
  const commits = out.split('\x1e').map((c) => c.trim()).filter(Boolean).map((c) => c.split('\x1f'));
  const moved = new Map();
  for (const [hash, parents, content, by, via, date, message] of commits) {
    const kept = parents.split(' ').map((p) => moved.get(p) ?? p);
    const text = cleanMessage(message);
    if (by === me && via === committer && text === message.trim() && kept.join(' ') === parents) continue;
    const r = await run('git', [...who, 'commit-tree', content, ...kept.flatMap((p) => ['-p', p]), '-F', '-'], { cwd: tree.dir, input: `${text || 'Save the work'}\n`, env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });
    if (r.code !== 0) throw new Error(`git commit-tree failed: ${r.stderr.trim()}`);
    moved.set(hash, r.stdout.trim());
  }
  const head = commits.at(-1)?.[0];
  if (moved.has(head)) await git(tree.dir, 'update-ref', 'HEAD', moved.get(head));
  return moved;
}

/** Files that still have the marks git leaves where two versions clash. */
export function clashMarks(dir, files) {
  return files.filter((f) => { try { return /^(<{7}|>{7}) /m.test(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { return false; } });
}
