#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { spawn } from 'node:child_process';
import { parseArgs } from 'node:util';
import { readConfig } from '../src/config.mjs';
import { UserError } from '../src/git.mjs';
import { orchestrate, clean, cleanCommand, newRunId, defaultHome } from '../src/orchestrate.mjs';
import { checkAccount, openAccounts, EFFORT, MODEL_NAME } from '../src/accounts.mjs';
import { checkAgents, createApp, listen } from '../src/server.mjs';
import { levelOf, levelsOf } from '../src/permissions.mjs';
import { nextStage } from '../src/plan.mjs';
import { addStats, readStats, recordText } from '../src/stats.mjs';
import { listSkills } from '../src/skills.mjs';
import { killAll } from '../src/proc.mjs';
import { AGAIN, newestCopy } from '../src/update.mjs';

const CONFIG = readConfig(defaultHome());
const nameOf = (id) => CONFIG.agents.find((a) => a.id === id)?.name ?? id;

const HELP = `Split a coding task between your coding agents, watch them work, then merge the results.

  node orchestrate.mjs                    open the app in your browser
  node orchestrate.mjs "your task"        run one task here in the terminal
  node orchestrate.mjs doctor             show each agent, where its program is, and what is missing
  node orchestrate.mjs clean <run-id>     delete a run and the branches it made

App options
  --port <number>        default 4317
  --no-open              do not open the browser

Terminal options
  --repo <folder>        project to work on (default: the current folder)
  --test "<command>"     run this on the combined work before asking to merge
  --setup "<command>"    run this in each copy first, e.g. "npm ci"
  --review               have each agent check the other's work
  --fix                  repair what the tests and the cross-check find, up to two rounds
  --max-tokens <number>  ask before the task uses more, e.g. 2000000
  --question             only answer a question about the project; nothing is changed
  --supervise            the planner checks and tests every part, and hands out more work until the task is done
  --compare              every agent does the whole task, and you pick the best result
  --file <path>          attach a picture or another file; repeat it for more
  --switch               at a usage limit, another agent goes on by itself
  --merge                merge without asking when the tests pass and nothing is open
  --skill <name>         a skill the agents should use; repeat it for more
  --plan-only            show the plan and stop
  --yes                  start without asking about the plan
  --agents <ids>         which agents take part, e.g. claude,kimi (default: all that are ready)
  --planner <agent>      who makes the plan
  --timeout <minutes>    stop an agent that gives no sign of life for this long (default 25)
  --<agent>-model <name>, --<agent>-effort <level>, --<agent>-account <name>,
  --<agent>-permissions <level>   safe, commands or full; for this task only
                         for example --codex-model gpt-6-sol --claude-effort high

Agents are set in this file, which you can edit:
  ${CONFIG.file}
`;

