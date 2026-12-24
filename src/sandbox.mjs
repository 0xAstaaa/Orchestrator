import fs from 'node:fs';
import path from 'node:path';
import { run } from './proc.mjs';
import { git, tryGit } from './git.mjs';

/** The image that docker/Dockerfile makes. Another one can be named in the config. */
export const IMAGE = 'orchestrator-agents';
const imageOf = (def) => def.sandbox?.image ?? IMAGE;
const programOf = (def) => path.basename(def.command).replace(/\.(exe|cmd)$/i, '');
const places = () => [process.env.ORCH_DOCKER_BIN, process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Docker', 'Docker', 'resources', 'bin', 'docker.exe'), '/usr/local/bin/docker', '/usr/bin/docker'];
/** ORCH_DOCKER_BIN may name a script for Node, which the tests use. */
export function dockerCommand() {
  const found = places().find((p) => p && fs.existsSync(p)) ?? 'docker';
  return /\.mjs$/.test(found) ? [process.execPath, found] : [found];
}

// Each agent keeps its sign-in in a Docker volume of its own, so it never sees the user's real home folder.
const home = (def) => ['-e', 'HOME=/home/agent', '-v', `orchestrator-${def.id}:/home/agent`];
const asUser = () => (process.platform === 'linux' ? ['--user', `${process.getuid()}:${process.getgid()}`] : []);

/** Whether an agent's container can run: { command } to start its program with, or { problem }. */
export async function sandboxState(def) {
  const docker = dockerCommand();
  const r = await run(docker[0], [...docker.slice(1), 'image', 'inspect', '--format', 'ok', imageOf(def)], { timeoutMs: 15000 });
  if (r.code === 0) return { command: [...docker, 'run', '--rm', '-i', ...home(def), imageOf(def), programOf(def)] };
  if (r.code === -1) return { problem: 'Docker is not installed' };
  if (/no such image/i.test(r.stderr)) return { problem: `the Docker image ${imageOf(def)} is missing${imageOf(def) === IMAGE ? `. Make it once with: docker build -t orchestrator-agents "${path.join(import.meta.dirname, '..', 'docker')}"` : ''}` };
  return { problem: 'Docker is not running' };
}
/** Sign in inside the container, in a window the user types in. Programs without a sign-in command just start. */
export const sandboxLogin = (command, def) => [...command.map((a) => (a === '-i' ? '-it' : a)), ...def.login ?? []];

const quote = (word) => `'${String(word).replaceAll("'", "'\\''")}'`;
const slash = (p) => path.resolve(p).replaceAll('\\', '/');

/**
 * Run one agent in a container that sees only a separate copy of its part, and bring its commits back.
 * Without `tree` it sees the folder read-only.
 */
export async function runInSandbox(def, { args, words, usesFile, cwd, tree, readable, workDir, name, identity, env, committed, inbox, ...rest }) {
  const docker = dockerCommand(), box = path.join(workDir, `${name}.box`), id = `orch-${path.basename(workDir)}-${name}`.replace(/[^\w.-]/g, '-');
  fs.mkdirSync(path.join(box, 'hooks'), { recursive: true });
  let place = cwd;
  if (tree) {
    // A copy with its own history: the project's git folder stays outside.
    place = path.join(workDir, `${name}.copy`);
    fs.rmSync(place, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    await git(workDir, 'clone', '-q', '--no-hardlinks', '-c', 'core.autocrlf=false', tree.dir, place);
  }
  const shared = readable.map((dir, i) => [slash(dir), `/shared/${i}`]);
  const inside = (text) => shared.reduce((t, [from, to]) => t.replaceAll(from, to), text);
  fs.writeFileSync(path.join(box, 'prompt.md'), inside(words));
  // Hooks run in the container, where only a shell is certain.
  fs.writeFileSync(path.join(box, 'hooks', 'post-commit'), '#!/bin/sh\n[ -s /orch/message ] && echo "The user sent you this message. Follow it, also where it differs from your instructions:" && cat /orch/message && : > /orch/message\nexit 0\n', { mode: 0o755 });
  const line = [programOf(def), ...args.map((a) => a.replaceAll('{promptFile}', '/orch/prompt.md').replaceAll('{prompt}', () => inside(words)).replaceAll('{folder}', '/work'))].map(quote).join(' ');
  fs.writeFileSync(path.join(box, 'start.sh'), `cd /work\n${line} < ${usesFile ? '/dev/null' : '/orch/prompt.md'}\ncode=$?\n${tree ? 'git add -A && { git diff --cached --quiet || git commit -q -m "Save the rest of the work"; }\n' : ''}exit $code\n`);

  const settings = { ...identity, ...env, GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/orch/hooks', GIT_CONFIG_KEY_1: 'safe.directory', GIT_CONFIG_VALUE_1: '*' };
  // Values travel in the environment, not in the command line, where other programs could read them.
  const words2 = ['run', '--rm', '-i', '--name', id, ...asUser(), ...home(def), ...Object.keys(settings).flatMap((k) => ['-e', k]),
    '-v', `${place}:/work${tree ? '' : ':ro'}`, '-v', `${box}:/orch`, ...shared.flatMap(([from, to]) => ['-v', `${from}:${to}:ro`]), '-w', '/work', imageOf(def), 'sh', '/orch/start.sh'];
  const pull = async () => {
    // Hand over a waiting message, then take in what was committed. Nothing from the copy is executed here.
    if (inbox && fs.existsSync(inbox)) {
      const texts = fs.readFileSync(inbox, 'utf8').split('\n').filter(Boolean).map((l) => `- ${JSON.parse(l)}`);
      fs.appendFileSync(path.join(box, 'message'), `${texts.join('\n')}\n`);
      fs.rmSync(inbox, { force: true });
    }
    const got = await tryGit(tree.dir, 'fetch', '-q', '--no-tags', place, 'HEAD');
    if (got.code === 0 && (await git(tree.dir, 'rev-parse', 'FETCH_HEAD')) !== (await git(tree.dir, 'rev-parse', 'HEAD'))) await git(tree.dir, 'reset', '-q', '--hard', 'FETCH_HEAD');
    committed();
  };
  let busy = Promise.resolve();
  const timer = tree && setInterval(() => { busy = busy.then(pull).catch(() => {}); }, 3000);
  const r = await run(docker[0], [...docker.slice(1), ...words2], { ...rest, env: { ...process.env, ...settings } });
  clearInterval(timer);
  // Stopping the docker program does not stop the container.
  if (r.stopped || r.timedOut) await run(docker[0], [...docker.slice(1), 'kill', id], { timeoutMs: 20000 });
  await busy;
  if (tree) {
    await pull();
    const left = path.join(box, 'message');
    // A message nobody read goes back, so the agent gets another turn for it.
    if (inbox && fs.existsSync(left) && fs.statSync(left).size) { fs.appendFileSync(inbox, `${JSON.stringify(fs.readFileSync(left, 'utf8').trim().replace(/^- /, ''))}\n`); fs.rmSync(left); }
    try { fs.rmSync(place, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* removed with the task */ }
  }
  return r;
}
