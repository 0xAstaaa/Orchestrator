import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { callAgent } from './agents.mjs';
import { builtIn, canPlan, canRunCommands } from './config.mjs';
import { openRules, restoreLocked, withRules } from './rules.mjs';
import { planSchema, REVIEW_SCHEMA, CHECK_SCHEMA, plannerPrompt, workerPrompt, reviewPrompt, resumePrompt, circlesText, fixPrompt, clashPrompt, comparePlan, messagesText, editedPlan, planProblems, pathsOverlap, cleanPlan, newParts, moreParts, talkPrompt, TALK_SCHEMA, critiquePrompt, attackPrompt, ROUND_SCHEMA, roundPrompt, supervisePrompt, ANSWER_SCHEMA, cleanQuestions, picturesPrompt, safetyPrompt, questionPrompt, explainPrompt, EXPLAIN_SCHEMA, taskOf } from './plan.mjs';
import { watchForCircles } from './circles.mjs';
import { quickScan } from './safety.mjs';
import { openMemory } from './memory.mjs';
import { takePictures } from './pictures.mjs';
import { UserError, git, tryGit, inspectFolder, prepareFolder, freeBranch, addWorktree, reopenWorktree, lookAt, commitAll, changedFiles, commitsSince, merge, checkIdentity, whoIsUser, readSettings, restoreSettings, ownCommits, clashMarks, checkLink } from './git.mjs';
import { levelOf } from './permissions.mjs';
import { toolsHere } from './find.mjs';
import { killLeftovers, run } from './proc.mjs';
import { listSkills } from './skills.mjs';

export const defaultHome = () => process.env.ORCH_HOME ?? path.join(os.homedir(), '.orchestrator');
export const newRunId = () => `${new Date().toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-')}-${crypto.randomBytes(2).toString('hex')}`;
export const isRunId = (id) => /^\d{8}-\d{4}-[0-9a-f]{4}$/.test(id);
const script = path.join(import.meta.dirname, '..', 'bin', 'orchestrate.mjs');
export const cleanCommand = (runId) => `node "${script}" clean ${runId}`;

class Stopped extends Error {}

