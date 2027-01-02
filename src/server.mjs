import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { callAgent, loginStatus } from './agents.mjs';
import { LEARN_SCHEMA, learnPrompt, openIdeas, troubleIn } from './learn.mjs';
import { atClock, openNight } from './night.mjs';
import { cleanRecipe, readRecipe, stricter } from './recipe.mjs';
import { PRESETS, addPreset, canPlan, readConfig, setPermissions } from './config.mjs';
import { openAccounts, checkAccount, hasAccounts, openWindow, openTerminal, openFile, EFFORT, MODEL_NAME } from './accounts.mjs';
import { openDiscord } from './discord.mjs';
import { findAgent, locate } from './find.mjs';
import { UserError, inspectFolder, tryGit } from './git.mjs';
import { githubChecks, findGh, githubState, openIssues, openPullRequest, pushProject, openPullFor, issueComments, updatePullRequest } from './github.mjs';
import { outdatedDeps, upgradeTaskText } from './deps.mjs';
import { trimRun, canTrim, canTrimAuto, dirSize } from './storage.mjs';
import { levelOf, levelsOf } from './permissions.mjs';
import { openMemory } from './memory.mjs';
import { PICTURE } from './pictures.mjs';
import { editedPlan, nextStage, planProblems, taskOf } from './plan.mjs';
import { listenAnywhere } from './proc.mjs';
import { openQueue, openUploads } from './queue.mjs';
import { mayAsk, openRemote, withoutPower } from './remote.mjs';
import { nextTime, openSchedule } from './schedule.mjs';
import { openSide } from './side.mjs';
import { sandboxLogin, sandboxState } from './sandbox.mjs';
import { addStats, readStats, recordText, usageTotals } from './stats.mjs';
import { listSkills, readSkill, removeSkill, saveSkill } from './skills.mjs';
import { forecast, openRates, readCosts } from './forecast.mjs';
import { openTemplates } from './templates.mjs';
import { openRules, withRules } from './rules.mjs';
import { openUpdate } from './update.mjs';
import { orchestrate, clean, undoMerge, nextStep, readRun, newRunId, isRunId, defaultHome } from './orchestrate.mjs';