let interrupted = () => 'Stopped.';
function stop() {
  killAll();
  console.log(`\n${interrupted()}`);
  process.exit(130);
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
process.on('SIGHUP', stop);

const indent = (s) => String(s).trim().split('\n').map((l) => `    ${l}`).join('\n');
const QUESTIONS = { git: 'Do this and continue?', plan: 'Start the agents with this plan?', merge: 'Merge this into your project?', budget: 'Go on, with the same amount again?', rounds: 'Let the team go on?' };

async function ask(kind, _id, extra) {
  if (kind === 'limit') return askLimit(extra);
  if (kind === 'budget') console.log(`\nThis task has used ${extra.used.toLocaleString()} tokens. The limit was ${extra.allowed.toLocaleString()}.`);
  if (kind === 'pick') return askPick(extra);
  if (kind === 'unfinished') return askUnfinished(extra);
  if (kind === 'rejected') return askRejected(extra);
  if (kind === 'questions') return askQuestions(extra);
  if (kind === 'rounds') console.log(`\nThe supervisor has handed out ${extra.rounds} rounds of work and wants to go on: ${extra.report}\nNext: ${extra.parts.join(', ')}`);
  if (!process.stdin.isTTY) { console.log(`${QUESTIONS[kind]} No (there is no keyboard to answer from)`); return false; }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  rl.on('SIGINT', stop);
  try { return /^y(es)?$/i.test((await rl.question(`\n${QUESTIONS[kind]} [y/N] `)).trim()); } finally { rl.close(); }
}

async function askPick({ options }) {
  console.log(`\nWhich version do you want?\n${options.map((id, i) => `  [${i + 1}] ${nameOf(id.replace(/^try-/, ''))}`).join('\n')}`);
  if (!process.stdin.isTTY) return false;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  rl.on('SIGINT', stop);
  try { return options[Number((await rl.question('Number, or Enter for none: ')).trim()) - 1] ?? false; } finally { rl.close(); }
}

async function askUnfinished({ title, error, others, waiting }) {
  console.log(`\n"${title}" is not finished: ${error}.${waiting.length ? ` Waiting for it: ${waiting.join(', ')}.` : ''}`);
  if (!process.stdin.isTTY) return false;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  rl.on('SIGINT', stop);
  try {
    const a = (await rl.question(`[c] continue this part, ${others.length ? `[o] let ${nameOf(others[0])} finish it, ` : ''}[N] go on without it: `)).trim().toLowerCase();
    return a === 'c' ? 'again' : a === 'o' && others.length ? { to: others[0] } : false;
  } finally { rl.close(); }
}

async function askQuestions({ questions }) {
  if (!process.stdin.isTTY) return false;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  rl.on('SIGINT', stop);
  const answers = [];
  try {
    for (const q of questions) {
      const a = (await rl.question(`\n${q.question}\n${q.options.map((o, i) => `  [${i + 1}] ${o}`).join('\n')}\nA number, your own words, or Enter to let it decide: `)).trim();
      answers.push(/^\d$/.test(a) ? q.options[a - 1] ?? a : a);
    }
  } finally { rl.close(); }
  return { answers };
}

async function askRejected({ title, times, issues }) {
  console.log(`\nThe supervisor has sent "${title}" back ${times} times and still does not accept it:\n${issues.map((i) => `  - ${i}`).join('\n')}`);
  if (!process.stdin.isTTY) return false;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  rl.on('SIGINT', stop);
  try { return { t: 'again', u: 'use' }[(await rl.question('[t] let them try again, [u] use it anyway, [N] leave it out: ')).trim().toLowerCase()] ?? false; } finally { rl.close(); }
}

async function askLimit({ agent, resetsAt, others }) {
  const next = others[0];
  console.log(`\n${nameOf(agent)} has reached its usage limit.${resetsAt ? ` It resets at ${new Date(resetsAt).toLocaleString()}.` : ''}`);
  if (!process.stdin.isTTY) return false;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  rl.on('SIGINT', stop);
  try {
    const a = (await rl.question(`${next ? `[o] let ${nameOf(next)} take over, ` : ''}[w] ${resetsAt ? 'wait for the reset' : 'try again now'}, [N] stop this part: `)).trim().toLowerCase();
    return { o: next && 'other', w: 'wait' }[a] ?? false;
  } finally { rl.close(); }
}

/** What earlier runs say about each agent. */
function recordOf(ids) {
  const dir = path.join(defaultHome(), 'runs');
  const all = (fs.existsSync(dir) ? fs.readdirSync(dir) : []).flatMap((id) => { try { return [readStats(fs.readFileSync(path.join(dir, id, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)))]; } catch { return []; } });
  return recordText(addStats(all), ids);
}

const VERBS = { read: 'read', search: 'search', edit: 'edit', command: 'run', problem: 'problem' };
function print(e) {
  const who = e.agent ? nameOf(e.agent).padEnd(8) : '';
  if (e.type === 'act' && e.kind === 'say') console.log(`${who} ${e.text.split('\n')[0]}`);
  else if (e.type === 'act' && e.state !== 'running') console.log(`${who}   ${VERBS[e.kind]}: ${e.text.split('\n')[0].slice(0, 110)}`);
  else if (e.type === 'commit') console.log(`${who} * commit ${e.hash.slice(0, 8)} ${e.subject}\n${indent(e.body)}`);
  else if (e.type === 'plan') {
    console.log(`\n${indent(e.plan.rewritten_task)}\n\n${indent(e.plan.reasoning)}\n`);
    for (const s of e.plan.subtasks) console.log(`  [${s.agent}] ${s.title}\n     branch: ${s.agent}-${s.id}\n     files: ${s.files.join(', ')}${s.depends_on.length ? `\n     after: ${s.depends_on.join(', ')}` : ''}${s.skills?.length ? `\n     skills: ${s.skills.join(', ')}` : ''}`);
    for (const [k, name] of [['setup_command', 'setup'], ['check_command', 'build check'], ['test_command', 'tests']]) if (e.plan[k]) console.log(`  ${name}: ${e.plan[k]}  (runs with your normal permissions)`);
    if (e.plan.next_stages?.length) console.log(`  Later stages: ${e.plan.next_stages.map((x) => x.title).join(', ')}`);
  } else if (e.type === 'said') console.log(`\n${e.text}\n`);
  else if (e.type === 'learned') console.log(`Kept for later tasks here:${e.notes.map((n) => `\n    - ${n.text}`).join('')}`);
  else if (e.type === 'pictures' && e.state !== 'running') console.log(e.error ?? `Pictures: ${e.pictures.map((p) => p.file).join(', ')}${e.problems.map((p) => `\n    - ${p}`).join('')}`);
  else if (e.type === 'look') console.log(`${nameOf(e.by)} looked at the pictures: ${e.issues.length ? e.issues.map((i) => `\n    - ${i}`).join('') : 'nothing is broken'}`);
  else if (e.type === 'round') console.log(`\n${nameOf(e.by)}, the supervisor: ${e.finished ? 'the task is finished.' : `round ${e.round} is done, and there is more to do: ${e.parts.join(', ')}.`}\n${indent(e.report)}`);
  else if (e.type === 'lane' && e.id === 'supervisor') { if (e.text) console.log(`Supervisor: ${e.text}`); }
  else if (e.type === 'lane') console.log(`-- ${e.id}: ${e.state}${e.error ? ` (${e.error})` : ''}`);
  else if (e.type === 'commands' && (e.check || e.test)) console.log(`Commands: ${[e.setup && `setup ${e.setup}`, e.check && `check ${e.check}`, e.test && `test ${e.test}`].filter(Boolean).join(', ')}`);
  else if (e.type === 'check' && e.state !== 'running') console.log(`${e.test ? 'Tests' : 'Build check'} "${e.command}": ${e.state}${e.state === 'failed' ? `\n${indent(e.output)}` : ''}`);
  else if (e.type === 'part') console.log(`\n[${e.sub.agent}] ${e.sub.title}`);
  else if (e.type === 'compare') for (const o of e.options) console.log(`\n${nameOf(o.agent)}: ${o.files.length} files on ${o.branch}${o.passed === undefined ? '' : o.passed ? ', tests passed' : ', tests failed'}\n${indent(o.summary ?? '')}`);
  else if (e.type === 'handover') console.log(`-- ${e.lane}: ${nameOf(e.agent)} continues`);
  else if (e.type === 'pause') console.log(`-- ${e.lane}: paused until ${new Date(e.until).toLocaleString()}`);
  else if (e.type === 'note') console.log(`Note: ${e.text}`);
  else if (e.type === 'test') console.log(`Test "${e.command}": ${e.state}${e.state === 'failed' ? `\n${indent(e.output)}` : ''}`);
  else if (e.type === 'review' && e.state === 'done') console.log(`${nameOf(e.by)} checked ${e.lane}: ${e.verdict.replace('_', ' ')}${e.issues.map((i) => `\n    - ${i}`).join('')}`);
  else if (e.type === 'changes') console.log(`\nCombined changes on ${e.branch}\n${e.files.map((f) => `    ${f.path}  +${f.add} -${f.del}`).join('\n')}\n${e.warnings.join(' ')}`);
  else if (e.type === 'ask' && e.kind === 'git') {
    console.log(e.state === 'unsaved' ? `This project has ${e.count} unsaved changes. They will be committed first:\n${indent(e.changes.join('\n'))}` : 'This folder has no git history yet. Git will be started here, with a first commit of your files.');
  } else if (e.type === 'status' && e.error) console.log(`\n${e.status}: ${e.error}`);
  else if (e.type === 'status') console.log(`\n== ${e.status}${e.branch ? ` (${e.branch})` : ''}`);
}

function openBrowser(url) {
  const [cmd, ...args] = process.platform === 'win32' ? ['rundll32', 'url.dll,FileProtocolHandler', url] : [process.platform === 'darwin' ? 'open' : 'xdg-open', url];
  spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
}

/** End connections in order. Cut off by the exit, a page could lose an answer that was already on its way. */
async function hangUp(server) {
  server.close();
  server.closeIdleConnections();
  await new Promise((resolve) => { setTimeout(resolve, 700); });
  server.closeAllConnections(); // pages that follow a task never hang up by themselves
  await new Promise((resolve) => { setTimeout(resolve, 100); });
}

/** Run the app, and run it again when it asks for that. */
async function keep() {
  for (let kept = 'first'; ; kept = 'again') {
    const child = spawn(process.execPath, [path.join(newestCopy(defaultHome()), 'bin', 'orchestrate.mjs'), ...process.argv.slice(2)], { stdio: ['inherit', 'inherit', 'inherit', 'ipc'], env: { ...process.env, ORCH_KEPT: kept } });
    // Ctrl+C reaches both. This one waits until the app has ended its agents.
    for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) { process.removeAllListeners(s); process.on(s, () => { if (s !== 'SIGINT') child.kill(s); }); }
    const code = await new Promise((resolve) => { child.on('error', () => resolve(1)); child.on('close', (c) => resolve(c ?? 0)); });
    if (code !== AGAIN) return code;
  }
}