const eventsOf = (workDir) => {
  const file = path.join(workDir, 'events.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } }) : [];
};
const FIX_ROUNDS = 2;
const SEND_BACKS = 3; // how often the supervisor returns a part before the user decides
const ROUNDS = 5; // how often it hands out more work before the user decides

const cleanPage = (d) => {
  const text = (v, n = 4000) => String(v ?? '').trim().slice(0, n), lines = (v, n) => (Array.isArray(v) ? v : []).map((x) => text(x, 600)).filter(Boolean).slice(0, n);
  const list = (v, keys, n) => (Array.isArray(v) ? v : []).map((x) => Object.fromEntries(keys.map((k) => [k, text(x?.[k], 1000)]))).filter((x) => x[keys[0]] || x[keys[1]]).slice(0, n);
  return { summary: text(d.summary), how: text(d.how_it_works, 8000), parts: list(d.parts, ['name', 'path', 'does'], 12), run: list(d.run, ['what', 'command'], 12), first: lines(d.read_first, 5), care: lines(d.watch_out, 6) };
};
/** The same page as plain text, for follow-ups and the side chat. */
const pageText = (p) => [p.summary, p.how, p.parts.map((x) => `- ${x.name} (${x.path}): ${x.does}`).join('\n'), p.run.map((x) => `- ${x.what}: ${x.command}`).join('\n'), p.first.length && `Read first: ${p.first.join(', ')}`, p.care.map((x) => `- ${x}`).join('\n')].filter(Boolean).join('\n\n');
/** What the user wrote on lines of the result. */
const DUELS = 3; // how often one agent attacks and another repairs
const cleanComments = (given) => given.slice(0, 50).map((c) => ({ ...(c?.place ? { place: String(c.place).replace(/\s+/g, ' ').slice(0, 600) } : {}), file: String(c?.file ?? '').slice(0, 500), line: Number(c?.line) || 0, side: c?.side === 'old' ? 'old' : 'new', code: String(c?.code ?? '').trim().slice(0, 300), text: String(c?.text ?? '').trim().slice(0, 4000), remember: c?.remember === true })).filter((c) => c.text);
/** Parts of a plan that failed, or never started because of that. */
const unfinishedParts = (info) => (info.options?.compare ? [] : Object.entries(info.lanes ?? {}).filter(([id, l]) => !/^(fix|clash)-/.test(id) && ['failed', 'skipped'].includes(l.status)));

/** What can still be done with a task that is no longer running: 'continue' the work, 'merge' it, or nothing. */
export const nextStep = (info, status = info.status) => (!info.options ? null : status === 'merged' ? (unfinishedParts(info).length ? 'continue' : null) : status === 'kept' ? 'merge' : ['interrupted', 'stopped', 'failed', 'conflict'].includes(status) ? 'continue' : null);

/** What earlier tasks in this chain asked for and did, oldest first, for the planner of a follow-up. */
function storyOf(runId, home, brought = []) {
  const parts = [];
  for (let id = runId; id && parts.length < 5;) {
    let info;
    try { info = readRun(id, home); } catch { break; }
    const events = eventsOf(path.join(home, 'runs', id));
    const first = events.findLast((e) => e.type === 'plan')?.plan;
    const plan = first && { ...first, subtasks: [...first.subtasks, ...events.filter((e) => e.type === 'part').map((e) => e.sub)] };
    const done = events.filter((e) => e.type === 'lane' && e.summary).map((e) => `- ${plan?.subtasks.find((s) => s.id === e.id)?.title ?? e.id}: ${e.summary.slice(0, 1200)}`);
    const { warnings = [], issues, report } = events.findLast((e) => e.type === 'changes') ?? {};
    // Runs from before the open problems were saved have them only in their reviews.
    const open = issues ?? events.filter((e) => e.type === 'review' && e.state === 'done' && e.verdict === 'needs_changes').flatMap((e) => e.issues);
    const left = unfinishedParts(info).map(([part, l]) => {
      const s = plan?.subtasks.find((x) => x.id === part), so = l.status === 'skipped' ? 'never started' : brought.includes(l.tree?.branch) ? 'stopped before it was finished. What it did so far is in the current directory, so finish it instead of starting over' : 'stopped before it was finished, and its work is not in the current directory';
      return `- ${s?.title ?? part}: ${so}. It was asked for like this:\n${(s?.prompt ?? '').slice(0, 4000)}`;
    });
    if (info.said !== undefined) { parts.unshift(`The user asked a question: ${info.task.slice(0, 3000)}\nThe answer was: ${String(info.said).slice(0, 6000)}`); id = info.parent; continue; }
    parts.unshift(`The user asked: ${taskOf(info).slice(0, 5000)}\nThe goal was: ${(plan?.rewritten_task ?? '').slice(0, 3000)}\nWhat was done:\n${done.join('\n')}${report ? `\nWhat the supervisor reported at the end:\n${report.slice(0, 6000)}` : ''}${left.length ? `\nNot finished:\n${left.join('\n')}` : ''}${warnings.length ? `\nLeft open: ${warnings.join(' ')}` : ''}${open.length ? `\nProblems the cross-check found, not fixed yet:\n${open.map((i) => `- ${i.slice(0, 600)}`).join('\n')}` : ''}`);
    id = info.parent;
  }
  return parts.join('\n\n');
}

/**
 * Run one task from plan to merge.
 * opts: task, repo, agents (from the config; Claude and Codex when left out), ask(kind, id) -> boolean, emit(event), signal, runId,
 *       bins, accounts { name, env }, models and efforts, each with one entry per agent id,
 *       author { name, email } for commits (left out: the one git uses),
 *       agreed (folder state the user already accepted), planner, test, setup, review, planOnly, yes, timeoutMs, models, home,
 *       fix (repair what the tests and the cross-check find), skills { chosen: ids, auto }, userHome,
 *       compare (every agent does the whole task, and the user picks one), autoMerge (merge without asking when all checks pass),
 *       files [{ name, path }] (attached to the task),
 *       parent (the finished run this one follows up on), resume (true: carry on with run `runId`),
 *       options (kept in run.json, so the app can continue the run later),
 *       control (an object; gets message(lane, text) for talking to a working agent, and handOver(lane, agent) for giving its part to another one)
 *       supervise (the planner checks and tests every part, sends it back or accepts it, and hands out more work until the task is done),
 *       question (only answer the task as a question about the project; nothing is changed),
 *       mayAsk (the planner may ask the user up to three things before it plans), modelChoices { agent: models } (the planner chooses a model per part),
 *       pictures (take pictures of the finished page, when the plan names one), what is learned about the project is kept in memory.json,
 *       findTests (use the commands the planner suggests, once the user has seen them), maxTokens (ask before a task uses more),
 *       autoSwitch (at a usage limit, after a refusal by a service's safety check, a timeout or a second failure another agent goes on by itself, and ask() hears of it only when nobody is left),
 *       changeAgent (a part the supervisor refused three times goes to another agent, once),
 *       circles (stop an agent that goes in circles, and ask; true, or its limits),
 *       explain (with question: a page about the project instead of an answer), preview (pictures of the page after each finished part),
 *       security (a quick look for keys, unsafe code and new packages in the result),
 *       record (what the planner should know about earlier results), stage { n, whole } (this run is one stage of a bigger task),
 *       critic (another agent looks for mistakes in the plan, and the planner improves it once),
 *       duel (in the end one agent tries to break the work with tests, and another repairs it),
 *       partTokens (ask before a part that was refused goes on, once it has used this many),
 *       timeoutMs (the most one agent may work on a part), idleMs (how long it may be silent),
 * Everything that happens is sent to emit() and saved in events.jsonl. Questions have the kind git, plan, merge, pick, limit, unfinished, stuck (it went in circles), budget, rejected (a part the supervisor did not accept), rounds or questions.
 * For merge ask() may answer { comments: [{ file, line, side, code, text, remember }] } to have those changed first; for questions { answers: [text] } or false.
 * ask() answers yes or no; for plan it may also answer { plan } (edited) or { change } (a wish for another plan); for pick it answers the id of a part; for unfinished and stuck it answers 'again', { to: agent id } or false (go on without the part); for rejected it answers 'again', 'use', { to: agent id } or false (leave it out); for limit it answers { to: agent id }, 'other' (any other agent takes over), 'wait' or false.
 * Returns { status, runId, plan, results, error }.
 * Status: planned | declined | failed | conflict | kept | merged | reported (nothing to merge, only a report) | stopped
 */
export async function orchestrate(opts) {
  const folder = await inspectFolder(opts.repo), rules = openRules(opts.home ?? defaultHome()).get(folder.root), agents = withRules(opts.agents ?? builtIn(), rules, Boolean(opts.question));
  const { task, bins, timeoutMs = 6 * 3600000, idleMs = 25 * 60000, models = {}, efforts = {}, accounts = {}, home = defaultHome(), runId = newRunId(), maxTokens = 0 } = opts;
  let author = opts.author; // settled before the first agent starts, and never asked again
  let settings, putBack = Promise.resolve(); // the project's git settings as the user left them
  const halt = new AbortController(); // stops everything from in here
  const signal = opts.signal ? AbortSignal.any([opts.signal, halt.signal]) : halt.signal;
  const { resume = false, compare = false } = opts;
  const supervise = Boolean(opts.supervise) && !compare;
  const commandMs = Math.min(timeoutMs, 45 * 60000); // for the user's own test and setup commands
  const ids = agents.map((a) => a.id);
  const defOf = (id) => agents.find((a) => a.id === id) ?? agents[0]; // a continued run may name an agent that is gone
  const nameOf = (id) => agents.find((a) => a.id === id)?.name ?? id;
  const others = (id) => ids.filter((x) => x !== id);
  const planner = [opts.planner, ...ids].find((id) => ids.includes(id) && canPlan(defOf(id)));
  if (!planner && !opts.compare) throw new UserError(`${agents.map((a) => a.name).join(' and ')} cannot plan, because nothing keeps ${agents.length === 1 ? 'it' : 'them'} from changing files while reading. Add Claude or Codex, or set "readArgs" in the config.`);
  const workDir = path.join(home, 'runs', runId);
  if (!path.relative(folder.root, workDir).startsWith('..') && path.parse(folder.root).root === path.parse(workDir).root) {
    throw new UserError(`The work folder ${workDir} is inside the project. Set ORCH_HOME to a folder outside it.`);
  }
  fs.mkdirSync(workDir, { recursive: true });

  const past = resume ? eventsOf(workDir) : [];
  const info = resume ? { ...readRun(runId, home), pid: process.pid, ...(opts.options ? { options: opts.options } : {}) }
    : { runId, root: folder.root, task, created: Date.now(), pid: process.pid, status: 'planning', branches: [], trees: [], lanes: {}, fixes: [], parent: opts.parent, stage: opts.stage, options: opts.options };
  const parent = info.parent && fs.existsSync(path.join(home, 'runs', info.parent)) ? readRun(info.parent, home) : null;
  const save = (change) => {
    Object.assign(info, change);
    // Written beside it and swapped in, so a crash never leaves half a file.
    const file = path.join(workDir, 'run.json'), text = JSON.stringify(info, null, 2);
    fs.writeFileSync(`${file}.new`, text);
    try { fs.renameSync(`${file}.new`, file); } catch { fs.writeFileSync(file, text); } // another program is reading it right now
  };
  const redo = resume && info.status === 'merged'; // the finished parts are merged already, and the rest goes on from there
  // Where a continued run goes back to when the user cancels before anything happened.
  const before = ['stopped', 'failed', 'kept', 'conflict', 'merged'].includes(info.status) ? info.status : 'interrupted';
  const saveLane = (id, change) => save({ lanes: { ...info.lanes, [id]: { ...info.lanes[id], ...change } } });
  const filesDir = path.join(workDir, 'files');
  if (!resume) for (const f of opts.files ?? []) { fs.mkdirSync(filesDir, { recursive: true }); fs.copyFileSync(f.path, path.join(filesDir, f.name)); }
  // What the user attached to a big task counts for all its stages.
  const earlier = !resume && info.stage && parent && path.join(home, 'runs', info.parent, path.basename(filesDir));
  if (earlier && fs.existsSync(earlier)) fs.cpSync(earlier, filesDir, { recursive: true });
  const files = fs.existsSync(filesDir) ? fs.readdirSync(filesDir).map((name) => ({ name, path: path.join(filesDir, name), image: /\.(png|jpe?g|gif|webp)$/i.test(name) })) : [];
  const memory = openMemory(home), lessons = () => Object.assign(memory.list(folder.root).map((l) => l.text), { rules });
  /** Keep something for later tasks in this project, and show the user that it was kept. */
  const learn = (texts, by) => { const notes = texts.map((t) => memory.add(folder.root, t, by)).filter(Boolean); if (notes.length) emit({ type: 'learned', notes }); };
  const picturesDir = path.join(workDir, 'pictures');
  save(); // before the first event, because the page may open the run as soon as it hears of it
  let n = past.at(-1)?.n ?? 0;
  const emit = (event) => {
    const full = { n: ++n, t: Date.now(), ...event };
    fs.appendFileSync(path.join(workDir, 'events.jsonl'), `${JSON.stringify(full)}\n`);
    opts.emit?.(full);
    return full;
  };
  const status = (value, extra) => { save({ status: value }); emit({ type: 'status', status: value, ...extra }); };
  const checkpoint = () => { if (signal?.aborted) throw new Stopped(); };
  let questions = Promise.resolve();
  // One question at a time, even when two agents need an answer.
  const ask = (kind, extra) => {
    const answer = questions.then(() => askNow(kind, extra));
    questions = answer.catch(() => {});
    return answer;
  };
  const askNow = async (kind, extra) => {
    checkpoint();
    const { n: id } = emit({ type: 'ask', kind, ...extra });
    const reply = kind !== 'rounds' ? await opts.ask(kind, id, extra) : await Promise.race([opts.ask(kind, id, extra), new Promise((resolve) => { askAgain = () => { askAgain = null; resolve({ change: true }); }; })]);
    askAgain = null;
    const yes = kind === 'rounds' && reply?.change ? { change: true } : kind === 'limit' ? (reply === 'wait' ? 'wait' : ids.includes(reply?.to) ? reply : reply === 'other') : kind === 'rejected' ? (['again', 'use'].includes(reply) || ids.includes(reply?.to)) && reply : ['unfinished', 'stuck'].includes(kind) ? (reply === 'again' || ids.includes(reply?.to)) && reply : kind === 'pick' ? extra.options.includes(reply) && reply
      : kind === 'questions' ? Array.isArray(reply?.answers) && { answers: reply.answers.map((a) => String(a ?? '').trim().slice(0, 1000)) }
        : kind === 'merge' && Array.isArray(reply?.comments) && reply.comments.length ? { comments: cleanComments(reply.comments) } : Boolean(reply);
    checkpoint();
    emit({ type: 'answer', id, yes, ...(reply?.change ? { change: reply.change } : {}) });
    return kind === 'plan' && yes ? reply : yes;
  };

  // The token limit. What is running reports as it goes, when its program does; the rest is counted when it ends.
  let used = past.reduce((n, e) => n + (e.type === 'usage' ? (e.input ?? 0) + (e.output ?? 0) : 0), 0), allowed = info.allowed ?? maxTokens, gate = null;
  const running = new Map(), stoppers = new Map();
  const partCost = new Map(); // lane -> what agents have used on it, checks not included
  const addCost = (e) => { if (e.kind === 'work') partCost.set(e.lane, (partCost.get(e.lane) ?? 0) + (e.input ?? 0) + (e.output ?? 0)); };
  for (const e of past) if (e.type === 'usage') addCost(e);
  const spent = () => used + [...running.values()].reduce((a, b) => a + b, 0);
  const tooMuch = () => maxTokens > 0 && spent() >= allowed;
  const withinBudget = async () => {
    while (tooMuch()) {
      gate ??= ask('budget', { used: spent(), allowed, more: maxTokens }).then((ok) => {
        if (!ok) { halt.abort(); return; }
        allowed = spent() + maxTokens;
        save({ allowed });
      }).finally(() => { gate = null; });
      await gate;
      checkpoint();
    }
  };
  const limited = new Map(); // agent -> until when its plan is used up
  const usedUp = (id) => (limited.get(id) ?? 0) > Date.now();
  // The models that count now. The user can change them while the task works: for one part, or for everything an agent still does.
  const modelsNow = { ...models }, effortsNow = { ...efforts }, fixedModel = new Set();
  const ownModel = (lane, agent) => { const m = info.laneModels?.[lane]; return m?.agent === agent ? m : undefined; }; // chosen for one agent, so nobody else gets it
  const modelOf = (lane, agent, partModel) => ownModel(lane, agent)?.model ?? (partModel?.agent === agent && !fixedModel.has(agent) ? partModel.id : undefined) ?? modelsNow[agent];
  const effortOf = (lane, agent, partModel) => {
    const own = ownModel(lane, agent), can = own ? own.efforts : partModel?.agent === agent && !fixedModel.has(agent) ? partModel.efforts : undefined;
    return can && !can.includes(effortsNow[agent]) ? undefined : effortsNow[agent];
  };
  /** `model` "" is the agent's default. `efforts` are the levels it offers, when that is known. */
  const setModel = (lane, agent, { model, efforts: can, rest }) => {
    if (rest) {
      modelsNow[agent] = model || undefined;
      if (can && !can.includes(effortsNow[agent])) effortsNow[agent] = undefined;
      fixedModel.add(agent);
      if (opts.modelChoices) delete opts.modelChoices[agent];
      // Kept in the options themselves, which a continued task and the next stage start from.
      if (info.options) { info.options.models = Object.assign(info.options.models ?? {}, { [agent]: modelsNow[agent] }); info.options.efforts = Object.assign(info.options.efforts ?? {}, { [agent]: effortsNow[agent] }); }
      save({ laneModels: Object.fromEntries(Object.entries(info.laneModels ?? {}).filter(([, m]) => m.agent !== agent)) });
    } else save({ laneModels: { ...info.laneModels, [lane]: { agent, model, efforts: can } } });
    limited.delete(agent); // some limits count for one model only
    emit({ type: 'model', lane, agent, model, rest: Boolean(rest) });
  };
  // The app wants to start anew: every agent stops after its next commit, and nobody begins anything. The task is continued afterwards.
  let leaving = null, atWork = 0;
  const canLeave = () => { if (leaving && !atWork) opts.control.left?.(); };
  if (opts.control) opts.control.leave = (on) => {
    if (on && !leaving) { let go; const wait = new Promise((resolve) => { go = resolve; signal.addEventListener('abort', resolve, { once: true }); }); leaving = { wait, go }; canLeave(); }
    if (!on && leaving) { const { go } = leaving; leaving = null; go(); }
  };
  const watches = new Map(), stuck = new Map(); // lane -> who looks for circles, and what it found
  let calls = 0;
  const callOnce = async (agent, lane, o) => {
    await withinBudget();
    while (leaving) { await leaving.wait; checkpoint(); }
    atWork++;
    try { return await callNow(agent, lane, o); } finally { atWork--; canLeave(); }
  };
  const callNow = async (agent, lane, o) => {
    const id = ++calls, own = new AbortController();
    let told = Date.now(); // the page hears twice a minute what a long piece of work has used so far
    if (o.tree || lane === 'supervisor') stoppers.set(lane, own);
    if (cancelled.has(lane)) own.abort();
    const { partModel, ...words } = o;
    const r = await callAgent(defOf(agent), {
    command: bins[agent], author, model: modelOf(lane, agent, partModel) || undefined, effort: effortOf(lane, agent, partModel), env: accounts[agent]?.env, timeoutMs, idleMs, workDir, signal: AbortSignal.any([signal, own.signal]), spending: (n) => { running.set(id, n); if (Date.now() - told > 30000) { told = Date.now(); emit({ type: 'spending', lane, agent, tokens: n }); } }, act: (a) => {
      emit({ type: 'act', lane, agent, ...a });
      if (!opts.circles || !o.tree || stuck.has(lane) || own.signal.aborted) return;
      if (!watches.has(lane)) watches.set(lane, watchForCircles(opts.circles === true ? undefined : opts.circles));
      const why = watches.get(lane).step(a);
      if (why) { stuck.set(lane, why); own.abort(); } // its commits are safe, and the rest stays in its copy
    }, ...words,
    });
    if (o.tree && settings) {
      putBack = putBack.then(() => restoreSettings(folder.root, settings)).then((changed) => {
        if (changed.length) emit({ type: 'note', text: `${nameOf(agent)} changed git settings of your project (${changed.join(', ')}). They were put back, and every commit stays in your name.` });
      }).catch(() => { /* the project is gone or locked: its commits are in the user's name anyway */ });
      await putBack;
    }
    const counted = r.usage ? r.usage.input + r.usage.output : running.get(id) ?? 0;
    running.delete(id);
    if (stoppers.get(lane) === own) stoppers.delete(lane);
    if (r.limit) limited.set(agent, r.resetsAt > Date.now() ? r.resetsAt : Date.now() + 3600000); else if (r.ok) limited.delete(agent);
    used += counted;
    const paid = emit({ type: 'usage', lane, agent, kind: lane === 'plan' ? 'plan' : o.schema ? 'check' : 'work', ms: r.ms, ...(r.usage ?? (counted ? { input: counted, output: 0 } : {})) });
    addCost(paid);
    return own.signal.aborted && !signal.aborted ? { ...r, ok: false, overBudget: true } : r;
  };
  const pause = (until) => new Promise((resolve) => {
    const check = () => { if (signal?.aborted || Date.now() >= until) { clearInterval(timer); resolve(); } };
    const timer = setInterval(check, 1000);
    check();
  });

  // Messages from the user to a part. They go to its inbox file, which the commit tool empties.
  const messages = new Map(); // lane -> every message so far
  for (const e of past) if (e.type === 'message') messages.set(e.lane, [...messages.get(e.lane) ?? [], e.text]);
  const inboxOf = (lane) => path.join(workDir, `${lane}.inbox`);
  const waitingIn = (lane) => { try { return fs.readFileSync(inboxOf(lane), 'utf8').split('\n').filter(Boolean).length; } catch { return 0; } };
  const undelivered = new Map();
  const noteDelivered = (lane) => {
    if (!undelivered.get(lane) || waitingIn(lane)) return;
    undelivered.set(lane, 0);
    emit({ type: 'delivered', lane });
  };
  /** The instructions plus everything the user has said to this part. */
  const withMessages = (prompt, lane) => {
    fs.rmSync(inboxOf(lane), { force: true });
    noteDelivered(lane);
    return prompt + messagesText(messages.get(lane) ?? []);
  };

  /** Like callOnce, but when a plan's allowance runs out it asks what to do instead of failing. */
  const doing = new Map(); // lane -> the agent working on it now
  const rounds = new Map(); // lane -> how often it went in circles
  const wantedFor = new Map(); // lane -> the agent the user wants to go on with it
  const cancelled = new Set(); // parts the user does not want any more
  // Who could not do a part, and why: lane -> { agent: flagged | timeout | failed }. A refusal by a safety check is kept for when the task is continued.
  const gaveUp = new Map(Object.entries(info.flagged ?? {}).map(([lane, list]) => [lane, new Map(list.map((id) => [id, 'flagged']))]));
  const outOf = (lane) => { if (!gaveUp.has(lane)) gaveUp.set(lane, new Map()); return gaveUp.get(lane); };
  const saveFlags = () => save({ flagged: Object.fromEntries([...gaveUp].map(([lane, m]) => [lane, [...m].filter(([, why]) => why === 'flagged').map(([id]) => id)]).filter(([, l]) => l.length)) });
  /** The user chose this agent for the part, so it gets another chance. */
  const forgive = (lane, agent) => { if (outOf(lane).delete(agent)) saveFlags(); };
  const wasFlagged = (lane, agent) => Boolean(opts.autoSwitch) && outOf(lane).get(agent) === 'flagged';
  /** Who can go on with a lane by itself. Somebody who can run commands is followed by another one, when there is one. */
  const heirs = (agent, lane, tree, out) => {
    const able = others(agent).filter((id) => !usedUp(id) && !out.has(id) && (tree ? !(/^clash-/.test(lane) && defOf(id).sandbox) : canPlan(defOf(id))));
    return canRunCommands(defOf(agent)) ? able.sort((a, b) => canRunCommands(defOf(b)) - canRunCommands(defOf(a))) : able;
  };
  const triedText = (tried) => tried.map((x) => `${nameOf(x.agent)} ${{ flagged: 'was refused by its safety check', timeout: 'timed out', failed: 'failed' }[x.why]}`).join(', ');
  const handOver = (lane, agent, extra) => { if (lane === 'supervisor') { boss = agent; save({ boss }); } else if (info.lanes[lane]) saveLane(lane, { agent }); emit({ type: 'handover', lane, agent, ...extra }); };
  const call = async (first, lane, o) => {
    let agent = ids.includes(first) ? first : ids[0], prompt = o.tree ? withMessages(o.prompt, lane) : o.prompt;
    const moves = Boolean(opts.autoSwitch) && !compare, again = new Set();
    const out = o.tree ? outOf(lane) : new Map(); // every question to a reader is a new one
    // How to commit differs between agents, so the instructions are written for the one who gets them.
    const goOn = () => { if (o.tree) prompt = withMessages(resumePrompt(o.promptFor?.(agent) ?? o.original ?? o.prompt), lane); };
    if (moves && out.get(agent) === 'flagged' && !wantedFor.has(lane)) { // from before the task was continued
      const [next] = heirs(agent, lane, o.tree, out);
      if (next) { const from = agent; agent = next; handOver(lane, agent, { from, why: 'flagged' }); goOn(); }
    }
    for (;;) {
      if (wantedFor.has(lane)) {
        const to = wantedFor.get(lane);
        wantedFor.delete(lane);
        forgive(lane, to);
        if (to !== agent) { agent = to; handOver(lane, agent); goOn(); }
      }
      doing.set(lane, agent);
      const r = await callOnce(agent, lane, { ...o, prompt });
      if (cancelled.has(lane) && !signal.aborted) return { ...r, ok: false, agent, limit: true, error: 'it is not wanted any more' };
      const why = stuck.get(lane);
      stuck.delete(lane);
      if (why && !r.ok && !signal.aborted && !wantedFor.has(lane)) {
        await o.committed?.();
        const able = compare ? [] : others(agent).filter((id) => !usedUp(id) && !(/^clash-/.test(lane) && defOf(id).sandbox)), times = (rounds.get(lane) ?? 0) + 1;
        rounds.set(lane, times);
        const choice = await ask('stuck', { lane, agent, title: [...plan?.subtasks ?? [], ...fixes].find((s) => s.id === lane)?.title ?? lane, why, times, others: able });
        if (!choice) return { ...r, agent, limit: true, error: 'it went in circles' }; // the user has just decided
        if (choice === 'again') watches.get(lane).allow(); else { forgive(lane, choice.to); watches.get(lane).progress(); if (choice.to !== agent) { agent = choice.to; handOver(lane, agent); } }
        goOn();
        prompt += circlesText(why);
        continue;
      }
      if (!r.ok && !signal.aborted && (wantedFor.has(lane) || r.overBudget)) { // stopped for another agent, or right after a commit because of the token limit
        await o.committed?.();
        goOn();
        continue;
      }
      if (r.ok || signal?.aborted || (!r.limit && !moves)) return { ...r, agent };
      if (!r.limit) {
        await o.committed?.();
        const why = r.flagged ? 'flagged' : r.timedOut ? 'timeout' : 'failed';
        // Agents can stop early for reasons that pass. Their commits are safe, so they get one more try from there.
        // What a safety check refused is refused again, and a second silent wait costs as much as the first.
        if (o.tree && why === 'failed' && !again.has(agent)) {
          again.add(agent);
          emit({ type: 'act', lane, agent, kind: 'problem', text: `Stopped early: ${r.error}. Starting again from its last commit.` });
          o = { ...o, partModel: undefined };
          goOn();
          continue;
        }
        out.set(agent, why);
        if (o.tree && why === 'flagged') saveFlags();
        const [next] = heirs(agent, lane, o.tree, out);
        if (!next) return { ...r, agent, tried: [...out].map(([id, w]) => ({ agent: id, why: w })) };
        const from = agent;
        agent = next;
        watches.delete(lane);
        handOver(lane, agent, { from, why });
        goOn(); // the same instructions, word for word
        continue;
      }
      await o.committed?.(); // show its last commits before anyone else continues
      const able = opts.autoSwitch ? heirs(agent, lane, o.tree, out) : others(agent).filter((id) => o.tree || canPlan(defOf(id)));
      if (opts.autoSwitch && able.length) {
        const from = agent;
        [agent] = able;
        handOver(lane, agent, { limitOf: from, resetsAt: r.resetsAt });
        goOn();
        continue;
      }
      const choice = await ask('limit', { lane, agent, account: accounts[agent]?.name, resetsAt: r.resetsAt, others: able });
      if (!choice) return { ...r, agent };
      if (choice !== 'wait') {
        agent = choice.to ?? others(agent)[0] ?? agent;
        out.delete(agent);
        if (o.tree) saveFlags();
        handOver(lane, agent);
      } else {
        const until = r.resetsAt && r.resetsAt > Date.now() ? r.resetsAt + 60000 : Date.now();
        emit({ type: 'pause', lane, agent, until });
        await pause(until);
        limited.delete(agent);
        checkpoint();
        emit({ type: 'handover', lane, agent });
      }
      goOn();
    }
  };

  // The supervisor does one thing at a time, so its decisions fit together.
  let boss = info.boss ?? planner, bossLine = Promise.resolve();
  const bossTurn = (fn) => { const p = bossLine.then(fn); bossLine = p.catch(() => {}); return p; };
  /** Ask the supervisor. An answer that cannot be read is never taken as a yes. */
  const askBoss = async (now, prompt, schema, cwd, seen = [], talking = false) => {
    let error;
    for (let attempt = 1; attempt <= 2; attempt++) {
      emit({ type: 'lane', id: 'supervisor', state: 'working', text: now });
      if (undelivered.get('supervisor')) { undelivered.set('supervisor', 0); emit({ type: 'delivered', lane: 'supervisor' }); }
      const r = await call(boss, 'supervisor', { cwd, prompt: talking ? prompt : prompt + messagesText(messages.get('supervisor') ?? []), schema, files: [...files, ...seen], readable: [...(files.length ? [filesDir] : []), ...(seen.length ? [picturesDir] : [])], name: `supervisor-${calls + 1}` });
      checkpoint();
      if (r.agent !== boss) { boss = r.agent; save({ boss }); }
      emit({ type: 'lane', id: 'supervisor', state: 'idle' });
      if (r.ok) return r.data;
      error = r.tried?.length > 1 ? `${triedText(r.tried)}. The last one said: ${r.error}` : r.error;
      if (r.limit || r.tried) break;
    }
    if (talking) throw new UserError(`${nameOf(boss)} could not answer: ${error}`);
    throw new UserError(`The supervisor (${nameOf(boss)}) could not check the work: ${error}. Nothing it has not seen was used. Continue the task to try again.`);
  };

  let planned = planner; // who made the plan in the end
  const results = new Map();
  const brought = info.brought ?? []; // branches with unfinished work that this follow-up builds on
  const tools = toolsHere();
  const closed = new Set(); // parts that take no more messages
  const fixes = info.fixes ?? [];
  let plan;
  let talk = null; // hears what the user tells the planner; null when it is too late, or too early
  let askAgain = null; // takes back the question whether to go on, because the user wrote something else
  const sendTo = (lane, words, now) => {
    messages.set(lane, [...messages.get(lane) ?? [], words]);
    undelivered.set(lane, (undelivered.get(lane) ?? 0) + 1);
    if (lane !== 'supervisor') fs.appendFileSync(inboxOf(lane), `${JSON.stringify(words)}\n`);
    emit({ type: 'message', lane, text: words, ...(now ? { now: true } : {}) });
  };
  if (opts.control) opts.control.message = (lane, text, now) => {
    const words = String(text ?? '').trim().slice(0, 4000);
    if (!words) throw new UserError('Write a message first.');
    if (lane === 'supervisor') {
      if (!talk) throw new UserError(plan && info.approved ? 'The agents are done with the parts, so the plan cannot change now. Write a comment on the result, or start a follow-up.' : 'The agents have not started yet. Try again in a moment.');
      sendTo(lane, words);
      if (askAgain) askAgain(); else talk(words);
      return;
    }
    if (!plan || !info.approved || closed.has(lane) || ![...plan.subtasks, ...fixes].some((s) => s.id === lane)) throw new UserError('That part is not being worked on, so it cannot get messages.');
    // "Read it now" stops the step the agent is on so it picks the message up at once, instead of waiting for the next commit.
    // Its committed work is safe, what it had not committed stays in its copy, and the same agent carries on: no handover.
    const nowReading = now && info.lanes[lane]?.status === 'working' && stoppers.has(lane);
    sendTo(lane, words, nowReading);
    if (nowReading) { wantedFor.set(lane, doing.get(lane) ?? info.lanes[lane].agent); stoppers.get(lane).abort(); }
  };
  /** Give a part to an agent, and with `how` { model, efforts, rest } also to a model. The same agent can go on with another model. */
  if (opts.control) opts.control.handOver = (lane, to, how) => {
    if (!ids.includes(to)) throw new UserError('That agent does not take part in this task.');
    const other = how && (how.rest || (how.model || '') !== (modelOf(lane, to) || ''));
    if (lane === 'supervisor' && plan && info.approved && (talk || supervise && !info.supervised?.finished)) {
      if (!canPlan(defOf(to))) throw new UserError(`${nameOf(to)} cannot supervise, because nothing keeps it from changing files while reading.`);
      if (other) setModel(lane, to, how);
      if (to === boss && !other) return;
      if (stoppers.has(lane)) { wantedFor.set(lane, to); stoppers.get(lane).abort(); } else if (to !== boss) { boss = to; save({ boss }); emit({ type: 'handover', lane, agent: to }); }
      return;
    }
    const sub = plan && info.approved && !closed.has(lane) && [...plan.subtasks, ...fixes].find((s) => s.id === lane);
    if (!sub) throw new UserError('That part is not being worked on, so it cannot change hands.');
    if (other) setModel(lane, to, how);
    if (info.lanes[lane]?.status === 'working') {
      if (to === doing.get(lane) && !wantedFor.has(lane) && !other) return;
      wantedFor.set(lane, to);
      stoppers.get(lane)?.abort(); // its commits are safe, and what it had not committed stays in its copy
    } else if (sub.agent !== to) { // not started yet
      forgive(lane, to);
      Object.assign(sub, { agent: to, model: '' });
      fs.writeFileSync(path.join(workDir, 'plan.json'), JSON.stringify(plan, null, 2));
      emit({ type: 'handover', lane, agent: to });
    }
  };
  const finish = (value, extra) => {
    status(value, extra);
    return { status: value, runId, plan, results: (plan?.subtasks ?? []).map((s) => results.get(s.id)).filter(Boolean), ...extra };
  };
  const skills = listSkills({ home, root: folder.root, userHome: opts.userHome, agents });
  const wanted = (opts.skills?.chosen ?? []).filter((id) => skills.some((s) => s.id === id));
  const offered = opts.skills?.auto ? skills : skills.filter((s) => wanted.includes(s.id));
  let closePreview = async () => {};
  try {
    return await steps().finally(() => closePreview());
  } catch (e) {
    if (signal?.aborted) return finish('stopped');
    if (!(e instanceof UserError)) fs.writeFileSync(path.join(workDir, 'error.log'), String(e.stack));
    return finish('failed', { error: e.message });
  }

  /** `readFrom` is the folder with the newest work; `change` is { plan, text } when the user wants another plan. */
  /** Let the first of these read something. When it cannot, the next one does. */
  async function readBy(who, lane, o) {
    const list = [...new Set(who.filter((id) => ids.includes(id)))].filter((id, i) => !i || !usedUp(id));
    let r;
    for (const agent of opts.autoSwitch ? list : list.slice(0, 1)) {
      r = { ...await callOnce(agent, lane, o), agent };
      if (r.ok || signal.aborted) break;
    }
    return r;
  }
  /** What to say when nobody could read the project. */
  function noAnswer(role, r) { return r.tried?.length > 1 ? `Nobody could do this: ${triedText(r.tried)}. ${nameOf(r.agent)} said: ${r.error}` : `The ${role} (${nameOf(r.agent)}) failed: ${r.error}`; }
  /** Questions come once, and only when the user is there for them. */
  function mayAsk() { return Boolean(opts.mayAsk) && !opts.yes && !info.stage && !info.answers; }
  async function makePlan(readFrom, change) {
    let problems, who = planner;
    for (let attempt = 1; attempt <= 2; attempt++) {
      const prompt = plannerPrompt(task, { agents, problems, offered, wanted, before: parent ? storyOf(parent.runId, home, brought) : '', change, files, tools, record: opts.record, stage: info.stage, supervise: supervise && planner, mayAsk: mayAsk(), answers: info.answers, lessons: lessons(), models: opts.modelChoices, issue: opts.issue });
      const r = await call(who, 'plan', { cwd: readFrom, prompt, files, readable: files.length ? [filesDir] : [], schema: planSchema(ids), name: `plan-${attempt}` });
      checkpoint();
      if (!r.ok) throw new UserError(noAnswer('planner', r));
      who = r.agent;
      const questions = mayAsk() ? cleanQuestions(r.data.questions) : [];
      if (questions.length) {
        status('approve-questions');
        const reply = await ask('questions', { questions });
        save({ answers: questions.map((q, i) => ({ question: q.question, answer: reply ? reply.answers[i] ?? '' : '' })) });
        status('planning');
        attempt--; // asking was no failed try, and happens only once
        continue;
      }
      problems = planProblems(r.data, ids);
      if (!problems.length) {
        planned = who;
        for (const s of r.data.subtasks) s.skills = (s.skills ?? []).filter((id) => offered.some((k) => k.id === id));
        return r.data;
      }
      emit({ type: 'note', text: `The first plan had problems, so ${nameOf(who)} is making another: ${problems.join('; ')}.` });
    }
    throw new UserError(`${nameOf(who)} could not make a usable plan: ${problems.join('; ')}.`);
  }

  async function steps() {
    if (resume) {
      await killLeftovers(runId);
      emit({ type: 'resume', permissions: Object.fromEntries(agents.map((a) => [a.id, levelOf(a)])) });
    } else {
      emit({ type: 'run', runId, task, root: folder.root, branch: folder.branch, planner, folder: folder.state, test: opts.test ?? '', stage: info.stage && { n: info.stage.n }, maxTokens, review: Boolean(opts.review) && !supervise, fix: Boolean(opts.fix), compare, supervise, question: Boolean(opts.question), findTests: Boolean(opts.findTests), pictures: Boolean(opts.pictures), preview: Boolean(opts.preview), explain: opts.explain ? true : undefined, issue: opts.issue, files: files.map((f) => f.name),
        parent: parent && { id: parent.runId, task: parent.task },
        using: Object.fromEntries(ids.map((a) => [a, { account: accounts[a]?.name, model: models[a] ?? (opts.modelChoices?.[a] ? 'a model per part' : undefined), effort: efforts[a], permissions: levelOf(defOf(a)) }])) });
    }
    if (opts.question) { // only reading: no git, no copies, nothing to merge
      status('answering');
      const open = parent?.status === 'kept' && path.join(home, 'runs', parent.runId, 'merged');
      const r = await call(planner, 'plan', { cwd: open && fs.existsSync(open) ? open : folder.root, prompt: opts.explain ? explainPrompt({ lessons: lessons() }) : questionPrompt(task, { before: parent ? storyOf(parent.runId, home) : '', files, lessons: lessons() }), files, readable: files.length ? [filesDir] : [], schema: opts.explain ? EXPLAIN_SCHEMA : ANSWER_SCHEMA, name: 'question' });
      checkpoint();
      if (!r.ok) throw new UserError(`${nameOf(r.agent)} could not answer: ${r.error}`);
      const page = opts.explain ? cleanPage(r.data) : undefined;
      save({ said: page ? pageText(page) : String(r.data.answer ?? '').trim() });
      emit({ type: 'said', by: r.agent, text: info.said, ...(page ? { page } : {}) });
      return finish('reported');
    }
    author = info.author ?? await whoIsUser(folder.state === 'new' ? os.homedir() : folder.root, author); // before any work is done
    save({ author });
    const leaveAsIs = () => finish(resume ? before : 'declined', before === 'kept' ? { branch: info.combined } : before === 'merged' ? { branch: info.branch } : {});
    let agreed = opts.agreed;
    const agree = async (state) => {
      if (state.state === 'ready' || state.state === agreed) return true;
      agreed = state.state;
      return ask('git', { state: state.state, changes: state.changes.slice(0, 20), count: state.changes.length });
    };
    if (!opts.planOnly && !(await agree(folder))) return leaveAsIs();

    const hasBranch = async (name) => name && (await tryGit(folder.root, 'show-ref', '--verify', '--quiet', `refs/heads/${name}`)).code === 0;
    // A follow-up to work that was never merged starts from that work.
    const startFrom = !resume && parent?.status === 'kept' && await hasBranch(parent.combined) ? parent.combined : info.startFrom;
    save({ startFrom });

    // Unfinished work of the task before is only on its branches, where no agent can see it. So the follow-up starts with it.
    const loose = [];
    if (!resume && !compare && !startFrom && parent && ['ready', 'unsaved'].includes(folder.state)) {
      for (const [, l] of unfinishedParts(parent)) {
        const b = l.tree?.branch;
        if (await hasBranch(b) && (await tryGit(folder.root, 'merge-base', '--is-ancestor', b, 'HEAD')).code !== 0) loose.push(b);
      }
    }
    if (loose.length) {
      const branch = await freeBranch(folder.root, `combined-${runId}`), dir = path.join(workDir, 'merged');
      save({ branches: [...info.branches, branch], trees: [...info.trees, dir] });
      const tree = await addWorktree(folder.root, dir, branch, 'HEAD');
      for (const b of loose) {
        if ((await merge(dir, b, `Bring in unfinished work from ${b}`, author)).code === 0) brought.push(b); else await tryGit(dir, 'merge', '--abort');
      }
      save({ merged: tree, combined: branch, brought });
      emit({ type: 'note', text: [brought.length && `This follow-up starts with the unfinished work on ${brought.join(' and ')}.`, brought.length < loose.length && `The work on ${loose.filter((b) => !brought.includes(b)).join(' and ')} does not fit with your project any more, so it stays on its branch.`].filter(Boolean).join(' ') });
    }

    const firstPlan = (p) => ({ ...cleanPlan(p), ...(supervise ? { next_stages: [] } : {}) }); // the supervisor hands out later work itself
    const planFile = path.join(workDir, 'plan.json');
    if (fs.existsSync(planFile)) plan = JSON.parse(fs.readFileSync(planFile, 'utf8'));
    if (!info.approved && compare) {
      plan ??= comparePlan(task, agents, parent ? storyOf(parent.runId, home) : '', wanted);
      fs.writeFileSync(planFile, JSON.stringify(plan, null, 2));
      emit({ type: 'plan', plan });
    } else if (!info.approved) {
      const unmerged = parent && path.join(home, 'runs', parent.runId, 'merged');
      const readFrom = info.merged?.dir ?? (startFrom && fs.existsSync(unmerged) ? unmerged : folder.root);
      /** Another agent reads the plan, and the planner improves it once. When that does not work, the plan stays as it was. */
      const improved = async (p) => {
        const who = ids.filter((id) => id !== planned && canPlan(defOf(id)) && !usedUp(id));
        if (!opts.critic || !who.length) return p;
        emit({ type: 'critique', state: 'running', by: who[0] });
        const r = await readBy(who, 'critic', { cwd: readFrom, prompt: critiquePrompt({ task: taskOf(info), plan: p, agents, lessons: lessons() }), files, readable: files.length ? [filesDir] : [], schema: REVIEW_SCHEMA, name: 'critic', timeoutMs: Math.min(timeoutMs, 15 * 60000) });
        checkpoint();
        const issues = r.ok && r.data.verdict !== 'good' ? (r.data.issues ?? []).map((i) => String(i).trim().slice(0, 2000)).filter(Boolean).slice(0, 5) : [];
        const done = (extra) => emit({ type: 'critique', state: r.ok ? 'done' : 'failed', by: r.agent, issues, ...extra });
        if (!issues.length) { done(); return p; }
        try {
          const better = firstPlan(await makePlan(readFrom, { plan: p, text: `Another agent read this plan and found these points. Correct what is right about them, and leave the rest of the plan as it is. Ignore a point that is wrong.\n${issues.map((i) => `- ${i}`).join('\n')}` }));
          done({ changed: true });
          return better;
        } catch (e) { checkpoint(); if (!(e instanceof UserError)) throw e; done(); return p; }
      };
      if (!plan) { status('planning'); plan = await improved(firstPlan(await makePlan(readFrom))); }
      for (;;) {
        fs.writeFileSync(planFile, JSON.stringify(plan, null, 2));
        emit({ type: 'plan', plan });
        if (opts.planOnly) return finish('planned');
        if (opts.yes) break;
        status('approve-plan');
        const reply = await ask('plan');
        if (!reply) {
          // Nothing was started, so nothing needs to stay.
          if (info.merged && !(await removeTrees(folder.root, info.trees)).length) { await tryGit(folder.root, 'branch', '-q', '-D', info.combined); save({ merged: null, trees: [], branches: [] }); }
          return finish('declined');
        }
        if (reply.change) {
          status('planning');
          plan = firstPlan(await makePlan(readFrom, { plan, text: reply.change }));
          continue;
        }
        if (reply.plan) {
          plan = editedPlan(plan, reply.plan);
          const problems = planProblems(plan, ids);
          if (problems.length) throw new UserError(`The edited plan cannot be used: ${problems.join('; ')}.`);
          fs.writeFileSync(planFile, JSON.stringify(plan, null, 2));
          emit({ type: 'plan', plan });
        }
        break;
      }
    }

    // The folder is touched only now, once the plan is accepted.
    const current = await inspectFolder(folder.root);
    if (info.branch && current.branch !== info.branch) throw new UserError(`This task started on the branch ${info.branch}, but your project is on ${current.branch}. Switch back, then continue.`);
    if (!(await agree(current))) return leaveAsIs();
    const repo = await prepareFolder(current, author);
    save({ approved: true, branch: repo.branch });
    settings = await readSettings(repo.root);
    if (current.state !== 'ready') emit({ type: 'note', text: current.state === 'unsaved' ? 'Saved your unsaved changes as a commit.' : 'Started git in this folder and saved a first commit.' });

    const newTree = async (id, branchName, from) => {
      const branch = await freeBranch(repo.root, branchName);
      const dir = path.join(workDir, id);
      save({ branches: [...info.branches, branch], trees: [...new Set([...info.trees, dir])] });
      return addWorktree(repo.root, dir, branch, from);
    };
    /** A copy from before the interruption, freed from locks its killed programs left. A copy that was removed is opened again from its branch. */
    const oldTree = async (tree, id) => {
      if (!tree || !(await hasBranch(tree.branch))) return null;
      if (!fs.existsSync(path.join(tree.dir, '.git'))) {
        if (!id || fs.existsSync(tree.dir)) return null;
        const again = await reopenWorktree(repo.root, tree.dir, tree.branch);
        save({ trees: [...new Set([...info.trees, tree.dir])] });
        // It gets what the other parts have done since. When that does not fit, the two are combined at the end.
        if ((await merge(tree.dir, merged.branch, 'Bring in the finished parts', author)).code !== 0) await tryGit(tree.dir, 'merge', '--abort');
        saveLane(id, { shown: await git(tree.dir, 'rev-parse', 'HEAD') });
        return { ...again, base: await git(tree.dir, 'merge-base', 'HEAD', merged.branch) };
      }
      const lock = path.resolve(tree.dir, await git(tree.dir, 'rev-parse', '--git-path', 'index.lock'));
      fs.rmSync(lock, { force: true });
      return tree;
    };
    if (redo) save({ checked: null, merged: null, ...(info.supervised ? { supervised: { ...info.supervised, finished: false } } : {}) });
    let merged = await oldTree(info.merged);
    if (merged) await tryGit(merged.dir, 'merge', '--abort');
    else if (info.merged) throw new UserError('The working copies of this task are gone, so it cannot be continued. Start a new task instead.');
    else merged = await newTree('merged', `combined-${runId}`, (redo ? null : startFrom) ?? repo.head);
    save({ combined: merged.branch, merged });
    let newer = false;
    if ((await tryGit(merged.dir, 'merge-base', '--is-ancestor', repo.head, 'HEAD')).code !== 0) {
      const m = await merge(merged.dir, repo.head, 'Bring in newer changes from the project', author);
      if (m.code !== 0) {
        await tryGit(merged.dir, 'merge', '--abort');
        throw new UserError(`Your project and this unmerged work changed the same lines, so they could not be combined. The work is on the branch ${merged.branch}.`);
      }
      newer = true;
    }
    /** The user's own commands, or the planner's, which the user has seen in the plan. Those may not fit yet, so a failing setup is no error. */
    const shownPlan = !opts.yes && !compare;
    const cmds = info.commands ?? { ...(opts.findTests && shownPlan ? { setup: opts.setup || plan.setup_command, softSetup: !opts.setup, check: plan.check_command, test: opts.test || plan.test_command } : { setup: opts.setup, test: opts.test }),
      ...((opts.pictures || opts.preview) && shownPlan && plan.page_url ? { start: plan.run_command, page: plan.page_url } : {}) };
    save({ commands: cmds });
    emit({ type: 'commands', setup: cmds.setup || '', check: cmds.check || '', test: cmds.test || '', start: cmds.start || '', page: cmds.page || '' });
    /** Drop what a command left behind in a copy, except files git ignores, such as installed packages. */
    const tidy = async (dir) => {
      const packages = dir === merged.dir ? ['node_modules', '.venv', 'venv', 'vendor', 'target'].flatMap((d) => ['-e', d]) : []; // needed again, even when the project forgot to ignore them
      await tryGit(dir, 'reset', '-q', '--hard');
      await tryGit(dir, 'clean', '-fdq', ...packages);
    };
    const inShell = (command, dir, log) => run(command, [], { cwd: dir, shell: true, timeoutMs: commandMs, signal, logFile: path.join(workDir, log) });
    const NEEDS = ['*package.json', '*package-lock.json', '*pnpm-lock.yaml', '*yarn.lock', '*Cargo.toml', '*requirements*.txt', '*pyproject.toml', '*go.mod', '*Gemfile', '*composer.json', '*.csproj', '*pom.xml', '*build.gradle*'];
    let installed; // the dependency files the combined copy was last set up for
    const setUpMerged = async () => {
      if (!cmds.setup || !cmds.softSetup) return;
      const now = await git(merged.dir, 'ls-files', '-s', '--', ...NEEDS);
      if (now === installed) return;
      await inShell(cmds.setup, merged.dir, 'setup.log');
      checkpoint();
      await tidy(merged.dir);
      installed = now;
    };
    emit({ type: 'lanes', base: repo.head, branch: repo.branch, combined: merged.branch, talk: compare ? undefined : true });
    if (!compare && !info.boss && planned !== planner) handOver('supervisor', planned); // the planner could not even plan

    /** What each part did, for the supervisor and for the agents that start later. */
    const board = (which = () => true) => plan.subtasks.filter(which).map((s) => {
      const l = info.lanes[s.id] ?? {};
      const state = l.accepted ? (l.overruled ? 'kept by the user, although you did not accept it' : 'accepted') : { failed: 'did not finish', left: 'did not finish', skipped: 'never started', done: 'finished, not checked yet', 'no-changes': 'finished, not checked yet', working: 'being worked on' }[l.status] ?? 'not started';
      return `- ${s.id}, "${s.title}", by ${l.agent ?? s.agent}: ${state}.${l.summary ? ` It says: ${l.summary.replace(/\s+/g, ' ').slice(0, 1500)}` : ''}`;
    }).join('\n').slice(-30000);

    const work = async (sub, tree, again) => {
      const lane = (state, extra = {}) => {
        if (state !== 'working') { closed.add(sub.id); undelivered.delete(sub.id); }
        if (state !== 'working') results.set(sub.id, { id: sub.id, agent: sub.agent, title: sub.title, branch: tree.branch, status: state, ...extra });
        saveLane(sub.id, { status: state, agent: sub.agent, tree, ...(extra.summary === undefined ? {} : { summary: extra.summary }) });
        const { tree: _, ...shown } = extra;
        emit({ type: 'lane', id: sub.id, state, branch: tree.branch, ...shown });
      };
      // The planner's model for this part, while its own agent works on it and it goes well.
      const choice = !(info.lanes[sub.id]?.returns >= 2) && sub.model && opts.modelChoices?.[sub.agent]?.find((m) => m.id === sub.model);
      const partModel = choice ? { ...choice, agent: sub.agent } : undefined, shownModel = ownModel(sub.id, sub.agent)?.model ?? partModel?.id;
      lane('working', shownModel ? { model: shownModel } : {});
      if (cmds.setup && !info.lanes[sub.id].setup) {
        emit({ type: 'act', lane: sub.id, kind: 'command', id: 'setup', text: cmds.setup, state: 'running' });
        const s = await inShell(cmds.setup, tree.dir, `${sub.id}.setup.log`);
        emit({ type: 'act', lane: sub.id, kind: 'command', id: 'setup', text: cmds.setup, state: 'done', exit: cmds.softSetup ? 0 : s.code, detail: (s.stdout + s.stderr).slice(-3000) });
        if (cmds.softSetup) { if (!again && !/^clash-/.test(sub.id)) await tidy(tree.dir); } else if (s.code !== 0) return lane('failed', { error: 'the setup command failed' });
        if (!cmds.softSetup && await git(tree.dir, 'status', '--porcelain')) return lane('failed', { error: 'the setup command left files that .gitignore does not cover' });
        saveLane(sub.id, { setup: true });
      }
      watches.delete(sub.id);
      let last = info.lanes[sub.id].shown ?? tree.base, queue = Promise.resolve();
      const showCommits = () => {
        queue = queue.then(async () => {
          for (const c of await commitsSince(tree.dir, last)) {
            const files = await changedFiles(tree.dir, last, c.hash);
            const parent = last;
            last = c.hash;
            emit({ type: 'commit', lane: sub.id, agent: doing.get(sub.id) ?? sub.agent, parent, ...c, files });
            saveLane(sub.id, { shown: last });
            watches.get(sub.id)?.progress();
            if (tooMuch() || leaving) stoppers.get(sub.id)?.abort(); // its work so far is safe now
          }
        }).catch((e) => emit({ type: 'note', text: `Could not read the commits of ${sub.title}: ${e.message}` }));
        return queue;
      };
      const mine = skills.filter((s) => sub.skills?.includes(s.id));
      const promptFor = (id) => workerPrompt(plan, sub, mine, defOf(id).engine === 'command', files, supervise ? board((x) => x.id !== sub.id && info.lanes[x.id]?.accepted) : undefined, lessons());
      const original = promptFor(sub.agent);
      const o = { cwd: tree.dir, tree, original, promptFor, inbox: inboxOf(sub.id), locked: rules.locked, files, readable: [...mine.map((s) => s.dir), ...(files.length ? [filesDir] : [])], name: sub.id, committed: () => { noteDelivered(sub.id); return showCommits(); } };
      let r = await call(sub.agent, sub.id, { ...o, partModel, prompt: again ? resumePrompt(original) : original });
      // Agents can stop early for reasons that pass. Their commits are safe, so they get one more try from there.
      if (!r.ok && !r.limit && !r.tried && !r.flagged && !signal?.aborted) {
        await showCommits();
        emit({ type: 'act', lane: sub.id, agent: r.agent, kind: 'problem', text: `Stopped early: ${r.error}. Starting again from its last commit.` });
        const next = await call(r.agent, sub.id, { ...o, prompt: resumePrompt(promptFor(r.agent)) });
        r = { ...next, ms: r.ms + next.ms };
      }
      // A message that came too late for the last commit gets its own turn.
      while (r.ok && waitingIn(sub.id)) {
        await showCommits();
        const next = await call(r.agent, sub.id, { ...o, prompt: resumePrompt(promptFor(r.agent)) });
        r = { ...next, ms: r.ms + next.ms };
      }
      closed.add(sub.id);
      if (r.agent !== sub.agent) sub = { ...sub, agent: r.agent };
      try {
        checkLink(tree);
        const loose = await restoreLocked(tree.dir, rules.locked); // not even in a commit that is undone again
        // Anything the agent forgot to commit. Unfinished work is saved too, but clearly named.
        await commitAll(tree, r.ok ? `${sub.title}\n\n${r.text.trim().slice(0, 1500)}` : `Unfinished: ${sub.title}\n\nThis part stopped early (${r.error}).`, author);
        await queue;
        // Whatever way an agent took: what the rules lock is as it was before the part.
        const done = await restoreLocked(tree.dir, rules.locked, tree.base), back = [...new Set([...loose, ...done])];
        if (back.length) {
          if (done.length) await commitAll(tree, `Put back what the project rules lock\n\n${back.slice(0, 20).join(', ')}`, author);
          emit({ type: 'note', text: `The rules of this project lock ${back.slice(0, 8).join(', ')}${back.length > 8 ? ` and ${back.length - 8} more` : ''}. What was changed there in \u201c${sub.title}\u201d was undone.` });
        }
        last = (await ownCommits(tree, author)).get(last) ?? last;
        await showCommits();
        if (cancelled.has(sub.id)) return lane('left', { ms: r.ms });
        if (!r.ok) return lane('failed', { error: r.error, ms: r.ms, ...(r.limit ? { limit: true } : {}), ...(r.tried?.length > 1 ? { tried: r.tried } : {}) });
        const files = await changedFiles(tree.dir, tree.base, 'HEAD');
        lane(files.length ? 'done' : 'no-changes', {
          files, summary: r.text, ms: r.ms, tree, extra: files.map((f) => f.path).filter((f) => !sub.files.some((g) => pathsOverlap(f, g))),
        });
      } catch (e) { lane('failed', { error: e.message, ms: r.ms }); }
    };

    /** Work on a part until it is done, or the user decides to go on without it. Other parts keep running meanwhile. */
    const workOn = async (sub, tree, again) => {
      await work(sub, tree, again);
      while (results.get(sub.id).status === 'failed' && !results.get(sub.id).limit && !compare) { // at a limit the user has just decided
        checkpoint();
        const { agent, error, tried } = results.get(sub.id);
        const waiting = plan.subtasks.filter((x) => x.depends_on.includes(sub.id)).map((x) => x.title);
        const choice = await ask('unfinished', { lane: sub.id, agent, title: sub.title, error, tried, waiting, others: others(agent) });
        if (!choice) return;
        const next = choice.to ?? agent;
        forgive(sub.id, next);
        if (next !== agent) emit({ type: 'handover', lane: sub.id, agent: next });
        results.delete(sub.id);
        closed.delete(sub.id);
        await work({ ...sub, agent: next }, tree, true);
      }
    };

    /** Two parts changed the same lines: let an agent make one version of both. Returns whether that worked. */
    const combine = async (s, branch, clashing) => {
      // An agent in a container gets a copy without the half-finished merge, so it cannot do this.
      const agent = [results.get(s.id).agent, ...ids].find((id) => ids.includes(id) && !defOf(id).sandbox);
      if (!agent || !clashing.length) return false;
      const others = plan.subtasks.filter((x) => x.id !== s.id && info.lanes[x.id]?.merged);
      const sub = { id: `clash-${fixes.length + 1}`, title: `Combine \u201c${s.title}\u201d with the other work`, agent, files: ['.'], depends_on: [], skills: [], prompt: clashPrompt({ files: clashing, part: s, others }) };
      fixes.push(sub);
      save({ fixes });
      status('combining');
      emit({ type: 'part', sub });
      const tree = await newTree(sub.id, `${agent}-${sub.id}`, merged.branch);
      await merge(tree.dir, branch, `Merge ${branch}: ${s.title}`, author);
      await work(sub, tree);
      checkpoint();
      const complete = ['done', 'no-changes'].includes(results.get(sub.id).status) && !clashMarks(tree.dir, clashing).length
        && (await tryGit(tree.dir, 'merge-base', '--is-ancestor', branch, 'HEAD')).code === 0;
      if (!complete) return false;
      const m = await merge(merged.dir, tree.branch, `Merge ${tree.branch}: ${sub.title}`, author);
      if (m.code !== 0) await tryGit(merged.dir, 'merge', '--abort');
      return m.code === 0;
    };

    /** Bring a finished part into the combined work. Returns what went wrong, if anything. */
    const bringIn = async (s) => {
      const { branch } = results.get(s.id);
      const m = await merge(merged.dir, branch, `Merge ${branch}: ${s.title}`, author);
      if (m.code === 0) { saveLane(s.id, { merged: true }); return null; }
      const files = (await tryGit(merged.dir, 'diff', '--name-only', '--diff-filter=U')).stdout.trim().split('\n').filter(Boolean);
      await tryGit(merged.dir, 'merge', '--abort');
      if (await combine(s, branch, files)) { saveLane(s.id, { merged: true }); return null; }
      results.get(s.id).status = 'conflict';
      saveLane(s.id, { status: 'conflict' });
      emit({ type: 'lane', id: s.id, state: 'conflict', branch, error: 'clashes with the other work' });
      return `Both agents changed the same lines${files.length ? ` in ${files.join(', ')}` : ''}, so their work could not be combined. Each version is on its own branch.`;
    };

    // After an interruption, finished parts stay finished. When everything was already checked, even failed parts are left alone.
    for (const s of plan.subtasks) {
      const l = info.lanes[s.id];
      if (!l || !(['done', 'conflict', 'not-picked', 'left'].includes(l.status) || l.accepted || info.checked)) continue;
      if (supervise && !l.accepted && !info.checked && ['done', 'conflict'].includes(l.status)) continue; // the supervisor has not seen it yet
      if (l.status === 'conflict') l.status = 'done'; // try to combine it again
      closed.add(s.id);
      results.set(s.id, { id: s.id, agent: l.agent ?? s.agent, title: s.title, branch: l.tree?.branch, status: l.status, summary: l.summary, tree: l.tree });
      if (l.status === 'done' && !l.merged && (!compare || info.picked === s.id)) { const error = await bringIn(s); if (error) return finish('conflict', { error }); }
    }

    /** Run the build check and the tests in `dir`. What they leave behind goes. */
    const tryOut = async (dir, lane) => {
      const tests = [];
      for (const [kind, command] of [['check', cmds.check], ['test', cmds.test]]) {
        if (!command) continue;
        emit({ type: lane ? 'check' : 'test', ...(lane ? { lane, test: kind === 'test' } : {}), command, state: 'running' });
        const t = await inShell(command, dir, `${lane ?? 'round'}.${kind}.log`);
        checkpoint();
        await tidy(dir);
        const output = (t.stdout + t.stderr).slice(-4000);
        emit({ type: lane ? 'check' : 'test', ...(lane ? { lane, test: kind === 'test' } : {}), command, state: t.code ? 'failed' : 'passed', output });
        tests.push({ command, ok: !t.code, output, kind });
      }
      return tests;
    };
    const readyFor = new Map(); // copy -> the dependency files it was set up for
    /** The supervisor checks and tests a finished part in the copy it was made in, until it is accepted. Only then may it be combined. */
    const superviseTo = async (s, tree) => {
      while (['done', 'no-changes'].includes(results.get(s.id).status)) {
        const result = results.get(s.id), { returns = 0, feedback, asked = SEND_BACKS, changed = false, seen } = info.lanes[s.id];
        const verdict = await bossTurn(async () => {
          checkpoint();
          if (cancelled.has(s.id)) return null;
          emit({ type: 'review', lane: s.id, by: boss, supervisor: true, state: 'running' });
          if (cmds.setup && (await tryGit(tree.dir, 'diff', '--quiet', tree.base, 'HEAD', '--', ...NEEDS)).code !== 0) {
            const now = await git(tree.dir, 'ls-files', '-s', '--', ...NEEDS);
            if (readyFor.get(tree.dir) !== now) { await inShell(cmds.setup, tree.dir, `${s.id}.setup.log`); checkpoint(); readyFor.set(tree.dir, now); }
          }
          const tests = await tryOut(tree.dir, s.id);
          const from = (ref) => git(tree.dir, 'diff', '--no-ext-diff', '--no-textconv', ref, 'HEAD');
          // A second look needs only what is new. The content is remembered, because commits can be written again.
          const known = feedback && seen?.by === boss && (await tryGit(tree.dir, 'cat-file', '-e', seen.tree)).code === 0;
          const diff = known ? '' : await from(tree.base), since = known ? await from(seen.tree) : undefined;
          const v = await askBoss(`Checking \u201c${s.title}\u201d`, supervisePrompt({ task: taskOf(info), agents, lessons: lessons(), plan, sub: s, agent: result.agent, summary: result.summary, diff, since, tests, earlier: feedback, board: board() }), CHECK_SCHEMA(ids), tree.dir);
          saveLane(s.id, { seen: { by: boss, tree: await git(tree.dir, 'rev-parse', 'HEAD^{tree}') } });
          const issues = (v.issues ?? []).map((i) => String(i).trim()).filter(Boolean);
          return v.verdict === 'good' || !issues.length && v.verdict !== 'needs_changes' ? { good: true, issues: [] } : { good: false, to: ids.includes(v.give_to) && !wasFlagged(s.id, v.give_to) ? v.give_to : result.agent, issues: issues.length ? issues : ['The supervisor did not accept this, but gave no reason. Check your work against what was asked.'] };
        });
        if (!verdict) return;
        emit({ type: 'review', lane: s.id, by: boss, supervisor: true, state: 'done', verdict: verdict.good ? 'good' : 'needs_changes', issues: verdict.issues });
        if (verdict.good) { saveLane(s.id, { accepted: true }); return; }
        const words = verdict.issues.map((i) => `- ${i}`).join('\n').slice(0, 12000);
        let allowed = asked, next = verdict.to, refused;
        const cost = partCost.get(s.id) ?? 0, dear = opts.partTokens > 0 && cost >= (info.lanes[s.id].paid ?? opts.partTokens);
        if (returns >= allowed || dear) {
          const able = others(result.agent).filter((id) => !usedUp(id) && !wasFlagged(s.id, id) && !(/^clash-/.test(s.id) && defOf(id).sandbox));
          // Another agent sees it with fresh eyes. That happens by itself once for each part. After that the user decides, because every round costs.
          const other = opts.changeAgent && !changed && !dear && [verdict.to, ...able.filter((id) => canRunCommands(defOf(id))), ...able].find((id) => able.includes(id));
          const choice = other ? { to: other } : await ask('rejected', { lane: s.id, title: s.title, agent: result.agent, times: returns, issues: verdict.issues.slice(0, 10), others: able, ...(dear ? { cost } : {}) });
          if (choice === 'use') { saveLane(s.id, { accepted: true, overruled: true }); return; }
          if (!choice) {
            const error = 'the supervisor did not accept it';
            results.set(s.id, { ...result, status: 'failed', error });
            saveLane(s.id, { status: 'failed' });
            emit({ type: 'lane', id: s.id, state: 'failed', branch: result.branch, error });
            return;
          }
          allowed = returns + SEND_BACKS;
          if (dear) saveLane(s.id, { paid: cost + opts.partTokens });
          if (choice.to) { next = choice.to; refused = returns; forgive(s.id, next); }
        }
        if (next !== result.agent) emit({ type: 'handover', lane: s.id, agent: next, ...(refused ? { refused } : { by: boss }) });
        saveLane(s.id, { status: 'working', agent: next, returns: returns + 1, feedback: words, asked: allowed, ...(refused ? { changed: true } : {}) });
        results.delete(s.id);
        closed.delete(s.id);
        await workOn({ ...s, agent: next, feedback: words, taken: next !== result.agent && (refused ?? returns + 1) }, tree, false);
        checkpoint();
      }
    };

    /** Whether the combined work still builds, before other parts start from it. One try to repair it. */
    const buildCheck = async (s) => {
      if (!cmds.check || supervise) return true; // the supervisor tests every part itself
      for (let round = 0; ; round++) {
        await setUpMerged();
        emit({ type: 'check', lane: s.id, command: cmds.check, state: 'running' });
        const t = await inShell(cmds.check, merged.dir, 'check.log');
        checkpoint();
        await tidy(merged.dir);
        const output = (t.stdout + t.stderr).slice(-4000);
        emit({ type: 'check', lane: s.id, command: cmds.check, state: t.code ? 'failed' : 'passed', output });
        if (!t.code) return true;
        if (!opts.fix || round || !(await repair({ test: { command: cmds.check, output }, issues: [] }, 'Fix the build')).done) {
          emit({ type: 'note', text: `The build check still fails after \u201c${s.title}\u201d. The next parts start anyway, and the tests at the end look again.` });
          return false;
        }
      }
    };
    /** Let an agent fix what was found, and bring that in. Returns { done, sub, result, error }. */
    const repair = async (found, title, o = {}) => {
      // Failing commands go to an agent that can run them. Otherwise the author repairs its own work.
      const handy = agents.find((a) => a.engine === 'codex') ?? agents.find(canRunCommands);
      const sub = { id: `fix-${fixes.length + 1}`, title, agent: o.agent ?? ((found.test && handy?.id) || found.author || ids[0]), files: ['.'], depends_on: [], skills: [...new Set(plan.subtasks.flatMap((s) => s.skills ?? []))], prompt: o.prompt ?? fixPrompt(found) };
      fixes.push(sub);
      save({ fixes });
      emit({ type: 'part', sub });
      const tree = await newTree(sub.id, `${sub.agent}-${sub.id}`, merged.branch);
      await work(sub, tree);
      checkpoint();
      if (supervise && !o.prompt) await superviseTo(sub, tree);
      const result = results.get(sub.id);
      if (result.status !== 'done') return { done: false, result }; // it changed nothing or failed
      const error = await bringIn(sub);
      return { done: !error, sub, result, error };
    };

    // Each part starts as soon as the parts it needs are combined. The combined copy itself takes one change at a time.
    let line = Promise.resolve();
    const inTurn = (fn) => { const p = line.then(fn); line = p.catch(() => {}); return p; };
    /** A part that only found something out is as good as one that changed files, once the supervisor accepted it. */
    const stateOf = (id) => (info.lanes[id]?.accepted && results.get(id).status === 'no-changes' ? 'done' : results.get(id).status);
    const settled = new Map([...results.keys()].map((id) => [id, stateOf(id)]));
    const busyWith = new Map();
    let clash, failure;
    // Finished parts can go into the project while others still work. `good` is the newest combined work that may.
    let good = await git(merged.dir, 'rev-parse', 'HEAD'), sound = true, early = !compare, merging = null;
    const taken = () => info.early ?? []; // what went in before the end: [{ from, to }]
    /** Everything this task changed, without what the user did in between. */
    const spans = async () => [...taken(), { from: repo.head, to: await git(merged.dir, 'rev-parse', 'HEAD') }].filter((x) => x.from !== x.to);
    const diffOf = async (list) => (await Promise.all(list.map((x) => git(repo.root, 'diff', '--no-ext-diff', '--no-textconv', '--no-color', x.from, x.to)))).join('\n');
    const within = async (a, b) => (await tryGit(repo.root, 'merge-base', '--is-ancestor', a, b)).code === 0;
    const readyParts = async () => {
      const list = [];
      for (const s of plan.subtasks) {
        const l = info.lanes[s.id];
        if (l?.merged && l.tree && await within(l.tree.branch, good) && !(await within(l.tree.branch, repo.head))) list.push({ id: s.id, title: s.title });
      }
      return list;
    };
    /* Pictures of the page as it is so far, made in a copy of its own, so nobody waits for them. */
    const lookout = path.join(workDir, 'preview'), curtain = new AbortController();
    let viewing = null, stale = false, shownAt = null, setFor = null;
    const showPreview = () => {
      if (!opts.preview || compare || !cmds.page || curtain.signal.aborted) return;
      stale = true;
      viewing ??= (async () => {
        const stop = AbortSignal.any([signal, curtain.signal]), keep = ['node_modules', '.venv', 'venv', 'vendor', 'target'];
        while (stale && !stop.aborted) {
          stale = false;
          const at = good;
          if (at === shownAt || at === repo.head && !taken().length) continue;
          try {
            save({ trees: [...new Set([...info.trees, lookout])] });
            await lookAt(repo.root, lookout, at, keep);
            const needs = await git(lookout, 'ls-files', '-s', '--', ...NEEDS);
            if (cmds.setup && needs !== setFor) {
              await run(cmds.setup, [], { cwd: lookout, shell: true, timeoutMs: commandMs, signal: stop, logFile: path.join(workDir, 'preview.setup.log') });
              if (stop.aborted) return;
              setFor = needs;
            }
            const p = await takePictures({ dir: lookout, page: cmds.page, command: cmds.start, out: picturesDir, mark: at.slice(0, 8), signal: stop, readyMs: 45000 });
            if (stop.aborted) return;
            shownAt = at;
            emit({ type: 'preview', state: 'done', pictures: p.pictures.map(({ path: _, ...x }) => x), parts: plan.subtasks.filter((s) => info.lanes[s.id]?.merged).map((s) => s.title) });
          } catch (e) {
            if (stop.aborted) return;
            emit({ type: 'preview', state: 'failed', error: (e instanceof UserError ? e.message : `The page could not be shown: ${e.message}`).replace(/^No pictures: /, '').slice(0, 500) });
          }
        }
      })().finally(() => { viewing = null; });
    };
    closePreview = async () => { curtain.abort(); await viewing?.catch(() => {}); };
    const tellReady = async () => { if (early) emit({ type: 'ready', parts: good === repo.head ? [] : await readyParts() }); };
    if (good !== repo.head) await tellReady();
    /** Merge what is finished now. With a key in it, only when the user is `sure`. */
    if (opts.control) opts.control.mergeEarly = async (sure) => {
      if (merging) throw new UserError('This is being done already.');
      if (!early || signal.aborted) throw new UserError('This works only while agents are building. You are asked to merge at the end.');
      merging = (async () => {
        const from = repo.head, to = good, parts = await readyParts();
        if (from === to || !parts.length) throw new UserError('No other part is finished yet.');
        const keys = quickScan(await diffOf([{ from, to }])).filter((x) => x.kind === 'key');
        if (keys.length && !sure) return { keys };
        if ((await tryGit(repo.root, 'symbolic-ref', '--short', 'HEAD')).stdout.trim() !== repo.branch || await git(repo.root, 'rev-parse', 'HEAD') !== from) throw new UserError('New commits or another branch appeared in your project since this task started, so nothing was merged. The agents go on.');
        const m = await tryGit(repo.root, 'merge', '--ff-only', '-q', to);
        if (m.code !== 0) throw new UserError('Nothing was merged, because you have unsaved changes in some of the same files. Undo or commit them first. The agents go on.');
        repo.head = to;
        save({ early: [...taken(), { from, to }] });
        emit({ type: 'early', from, to, parts, branch: repo.branch, files: await changedFiles(repo.root, from, to) });
        await tellReady();
        return { parts };
      })().finally(() => { merging = null; });
      return merging;
    };
    const lastEarly = async () => { await closePreview(); early = false; await merging?.catch(() => {}); }; // from here on the user is asked about everything that is left
    const doPart = async (s) => {
      const before = resume && info.lanes[s.id];
      const [tree, again] = await inTurn(async () => {
        const old = before && await oldTree(before.tree, s.id);
        return [old || await newTree(s.id, `${s.agent}-${s.id}`, merged.branch), Boolean(old)];
      });
      const sub = { ...s, agent: (again && before.agent) || s.agent, feedback: before?.feedback };
      if (supervise && again && !before.accepted && ['done', 'no-changes'].includes(before.status)) { // finished before the interruption, but not checked
        closed.add(s.id);
        results.set(s.id, { id: s.id, agent: sub.agent, title: s.title, branch: tree.branch, status: before.status, summary: before.summary, tree });
      } else await workOn(sub, tree, again);
      checkpoint();
      if (supervise && !cancelled.has(s.id)) await superviseTo(s, tree);
      if (cancelled.has(s.id) && results.get(s.id).status !== 'left') { results.get(s.id).status = 'left'; saveLane(s.id, { status: 'left' }); emit({ type: 'lane', id: s.id, state: 'left' }); }
      if (!compare && results.get(s.id).status === 'done') await inTurn(async () => {
        const error = await bringIn(s);
        if (error) { clash ??= error; return; }
        // The part is in the combined work now, so its own copy (with its build output) is no longer needed.
        // Freeing it here keeps peak disk to the parts still building; its commits stay on its branch, and a continue reopens a copy from there.
        if ((await removeTrees(repo.root, [tree.dir])).length === 0) save({ trees: info.trees.filter((d) => d !== tree.dir) });
        if (plan.subtasks.some((x) => x.depends_on.includes(s.id) && !settled.has(x.id))) sound = await buildCheck(s);
        if (sound) { good = await git(merged.dir, 'rev-parse', 'HEAD'); await tellReady(); showPreview(); }
        if (info.status !== 'working' && settled.size + 1 < plan.subtasks.length) status('working');
      });
      settled.set(s.id, stateOf(s.id));
    };
    /* The user can write to the planner while the agents work. It can add parts, change or drop them, and pass messages on. */
    const talks = new Set();
    let wakeUp = () => {};
    const stateNow = (s) => (settled.has(s.id) ? (settled.get(s.id) === 'done' ? 'finished' : settled.get(s.id) === 'left' ? 'not wanted any more' : 'ended without a result') : cancelled.has(s.id) ? 'being stopped' : busyWith.has(s.id) ? 'being worked on' : 'not started');
    const hear = async (text) => {
      const waiting = (id) => plan.subtasks.find((s) => s.id === id && stateNow(s) === 'not started'), working = (id) => plan.subtasks.find((s) => s.id === id && stateNow(s) === 'being worked on');
      let v, fresh, problems;
      for (let attempt = 1; ; attempt++) {
        v = await askBoss('Reading your message', talkPrompt({ task: taskOf(info), plan, agents, supervise, text, before: (messages.get('supervisor') ?? []).slice(0, -1).slice(-8), board: board(), offered, models: opts.modelChoices, lessons: lessons(), problems,
          state: plan.subtasks.map((s) => ({ id: s.id, title: s.title, agent: info.lanes[s.id]?.agent ?? s.agent, state: stateNow(s), files: s.files, depends_on: s.depends_on, prompt: settled.has(s.id) ? '' : s.prompt })) }), TALK_SCHEMA(ids), merged.dir, [], true);
        // What is open is looked at only now, because the agents went on meanwhile.
        const gone = new Set((v.drop ?? []).filter((id) => waiting(id) || working(id)));
        const open = new Set(plan.subtasks.filter((s) => !settled.has(s.id) && !cancelled.has(s.id) && !gone.has(s.id)).map((s) => s.id));
        fresh = moreParts(v.add, plan, ids, open);
        problems = [...fresh.problems, ...[...v.change ?? [], ...v.tell ?? []].filter((c) => !open.has(c.id)).map((c) => `"${c.id}" cannot be changed, because it is ${gone.has(c.id) ? 'in "drop" too' : plan.subtasks.some((s) => s.id === c.id) ? 'finished. Use "add" for more work on it' : 'not a part'}`)];
        if (!problems.length) break;
        if (attempt === 2) throw new UserError(`${nameOf(boss)} gave an answer that cannot be used: ${problems.join('; ')}.`);
      }
      const did = [];
      for (const id of new Set(v.drop ?? [])) {
        const s = waiting(id) ?? working(id);
        if (!s) continue;
        if (working(id)) { cancelled.add(id); closed.add(id); stoppers.get(id)?.abort(); } else { plan.subtasks = plan.subtasks.filter((x) => x !== s); const { [id]: _, ...lanes } = info.lanes; save({ lanes }); }
        for (const x of plan.subtasks) if (!settled.has(x.id)) x.depends_on = x.depends_on.filter((d) => d !== id);
        did.push({ what: 'drop', id, title: s.title });
        emit({ type: 'dropped', lane: id });
      }
      for (const c of v.change ?? []) {
        const s = waiting(c.id);
        if (s) {
          if (c.agent && c.agent !== s.agent) Object.assign(s, { agent: c.agent, model: '' });
          Object.assign(s, { title: c.title.trim() || s.title, prompt: c.prompt.trim() || s.prompt, files: c.files.length && !c.files.some((f) => /^([a-z]:|[\\/])/i.test(f) || f.split(/[\\/]/).includes('..')) ? c.files : s.files });
          emit({ type: 'changed', sub: s });
        } else if (c.prompt.trim()) sendTo(c.id, `Your instructions have changed. They are now:\n${c.prompt.trim()}`); // it has started
        did.push({ what: 'change', id: c.id, title: plan.subtasks.find((x) => x.id === c.id).title });
      }
      for (const m of v.tell ?? []) {
        const words = m.message.trim().slice(0, 4000), s = waiting(m.id);
        if (!words) continue;
        if (s) { s.prompt += `\n\nThe user also wants this:\n${words}`; emit({ type: 'changed', sub: s }); } else sendTo(m.id, words);
        did.push({ what: 'tell', id: m.id, title: plan.subtasks.find((x) => x.id === m.id).title });
      }
      const round = supervise ? info.supervised?.rounds ?? 1 : undefined;
      for (const s of fresh.subtasks) {
        const sub = { ...s, skills: (s.skills ?? []).filter((id) => offered.some((k) => k.id === id)) };
        plan.subtasks.push(sub);
        emit({ type: 'part', sub, round, asked: true });
        did.push({ what: 'add', id: sub.id, title: sub.title });
      }
      if (did.length) fs.writeFileSync(planFile, JSON.stringify(plan, null, 2));
      emit({ type: 'talk', by: boss, text: String(v.answer ?? '').trim().slice(0, 4000), did });
    };
    let heard = 0;
    const listen = (text) => {
      heard++;
      const p = bossTurn(() => hear(text)).catch((e) => {
        if (signal.aborted) return;
        if (!(e instanceof UserError)) fs.writeFileSync(path.join(workDir, 'error.log'), String(e.stack));
        emit({ type: 'talk', by: boss, error: e.message, did: [] }); // the work goes on as it was
      }).finally(() => { talks.delete(p); wakeUp(); });
      talks.add(p);
      wakeUp();
    };
    if (!compare && !info.checked && !(supervise && info.supervised?.finished)) {
      talk = listen;
      // Something the user wrote just before the task was stopped.
      const unheard = past.findLastIndex((e) => e.type === 'message' && e.lane === 'supervisor');
      if (unheard >= 0 && past.slice(0, unheard).some((e) => e.type === 'lanes' && e.talk) && !past.slice(unheard).some((e) => ['talk', 'round'].includes(e.type))) talk(past[unheard].text);
    }
    const runParts = async () => {
      // Also when every part was done before a stop: the checks that follow are work too, and the page must not say "Stopped" meanwhile.
      if (settled.size < plan.subtasks.length || resume && !info.checked && info.status !== 'working') status('working');
      // A check that was cut off is done again before anything builds on it.
      const checkAgain = resume && !compare && plan.subtasks.findLast((s) => settled.get(s.id) === 'done' && plan.subtasks.some((x) => x.depends_on.includes(s.id) && !settled.has(x.id) && !info.lanes[x.id]?.tree));
      if (checkAgain) sound = await buildCheck(checkAgain);
      while ((settled.size < plan.subtasks.length || talks.size) && !signal.aborted) {
        const open = plan.subtasks.filter((s) => !settled.has(s.id) && !busyWith.has(s.id));
        for (const s of clash || failure ? [] : open) {
          if (s.depends_on.some((d) => settled.has(d) && settled.get(d) !== 'done')) {
            const error = 'a task it needs did not finish';
            closed.add(s.id);
            results.set(s.id, { id: s.id, agent: s.agent, title: s.title, status: 'skipped', error });
            settled.set(s.id, 'skipped');
            saveLane(s.id, { status: 'skipped' });
            emit({ type: 'lane', id: s.id, state: 'skipped', error });
          } else if ([...s.depends_on, ...s.after ?? []].every((d) => settled.has(d) || !plan.subtasks.some((x) => x.id === d))) {
            busyWith.set(s.id, doPart(s).catch((e) => { failure ??= e; }).finally(() => busyWith.delete(s.id)));
          }
        }
        if (busyWith.size || talks.size) await Promise.race([...busyWith.values(), ...talks, new Promise((resolve) => { wakeUp = resolve; })]);
        else if (clash || failure) break;
      }
      if (!supervise) talk = null; // from here on the result is put together
      await Promise.all(busyWith.values()); // also after a stop: nothing may still run when this ends
      checkpoint();
      if (failure) throw failure;
    };
    await runParts();
    if (clash) return finish('conflict', { error: clash });

    /** Pictures of the page of the combined work, once per version of it. They help to judge, so without them the task goes on. */
    let photos;
    const canSee = (id) => ['claude', 'codex'].includes(defOf(id).engine) && !defOf(id).key; // other services may not take pictures
    const photograph = async () => {
      if (!cmds.page || !opts.pictures) return { pictures: [], problems: [] };
      const head = await git(merged.dir, 'rev-parse', 'HEAD');
      if (photos?.head === head) return photos;
      photos = { head, pictures: [], problems: [] };
      if (cmds.softSetup) await setUpMerged(); else if (cmds.setup) await inShell(cmds.setup, merged.dir, 'setup.log');
      checkpoint();
      emit({ type: 'pictures', state: 'running' });
      try {
        const p = await takePictures({ dir: merged.dir, page: cmds.page, command: cmds.start, out: picturesDir, mark: head.slice(0, 8), signal });
        photos = { head, pictures: p.pictures.map((x) => ({ ...x, image: true })), problems: p.problems };
        emit({ type: 'pictures', state: 'done', pictures: p.pictures.map(({ path: _, ...x }) => x), problems: p.problems });
      } catch (e) {
        checkpoint();
        emit({ type: 'pictures', state: 'failed', error: e instanceof UserError ? e.message : `No pictures of the page: ${e.message}` });
      }
      await tidy(merged.dir);
      checkpoint();
      return photos;
    };
    const picturesText = ({ pictures, problems }) => (pictures.length || problems.length ? `\nPictures of the running page, taken for you. Look at them, and treat a page that is visibly broken as not finished:\n${pictures.map((p) => `- ${p.path.replaceAll('\\', '/')} (${p.name}, ${p.width} pixels wide)`).join('\n')}${problems.length ? `\nThe browser reported:\n${problems.map((p) => `- ${p}`).join('\n')}` : ''}\n` : '');

    /** The tests of the combined work, once per version of it. */
    let tried;
    const tryAll = async () => {
      const head = await git(merged.dir, 'rev-parse', 'HEAD');
      if (tried?.head === head) return tried.tests;
      if (cmds.setup && cmds.softSetup) await setUpMerged();
      else if (cmds.setup) { await inShell(cmds.setup, merged.dir, 'setup.log'); checkpoint(); }
      tried = { head, tests: await tryOut(merged.dir) };
      return tried.tests;
    };
    while (supervise && !info.checked && !info.supervised?.finished) {
      const { rounds = 1, allowed = ROUNDS } = info.supervised ?? {}, before = heard;
      const next = await bossTurn(async () => {
        const tests = await tryAll(), seen = await photograph();
        const changed = [...new Set((await Promise.all((await spans()).map((x) => changedFiles(repo.root, x.from, x.to)))).flat().map((f) => f.path))];
        for (let problems, attempt = 1; ; attempt++) {
          const v = await askBoss('Looking at everything together', roundPrompt({ task: taskOf(info), models: opts.modelChoices, pictures: picturesText(seen), plan, agents, supervisor: boss, files: changed, tests, board: board(), round: rounds, left: allowed - rounds, problems, offered }), ROUND_SCHEMA(ids), merged.dir, canSee(boss) ? seen.pictures : []);
          const report = String(v.report ?? '').trim().slice(0, 20000);
          if (v.finished === true) return { finished: true, report, lessons: Object.values(info.lanes).some((l) => l.returns) && Array.isArray(v.lessons) ? v.lessons.slice(0, 3) : [] };
          const { subtasks, problems: wrong } = newParts(v.subtasks, plan, ids, rounds + 1);
          if (!wrong.length) return { finished: false, report, subtasks: subtasks.map((s) => ({ ...s, skills: (s.skills ?? []).filter((id) => offered.some((k) => k.id === id)) })) };
          if (attempt === 2) throw new UserError(`The supervisor (${nameOf(boss)}) could not hand out more work: ${wrong.join('; ')}. Continue the task to try again.`);
          problems = wrong;
        }
      });
      while (talks.size) await Promise.all(talks);
      checkpoint();
      if (heard !== before) { // the user wrote meanwhile, so it looks again, after what that added
        await runParts();
        if (clash) return finish('conflict', { error: clash });
        continue;
      }
      if (next.finished) talk = null;
      emit({ type: 'round', round: rounds, by: boss, finished: next.finished, report: next.report, parts: next.subtasks?.map((s) => s.title) ?? [] });
      if (next.finished && !opts.issue) learn(next.lessons, nameOf(boss)); // what a stranger's issue led to must not reach later tasks
      if (next.finished) { save({ supervised: { rounds, allowed, finished: true, report: next.report } }); break; }
      let limit = allowed;
      if (rounds >= allowed) {
        const on = await ask('rounds', { rounds, more: ROUNDS, report: next.report, parts: next.subtasks.map((s) => s.title) });
        if (on?.change) continue; // it plans again, and reads what the user wrote
        if (!on) { talk = null; save({ supervised: { rounds, allowed, finished: true, report: next.report, open: true } }); break; }
        limit = rounds + ROUNDS;
      }
      // What did not finish is behind us now: the new parts were made knowing that.
      for (const s of plan.subtasks) if (['failed', 'skipped'].includes(results.get(s.id)?.status)) { results.get(s.id).status = 'left'; settled.set(s.id, 'left'); saveLane(s.id, { status: 'left' }); }
      plan = { ...plan, subtasks: [...plan.subtasks, ...next.subtasks] };
      fs.writeFileSync(planFile, JSON.stringify(plan, null, 2));
      for (const sub of next.subtasks) emit({ type: 'part', sub, round: rounds + 1 });
      save({ supervised: { rounds: rounds + 1, allowed: limit, finished: false } });
      await runParts();
      if (clash) return finish('conflict', { error: clash });
    }

    await lastEarly();
    if (compare && !info.picked) {
      const options = [];
      for (const s of plan.subtasks) {
        const r = results.get(s.id);
        if (r.status !== 'done') continue;
        let passed;
        if (cmds.test) {
          status('testing');
          emit({ type: 'test', lane: s.id, command: cmds.test, state: 'running' });
          const t = await inShell(cmds.test, r.tree.dir, `${s.id}.test.log`);
          checkpoint();
          passed = t.code === 0;
          emit({ type: 'test', lane: s.id, command: cmds.test, state: passed ? 'passed' : 'failed', output: (t.stdout + t.stderr).slice(-4000) });
        }
        options.push({ id: s.id, agent: r.agent, from: r.tree.base, to: await git(repo.root, 'rev-parse', r.branch), branch: r.branch, files: await changedFiles(repo.root, r.tree.base, r.branch), passed, summary: r.summary });
      }
      if (options.length) {
        emit({ type: 'compare', options });
        status('approve-pick');
        const id = await ask('pick', { options: options.map((x) => x.id) });
        if (!id) return finish('stopped');
        save({ picked: id });
        for (const s of plan.subtasks) if (s.id !== id && results.get(s.id).status === 'done') {
          results.get(s.id).status = 'not-picked';
          saveLane(s.id, { status: 'not-picked' });
          emit({ type: 'lane', id: s.id, state: 'not-picked', branch: results.get(s.id).branch });
        }
        const error = await bringIn(plan.subtasks.find((s) => s.id === id));
        if (error) return finish('conflict', { error });
      }
    }

    const all = plan.subtasks.map((s) => results.get(s.id)).filter((r) => !compare || r.id === info.picked);
    const finished = all.filter((r) => r.status === 'done');
    const { report, open } = info.supervised ?? {};
    const partsLeft = all.some((r) => ['failed', 'skipped'].includes(r.status));
    const doubts = [open && 'The supervisor wanted to go on, but you ended it here.', all.some((r) => info.lanes[r.id]?.overruled) && 'You used work the supervisor had not accepted.'];
    // A task that only found something out has nothing to merge. Its result is the report.
    if (supervise && !taken().length && await git(merged.dir, 'rev-parse', 'HEAD') === repo.head && all.some((r) => r.status === 'no-changes')) {
      emit({ type: 'changes', from: repo.head, to: repo.head, branch: merged.branch, files: [], warnings: [partsLeft && 'Some parts did not finish.', ...doubts].filter(Boolean), issues: [], report });
      const busy = await removeTrees(repo.root, info.trees);
      await tryGit(repo.root, 'branch', '-q', '-D', merged.branch);
      save({ trees: busy, merged: null, branches: info.branches.filter((b) => b !== merged.branch) });
      return finish('reported');
    }
    if (!finished.length) return finish('failed', { error: 'None of the agents produced any changes.' });

    /** Test the combined work and let each agent read the other's. `parts` are [{ sub, result }]. */
    const check = async (parts) => {
      const found = { test: null, issues: [], author: null, unread: false };
      if (supervise && cmds.test) { // tested already, unless something came in since
        const bad = (await tryAll()).find((t) => !t.ok);
        if (bad) found.test = bad;
      } else if (cmds.test) {
        status('testing');
        await setUpMerged();
        for (const command of [!cmds.softSetup && cmds.setup, cmds.test].filter(Boolean)) {
          emit({ type: 'test', command, state: 'running' });
          const t = await inShell(command, merged.dir, 'test.log');
          checkpoint();
          const output = (t.stdout + t.stderr).slice(-4000);
          emit({ type: 'test', command, state: t.code !== 0 ? 'failed' : 'passed', output });
          if (t.code !== 0) { found.test = { command, output }; break; }
        }
      }
      const seen = await photograph(), eye = [planner, ...ids].find((id) => id && canSee(id));
      if (seen.pictures.length && eye && !supervise && (opts.review || opts.fix)) {
        const v = await readBy([eye, ...ids.filter(canSee)], 'pictures', { cwd: merged.dir, prompt: picturesPrompt({ task: taskOf(info), plan, ...seen }), files: seen.pictures, readable: [picturesDir], schema: REVIEW_SCHEMA, name: 'pictures' });
        checkpoint();
        await tidy(merged.dir);
        const issues = v.ok && v.data.verdict !== 'good' ? v.data.issues : [];
        emit({ type: 'look', by: v.agent, state: v.ok ? 'done' : 'failed', issues });
        found.issues.push(...issues);
      }
      if (opts.review && !supervise) {
        status('reviewing');
        const clean = await git(merged.dir, 'rev-parse', 'HEAD');
        await Promise.all(parts.map(async ({ sub, result: r }, i) => {
          const by = others(r.agent)[i % Math.max(1, ids.length - 1)] ?? r.agent;
          emit({ type: 'review', lane: r.id, by, state: 'running' });
          const diff = await git(merged.dir, 'diff', '--no-ext-diff', '--no-textconv', r.tree.base, r.branch);
          const v = await readBy([by, ...others(r.agent).filter((id) => canPlan(defOf(id)))], r.id, { cwd: merged.dir, prompt: reviewPrompt(sub, diff), schema: REVIEW_SCHEMA, name: `${r.id}.review` });
          r.review = v.ok ? v.data : { verdict: 'failed', issues: [v.error] };
          emit({ type: 'review', lane: r.id, by: v.agent, state: 'done', ...r.review });
          if (!v.ok) found.unread = true;
          else if (r.review.verdict !== 'good' && r.review.issues.length) { found.issues.push(...r.review.issues); found.author ??= r.agent; }
        }));
        // Whatever a reader changed by mistake is dropped.
        await git(merged.dir, 'reset', '-q', '--hard', clean);
        await git(merged.dir, 'clean', '-fdq');
        checkpoint();
      }
      return found;
    };

    /** One quick look at everything that was added: a search for known patterns, and one short read by an agent. It never repairs anything by itself. */
    const lookForRisks = async () => {
      if (!opts.security) return;
      const list = await spans();
      if (!list.length) { save({ safety: null }); return; }
      emit({ type: 'safety', state: 'running' });
      const diff = await diffOf(list), found = quickScan(diff);
      const eyes = [planner, ...ids].filter((id) => id && canPlan(defOf(id)) && !usedUp(id));
      let [eye] = eyes;
      let issues = [], error = eye ? undefined : 'no agent was free to read it';
      if (eye) {
        const v = await readBy(eyes, 'safety', { cwd: merged.dir, prompt: safetyPrompt({ task: taskOf(info), diff }), schema: REVIEW_SCHEMA, name: 'safety', effort: 'low', timeoutMs: Math.min(timeoutMs, 4 * 60000) });
        eye = v.agent;
        checkpoint();
        await tidy(merged.dir);
        if (v.ok) issues = (v.data.issues ?? []).map((i) => String(i).trim().slice(0, 600)).filter(Boolean).slice(0, 8); else error = v.error;
      }
      save({ safety: { found, issues, error, by: eye } });
      emit({ type: 'safety', state: 'done', ...info.safety });
    };
    /** One agent proves faults with tests, another repairs them, until no more are found. */
    const duel = async (found) => {
      if (!opts.duel || compare) return { found };
      const before = [], able = ids.filter((id) => canRunCommands(defOf(id))), author = finished[0].agent;
      const attacker = able.find((id) => id !== author) ?? ids.find((id) => id !== author) ?? author, defender = [author, ...able, ...ids].find((id) => id !== attacker) ?? author;
      for (let round = 1; round <= DUELS; round++) {
        checkpoint();
        status('dueling');
        emit({ type: 'duel', round, state: 'running', by: attacker, against: defender });
        const changed = [...new Set((await Promise.all((await spans()).map((x) => changedFiles(repo.root, x.from, x.to)))).flat().map((f) => f.path))];
        const hit = await repair({ issues: [] }, `Try to break it, round ${round}`, { agent: attacker, prompt: attackPrompt({ task: taskOf(info), files: changed, test: cmds.test, before }) });
        if (hit.error) return { error: hit.error };
        const says = String(hit.result?.summary ?? '').trim();
        if (!hit.done) { // nothing was committed: it found nothing, or could not go on
          emit({ type: 'duel', round, state: hit.result.status === 'failed' ? 'failed' : 'held', by: attacker, against: defender, text: says.slice(0, 2000) });
          return { found };
        }
        const after = await check([]);
        if (cmds.test && !after.test) { // its tests pass, so they prove no fault
          emit({ type: 'duel', round, state: 'held', by: attacker, against: defender, text: says.slice(0, 2000) });
          return { found: { ...after, issues: found.issues } };
        }
        emit({ type: 'duel', round, state: 'hit', by: attacker, against: defender, text: says.slice(0, 2000) });
        before.push(says);
        const back = await repair({ test: after.test, issues: [], attack: says }, `Repair what the attack found, round ${round}`, { agent: defender });
        if (back.error) return { error: back.error };
        found = { ...await check([]), issues: found.issues };
        if (!back.done || found.test) break; // it stays open, and is listed for the user
      }
      return { found };
    };
    if (!info.checked || newer) {
      let found = await check(finished.map((r) => ({ sub: plan.subtasks.find((s) => s.id === r.id), result: r })));
      for (let round = 1; opts.fix && !supervise && round <= FIX_ROUNDS && (found.test || found.issues.length); round++) {
        status('fixing');
        found.author ??= finished[0].agent;
        const { done, sub, result, error } = await repair(found, found.test ? 'Fix the failing tests' : 'Fix what the cross-check found');
        if (error) return finish('conflict', { error });
        if (!done) break; // the open problems are listed below
        found = await check([{ sub, result }]);
      }
      const fought = await duel(found);
      if (fought.error) return finish('conflict', { error: fought.error });
      found = fought.found;
      await lookForRisks();
      conclude(found);
    }
    function conclude(found) {
      save({ checked: { issues: found.issues, warnings: [
        (supervise ? partsLeft : finished.length < all.filter((r) => r.status !== 'left').length) && 'Some parts did not finish.',
        ...doubts,
        found.test && 'The tests failed.',
        found.issues.length && 'The cross-check found problems.',
        found.unread && 'The cross-check could not read everything.',
        info.safety?.found.some((x) => x.kind === 'key') && 'A password or key may be in the code.',
        (info.safety?.issues.length || info.safety?.found.some((x) => x.kind === 'code')) && 'The security check found something.',
        info.safety?.error && 'The security check was not completed.',
        !cmds.test && 'No tests were run.',
      ].filter(Boolean) } });
    }

    const showChanges = async () => {
      const head = await git(merged.dir, 'rev-parse', 'HEAD');
      emit({ type: 'changes', from: repo.head, to: head, branch: merged.branch, files: await changedFiles(repo.root, repo.head, head), warnings: info.checked.warnings, issues: info.checked.issues, ...(report ? { report } : {}) });
    };
    await showChanges();
    /** Have the user's comments on the result worked in. Returns what went wrong, if anything. */
    const workIn = async (comments) => {
      save({ comments }); // so they are not lost when this is stopped
      learn(comments.filter((c) => c.remember).map((c) => c.text), 'you');
      status('fixing');
      const touched = (id) => { const f = new Set((results.get(id)?.files ?? []).map((x) => x.path)); return comments.filter((c) => f.has(c.file)).length; };
      const author = [...finished].sort((x, y) => touched(y.id) - touched(x.id))[0]?.agent;
      const { done, sub, result, error } = await repair({ comments, issues: [], author }, comments.length === 1 ? 'Change what you asked for' : `Change ${comments.length} things you asked for`);
      if (error) return error;
      if (done) {
        const found = await check([{ sub, result }]);
        await lookForRisks();
        conclude({ ...found, issues: [...new Set([...info.checked.issues, ...found.issues])] }); // what was open before stays listed
      } else emit({ type: 'note', text: `Your comments changed nothing. ${nameOf(result.agent)}: ${(result.summary || result.error || 'no reason given').slice(0, 1500)}` });
      save({ comments: null });
      await showChanges();
      status('approve-merge');
      return null;
    };
    // Only a test that passed, with nothing else left open, speaks for itself.
    const alone = opts.autoMerge && cmds.test && !info.checked.warnings.length;
    const allIn = async () => taken().length > 0 && !info.comments && await git(merged.dir, 'rev-parse', 'HEAD') === repo.head;
    if (!alone && !(await allIn())) status('approve-merge');
    for (;;) {
      if (await allIn()) break; // the last part went in early, and nothing was added since
      if (!alone) {
        const reply = info.comments ? { comments: info.comments } : await ask('merge', { branch: repo.branch });
        if (!reply) return finish('kept', { branch: merged.branch });
        if (reply.comments) { const error = await workIn(reply.comments); if (error) return finish('conflict', { error }); continue; }
      }
      const now = await tryGit(repo.root, 'symbolic-ref', '--short', 'HEAD');
      if (now.stdout.trim() !== repo.branch || await git(repo.root, 'rev-parse', 'HEAD') !== repo.head) {
        emit({ type: 'note', text: `New commits or another branch appeared in your project while the agents worked, so nothing was merged. The work is on the branch ${merged.branch}.` });
        return finish('kept', { branch: merged.branch });
      }
      // Git itself refuses if this would overwrite files edited in the meantime.
      const m = await tryGit(repo.root, 'merge', '--ff-only', '-q', merged.branch);
      if (m.code === 0) break;
      emit({ type: 'note', text: `Nothing was merged, because you edited some of the same files meanwhile. Undo or commit those edits, then try again.\n${m.stderr.trim()}` });
      if (alone) return finish('kept', { branch: merged.branch });
    }
    // Agent branches stay, so the history can still be read branch by branch.
    const busy = await removeTrees(repo.root, info.trees);
    const gone = !busy.length && (await tryGit(repo.root, 'branch', '-q', '-D', merged.branch)).code === 0;
    save({ trees: busy, merged: null, branches: gone ? info.branches.filter((b) => b !== merged.branch) : info.branches });
    if (busy.length) emit({ type: 'note', text: 'The merge worked. A temporary folder is still in use, probably by a Try it window. It goes away when you delete this task.' });
    return finish('merged', { branch: repo.branch });
  }
}

/** Remove agents' copies. Returns the ones another program still uses. */
export async function removeTrees(root, trees) {
  const busy = [];
  for (const dir of trees) {
    if (fs.existsSync(path.join(dir, '.git'))) await tryGit(root, 'worktree', 'remove', '--force', dir);
    if (!fs.existsSync(dir)) continue;
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { busy.push(dir); }
  }
  return busy;
}

/**
 * Take a merged task out of the project again, as one new commit, so nothing is lost and nothing that was pushed changes.
 * Later work stays, as long as it did not change the same lines.
 */
export async function undoMerge(runId, home = defaultHome(), author) {
  const info = readRun(runId, home), workDir = path.join(home, 'runs', runId), events = eventsOf(workDir);
  if (info.status !== 'merged' && !info.early?.length || info.status === 'undone') throw new UserError('This task is not merged.');
  const folder = await inspectFolder(info.root);
  if (folder.state !== 'ready') throw new UserError('Your project has unsaved changes. Commit them first, then undo the merge.');
  if (info.branch && folder.branch !== info.branch) throw new UserError(`This task was merged into ${info.branch}, but your project is on ${folder.branch}. Switch back first.`);
  // A task whose rest was finished later was merged more than once.
  const merges = [];
  let last;
  for (const e of events) { if (e.type === 'early') merges.unshift(e); if (e.type === 'changes') last = e; if (e.type === 'status' && e.status === 'merged' && last) { merges.unshift(last); last = undefined; } }
  if (!merges.length || (await tryGit(folder.root, 'merge-base', '--is-ancestor', merges[0].to, 'HEAD')).code !== 0) throw new UserError('This work is no longer in your project, so there is nothing to undo.');
  const patch = path.join(workDir, 'undo.patch');
  try {
    for (const { from, to } of merges) {
      await git(folder.root, 'diff', '--binary', '--no-ext-diff', '--no-textconv', `--output=${patch}`, to, from);
      if (!fs.statSync(patch).size) continue;
      const a = await tryGit(folder.root, 'apply', '--index', '--3way', '--whitespace=nowarn', patch);
      if (a.code !== 0) throw new UserError('Your project has changed in the same places since then, so the merge cannot be undone by itself. Nothing was changed.');
    }
    if ((await tryGit(folder.root, 'diff', '--cached', '--quiet')).code === 0) throw new UserError('This work is no longer in your project, so there is nothing to undo.');
    await git(folder.root, ...await checkIdentity(folder.root, author), 'commit', '-q', '-m', `Undo: ${info.task.split('\n')[0].slice(0, 60)}`);
  } catch (e) {
    await git(folder.root, 'reset', '-q', '--hard'); // everything was committed when this began
    throw e;
  } finally { fs.rmSync(patch, { force: true }); }
  fs.writeFileSync(path.join(workDir, 'run.json'), JSON.stringify({ ...info, status: 'undone' }, null, 2));
  fs.appendFileSync(path.join(workDir, 'events.jsonl'), `${JSON.stringify({ n: (events.at(-1)?.n ?? 0) + 1, t: Date.now(), type: 'status', status: 'undone' })}\n`);
}

export function readRun(runId, home = defaultHome()) {
  if (!isRunId(runId)) throw new UserError(`"${runId}" is not a run id.`);
  const file = path.join(home, 'runs', runId, 'run.json');
  if (!fs.existsSync(file)) throw new UserError(`There is no run ${runId}.`);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** Delete a run: its history, its temporary folders, and the branches it created. Merged work stays merged. */
export async function clean(runId, home = defaultHome()) {
  const { root, branches, trees } = readRun(runId, home);
  const workDir = path.join(home, 'runs', runId);
  if (fs.existsSync(root) && (await tryGit(root, 'rev-parse', '--git-dir')).code === 0) {
    if ((await removeTrees(root, trees)).length) throw new UserError('A folder of this task is still in use. Close its Try it window, then delete it again.');
    for (const b of branches) if ((await tryGit(root, 'show-ref', '--verify', '--quiet', `refs/heads/${b}`)).code === 0) await git(root, 'branch', '-q', '-D', b);
  }
  fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