const samePath = (a, b) => { const p = (x) => { const r = path.resolve(String(x)); return process.platform === 'win32' ? r.toLowerCase() : r; }; return p(a) === p(b); };
const WEB = path.join(import.meta.dirname, '..', 'web');
const FILES = { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/worker.js': ['worker.js', 'text/javascript'], '/logos.js': ['logos.js', 'text/javascript'], '/replay.js': ['replay.js', 'text/javascript'], '/style.css': ['style.css', 'text/css'], '/icon.svg': ['icon.svg', 'image/svg+xml'] };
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
export function createApp({ home = defaultHome(), agents: getAgents = checkAgents, openSignIn = openWindow, openCommand = openTerminal, tunnel, openConfig = openFile, gh = findGh(), userHome, discord: discordOptions, onRestart, update = openUpdate({ home }) } = {}) {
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
  const accounts = openAccounts(home), side = openSide(runsDir);
  accounts.sweep();
  const queue = openQueue(home), uploads = openUploads(home), schedule = openSchedule(home), memory = openMemory(home), templates = openTemplates(home), rules = openRules(home), rates = openRates(home), discord = openDiscord(home, { onAnswer: (...a) => answerAsk(...a), ...discordOptions });
  uploads.sweep(new Set([...queue.list(), ...schedule.list()].flatMap((q) => q.files ?? [])));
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
    return { id, task: r.task, root: r.root, created: r.created, status, live: Boolean(live), parent: r.parent, stage: r.stage?.n, question: r.options?.question || undefined, asking: live ? [...live.answers.values()][0]?.kind ?? null : null, next: live ? null : nextStep(r, status) };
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
    review: Boolean(b.review), fix: Boolean(b.fix), auto: Boolean(b.auto), compare: Boolean(b.compare), supervise: Boolean(b.supervise) && !b.compare, findTests: b.findTests !== false, maxTokens: Math.max(0, Math.min(1e10, Math.round(Number(b.maxTokens) || 0))), partTokens: b.partTokens === undefined ? 1e7 : Math.max(0, Math.min(1e10, Math.round(Number(b.partTokens) || 0))), autoMerge: Boolean(b.autoMerge),
    askFirst: b.askFirst !== false, pictures: b.pictures !== false, autoSwitch: b.autoSwitch !== false, security: b.security !== false, circles: b.circles !== false, changeAgent: b.changeAgent !== false, learn: b.learn !== false, critic: b.critic === true, duel: b.duel === true, preview: b.preview !== false, explain: b.question === true && b.explain === true, question: b.question === true,
    issue: Number.isInteger(b.issue?.number) && b.issue.number > 0 ? { number: b.issue.number, ...(typeof b.issue.pull === 'string' && b.issue.pull ? { pull: b.issue.pull.slice(0, 200) } : {}) } : undefined,
    skills: (Array.isArray(b.skills) ? b.skills : []).map(String).slice(0, 50), autoSkills: Boolean(b.autoSkills),
  });
  /** Runs from before options were kept: read what they used from their history. */
  const optionsOf = (id) => {
    const r = readRun(id, home);
    if (r.options) return r.options;
    const e = history(id).find((x) => x.type === 'run') ?? {};
    return { ...accounts.last(), planner: e.planner, test: e.test, review: e.review, fix: true };
  };
  const free = (root) => { if ([...active.values()].some((r) => r.root === root && !r.question)) throw new UserError('A task is already running in this project. Wait for it, or stop it first.'); };

  async function start(b) {
    const task = String(b.task ?? '').trim(), attached = (Array.isArray(b.files) ? b.files : []).map(String).slice(0, 10);
    uploads.find(attached);
    if (!task) throw new UserError('Describe the task first.');
    if (b.parent !== undefined) {
      const before = summary(String(b.parent));
      if (!['merged', 'kept', 'reported'].includes(before.status)) throw new UserError('Finish this task first.');
      const was = optionsOf(before.id), next = defOf(b.agent) && canPlan(defOf(b.agent)) ? { planner: b.agent, agents: was.agents && [...new Set([...was.agents, b.agent])] } : {};
      // withModels keeps the parent's issue flag; a pull-request follow-up sets its own { number, pull }. Either way the plan is always shown, because launch turns off auto and autoMerge when issue is set.
      const base = withModels({ ...was, ...next }, b.models);
      return launch({ id: newRunId(), task, folder: before.root, // Extra permissions were given for one task, so a follow-up starts without them.
        options: { ...base, compare: false, question: b.question === true, explain: false, permissions: {}, ...(b.issue ? { issue: cleanOptions(b).issue } : {}) }, parent: before.id, agreed: b.agreed, files: attached });
    }
    if (!String(b.folder ?? '').trim()) throw new UserError('Choose a project folder first.');
    const options = cleanOptions(b);
    const { planner: _p, test: _t, setup: _s, compare: _c, supervise: _v, question: _q, explain: _e, issue: _i, permissions: _l, ...last } = options;
    const { root } = await inspectFolder(String(b.folder).trim());
    if (b.queue === true && !options.question && [...active.values()].some((r) => r.root === root && !r.question)) {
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
    if (next && !closing && !restarting) startQueued(queue.take(next.id)).catch((e) => { if (!(e instanceof UserError)) console.error(e); });
  }
  /** Earlier choices, with the models the user has picked anew. */
  const withModels = (o, models) => cleanOptions({ ...o, models: { ...o.models, ...models } });
  async function resume(id, models, permissions, unattended = false) {
    const r = readRun(id, home);
    if (active.has(id) || !nextStep(r, summary(id).status)) throw new UserError('This task cannot be continued.');
    return launch({ id, task: r.task, folder: r.root, options: withModels(permissions && typeof permissions === 'object' ? { ...r.options, permissions: { ...r.options.permissions, ...permissions } } : r.options, models), resume: true, unattended });
  }

  async function launch({ id, task, folder: input, options, parent, stage, agreed, files = [], resume: again = false, unattended = false, night: atNight = false }) {
    if (restarting) throw new UserError('Orchestrator is about to start again with the new version. Try again in a moment.');
    const folder = await inspectFolder(input);
    // A question only reads, so it does not have to wait for a task, and no task waits for it.
    const mayStart = () => { if (!options.question) free(folder.root); };
    mayStart();
    const given = rules.get(folder.root);
    const { author } = readConfig(home);
    let a = known();
    if (!a || (options.agents ?? defs().map((d) => d.id)).some((x) => !a[x]?.ok)) a = await refreshAgents();
    const team = defs().filter((d) => (options.agents ? options.agents.includes(d.id) : a[d.id].ok)).map((d) => ({ ...d, permissions: levelOf(d, options.permissions?.[d.id]) }));
    if (!team.length) throw new UserError(options.agents ? 'Choose at least one agent.' : 'No agent is ready. Open Agents to see what is missing.');
    withRules(team, given, options.question); // says now what would not be allowed
    const missing = team.filter((d) => !a[d.id].command);
    if (missing.length) throw new UserError(`${missing.map((d) => `${d.name}: ${a[d.id].problem}.`).join(' ')} Leave it out of this task, or install it.`);
    const chosen = Object.fromEntries(team.map((d) => { const k = accounts.get(options.accounts[d.id]); return [d.id, { id: k.id, name: k.name, env: accounts.env(k.id) }]; }));
    const signedIn = await Promise.all(team.map((d) => loginStatus(d, a[d.id].command, chosen[d.id].env)));
    const out = team.filter((_, i) => !signedIn[i]);
    if (out.length) throw new UserError(`${out.map((d) => (d.key ? `${d.name} has no key yet.` : `The ${d.name} account "${chosen[d.id].name}" is not signed in.`)).join(' ')} Open Agents to fix this, or leave it out of this task.`);
    mayStart();
    const models = { ...options.models }, modelChoices = {};
    for (const d of team.filter((x) => models[x.id] === 'auto')) {
      models[d.id] = undefined;
      const k = chosen[d.id].id;
      if (!checked.get(k)?.status) await checkOne(k);
      const list = (checked.get(k)?.status?.models ?? []).filter((m) => !m.older).slice(0, 12);
      if (list.length > 1) modelChoices[d.id] = list.map(({ id: m, about, name, efforts }) => ({ id: m, about: about ?? name, efforts }));
    }
    for (const d of team.filter((x) => x.settings && !models[x.id])) {
      if (!checked.get(chosen[d.id].id)?.status) await checkOne(chosen[d.id].id);
      const { noModel } = checked.get(chosen[d.id].id)?.status ?? {};
      if (noModel) throw new UserError(`${d.name} is set to the model ${noModel}, which is not available. Open ${d.name} next to the task and choose another model, or leave it out of this task.`);
    }
    mayStart();
    const stopper = new AbortController();
    const toDiscord = discord.follow(id, task, { nameOf: (x) => defOf(x)?.name ?? x, past: again ? history(id) : [], unattended });
    const run = { root: folder.root, question: options.question, unattended, parent, accounts: team.map((d) => chosen[d.id].id), team: team.map((d) => d.id), answers: new Map(), listeners: new Set(), control: {} };
    run.control.left = () => { run.left = true; run.stop(); };
    run.stop = () => { stopper.abort(); for (const q of run.answers.values()) q.resolve(false); };
    // How full each plan is now, when that is known, to learn afterwards what a task takes.
    const plans = run.accounts.map((k) => ({ k, before: checked.get(k)?.status?.windows })), took = new Map();
    active.set(id, run);
    let begun;
    const started = new Promise((resolve) => { begun = resolve; });
    let problem, result;
    run.finished = orchestrate({
      runId: id, task, repo: folder.root, home, userHome, agreed, parent, stage, resume: again, options: { ...options, agents: run.team }, signal: stopper.signal, control: run.control,
      agents: team, author, bins: Object.fromEntries(team.map((d) => [d.id, a[d.id].command])),
      planner: options.planner, test: options.test, setup: options.setup, review: options.review, fix: options.fix, yes: (options.auto || unattended) && !options.issue, compare: options.compare, supervise: options.supervise, autoMerge: options.autoMerge && !options.issue, findTests: options.findTests, maxTokens: options.maxTokens, partTokens: unattended ? 0 : options.partTokens, record: recordText(allStats(), run.team), files: uploads.find(files),
      skills: { chosen: options.skills, auto: options.autoSkills }, mayAsk: options.askFirst && !unattended, pictures: options.pictures, autoSwitch: options.autoSwitch !== false, security: options.security !== false, circles: options.circles !== false, changeAgent: options.changeAgent !== false, critic: options.critic, duel: options.duel, preview: options.preview !== false, explain: options.explain, question: options.question, issue: options.issue, modelChoices, accounts: chosen, models, efforts: options.efforts,
      // Nobody is there for a scheduled task, so every question gets the careful answer: no.
      // Only an agent that goes in circles is replaced, once, because the others may well finish its part.
      // At night there is time to wait for a limit that resets before the morning.
      ask: unattended ? async (kind, _, e) => (atNight && kind === 'limit' && e.resetsAt > Date.now() && e.resetsAt < Date.now() + 6 * 3600000 ? 'wait' : kind === 'stuck' && e.times === 1 && e.others.length ? { to: e.others[0] } : false) : (kind, askId) => new Promise((resolve) => { run.answers.set(askId, { kind, resolve }); }),
      emit: (event) => { begun(); toDiscord(event); if (event.type === 'answer') run.answers.delete(event.id); /* also when it was taken back */ if (event.type === 'usage' && chosen[event.agent]) took.set(chosen[event.agent].id, (took.get(chosen[event.agent].id) ?? 0) + (event.input ?? 0) + (event.output ?? 0)); for (const send of run.listeners) send(event); },
    }).then((r) => { result = r; }).catch((e) => { problem = e; }).finally(async () => {
      begun();
      active.delete(id);
      run.accounts.forEach((x) => checked.delete(x)); // their usage has changed
      // The next stage of a big task goes before anything that waits. It shows its own plan first.
      // Finishing the rest of a merged stage later does not start the next one twice.
      const already = () => queue.list().some((q) => q.parent === id && q.stage) || listRuns().some((r) => r.parent === id && r.stage);
      const next = result?.status === 'merged' && !closing && !already() && nextStage(result.plan, readRun(id, home).stage, taskOf(readRun(id, home)));
      let started = false;
      if (next && restarting) queue.add({ task: next.task, root: run.root, options: { ...options, agents: run.team }, parent: id, stage: next.stage });
      else if (next) {
        const item = { task: next.task, root: run.root, options: { ...options, agents: run.team }, parent: id, stage: next.stage };
        await launch({ id: newRunId(), folder: run.root, unattended, ...item }).then(() => { started = true; }, (e) => { queue.putBack(queue.take(queue.add(item).id), e.message); });
      }
      for (const send of run.listeners) send(null);
      if (!started && !run.question) startNext(run.root);
      night.tick().catch((e) => console.error(e));
      learnFrom(id, result?.status);
      trimFinished().catch((e) => console.error(e)); // a finished task's working copies are no longer needed
      const noting = closing ? null : Promise.all(plans.filter((p) => p.before?.length && took.get(p.k)).map(async ({ k, before }) => { try { await checkOne(k); rates.note(k, before, checked.get(k)?.status?.windows, took.get(k)); } catch { /* the account is gone */ } })).finally(() => pending.delete(noting));
      if (noting) { pending.add(noting); await noting; }
    });
    await started; // now its files exist, so the page can open it
    if (problem) throw problem;
    return { id };
  }

  const ideas = openIdeas(home), thinking = new AbortController();
  /** After a task with trouble, one agent looks for what would have prevented it. The user decides what becomes of that. */
  function learnFrom(id, status) {
    const r = ['merged', 'kept', 'reported'].includes(status) && !closing && !restarting ? readRun(id, home) : null, options = r?.options ?? {};
    // What a stranger wrote in an issue must not reach later tasks.
    if (!r || options.learn === false || options.question || options.issue || ideas.list().some((x) => x.run === id)) return;
    const events = history(id), trouble = troubleIn(events), def = defs().find((d) => d.id === (r.boss ?? events.find((e) => e.type === 'run')?.planner));
    if (!trouble.length || !def || !canPlan(def) || !known()?.[def.id]?.ok) return;
    const k = accounts.get(options.accounts?.[def.id] ?? `${def.id}-main`), model = options.models?.[def.id], workDir = path.join(runsDir, id, 'side');
    fs.mkdirSync(workDir, { recursive: true });
    const job = callAgent(def, { command: known()[def.id].command, env: accounts.env(k.id), model: model === 'auto' ? undefined : model, cwd: r.root, schema: LEARN_SCHEMA, workDir, name: 'learn', timeoutMs: 10 * 60000, idleMs: 5 * 60000, signal: thinking.signal,
      prompt: learnPrompt({ task: taskOf(r), trouble, notes: memory.list(r.root).map((l) => l.text), rules: rules.get(r.root), skills: listSkills({ home, userHome, agents: defs() }).filter((s) => s.from === 'Yours').map((s) => s.name) }) })
      .then((a) => { if (a.ok && fs.existsSync(path.join(runsDir, id))) ideas.add(id, r.root, a.data.ideas); }).catch((e) => console.error(e)).finally(() => pending.delete(job));
    pending.add(job);
  }
  function takeIdea(id, text) {
    const x = ideas.find(id), words = String(text ?? x.text).trim() || x.text;
    if (x.kind === 'note') memory.add(x.root, words, 'you');
    else if (x.kind === 'rule') { const now = rules.get(x.root); rules.set(x.root, { ...now, words: [now.words, words.replace(/\s+/g, ' ')].filter(Boolean).join('\n') }); } else newSkill({ name: x.title, description: x.why || x.title, text: words });
    ideas.remove(id);
  }
  /** One of the user's own skills, under a name that is still free. */
  function newSkill(s) {
    for (let n = 1; ; n++) try { return saveSkill(home, { ...s, name: n === 1 ? s.name : `${s.name} ${n}` }); } catch (e) { if (n > 20 || !/already have/.test(e.message)) throw e; }
  }

  const tokensOf = (id) => history(id).reduce((n, e) => n + (e.type === 'usage' ? (e.input ?? 0) + (e.output ?? 0) : 0), 0);
  const night = openNight(home, {
    ready: (root) => !closing && !restarting && ![...active.values()].some((r) => r.root === root && !r.question),
    look: (id) => { try { const s = summary(id); return { live: s.live || restarting, status: s.status, tokens: s.live ? 0 : tokensOf(id) }; } catch { return null; } },
    goOn: (id) => resume(id, undefined, undefined, true),
    halt: (id) => active.get(id)?.stop(),
    async start({ task, root, options }, left) {
      const f = await inspectFolder(root);
      if (f.state !== 'ready') throw new UserError(f.state === 'unsaved' ? 'Skipped, because the project had unsaved changes.' : 'Skipped, because the project has no git yet. Run one task in it first.');
      return (await launch({ id: newRunId(), task, folder: root, options: cleanOptions({ ...options, maxTokens: left }), unattended: true, night: true })).id;
    },
    ended: (n) => discord.night(n),
  });

  function exportRecipe(b) {
    const t = templates.list().find((x) => x.id === b.template);
    if (!t) throw new UserError('Choose a template first.');
    const root = text(b.folder), own = listSkills({ home, userHome, agents: defs() }).filter((s) => s.from === 'Yours' && (t.options?.skills ?? []).includes(s.id));
    return cleanRecipe({ orchestrator: 1, name: t.name, about: b.about, task: t.task, options: t.options, rules: root && b.rules === true ? rules.get(root) : undefined, notes: root && b.notes === true ? memory.list(root).map((l) => l.text) : [],
      skills: own.map((s) => { const k = readSkill(home, path.basename(s.dir)); return { name: k.name, description: k.description, text: k.text }; }) });
  }
  async function importRecipe(b) {
    const r = readRecipe(b.text), root = text(b.folder) && (await inspectFolder(text(b.folder))).root;
    const skills = r.skills.map((s) => newSkill(s).id);
    templates.add(r.name, r.task, cleanOptions({ ...r.options, skills }));
    if (root && b.rules === true) rules.set(root, stricter(rules.get(root), r.rules));
    if (root && b.notes === true) for (const n of r.notes) memory.add(root, n, 'you');
    return { name: r.name };
  }

  const counted = new Map(); // run id -> { stamp, stats }
  function allStats() {
    return addStats(listRuns().map(({ id }) => {
      const { mtimeMs } = fs.statSync(path.join(runsDir, id, 'events.jsonl'), { throwIfNoEntry: false }) ?? {};
      if (counted.get(id)?.stamp !== mtimeMs) counted.set(id, { stamp: mtimeMs, stats: readStats(history(id)) });
      return counted.get(id).stats;
    }));
  }

  // Total tokens spent across every task, bucketed by day/week/month/all-time.
  const usageOf = new Map(); // run id -> { stamp, events: [{ t, input, output }] }
  function tokenTotals() {
    const runs = listRuns(), events = [];
    for (const { id } of runs) {
      const { mtimeMs } = fs.statSync(path.join(runsDir, id, 'events.jsonl'), { throwIfNoEntry: false }) ?? {};
      if (usageOf.get(id)?.stamp !== mtimeMs) usageOf.set(id, { stamp: mtimeMs, events: history(id).filter((e) => e.type === 'usage').map((e) => ({ t: e.t, input: e.input, output: e.output })) });
      events.push(...usageOf.get(id).events);
    }
    return { ...usageTotals(events), runs: runs.length };
  }

  // How much disk each run's working copies take, and which can be freed. Finished runs keep their history; only the copies (with build output) go.
  const sizeOf = new Map(); // run id -> { stamp, bytes }
  function runBytes(id) {
    const dir = path.join(runsDir, id), trees = (readRun(id, home).trees ?? []).filter((d) => fs.existsSync(d));
    const { mtimeMs } = fs.statSync(path.join(dir, 'events.jsonl'), { throwIfNoEntry: false }) ?? {};
    const stamp = `${mtimeMs}|${trees.join('|')}`;
    if (sizeOf.get(id)?.stamp !== stamp) sizeOf.set(id, { stamp, bytes: dirSize(dir) });
    return sizeOf.get(id).bytes;
  }
  function storageView() {
    // A running task's copies change constantly and are huge while it builds, so they are not walked here; they are freed as its parts finish.
    const runs = listRuns().map((s) => { const info = readRun(s.id, home); return { id: s.id, task: s.task, status: s.status, live: s.live, root: s.root, bytes: s.live ? null : runBytes(s.id), trimmable: canTrim(info, s.status, s.live) }; });
    return { runs, total: runs.reduce((n, r) => n + (r.bytes ?? 0), 0), home };
  }
  /** Free the working copies of finished runs that still have them. `auto` leaves kept and interrupted runs for the user. Returns how many copies went. */
  async function trimFinished(auto = true) {
    const ok = auto ? canTrimAuto : canTrim;
    let freed = 0;
    for (const s of listRuns()) {
      let info; try { info = readRun(s.id, home); } catch { continue; }
      if (!ok(info, s.status, s.live)) continue;
      try { freed += (await trimRun(s.id, home)).freed; sizeOf.delete(s.id); } catch (e) { if (!(e instanceof UserError)) console.error(e); }
    }
    return freed;
  }
  trimFinished().catch((e) => console.error(e)); // reclaim left-over copies from finished runs at start-up

  /** What a plan with these parts will probably use. `parts` names the agent of each. */
  function forecastFor(id, parts) {
    const r = readRun(id, home), events = history(id), run = events.find((e) => e.type === 'run') ?? {}, options = r.options ?? {};
    const costs = listRuns().filter((x) => x.id !== id).flatMap((x) => {
      const { mtimeMs } = fs.statSync(path.join(runsDir, x.id, 'events.jsonl'), { throwIfNoEntry: false }) ?? {}, c = costOf.get(x.id);
      if (c?.stamp !== mtimeMs) costOf.set(x.id, { stamp: mtimeMs, costs: readCosts(history(x.id)) });
      return costOf.get(x.id).costs ?? [];
    });
    const account = (agent) => options.accounts?.[agent] ?? `${agent}-main`;
    return { agents: forecast({ parts: parts.filter((a) => defOf(a)).slice(0, 50), costs, boss: options.supervise ? run.planner : null, rate: (a, w) => rates.rate(account(a), w), windows: (a) => checked.get(account(a))?.status?.windows ?? [] }), supervise: Boolean(options.supervise) };
  }
  const costOf = new Map(), pending = new Set(); // looks at the usage after a task, which must end before the app does

  /** Start what is due. A time that passed while Orchestrator was closed counts once. */
  let looking = false;
  async function runDue() {
    if (looking || closing || restarting) return;
    looking = true;
    try {
      for (const s of schedule.list().filter((x) => !x.paused && x.next <= Date.now())) {
        if ([...active.values()].some((r) => r.root === s.root && !r.question)) continue; // when the project is free
        const last = { at: Date.now() };
        try {
          const f = await inspectFolder(s.root);
          if (!s.options.question && f.state !== 'ready') throw new UserError(f.state === 'unsaved' ? 'Skipped, because the project had unsaved changes.' : 'Skipped, because the project has no git yet. Run one task in it first.');
          last.run = (await launch({ id: newRunId(), task: s.task, folder: s.root, options: cleanOptions({ ...s.options, compare: false }), agreed: undefined, files: s.files, unattended: true })).id;
        } catch (e) { last.problem = e.message; }
        try { schedule.change(s.id, (x) => { x.last = last; x.next = nextTime(x); }); } catch { /* removed meanwhile */ }
      }
    } finally { looking = false; }
  }
  /* Starting again with new files, without losing a task that works. */
  const noteFile = path.join(home, 'restart.json');
  let restarting = null, fetching = null; // { now }; the download that is going on
  async function restart(now) {
    if (!onRestart) throw new UserError('Close Orchestrator and open it again to use the new version. Your tasks can be continued.');
    if (restarting) { if (now) { restarting.now = true; for (const r of active.values()) r.stop(); } return; }
    if (update.news?.()) await (fetching ??= update.fetch().finally(() => { fetching = null; }));
    if (!(await update.works())) throw new UserError('The new version cannot start, so nothing was changed. Perhaps the update is not complete.');
    if (restarting) return;
    const goOn = [], mine = restarting = { now, goOn };
    const working = [...active].map(([id, r]) => { if (now) r.stop(); else if (!r.question) r.control.leave?.(true); return r.finished.then(() => { if (!r.question && (r.left || restarting?.now) && summary(id).status === 'stopped') goOn.push({ id, unattended: r.unattended }); }); });
    Promise.all(working).then(async () => {
      if (restarting !== mine) { // called off, but somebody had stopped already
        for (const x of goOn) if (!restarting) resume(x.id, undefined, undefined, x.unattended).catch((e) => console.error(e)); else if (!restarting.goOn.some((y) => y.id === x.id)) restarting.goOn.push(x);
        return;
      }
      await new Promise((resolve) => { setTimeout(resolve, 300); }); // the page hears the answer first
      fs.writeFileSync(noteFile, JSON.stringify({ at: Date.now(), runs: goOn }));
      await onRestart();
    }).catch((e) => { restarting = null; console.error(e); });
  }
  function stayOn() { if (!restarting || restarting.now) return; restarting = null; for (const r of active.values()) r.control.leave?.(false); }
  /** Go on with what worked before the app started again. */
  async function carryOn() {
    let note;
    try { note = JSON.parse(fs.readFileSync(noteFile, 'utf8')); } catch { return; }
    fs.rmSync(noteFile, { force: true });
    for (const x of note.runs ?? []) await resume(x.id, undefined, undefined, x.unattended).catch((e) => { if (!(e instanceof UserError)) console.error(e); }); // it can still be continued by hand
    for (const root of new Set(queue.list().map((q) => q.root))) if (![...active.values()].some((r) => r.root === root && !r.question)) startNext(root);
  }
  // Only asks GitHub for the newest commit. "updates": false in the config switches it off.
  const askGithub = () => { if (onRestart && !closing && readConfig(home).updates) update.check?.().catch(() => {}); };
  const firstLook = setTimeout(askGithub, 3000), looks = setInterval(askGithub, 6 * 3600000);
  firstLook.unref(); looks.unref();
  const clock = setInterval(() => { runDue().catch((e) => console.error(e)); night.tick().catch((e) => console.error(e)); }, 20000);
  clock.unref();
  async function addSchedule(b) {
    const task = String(b.task ?? '').trim();
    if (!task) throw new UserError('Describe the task first.');
    if (b.issue) throw new UserError('A task from an issue needs you to look at its plan, so it cannot be scheduled.');
    if (!String(b.folder ?? '').trim()) throw new UserError('Choose a project folder first.');
    const options = cleanOptions({ ...b, compare: false, issue: undefined });
    if (!options.maxTokens) throw new UserError('Set a token limit first, because nobody watches a scheduled task.');
    const { root } = await inspectFolder(String(b.folder).trim()), files = (Array.isArray(b.files) ? b.files : []).map(String).slice(0, 10);
    uploads.find(files);
    return schedule.add({ task, root, options, files, every: b.every, at: b.at, day: b.day });
  }

  /** A question about a task, beside it. */
  async function askSide(id, b) {
    if (side.list(id).busy) throw new UserError('Wait for the answer first, or stop it.');
    const info = readRun(id, home), options = info.options ?? {}, a = known() ?? await refreshAgents();
    const can = defs().filter((d) => canPlan(d) && a[d.id]?.ok);
    const def = can.find((d) => d.id === b.agent) ?? can.find((d) => d.id === (history(id).find((e) => e.type === 'run')?.planner)) ?? can[0];
    if (!def) throw new UserError('No agent is ready that can read without changing files.');
    const k = accounts.get(options.accounts?.[def.id] ?? `${def.id}-main`), env = accounts.env(k.id), model = options.models?.[def.id];
    if (!(await loginStatus(def, a[def.id].command, env))) throw new UserError(`${def.name} is not signed in. Choose another agent.`);
    side.ask(id, {
      question: b.text, root: info.root, info, events: history(id), copies: (info.trees ?? []).filter((d) => fs.existsSync(d)),
      who: { def, command: a[def.id].command, env, model: model === 'auto' ? undefined : model, effort: options.efforts?.[def.id] },
    });
    return side.list(id);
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
    // A task that came from review comments updates that pull request's branch, instead of opening a second one.
    if (r.options?.issue?.pull) return updatePullRequest(r.root, gh, { branch: r.combined, head: r.options.issue.pull });
    const { plan } = history(id).findLast((e) => e.type === 'plan');
    const parts = plan.subtasks.map((s) => `- ${s.title} `).join('\n');
    return openPullRequest(r.root, gh, { branch: r.combined, base: r.branch, title: r.task.split('\n')[0].slice(0, 70), body: `${plan.rewritten_task}\n\nParts:\n${parts}\n${r.options?.issue ? `\nCloses #${r.options.issue.number}\n` : ''}` });
  }

  /** The open pull request that this kept task's branch is the head of, with its unresolved review comments. */
  async function prFor(id) {
    const r = readRun(id, home);
    if (r.status !== 'kept' || !r.combined) return { pr: null };
    const oid = await tryGit(r.root, 'rev-parse', r.combined);
    if (oid.code !== 0) return { pr: null };
    return { pr: await openPullFor(r.root, gh, oid.stdout.trim()) };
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

  /** The same history as the live stream, in pieces, for connections that cannot stay open. */
  function logSince(id, after) {
    const live = active.has(id), all = history(id), next = all.filter((e) => e.n > after), events = next.slice(0, 400);
    const more = next.length > events.length, s = !live && !more ? summary(id) : null;
    if (s?.status === 'interrupted') events.push({ n: events.at(-1)?.n ?? after, t: s.created, type: 'status', status: 'interrupted' });
    return { events, more, ended: Boolean(s), now: Date.now() };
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

  /** Give the user's answer to a question of a task. */
  function answerAsk(id, n, body) {
    const run = active.get(id);
    if (!run) throw new UserError('This task is no longer running.');
    const answer = run.answers.get(n);
    if (!answer) throw new UserError('This question was already answered.');
    let reply;
    if (answer.kind === 'plan' && text(body.change)) reply = { change: text(body.change).slice(0, 4000) };
    else if (answer.kind === 'plan' && body.yes === true && body.plan) {
      const problems = planProblems(editedPlan({}, body.plan), run.team);
      if (problems.length) throw new UserError(`This plan would not work: ${problems.join('; ')}.`);
      reply = { plan: body.plan };
    }
    run.answers.delete(n);
    if (answer.kind === 'merge' && Array.isArray(body.comments) && body.comments.length) reply = { comments: body.comments };
    if (answer.kind === 'questions' && Array.isArray(body.answers)) reply = { answers: body.answers };
    answer.resolve(reply ?? (answer.kind === 'rejected' ? (typeof body.to === 'string' ? { to: body.to } : ['again', 'use'].includes(body.choice) && body.choice) : answer.kind === 'pick' ? String(body.pick ?? '') || false : answer.kind === 'limit' && (['other', 'wait'].includes(body.choice) || typeof body.to === 'string') || ['unfinished', 'stuck'].includes(answer.kind) && (body.choice === 'again' || typeof body.to === 'string') ? (body.to ? { to: body.to } : body.choice) : body.yes === true));
  }

  /** `session` is set for a device outside this computer, which may do less. */
  async function route(req, res, url, session) {
    const [, api, area, id, action, more] = url.pathname.split('/');
    if (api !== 'api') return null;
    if (session && !mayAsk(req.method, area, id, action)) throw new UserError('This can only be done at the computer.');
    const mine = (folder) => { if (session && !listRuns().some((r) => samePath(r.root, folder))) throw new UserError('From outside, only projects that have had a task here can be used.'); return folder; };
    const read = async (max) => { const b = await readBody(req, max); if (!session) return b; if (b.folder !== undefined) mine(String(b.folder)); return withoutPower(b); };
    if (req.method === 'GET') {
      if (area === 'state') {
        const a = known();
        if (a && Date.now() - lastLook > 15000 && defs().some((d) => !a[d.id]?.ok)) { lastLook = Date.now(); refreshAgents().catch((e) => console.error(e)); } // perhaps the user has fixed it since
        const runs = listRuns(), { problems } = readConfig(home);
        return {
          outside: session ? true : undefined, now: Date.now(), version: update.version, update: update.ready() || update.news?.() || restarting ? { changes: update.news?.()?.changes, count: update.news?.()?.count, fetching: fetching ? true : undefined, can: Boolean(onRestart), waiting: Boolean(restarting), now: Boolean(restarting?.now) } : undefined,
          agents: defs().map((d) => ({ id: d.id, name: d.name, color: d.color, canPlan: canPlan(d), hasAccounts: hasAccounts(d), level: levelOf(d), levels: levelsOf(d), choices: levelsOf(d, true), ok: Boolean(a?.[d.id]?.ok), version: a?.[d.id]?.version, problem: a ? a[d.id]?.problem : undefined, checking: !a })),
          queue: queue.list().map((q) => ({ id: q.id, task: q.task, root: q.root, problem: q.problem })),
          ideas: session ? undefined : ideas.list().map((x) => x.run), night: ['planned', 'working'].includes(night.view()?.state) || undefined, problems, runs, projects: [...new Set(runs.map((r) => r.root))].slice(0, 6),
        };
      }
      if (area === 'stats') return allStats();
      if (area === 'tokens') return tokenTotals();
      if (area === 'storage') return storageView();
      if (area === 'memory') return { projects: memory.all() };
      if (area === 'templates') return { templates: templates.list() };
      if (area === 'schedule') return { tasks: schedule.list().map(({ options, files, ...s }) => ({ ...s, maxTokens: options.maxTokens, autoMerge: options.autoMerge && Boolean(options.test), supervise: options.supervise, question: options.question,
        // More than the standard permissions are a standing grant here, so they are always shown.
        wide: defs().filter((d) => !options.agents || options.agents.includes(d.id)).flatMap((d) => { const l = levelOf(d, options.permissions?.[d.id]); return ['commands', 'full'].includes(l) ? [`${d.name}: ${levelsOf(d).find((x) => x.id === l)?.name ?? l}`] : []; }) })) };
      if (area === 'checks') return githubChecks((await inspectFolder(mine(url.searchParams.get('folder') || '.'))).root, gh, url.searchParams.has('log'));
      if (area === 'issues') {
        const root = (await inspectFolder(mine(url.searchParams.get('folder') || '.'))).root, number = Number(url.searchParams.get('number'));
        return number > 0 ? { comments: await issueComments(root, gh, number) } : { issues: await openIssues(root, gh) };
      }
      if (area === 'deps') { const d = await outdatedDeps((await inspectFolder(url.searchParams.get('folder') || '.')).root); return { ...d, task: upgradeTaskText(d) }; }
      if (area === 'config') {
        const have = new Set(defs().map((d) => d.id));
        return { file: readConfig(home).file, presets: Object.entries(PRESETS).filter(([x]) => !have.has(x)).map(([x, p]) => ({ id: x, name: p.name, found: locate({ ...p, id: x }).length > 0, key: p.key?.match(/\w+/)?.[0], through: p.engine === 'claude' ? 'Claude' : undefined })) };
      }
      if (area === 'accounts') {
        const v = accountsView(url.searchParams.has('refresh') ? 0 : 60000);
        return session ? { ...v, accounts: v.accounts.map((a) => ({ ...a, status: a.status && { ...a.status, email: undefined } })) } : v;
      }
      if (area === 'folders') return listFolders(url.searchParams.get('path'));
      if (area === 'inspect') { const f = await inspectFolder(mine(url.searchParams.get('path') || '.')); return { ...f, changes: f.changes.slice(0, 20), count: f.changes.length }; }
      if (area === 'runs' && isRunId(id ?? '') && action === 'events') { readRun(id, home); stream(req, res, id); return undefined; }
      if (area === 'remote') return remote.view();
      if (area === 'discord') return discord.view();
      if (area === 'ideas') return { ideas: ideas.list() };
      if (area === 'night') return { night: night.view(), now: Date.now() };
      if (area === 'rules') return rules.get((await inspectFolder(url.searchParams.get('folder') || '.')).root);
      if (area === 'runs' && isRunId(id ?? '') && action === 'log') return logSince(id, Number(url.searchParams.get('after')) || 0);
      if (area === 'runs' && isRunId(id ?? '') && action === 'pictures') {
        if (!PICTURE.test(more ?? '')) return null;
        const file = path.join(runsDir, id, 'pictures', more);
        if (!fs.existsSync(file)) return null;
        res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'private, max-age=86400' });
        res.end(fs.readFileSync(file));
        return undefined;
      }
      if (area === 'runs' && isRunId(id ?? '') && action === 'elements') {
        if (!PICTURE.test(more ?? '')) return null;
        try { return { parts: JSON.parse(fs.readFileSync(path.join(runsDir, id, 'pictures', `${more}.json`), 'utf8')) }; } catch { return { parts: [] }; } // a picture from before
      }
      if (area === 'runs' && isRunId(id ?? '') && action === 'forecast') return forecastFor(id, (url.searchParams.get('parts') ?? '').split(',').filter(Boolean));
      if (area === 'runs' && isRunId(id ?? '') && action === 'side') { readRun(id, home); return side.list(id); }
      if (area === 'runs' && isRunId(id ?? '') && action === 'github') return githubState(readRun(id, home).root, gh);
      if (area === 'runs' && isRunId(id ?? '') && action === 'pr') return prFor(id);
      if (area === 'skills' && id) return readSkill(home, id);
      if (area === 'skills') {
        const root = url.searchParams.get('folder') ? mine(url.searchParams.get('folder')) : undefined;
        return { skills: listSkills({ home, root, userHome, agents: defs() }).map(({ dir: _, ...k }) => k) };
      }
      if (area === 'runs' && isRunId(id ?? '') && action === 'diff') return diff(id, url.searchParams);
    }
    if (req.method === 'POST' && area === 'files') {
      const body = await read(28 * 1024 * 1024); // 20 MB, written as text
      return uploads.add(body.name, body.data);
    }
    if (req.method === 'POST' && area === 'remote') {
      if (id === 'on') await remote.start(); else if (id === 'off') await remote.stop(); else if (id === 'code') remote.newCode(); else if (id === 'devices' && action) remote.drop(action); else return null;
      return remote.view();
    }
    if (req.method === 'POST' && area === 'ideas') { const body = await read(); if (action === 'take') takeIdea(id, body.text); else if (action === 'drop') ideas.remove(id); else return null; return {}; }
    if (req.method === 'POST' && area === 'night') {
      const body = await read();
      if (id === 'stop') { const now = night.stop(); active.get(now)?.stop(); return {}; }
      if (id === 'clear') { night.clear(); return {}; }
      if (id) return null;
      const { root } = await inspectFolder(String(body.folder ?? '').trim() || '.');
      night.plan({ jobs: body.jobs, root, options: { ...cleanOptions({ ...body, compare: false, question: false, issue: undefined }) }, budget: Number(body.budget), at: atClock(body.at) });
      night.tick().catch((e) => console.error(e));
      return {};
    }
    if (req.method === 'POST' && area === 'recipes') { const body = await read(2000000); if (id === 'export') return exportRecipe(body); if (id === 'look') return readRecipe(body.text); if (id === 'import') return importRecipe(body); return null; }
    if (req.method === 'POST' && area === 'restart') { const body = await read(); if (id === 'cancel') stayOn(); else await restart(body.now === true); return {}; }
    if (req.method === 'POST' && area === 'storage') { await read(); if (id && isRunId(id)) { if (active.has(id)) throw new UserError('This task is still running.'); sizeOf.delete(id); return trimRun(id, home); } return { freed: await trimFinished(false) }; }
    if (req.method === 'POST' && area === 'rules') { const body = await read(), { root } = await inspectFolder(String(body.folder ?? '').trim() || '.'); rules.set(root, body); return rules.get(root); }
    if (req.method === 'POST' && area === 'discord') { // its address is as good as a password, so it never leaves this computer again
      const body = await read();
      if (id === 'find') return discord.findBot(body.token);
      if (id === 'connect') await discord.connect(body.url, body.level); else if (id === 'bot') await discord.connectBot(body.token, body.channel, body.level); else if (id === 'level') discord.setLevel(body.level); else if (id === 'test') await discord.test(); else if (id === 'off') discord.disconnect(); else return null;
      return discord.view();
    }
    if (req.method === 'POST' && area === 'memory') {
      const body = await read();
      if (action === 'remove') { memory.remove(id); return {}; }
      if (id) { memory.change(id, body.text); return {}; }
      const { root } = await inspectFolder(String(body.folder ?? '').trim() || '.');
      if (!memory.add(root, body.text, 'you')) throw new UserError('That is empty, or already there.');
      return {};
    }
    if (req.method === 'POST' && area === 'templates') {
      const body = await read();
      if (id && action === 'remove') { templates.remove(id); return {}; }
      if (id) return null;
      // Permissions are given for one task and never kept, and a folder, files or an issue belong to one task too.
      const { permissions: _, issue: _i, explain: _e, ...options } = cleanOptions(body);
      return { id: templates.add(body.name, body.task, options).id };
    }
    if (req.method === 'POST' && area === 'schedule') {
      const body = await read();
      if (!id) return { id: (await addSchedule(body)).id };
      if (action === 'remove') { schedule.remove(id); return {}; }
      if (action === 'pause') { schedule.change(id, (s) => { s.paused = body.paused === true; s.next = nextTime(s); }); return {}; }
      if (action !== 'start') return null;
      const item = schedule.list().find((s) => s.id === id);
      if (item) free(item.root);
      schedule.change(id, (s) => { s.next = Date.now(); s.paused = false; });
      await runDue();
      const { last } = schedule.list().find((s) => s.id === id) ?? {};
      if (last?.problem) throw new UserError(last.problem);
      return { id: last?.run };
    }
    if (req.method === 'POST' && area === 'queue') {
      if (action === 'remove') { queue.take(id); return {}; }
      if (action !== 'start') return null;
      const item = queue.list().find((q) => q.id === id);
      if (item) free(item.root);
      return startQueued({ ...queue.take(id), problem: undefined });
    }
    if (req.method === 'POST' && area === 'config') {
      const body = await read();
      if (id === 'open') { openConfig(readConfig(home).file); return {}; }
      if (id === 'permissions') { setPermissions(home, String(body.id), body.level); return {}; }
      if (id === 'add') { addPreset(home, String(body.id)); return {}; }
      return null;
    }
    if (req.method === 'POST' && area === 'accounts') {
      const body = await read();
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
      if (!id) return saveSkill(home, await read());
      if (action === 'remove') { removeSkill(home, id); return {}; }
      return null;
    }
    if (req.method === 'POST' && area === 'runs') {
      const body = await read();
      if (!id) return start(body);
      if (!isRunId(id)) return null;
      const run = active.get(id);
      if (action === 'delete') {
        if (run || summary(id).status !== 'interrupted' && !ENDED.includes(summary(id).status)) throw new UserError('Stop this task before deleting it.');
        if ([...active.values()].some((r) => r.parent === id)) throw new UserError('A follow-up of this task is still running. Wait for it, or stop it first.');
        await side.stop(id);
        await clean(id, home);
        return {};
      }
      if (action === 'side') { if (body.stop) { await side.stop(id); return {}; } return askSide(id, body); }
      if (action === 'continue') return resume(id, body.models, body.permissions); // from outside, no permissions arrive here
      if (action === 'undo') {
        free(readRun(id, home).root);
        await undoMerge(id, home, readConfig(home).author);
        return {};
      }
      if (action === 'try') return tryOut(id, body.command);
      if (action === 'github') return sendToGithub(id, body);
      if (!run) throw new UserError('This task is no longer running.');
      if (action === 'handover') {
        const to = String(body.to), model = body.model === undefined ? undefined : text(body.model) ?? '';
        if (model && !MODEL_NAME.test(model)) throw new UserError(`"${model}" is not a model name.`);
        const efforts = checked.get(run.accounts[run.team.indexOf(to)])?.status?.models?.find((m) => m.id === model)?.efforts;
        run.control.handOver(String(body.lane), to, model === undefined ? undefined : { model, efforts, rest: body.rest === true });
        return {};
      }
      if (action === 'message') { run.control.message(body.lane, body.text); return {}; }
      if (action === 'stop') { run.stop(); return {}; }
      if (action === 'early') { if (!run.control.mergeEarly) throw new UserError('No part is finished yet.'); return run.control.mergeEarly(body.sure === true); }
      if (action === 'answer') {
        answerAsk(id, body.ask, body);
        return {};
      }
    }
    return null;
  }

  const answerWith = (res, code, data) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(data)); };
  const pages = new Map([...new Set([...Object.values(FILES), ['login.html'], ['login.js']].map(([f]) => f))].map((f) => [f, fs.readFileSync(path.join(WEB, f))]));
  const sendFile = (res, file) => { res.writeHead(200, { 'Content-Type': `${file[1]}; charset=utf-8`, 'Cache-Control': 'no-cache' }); res.end(pages.get(file[0])); };
  const fail = (res, e) => {
    if (!(e instanceof UserError)) console.error(e);
    if (!res.headersSent) answerWith(res, e instanceof UserError ? 400 : 500, { error: e.message }); else res.end();
  };
  async function respond(req, res, url, session) {
    const data = await route(req, res, url, session);
    if (data === null) answerWith(res, 404, { error: 'Not found.' }); else if (data !== undefined) answerWith(res, 200, data);
  }
  const LOGIN = { '/': ['login.html', 'text/html'], '/login.js': ['login.js', 'text/javascript'], '/style.css': FILES['/style.css'], '/icon.svg': FILES['/icon.svg'] };
  const remote = openRemote({
    tunnel,
    loginFiles: (p) => { const f = Object.hasOwn(LOGIN, p) && LOGIN[p]; return f && { type: f[1], body: pages.get(f[0]) }; },
    async handle(req, res, url, session) {
      try {
        const file = req.method === 'GET' && Object.hasOwn(FILES, url.pathname) && FILES[url.pathname];
        if (file) sendFile(res, file); else await respond(req, res, url, session);
      } catch (e) { fail(res, e); }
    },
  });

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
      if (file) return sendFile(res, file);
      await respond(req, res, url);
    } catch (e) { fail(res, e); }
  });
  return { server, active, carryOn, close: () => { closing = true; clearInterval(clock); clearTimeout(firstLook); clearInterval(looks); side.stopAll(); thinking.abort(); return Promise.all([remote.stop(), discord.close(), ...pending]); } };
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
  for (const p of port ? Array.from({ length: 20 }, (_, i) => port + i).filter((n) => n < 65536) : []) {
    const error = await new Promise((resolve) => {
      const failed = (e) => { app.server.off('listening', ready); resolve(e); }, ready = () => { app.server.off('error', failed); resolve(null); };
      app.server.once('error', failed).once('listening', ready).listen(p, '127.0.0.1');
    });
    const url = `http://127.0.0.1:${p}`;
    if (!error) return { url, already: false };
    if (error.code !== 'EADDRINUSE' && error.code !== 'EACCES') throw error;
    const other = await fetch(url, { signal: AbortSignal.timeout(2000) }).catch(() => null);
    if (other?.headers.get('x-orchestrator')) return { url, already: true };
  }
  return { url: `http://127.0.0.1:${await listenAnywhere(app.server)}`, already: false };
}