async function main() {
  let parsed;
  const s = { type: 'string' }, b = { type: 'boolean' };
  try {
    parsed = parseArgs({ allowPositionals: true, options: { repo: s, test: s, setup: s, planner: s, agents: s, timeout: s, port: s, ...Object.fromEntries(CONFIG.agents.flatMap((a) => ['model', 'effort', 'account', 'permissions'].map((k) => [`${a.id}-${k}`, s]))), 'no-open': b, review: b, fix: b, 'max-tokens': s, supervise: b, question: b, compare: b, merge: b, switch: b, file: { type: 'string', multiple: true }, skill: { type: 'string', multiple: true }, 'plan-only': b, yes: b, help: { type: 'boolean', short: 'h' } } });
  } catch (e) { throw new UserError(e.message); }
  const { values: v, positionals } = parsed;
  if (v.help) { console.log(HELP); return 0; }

  if (!positionals.length) {
    const port = Number(v.port ?? 4317);
    if (!(Number.isInteger(port) && port > 0 && port < 65000)) throw new UserError('--port must be a number.');
    // The app runs in a program of its own, so it can start again with new files while this window stays.
    const kept = process.env.ORCH_KEPT;
    if (!kept) return keep();
    delete process.env.ORCH_KEPT; // not for the programs started from here
    const app = createApp({ onRestart: async () => { console.log('Starting again with the new version.'); await app.close(); await hangUp(app.server); process.exit(AGAIN); } });
    process.on('disconnect', stop); // the window was closed
    const { url, already } = await listen(app, port);
    if (!already) app.carryOn().catch((e) => console.error(e));
    console.log(already ? `Orchestrator is already running at ${url}` : `Orchestrator is running at ${url}\nKeep this window open. Press Ctrl+C to stop it and any working agents.`);
    if (!v['no-open'] && kept !== 'again') openBrowser(url);
    if (already) { process.off('disconnect', stop); process.disconnect?.(); }
    return already ? 0 : undefined;
  }
  if (positionals[0] === 'clean' && positionals.length === 2) { await clean(positionals[1]); console.log('Deleted.'); return 0; }

  for (const p of CONFIG.problems) console.error(`Config: ${p}`);
  const ids = CONFIG.agents.map((a) => a.id), asked = v.agents?.split(',').map((x) => x.trim()).filter(Boolean);
  for (const x of [...asked ?? [], ...(v.planner ? [v.planner] : [])]) if (!ids.includes(x)) throw new UserError(`There is no agent called ${x}. The config has ${ids.join(', ')}.`);
  const minutes = Number(v.timeout ?? 25);
  if (!(minutes > 0)) throw new UserError('--timeout must be a number of minutes.');

  const book = openAccounts(defaultHome());
  const accounts = {};
  for (const { id: a, name: shown } of CONFIG.agents) {
    const name = v[`${a}-account`] ?? null;
    const account = book.list().find((x) => x.agent === a && (name === null ? x.main : x.name.toLowerCase() === name.toLowerCase()));
    if (!account) throw new UserError(`There is no ${shown} account called ${name}. Add it in the app first.`);
    accounts[a] = { name: account.name, env: book.env(account.id) };
    if (v[`${a}-model`] && !MODEL_NAME.test(v[`${a}-model`])) throw new UserError(`--${a}-model is not a model name.`);
    if (v[`${a}-effort`] && !EFFORT.test(v[`${a}-effort`])) throw new UserError(`--${a}-effort is not a level.`);
  }

  const found = await checkAgents(CONFIG.agents);
  if (positionals.length === 1 && positionals[0] === 'doctor') {
    for (const a of CONFIG.agents) {
      const f = found[a.id];
      console.log(`${a.name}: ${f.ok ? `ready${f.version ? ` (${f.version})` : ''}` : f.problem}${f.command ? `\n  ${f.command.join(' ')}` : ''}`);
      const l = levelsOf(a).find((x) => x.id === levelOf(a));
      console.log(`  Permissions: ${l.name}. Files: ${l.files}. Commands: ${l.commands}. Internet: ${l.internet}.`);
    }
    console.log(`\nConfig: ${CONFIG.file}`);
    return CONFIG.agents.some((a) => found[a.id].ok) ? 0 : 1;
  }
  const team = CONFIG.agents.filter((a) => (asked ? asked.includes(a.id) : found[a.id].ok)).map((a) => {
    const level = v[`${a.id}-permissions`];
    if (level && !levelsOf(a).some((l) => l.id === level)) throw new UserError(`--${a.id}-permissions must be ${levelsOf(a).map((l) => l.id).join(', ')}.`);
    return { ...a, permissions: levelOf(a, level) };
  });
  const problems = team.filter((a) => !found[a.id].ok).map((a) => `${a.name}: ${found[a.id].problem}.`);
  if (problems.length) throw new UserError(problems.join('\n'));
  if (!team.length) throw new UserError('No agent is ready. Run doctor to see what is missing.');

  const known = v.skill ? listSkills({ home: defaultHome(), root: v.repo ?? process.cwd(), agents: CONFIG.agents }).map((x) => x.id) : [];
  const unknown = (v.skill ?? []).filter((x) => !known.includes(x.toLowerCase()));
  if (unknown.length) throw new UserError(`There is no skill called ${unknown.join(' or ')}.`);

  const files = (v.file ?? []).map((f) => ({ name: path.basename(f), path: path.resolve(f) }));
  for (const f of files) if (!fs.existsSync(f.path)) throw new UserError(`There is no file ${f.path}.`);

  const runId = newRunId();
  interrupted = () => `Stopped. To delete what this run left:\n  ${cleanCommand(runId)}`;
  const modelChoices = {};
  await Promise.all(team.filter((a) => v[`${a.id}-model`] === 'auto').map(async (a) => {
    const { models = [] } = await checkAccount(a, found[a.id].command, accounts[a.id]?.env, defaultHome());
    modelChoices[a.id] = models.filter((m) => !m.older).slice(0, 12).map((m) => ({ id: m.id, about: m.about ?? m.name, efforts: m.efforts }));
  }));
  const common = { repo: v.repo ?? process.cwd(), agents: team, author: CONFIG.author, bins: Object.fromEntries(team.map((a) => [a.id, found[a.id].command])), ask, emit: print, planner: v.planner,
    test: v.test, setup: v.setup, review: v.review, fix: v.fix, compare: v.compare, supervise: v.supervise, question: v.question, mayAsk: Boolean(process.stdin.isTTY), pictures: true, modelChoices, autoMerge: v.merge, autoSwitch: v.switch, security: true, findTests: true, maxTokens: Number(v['max-tokens']) || 0, record: recordOf(ids), skills: { chosen: (v.skill ?? []).map((x) => x.toLowerCase()) }, planOnly: v['plan-only'], yes: v.yes,
    idleMs: minutes * 60000, models: Object.fromEntries(ids.map((a) => [a, modelChoices[a] || v[`${a}-model`] === 'auto' ? undefined : v[`${a}-model`]])),
    efforts: Object.fromEntries(ids.map((a) => [a, v[`${a}-effort`]])), accounts,
  };
  const task = positionals.join(' ');
  let result = await orchestrate({ ...common, runId, task, files, options: {} });
  // A big task goes on stage by stage, each with its own plan.
  for (let id = runId, now = { task }; result.status === 'merged' && (now = nextStage(result.plan, now.stage, task));) {
    console.log(`\n${now.task.split('\n')[0]}`);
    const parent = id;
    id = newRunId();
    interrupted = () => `Stopped. To delete what this run left:\n  ${cleanCommand(id)}`;
    result = await orchestrate({ ...common, ...now, runId: id, parent, options: {} });
  }
  console.log(`\nTo delete this run and its branches:\n  ${cleanCommand(runId)}`);
  return ['failed', 'conflict'].includes(result.status) ? 1 : 0;
}

main().then((code) => { if (code !== undefined) process.exitCode = code; }, (e) => {
  killAll();
  console.error(e instanceof UserError ? e.message : e);
  process.exitCode = 1;
});
