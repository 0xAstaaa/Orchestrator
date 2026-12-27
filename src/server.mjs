import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loginStatus } from './agents.mjs';
import { PRESETS, addPreset, canPlan, readConfig, setPermissions } from './config.mjs';
import { openAccounts, checkAccount, hasAccounts, openWindow, openTerminal, openFile, EFFORT, MODEL_NAME } from './accounts.mjs';
import { findAgent, locate } from './find.mjs';
import { UserError, inspectFolder, tryGit } from './git.mjs';
import { findGh, githubState, openPullRequest, pushProject } from './github.mjs';
import { levelOf, levelsOf } from './permissions.mjs';
import { editedPlan, nextStage, planProblems } from './plan.mjs';
import { openQueue, openUploads } from './queue.mjs';
import { sandboxLogin, sandboxState } from './sandbox.mjs';
import { addStats, readStats, recordText } from './stats.mjs';
import { listSkills, readSkill, removeSkill, saveSkill } from './skills.mjs';
import { orchestrate, clean, undoMerge, nextStep, readRun, newRunId, isRunId, defaultHome } from './orchestrate.mjs';

const WEB = path.join(import.meta.dirname, '..', 'web');
const FILES = { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/worker.js': ['worker.js', 'text/javascript'], '/style.css': ['style.css', 'text/css'], '/icon.svg': ['icon.svg', 'image/svg+xml'] };
const ENDED = ['planned', 'declined', 'failed', 'conflict', 'kept', 'merged', 'stopped', 'interrupted', 'undone', 'reported'];
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** Find each agent's program and see whether it is ready. Returns { id: { ok, problem, version, command } }. */
export async function checkAgents(defs, home = defaultHome()) {
  const book = openAccounts(home);
  return Object.fromEntries(await Promise.all(defs.map(async (def) => {
    if (def.sandbox) {
      const s = await sandboxState(def);
      return [def.id, { ok: Boolean(s.command), command: s.command, problem: s.problem }];
    }
    const found = await findAgent(def);
    if (!found) return [def.id, { ok: false, problem: `${def.command ?? def.engine} was not found on this computer` }];
    const ok = await loginStatus(def, found.command, book.env(`${def.id}-main`));
    return [def.id, { ok, version: found.version, command: found.command, problem: ok ? undefined : def.key ? 'no key set' : 'not signed in' }];
  })));
}

/** The local web app. Listens only on this computer. */
export function createApp({ home = defaultHome(), agents: getAgents = checkAgents, openSignIn = openWindow, openCommand = openTerminal, openConfig = openFile, gh = findGh(), userHome } = {}) {
  let closing = false;
  const active = new Map(); // runId -> { root, stop, answers, listeners, control }
  const defs = () => readConfig(home).agents;
  const defOf = (id) => defs().find((d) => d.id === id);
  let agents, checking, seen; // `seen` is the version of the config that `agents` belongs to
  // Takes a few seconds, so the page never waits for it. Repeated calls share one check.
  const refreshAgents = () => {
    const { stamp, agents: now } = readConfig(home);
    if (seen !== stamp) { seen = stamp; agents = undefined; checking = undefined; }
    checking ??= getAgents(now, home).then((a) => { if (seen === stamp) agents = a; return a; }).finally(() => { checking = undefined; });
    return checking;
  };
  /** The result of the last check, or undefined when the config has changed since. */
  const known = () => { if (seen !== readConfig(home).stamp) { refreshAgents().catch((e) => console.error(e)); return undefined; } return agents; };
  refreshAgents().catch((e) => console.error(e));
  const runsDir = path.join(home, 'runs');
  const accounts = openAccounts(home);
  accounts.sweep();
  const queue = openQueue(home), uploads = openUploads(home);
  uploads.sweep(new Set(queue.list().flatMap((q) => q.files ?? [])));
  let checkedFor, lastLook = 0;
  const checked = new Map(); // account id -> { at, status, busy }

  const checkOne = (id) => {
    const c = checked.get(id) ?? {};
    checked.set(id, c);
    c.busy ??= (async () => {
      const { agent } = accounts.get(id);
      const a = (known() ?? await refreshAgents())[agent];
      c.status = a?.command ? await checkAccount(defOf(agent), a.command, accounts.env(id), home) : { signedIn: false, missing: true, problem: a ? `${a.problem}.` : 'Not found.' };
    })().catch((e) => { c.status = { signedIn: false, problem: e.message }; }).finally(() => { c.at = Date.now(); c.busy = undefined; });
    return c.busy;
  };
  function accountsView(maxAge) {
    fs.mkdirSync(home, { recursive: true });
    const { stamp } = readConfig(home);
    if (checkedFor !== stamp) { checked.clear(); checkedFor = stamp; } // new agents, keys or programs
    const all = accounts.list().map((a) => {
      const c = checked.get(a.id);
      if (!c?.busy && (!c?.at || Date.now() - c.at > maxAge)) checkOne(a.id);
      const now = checked.get(a.id);
      const { models: _, ...status } = now.status ?? {};
      const def = defOf(a.agent);
      return { ...a, canSignIn: hasAccounts(def) || Boolean(def.login) || Boolean(def.sandbox), status: now.status ? status : null, at: now.at, checking: Boolean(now.busy) };
    });
    const last = accounts.last();
    // Accounts of one agent can offer different models, so the one chosen last goes first.
    const models = Object.fromEntries(defs().map((d) => {
      const mine = all.filter((a) => a.agent === d.id).sort((a, b) => (b.id === last.accounts?.[d.id]) - (a.id === last.accounts?.[d.id]));
      return [d.id, mine.map((a) => checked.get(a.id)?.status?.models).find((m) => m?.length) ?? []];
    }));
    return { accounts: all, models, last };
  }

  const summary = (id) => {
    const r = readRun(id, home);
    // Its program is gone but it never finished, e.g. after a restart.
    const lost = !ENDED.includes(r.status) && !active.has(id) && (r.pid === process.pid || !alive(r.pid));
    const status = lost ? 'interrupted' : r.status;
    const live = active.get(id);
    return { id, task: r.task, root: r.root, created: r.created, status, live: Boolean(live), parent: r.parent, stage: r.stage?.n, asking: live ? [...live.answers.values()][0]?.kind ?? null : null, next: live ? null : nextStep(r, status) };
  };
  const listRuns = () => (fs.existsSync(runsDir) ? fs.readdirSync(runsDir) : []).filter(isRunId)
    .flatMap((id) => { try { return [summary(id)]; } catch { return []; } }).sort((a, b) => b.created - a.created);
  const history = (id) => {
    const file = path.join(runsDir, id, 'events.jsonl');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } }) : [];
  };

  const text = (v) => String(v ?? '').trim() || undefined;
  const pick = (from, valid) => Object.fromEntries(defs().map(({ id: x }) => [x, valid(x, from?.[x])]));

  /** The choices for a task, cleaned. They are kept with the run, so it can be continued or followed up. */
  const cleanOptions = (b) => ({
    accounts: pick(b.accounts, (x, id) => (accounts.list().some((k) => k.id === id && k.agent === x) ? id : `${x}-main`)),
    models: pick(b.models, (x, m) => { if (text(m) && !MODEL_NAME.test(text(m))) throw new UserError(`"${text(m)}" is not a model name.`); return text(m); }),
    // Only what differs from the agent's own setting, so a later change there counts.
    permissions: pick(b.permissions, (x, l) => (levelsOf(defOf(x)).some((v) => v.id === l) ? l : undefined)),
    efforts: pick(b.efforts, (_, e) => (EFFORT.test(e ?? '') ? e : undefined)),
    // Runs from before agents could be chosen used Claude and Codex, the only ones they have settings for.
    agents: Array.isArray(b.agents) ? b.agents.map(String).filter((x) => defOf(x)) : b.accounts ? Object.keys(b.accounts).filter((x) => defOf(x)) : undefined,
    planner: defOf(b.planner) ? b.planner : undefined, test: text(b.test), setup: text(b.setup),
    review: Boolean(b.review), fix: Boolean(b.fix), auto: Boolean(b.auto), compare: Boolean(b.compare), supervise: Boolean(b.supervise) && !b.compare, findTests: b.findTests !== false, maxTokens: Math.max(0, Math.min(1e10, Math.round(Number(b.maxTokens) || 0))), autoMerge: Boolean(b.autoMerge),
    skills: (Array.isArray(b.skills) ? b.skills : []).map(String).slice(0, 50), autoSkills: Boolean(b.autoSkills),
  });
  /** Runs from before options were kept: read what they used from their history. */
  const optionsOf = (id) => {
    const r = readRun(id, home);
    if (r.options) return r.options;
    const e = history(id).find((x) => x.type === 'run') ?? {};
    return { ...accounts.last(), planner: e.planner, test: e.test, review: e.review, fix: true };
  };
  const free = (root) => { if ([...active.values()].some((r) => r.root === root)) throw new UserError('A task is already running in this project. Wait for it, or stop it first.'); };

  async function start(b) {
    const task = String(b.task ?? '').trim(), attached = (Array.isArray(b.files) ? b.files : []).map(String).slice(0, 10);
    uploads.find(attached);
    if (!task) throw new UserError('Describe the task first.');
    if (b.parent !== undefined) {
      const before = summary(String(b.parent));
      if (!['merged', 'kept', 'reported'].includes(before.status)) throw new UserError('Finish this task first.');
      return launch({ id: newRunId(), task, folder: before.root, // Extra permissions were given for one task, so a follow-up starts without them.
        options: { ...withModels(optionsOf(before.id), b.models), compare: false, permissions: {} }, parent: before.id, agreed: b.agreed, files: attached });
    }
    if (!String(b.folder ?? '').trim()) throw new UserError('Choose a project folder first.');
    const options = cleanOptions(b);
    const { planner: _p, test: _t, setup: _s, compare: _c, supervise: _v, permissions: _l, ...last } = options;
    const { root } = await inspectFolder(String(b.folder).trim());
    if (b.queue === true && [...active.values()].some((r) => r.root === root)) {
      accounts.remember(last);
      return { queued: queue.add({ task, root, options, agreed: b.agreed, files: attached }).id };
    }
    const started = await launch({ id: newRunId(), task, folder: root, options, agreed: b.agreed, files: attached });
    accounts.remember(last);
    return started;
  }
  /** Start a waiting task now. When that fails it goes back in the queue with the reason. */
  async function startQueued(item) {
    try { return await launch({ id: newRunId(), task: item.task, folder: item.root, options: cleanOptions(item.options), agreed: item.agreed, files: item.files, parent: item.parent, stage: item.stage }); } catch (e) { queue.putBack(item, e.message); throw e; }
  }
  function startNext(root) {
    const next = queue.list().find((q) => q.root === root && !q.problem);
    if (next && !closing) startQueued(queue.take(next.id)).catch((e) => { if (!(e instanceof UserError)) console.error(e); });
  }
  /** Earlier choices, with the models the user has picked anew. */
  const withModels = (o, models) => cleanOptions({ ...o, models: { ...o.models, ...models } });
  async function resume(id, models) {
    const r = readRun(id, home);
    if (active.has(id) || !nextStep(r, summary(id).status)) throw new UserError('This task cannot be continued.');
    return launch({ id, task: r.task, folder: r.root, options: withModels(r.options, models), resume: true });
  }

  async function launch({ id, task, folder: input, options, parent, stage, agreed, files = [], resume: again = false }) {
    const folder = await inspectFolder(input);
    free(folder.root);
    const { author } = readConfig(home);
    let a = known();
    if (!a || (options.agents ?? defs().map((d) => d.id)).some((x) => !a[x]?.ok)) a = await refreshAgents();
    const team = defs().filter((d) => (options.agents ? options.agents.includes(d.id) : a[d.id].ok)).map((d) => ({ ...d, permissions: levelOf(d, options.permissions?.[d.id]) }));
    if (!team.length) throw new UserError(options.agents ? 'Choose at least one agent.' : 'No agent is ready. Open Agents to see what is missing.');
    const missing = team.filter((d) => !a[d.id].command);
    if (missing.length) throw new UserError(`${missing.map((d) => `${d.name}: ${a[d.id].problem}.`).join(' ')} Leave it out of this task, or install it.`);
    const chosen = Object.fromEntries(team.map((d) => { const k = accounts.get(options.accounts[d.id]); return [d.id, { id: k.id, name: k.name, env: accounts.env(k.id) }]; }));
    const signedIn = await Promise.all(team.map((d) => loginStatus(d, a[d.id].command, chosen[d.id].env)));
    const out = team.filter((_, i) => !signedIn[i]);
    if (out.length) throw new UserError(`${out.map((d) => (d.key ? `${d.name} has no key yet.` : `The ${d.name} account "${chosen[d.id].name}" is not signed in.`)).join(' ')} Open Agents to fix this, or leave it out of this task.`);
    free(folder.root);
    for (const d of team.filter((x) => x.settings && !options.models[x.id])) {
      if (!checked.get(chosen[d.id].id)?.status) await checkOne(chosen[d.id].id);
      const { noModel } = checked.get(chosen[d.id].id)?.status ?? {};
      if (noModel) throw new UserError(`${d.name} is set to the model ${noModel}, which is not available. Open ${d.name} next to the task and choose another model, or leave it out of this task.`);
    }
    free(folder.root);
    const stopper = new AbortController();
    const run = { root: folder.root, parent, accounts: team.map((d) => chosen[d.id].id), team: team.map((d) => d.id), answers: new Map(), listeners: new Set(), control: {} };
    run.stop = () => { stopper.abort(); for (const q of run.answers.values()) q.resolve(false); };
    active.set(id, run);
    let begun;
    const started = new Promise((resolve) => { begun = resolve; });
    let problem, result;
    run.finished = orchestrate({
      runId: id, task, repo: folder.root, home, userHome, agreed, parent, stage, resume: again, options: { ...options, agents: run.team }, signal: stopper.signal, control: run.control,
      agents: team, author, bins: Object.fromEntries(team.map((d) => [d.id, a[d.id].command])),
      planner: options.planner, test: options.test, setup: options.setup, review: options.review, fix: options.fix, yes: options.auto, compare: options.compare, supervise: options.supervise, autoMerge: options.autoMerge, findTests: options.findTests, maxTokens: options.maxTokens, record: recordText(allStats(), run.team), files: uploads.find(files),
      skills: { chosen: options.skills, auto: options.autoSkills }, accounts: chosen, models: options.models, efforts: options.efforts,
      ask: (kind, askId) => new Promise((resolve) => { run.answers.set(askId, { kind, resolve }); }),
      emit: (event) => { begun(); for (const send of run.listeners) send(event); },
    }).then((r) => { result = r; }).catch((e) => { problem = e; }).finally(async () => {
      begun();
      active.delete(id);
      run.accounts.forEach((x) => checked.delete(x)); // their usage has changed
      // The next stage of a big task goes before anything that waits. It shows its own plan first.
      // Finishing the rest of a merged stage later does not start the next one twice.
      const already = () => queue.list().some((q) => q.parent === id && q.stage) || listRuns().some((r) => r.parent === id && r.stage);
      const next = result?.status === 'merged' && !closing && !already() && nextStage(result.plan, readRun(id, home).stage, task);
      let started = false;
      if (next) {
        const item = { task: next.task, root: run.root, options: { ...options, agents: run.team }, parent: id, stage: next.stage };
        await launch({ id: newRunId(), folder: run.root, ...item }).then(() => { started = true; }, (e) => { queue.putBack(queue.take(queue.add(item).id), e.message); });
      }
      for (const send of run.listeners) send(null);
      if (!started) startNext(run.root);
    });
    await started; // now its files exist, so the page can open it
    if (problem) throw problem;
    return { id };
  }

  const counted = new Map(); // run id -> { stamp, stats }
  function allStats() {
    return addStats(listRuns().map(({ id }) => {
      const { mtimeMs } = fs.statSync(path.join(runsDir, id, 'events.jsonl'), { throwIfNoEntry: false }) ?? {};
      if (counted.get(id)?.stamp !== mtimeMs) counted.set(id, { stamp: mtimeMs, stats: readStats(history(id)) });
      return counted.get(id).stats;
    }));
  }

  /** The folder that holds a task's result: its own copy until it is merged, then the project. */
  const resultFolder = (id) => {
    const r = readRun(id, home), dir = path.join(runsDir, id, 'merged');
    return r.status !== 'merged' && fs.existsSync(dir) ? dir : r.root;
  };
  function tryOut(id, command) {
    if (!text(command)) throw new UserError('Type the command that starts the project.');
    if (/[\r\n]/.test(text(command))) throw new UserError('Use one line for the command.');
    if (!['approve-merge', 'kept', 'merged'].includes(summary(id).status)) throw new UserError('There is no finished result to try yet.');
    openCommand(resultFolder(id), text(command), path.join(runsDir, id, 'try.cmd'));
    return {};
  }
  async function sendToGithub(id, b) {
    const r = readRun(id, home);
    if (active.has(id)) throw new UserError('Wait until this task has finished.');
    if (b.action === 'push') {
      if (r.status !== 'merged') throw new UserError('Merge this task first.');
      return pushProject(r.root, gh, { name: text(b.name), isPublic: b.isPublic === true });
    }
    if (b.action !== 'pr' || r.status !== 'kept') throw new UserError('That cannot be sent.');
    const { plan } = history(id).findLast((e) => e.type === 'plan');
    const parts = plan.subtasks.map((s) => `- ${s.title} `).join('\n');
    return openPullRequest(r.root, gh, { branch: r.combined, base: r.branch, title: r.task.split('\n')[0].slice(0, 70), body: `${plan.rewritten_task}\n\nParts:\n${parts}\n` });
  }

  function listFolders(input) {
    if (input === 'drives') {
      return { path: '', parent: null, folders: 'CDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map((d) => `${d}:\\`).filter((d) => fs.existsSync(d)).map((d) => ({ name: d, path: d })) };
    }
    const dir = path.resolve(input || os.homedir());
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { throw new UserError(`${dir} cannot be opened.`); }
    const up = path.dirname(dir);
    return {
      path: dir, parent: up !== dir ? up : process.platform === 'win32' ? 'drives' : null,
      folders: entries.filter((e) => e.isDirectory() && !/^[.$]/.test(e.name)).map((e) => ({ name: e.name, path: path.join(dir, e.name) }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    };
  }

  function stream(req, res, id) {
    const run = active.get(id);
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
    let last = Number(req.headers['last-event-id'] ?? 0) || 0;
    const send = (event) => {
      if (event === null) { res.write('event: end\ndata: {}\n\n'); return res.end(); }
      if (event.n <= last) return;
      last = event.n;
      res.write(`id: ${event.n}\ndata: ${JSON.stringify(event)}\n\n`);
    };
    // Reading history and subscribing happen in one go, so nothing falls between them.
    history(id).forEach(send);
    if (!run) {
      const s = summary(id);
      if (s.status === 'interrupted') res.write(`data: ${JSON.stringify({ n: last, t: s.created, type: 'status', status: 'interrupted' })}\n\n`);
      return send(null);
    }
    run.listeners.add(send);
    const beat = setInterval(() => res.write(': still here\n\n'), 20000);
    res.on('close', () => { clearInterval(beat); run.listeners.delete(send); });
  }

  async function diff(id, q) {
    const { root } = readRun(id, home);
    const from = q.get('from'), to = q.get('to');
    if (![from, to].every((h) => /^[0-9a-f]{40}$/.test(h ?? ''))) throw new UserError('That change does not exist.');
    const r = await tryGit(root, 'diff', '--no-ext-diff', '--no-textconv', '--no-color', from, to);
    if (r.code !== 0) throw new UserError('That change is no longer available.');
    return { text: r.stdout.slice(0, 400000), cut: r.stdout.length > 400000 };
  }

  async function route(req, res, url) {
    const [, api, area, id, action] = url.pathname.split('/');
    if (api !== 'api') return null;
    if (req.method === 'GET') {
      if (area === 'state') {
        const a = known();
        if (a && Date.now() - lastLook > 15000 && defs().some((d) => !a[d.id]?.ok)) { lastLook = Date.now(); refreshAgents().catch((e) => console.error(e)); } // perhaps the user has fixed it since
        const runs = listRuns(), { problems } = readConfig(home);
        return {
          agents: defs().map((d) => ({ id: d.id, name: d.name, color: d.color, canPlan: canPlan(d), hasAccounts: hasAccounts(d), level: levelOf(d), levels: levelsOf(d), choices: levelsOf(d, true), ok: Boolean(a?.[d.id]?.ok), version: a?.[d.id]?.version, problem: a ? a[d.id]?.problem : undefined, checking: !a })),
          queue: queue.list().map((q) => ({ id: q.id, task: q.task, root: q.root, problem: q.problem })),
          problems, runs, projects: [...new Set(runs.map((r) => r.root))].slice(0, 6),
        };
      }
      if (area === 'stats') return allStats();
      if (area === 'config') {
        const have = new Set(defs().map((d) => d.id));
        return { file: readConfig(home).file, presets: Object.entries(PRESETS).filter(([x]) => !have.has(x)).map(([x, p]) => ({ id: x, name: p.name, found: locate({ ...p, id: x }).length > 0, key: p.key?.match(/\w+/)?.[0], through: p.engine === 'claude' ? 'Claude' : undefined })) };
      }
      if (area === 'accounts') return accountsView(url.searchParams.has('refresh') ? 0 : 60000);
      if (area === 'folders') return listFolders(url.searchParams.get('path'));
      if (area === 'inspect') { const f = await inspectFolder(url.searchParams.get('path') || '.'); return { ...f, changes: f.changes.slice(0, 20), count: f.changes.length }; }
      if (area === 'runs' && isRunId(id ?? '') && action === 'events') { readRun(id, home); stream(req, res, id); return undefined; }
      if (area === 'runs' && isRunId(id ?? '') && action === 'github') return githubState(readRun(id, home).root, gh);
      if (area === 'skills' && id) return readSkill(home, id);
      if (area === 'skills') {
        const root = url.searchParams.get('folder') || undefined;
        return { skills: listSkills({ home, root, userHome, agents: defs() }).map(({ dir: _, ...k }) => k) };
      }
      if (area === 'runs' && isRunId(id ?? '') && action === 'diff') return diff(id, url.searchParams);
    }
    if (req.method === 'POST' && area === 'files') {
      const body = await readBody(req, 28 * 1024 * 1024); // 20 MB, written as text
      return uploads.add(body.name, body.data);
    }
    if (req.method === 'POST' && area === 'queue') {
      if (action === 'remove') { queue.take(id); return {}; }
      if (action !== 'start') return null;
      const item = queue.list().find((q) => q.id === id);
      if (item) free(item.root);
      return startQueued({ ...queue.take(id), problem: undefined });
    }
    if (req.method === 'POST' && area === 'config') {
      const body = await readBody(req);
      if (id === 'open') { openConfig(readConfig(home).file); return {}; }
      if (id === 'permissions') { setPermissions(home, String(body.id), body.level); return {}; }
      if (id === 'add') { addPreset(home, String(body.id)); return {}; }
      return null;
    }
    if (req.method === 'POST' && area === 'accounts') {
      const body = await readBody(req);
      if (!id) return accounts.add(body.agent, body.name);
      const account = accounts.get(id);
      const def = defOf(account.agent), a = (known() ?? await refreshAgents())[def.id], { command } = a;
      if (action === 'rename') { accounts.rename(id, body.name); return {}; }
      if (action === 'signin') {
        if (!command) throw new UserError(`${def.name}: ${a.problem}.`);
        if (def.sandbox) { const [file, ...args] = sandboxLogin(command, def); openSignIn(file, args, accounts.env(id)); return {}; }
        if (!hasAccounts(def) && !def.login) throw new UserError(`${def.name} has no sign-in here.`);
        openSignIn(command[0], [...command.slice(1), ...(def.login ?? (def.engine === 'claude' ? ['auth', 'login'] : ['login']))], accounts.env(id));
        return {};
      }
      if (action === 'remove') {
        if ([...active.values()].some((r) => r.accounts.includes(id))) throw new UserError('A running task uses this account. Wait for it, or stop it first.');
        await checked.get(id)?.busy;
        await accounts.remove(id, command);
        checked.delete(id);
        return {};
      }
      return null;
    }
    if (req.method === 'POST' && area === 'skills') {
      if (!id) return saveSkill(home, await readBody(req));
      if (action === 'remove') { removeSkill(home, id); return {}; }
      return null;
    }
    if (req.method === 'POST' && area === 'runs') {
      const body = await readBody(req);
      if (!id) return start(body);
      if (!isRunId(id)) return null;
      const run = active.get(id);
      if (action === 'delete') {
        if (run || summary(id).status !== 'interrupted' && !ENDED.includes(summary(id).status)) throw new UserError('Stop this task before deleting it.');
        if ([...active.values()].some((r) => r.parent === id)) throw new UserError('A follow-up of this task is still running. Wait for it, or stop it first.');
        await clean(id, home);
        return {};
      }
      if (action === 'continue') return resume(id, body.models);
      if (action === 'undo') {
        free(readRun(id, home).root);
        await undoMerge(id, home, readConfig(home).author);
        return {};
      }
      if (action === 'try') return tryOut(id, body.command);
      if (action === 'github') return sendToGithub(id, body);
      if (!run) throw new UserError('This task is no longer running.');
      if (action === 'message') { run.control.message(body.lane, body.text); return {}; }
      if (action === 'stop') { run.stop(); return {}; }
      if (action === 'answer') {
        const answer = run.answers.get(body.ask);
        if (!answer) throw new UserError('This question was already answered.');
        let reply;
        if (answer.kind === 'plan' && text(body.change)) reply = { change: text(body.change).slice(0, 4000) };
        else if (answer.kind === 'plan' && body.yes === true && body.plan) {
          const problems = planProblems(editedPlan({}, body.plan), run.team);
          if (problems.length) throw new UserError(`This plan would not work: ${problems.join('; ')}.`);
          reply = { plan: body.plan };
        }
        run.answers.delete(body.ask);
        answer.resolve(reply ?? (answer.kind === 'rejected' ? ['again', 'use'].includes(body.choice) && body.choice : answer.kind === 'pick' ? String(body.pick ?? '') || false : answer.kind === 'limit' && (['other', 'wait'].includes(body.choice) || typeof body.to === 'string') || answer.kind === 'unfinished' && (body.choice === 'again' || typeof body.to === 'string') ? (body.to ? { to: body.to } : body.choice) : body.yes === true));
        return {};
      }
    }
    return null;
  }

  const server = http.createServer(async (req, res) => {
    const port = server.address()?.port;
    const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
    const reply = (code, data) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(data)); };
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    res.setHeader('X-Orchestrator', '1');
    // This page can start programs, so only pages it served itself may talk to it.
    if (!hosts.includes(req.headers.host)) return reply(403, { error: 'Open this app at its own address.' });
    if (req.method !== 'GET' && (!hosts.map((h) => `http://${h}`).includes(req.headers.origin) || !/^application\/json\b/.test(req.headers['content-type'] ?? ''))) {
      return reply(403, { error: 'This request did not come from the app.' });
    }
    try {
      const url = new URL(req.url, 'http://localhost');
      const file = req.method === 'GET' && Object.hasOwn(FILES, url.pathname) && FILES[url.pathname];
      if (file) {
        res.writeHead(200, { 'Content-Type': `${file[1]}; charset=utf-8`, 'Cache-Control': 'no-cache' });
        return res.end(fs.readFileSync(path.join(WEB, file[0])));
      }
      const data = await route(req, res, url);
      if (data === null) reply(404, { error: 'Not found.' });
      else if (data !== undefined) reply(200, data);
    } catch (e) {
      if (!(e instanceof UserError)) console.error(e);
      if (!res.headersSent) reply(e instanceof UserError ? 400 : 500, { error: e.message });
      else res.end();
    }
  });
  return { server, active, close: () => { closing = true; } };
}

async function readBody(req, max = 200000) {
  let size = 0;
  const parts = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > max) throw new UserError('That is too long.');
    parts.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(parts).toString('utf8') || '{}') ?? {}; } catch { throw new UserError('That request could not be read.'); }
}

/** Start listening on `port`, or the next free one, or any: Windows can keep whole blocks of ports for itself. If the app already runs there, returns its address. */
export async function listen(app, port) {
  for (const p of port ? [...Array.from({ length: 20 }, (_, i) => port + i).filter((n) => n < 65536), 0] : [0]) {
    const error = await new Promise((resolve) => {
      const failed = (e) => { app.server.off('listening', ready); resolve(e); }, ready = () => { app.server.off('error', failed); resolve(null); };
      app.server.once('error', failed).once('listening', ready).listen(p, '127.0.0.1');
    });
    const url = `http://127.0.0.1:${error ? p : app.server.address().port}`;
    if (!error) return { url, already: false };
    if (error.code !== 'EADDRINUSE' && error.code !== 'EACCES') throw error;
    const other = await fetch(url, { signal: AbortSignal.timeout(2000) }).catch(() => null);
    if (other?.headers.get('x-orchestrator')) return { url, already: true };
  }
  throw new UserError('No free port was found.');
}
