import fs from 'node:fs';
import path from 'node:path';
import { run } from './proc.mjs';
import { UserError, git, tryGit } from './git.mjs';

const PLACES = [process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'GitHub CLI', 'gh.exe'), process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'GitHub CLI', 'gh.exe')];
export const findGh = () => [PLACES.find((p) => p && fs.existsSync(p)) ?? 'gh'];
const call = (gh, args, o = {}) => run(gh[0], [...gh.slice(1), ...args], { timeoutMs: 60000, env: { ...process.env, GH_PROMPT_DISABLED: '1' }, ...o });

/** What can be sent, and where. Nothing leaves this computer here. */
export async function githubState(root, gh) {
  const [auth, remote, branch, ahead] = await Promise.all([call(gh, ['auth', 'status']), tryGit(root, 'remote', 'get-url', 'origin'), tryGit(root, 'symbolic-ref', '--short', 'HEAD'), tryGit(root, 'rev-list', '--count', '@{upstream}..HEAD')]);
  const url = remote.code === 0 ? remote.stdout.trim().replace(/\/\/[^/@]*@/, '//') : null;
  return {
    ready: auth.code === 0, problem: auth.code === -1 ? 'missing' : auth.code ? 'signed-out' : null,
    remote: url, github: !url || /github\.com[/:]/i.test(url), branch: branch.stdout.trim(), ahead: ahead.code === 0 ? Number(ahead.stdout) || 0 : 0, name: path.basename(root).replace(/[^\w.-]+/g, '-'),
  };
}

/** The open issues of the project's repository. Only reads. */
export async function openIssues(root, gh) {
  const s = await githubState(root, gh);
  if (!s.ready) throw new UserError(s.problem === 'missing' ? 'Install the GitHub program from https://cli.github.com first, then run: gh auth login' : 'Sign in to GitHub first. Run this in a terminal: gh auth login');
  if (!s.remote || !s.github) throw new UserError('This project is not connected to a GitHub repository.');
  const r = await call(gh, ['issue', 'list', '--state', 'open', '--limit', '50', '--json', 'number,title,body,url,author,labels'], { cwd: root });
  if (r.code !== 0) throw new UserError(`GitHub did not give the issues: ${r.stderr.trim().slice(-300)}`);
  return JSON.parse(r.stdout).map((i) => ({ number: i.number, title: String(i.title), body: String(i.body ?? '').slice(0, 20000), url: i.url, author: i.author?.login ?? '', labels: (i.labels ?? []).map((l) => l.name) }));
}

async function push(root, gh, ref) {
  // Uses the GitHub program's own sign-in, only for github.com. No token passes through here.
  const helper = `!${gh.map((p) => `'${p.replaceAll('\\', '/')}'`).join(' ')} auth git-credential`;
  const r = await run('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'credential.https://github.com.helper=', '-c', `credential.https://github.com.helper=${helper}`, 'push', '-u', 'origin', ref],
    { cwd: root, timeoutMs: 300000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' } });
  if (r.code === 0) return;
  if (/non-fast-forward|fetch first/.test(r.stderr)) throw new UserError('GitHub has newer commits on this branch. Pull them into your project first, then try again.');
  throw new UserError(`GitHub did not accept it: ${r.stderr.trim().replace(/\/\/[^/@\s]*@/g, '//').slice(-600)}`);
}
const webAddress = (url) => { const m = url.match(/github\.com[/:]([^/]+\/[^/]+?)(?:\.git)?\/?$/i); return m ? `https://github.com/${m[1]}` : null; };

/** Send the current branch. Makes a repository first when the project has none. */
export async function pushProject(root, gh, { name, isPublic }) {
  const s = await githubState(root, gh);
  if (!s.remote) {
    if (!/^[\w.-]{1,100}$/.test(name ?? '')) throw new UserError('Use only letters, numbers, dots and dashes in the repository name.');
    const made = await call(gh, ['repo', 'create', name, isPublic ? '--public' : '--private'], { cwd: root });
    if (made.code !== 0) throw new UserError(`GitHub could not make the repository: ${made.stderr.trim().slice(-400)}`);
    const url = made.stdout.trim().split(/\s+/).find((w) => w.startsWith('https://'));
    if (!url) throw new UserError('GitHub made the repository but did not say where it is.');
    await git(root, 'remote', 'add', 'origin', `${url}.git`);
  }
  await push(root, gh, s.branch);
  return { url: webAddress(await git(root, 'remote', 'get-url', 'origin')) };
}

/** Send the unmerged work and open a pull request for it. */
export async function openPullRequest(root, gh, { branch, base, title, body }) {
  await push(root, gh, branch);
  const r = await call(gh, ['pr', 'create', '--head', branch, '--base', base, '--title', title, '--body-file', '-'], { cwd: root, input: body });
  if (r.code !== 0) throw new UserError(`The branch is on GitHub, but the pull request could not be opened: ${r.stderr.trim().slice(-400)}`);
  return { url: r.stdout.trim().split(/\s+/).find((w) => w.startsWith('https://')) ?? null };
}
