import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { agentEnv } from './agents.mjs';
import { fillIn, missingKey, readConfig } from './config.mjs';
import { UserError } from './git.mjs';
import { killTree, run } from './proc.mjs';

export const EFFORT = /^[a-z]{2,20}$/;
export const MODEL_NAME = /^[A-Za-z0-9][\w.:/@[\]-]{0,120}$/;

/**
 * The user's own accounts. Each one is a separate settings folder that the official program signs in to,
 * so no password or token ever passes through here. "Main" is the sign-in already on this computer.
 */
/** Agents with their own sign-in can have several accounts. */
export const hasAccounts = (def) => def.engine !== 'command' && !def.key;

export function openAccounts(home, agentsNow = () => readConfig(home).agents) {
  const defOf = (id) => agentsNow().find((a) => a.id === id);
  const file = path.join(home, 'accounts.json');
  const load = () => {
    let saved = {};
    if (fs.existsSync(file)) saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { added: saved.added ?? [], names: saved.names ?? {}, last: saved.last ?? {} };
  };
  const save = (data) => { fs.mkdirSync(home, { recursive: true }); fs.writeFileSync(file, JSON.stringify(data, null, 2)); };
  const list = () => {
    const { added, names } = load();
    return agentsNow().flatMap(({ id: agent }) => [{ id: `${agent}-main`, agent, main: true, name: names[`${agent}-main`] ?? 'Main account' }, ...added.filter((a) => a.agent === agent)]);
  };
  const get = (id) => { const a = list().find((x) => x.id === id); if (!a) throw new UserError('That account does not exist.'); return a; };
  const folder = (a) => path.join(home, 'accounts', a.id);
  const cleanName = (name, id, agent) => {
    const n = String(name ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
    if (!n) throw new UserError('Give the account a name, such as Work.');
    if (list().some((a) => a.agent === agent && a.id !== id && a.name.toLowerCase() === n.toLowerCase())) throw new UserError(`There is already a ${defOf(agent).name} account called ${n}.`);
    return n;
  };
  return {
    list, get,
    last: () => load().last,
    remember: (last) => save({ ...load(), last }),
    add(agent, name) {
      if (!defOf(agent) || !hasAccounts(defOf(agent))) throw new UserError('This agent has only one account.');
      const a = { id: `${agent}-${crypto.randomBytes(3).toString('hex')}`, agent, name: cleanName(name, null, agent) };
      fs.mkdirSync(folder(a), { recursive: true });
      const data = load();
      save({ ...data, added: [...data.added, a] });
      return a;
    },
    rename(id, name) {
      const a = get(id), n = cleanName(name, id, a.agent), data = load();
      if (a.main) data.names[id] = n; else data.added.find((x) => x.id === id).name = n;
      save(data);
    },
    /** Signs the account out here and forgets it. The account itself is not affected. */
    async remove(id, command) {
      const a = get(id);
      if (a.main) throw new UserError('The main account is the sign-in of this computer, so it cannot be removed here.');
      if (command) await run(command[0], [...command.slice(1), ...(defOf(a.agent).engine === 'claude' ? ['auth', 'logout'] : ['logout'])], { env: this.env(id), timeoutMs: 20000 });
      const data = load();
      save({ ...data, added: data.added.filter((x) => x.id !== id) });
      // The sign-in goes first; other files may still be locked for a moment, and sweep() gets those later.
      for (const f of ['auth.json', '.credentials.json']) fs.rmSync(path.join(folder(a), f), { force: true, maxRetries: 5, retryDelay: 200 });
      this.sweep();
    },
    /** Delete folders of accounts that were removed. */
    sweep() {
      const dir = path.join(home, 'accounts');
      if (!fs.existsSync(dir)) return;
      const known = new Set(load().added.map((a) => a.id));
      for (const id of fs.readdirSync(dir)) {
        if (!/^[a-z][a-z0-9-]*-[0-9a-f]{6}$/.test(id) || known.has(id)) continue;
        try { fs.rmSync(path.join(dir, id), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* still in use: next time */ }
      }
    },
    env(id) {
      const a = get(id), def = defOf(a.agent), env = agentEnv();
      if (def.key || Object.keys(def.env).length) {
        const own = Object.fromEntries(Object.entries(def.env).map(([k, v]) => [k, fillIn(v)]));
        if (def.engine === 'claude') {
          // Another service: nothing of the user's Claude sign-in or settings may go there.
          for (const k of Object.keys(env)) if (/^(ANTHROPIC_|CLAUDE_)/i.test(k)) delete env[k];
          env.CLAUDE_CONFIG_DIR = path.join(home, 'agents', def.id);
          fs.mkdirSync(env.CLAUDE_CONFIG_DIR, { recursive: true });
          if (def.key) env.ANTHROPIC_AUTH_TOKEN = fillIn(def.key);
        }
        Object.assign(env, own);
      }
      if (a.main) return env;
      // Keys and tokens in the environment would win over the account's own sign-in.
      for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN']) delete env[k];
      env[def.engine === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME'] = folder(a);
      return env;
    },
  };
}

/** "Current session: 4% used · 5m of 5h · resets Dec 24, 5pm (Zone)" */
export function readClaudeUsage(text) {
  return [...String(text).matchAll(/^Current (session|week)(?: \(([^)]*)\))?: (\d+(?:\.\d+)?)% used(?:.*?resets ([^(\n]+))?/gm)]
    .map(([, kind, scope, used, resets]) => ({ name: kind === 'session' ? '5 hours' : scope && scope !== 'all models' ? `Week, ${scope}` : 'Week', used: Number(used), resets: resets?.trim() }));
}
const windowName = (mins) => (mins === 10080 ? 'Week' : mins % 1440 === 0 ? `${mins / 1440} days` : mins % 60 === 0 ? `${mins / 60} hours` : `${mins} minutes`);
export function readCodexUsage(limits) {
  return [limits?.primary, limits?.secondary].filter(Boolean).map((w) => ({ name: windowName(w.windowDurationMins), used: w.usedPercent, resets: w.resetsAt ? w.resetsAt * 1000 : undefined }));
}

/**
 * Talk to a program over its input and output, one JSON message per line, then close it.
 * `begin` are the first messages; `next(message, send)` returns true when everything has arrived.
 */
function converse([file, ...prefix], args, env, begin, next) {
  return new Promise((resolve) => {
    const child = spawn(file, [...prefix, ...args], { env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], detached: process.platform !== 'win32' }); // its own group, so killTree reaches its helpers
    let over = false;
    const end = () => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      killTree(child); // it starts helpers of its own
      resolve();
    };
    const timer = setTimeout(end, 25000);
    const send = (m) => child.stdin.write(`${JSON.stringify(m)}\n`);
    child.on('error', end);
    child.on('close', end);
    child.stdin.on('error', () => {});
    let rest = '';
    child.stdout.setEncoding('utf8').on('data', (d) => {
      const lines = (rest + d).split('\n');
      rest = lines.pop();
      for (const line of lines) { let m; try { m = JSON.parse(line); } catch { continue; } if (next(m, send)) end(); }
    });
    begin.forEach(send);
  });
}

/** Ask Codex's own background service for the account, its usage and every model it offers. */
async function askCodex(command, env) {
  const got = {}, models = [];
  const wanted = { 1: 'account/read', 2: 'account/rateLimits/read' };
  await converse(command, ['app-server'], env, [{ id: 0, method: 'initialize', params: { clientInfo: { name: 'orchestrator', version: '0.1.0' } } }], (m, send) => {
    if (m.id === 0) {
      send({ method: 'initialized' });
      for (const [id, method] of Object.entries(wanted)) send({ id: Number(id), method, params: {} });
      send({ id: 3, method: 'model/list', params: {} });
    } else if (wanted[m.id]) got[wanted[m.id]] = m.result ?? {};
    else if (m.id >= 3) {
      models.push(...m.result?.data ?? []);
      if (m.result?.nextCursor) send({ id: m.id + 1, method: 'model/list', params: { cursor: m.result.nextCursor } });
      else got.models = true;
    }
    return Object.keys(got).length === 3;
  });
  return { account: got['account/read']?.account, limits: got['account/rateLimits/read']?.rateLimits, models };
}

/** Claude's program tells which models the account may use when it starts. Nothing is sent to a model. */
async function claudeModels(command, env) {
  let models = [];
  await converse(command, ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--strict-mcp-config', '--setting-sources', 'user', '--tools', ''], env,
    [{ type: 'control_request', request_id: '1', request: { subtype: 'initialize' } }], (m) => {
      if (m.type !== 'control_response') return false;
      models = m.response?.response?.models ?? [];
      return true;
    });
  return models.filter((m) => m.value !== 'default').map((m) => ({ id: m.value, name: m.displayName, about: m.description || undefined, older: m.overflow || undefined, efforts: m.supportedEffortLevels ?? [] }));
}

/** The model list of a service, in the form nearly all of them use. */
async function listFrom(url, key) {
  const res = await fetch(url, { headers: key ? { Authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(20000) });
  if (res.status === 401 || res.status === 403) throw new UserError('The service did not accept the key.');
  if (!res.ok) throw new Error(`The service answered with ${res.status}.`);
  const { data = [] } = await res.json();
  return data.map((m) => ({ id: String(m.id), name: String(m.display_name ?? m.name ?? m.id) }));
}

/** Names printed by an agent's own command: JSON with a "models" table or list, or one name per line. */
export function readModelList(text) {
  try {
    const v = JSON.parse(text), found = v.models ?? v.data ?? v;
    const each = Array.isArray(found) ? found.map((m) => (typeof m === 'string' ? [m] : [m.id ?? m.name ?? m.model, m.display_name ?? m.displayName ?? m.name])) : Object.entries(found).map(([id, m]) => [id, m?.display_name ?? m?.displayName ?? m?.name]);
    return each.filter(([id]) => id).map(([id, name]) => ({ id: String(id), name: String(name ?? id) }));
  } catch { /* plain text */ }
  return text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').split('\n').map((l) => l.trim()).filter((l) => MODEL_NAME.test(l)).map((id) => ({ id, name: id }));
}

/** Sign-in, plan, usage and models of one account. Costs no usage. */
export async function checkAccount(def, command, env, cwd) {
  const missing = missingKey(def);
  if (missing) return { signedIn: false, needsKey: true, problem: `Set the environment variable ${missing} to your ${def.name} key, then start Orchestrator again.` };
  const fixed = Array.isArray(def.models) ? def.models.map((id) => ({ id, name: id })) : null;
  if (def.key || def.engine === 'command') {
    let models = fixed ?? [], problem, noModel;
    try {
      if (def.modelsUrl && !fixed) models = await listFrom(def.modelsUrl, def.key && fillIn(def.key));
      else if (def.models?.command) {
        const r = await run(command[0], [...command.slice(1), ...def.models.command], { env, cwd, timeoutMs: 30000 });
        if (r.code === 0) models = readModelList(r.stdout);
        if (def.settings && models.length) {
          // The program's own settings can name a model that is no longer there. Then it would only fail later.
          const s = await run(command[0], [...command.slice(1), ...def.settings], { env, cwd, timeoutMs: 30000 });
          let own;
          try { own = JSON.parse(s.stdout).model; } catch { /* not told */ }
          if (own && !models.some((m) => m.id === own)) { noModel = own; problem = `It is set to the model ${own}, which is not available. Choose another one when you start a task.`; }
        }
      }
    } catch (e) {
      if (e instanceof UserError) return { signedIn: false, needsKey: true, problem: e.message };
      problem = `The list of models could not be read: ${e.message}`;
    }
    return { signedIn: true, windows: [], models, problem, noModel };
  }
  if (def.engine === 'claude') {
    const [file, ...prefix] = command;
    const s = await run(file, [...prefix, 'auth', 'status'], { env, timeoutMs: 30000 });
    let info = {};
    try { info = JSON.parse(s.stdout); } catch { /* treated as signed out */ }
    if (s.code !== 0 || !info.loggedIn) return { signedIn: false };
    const [u, models] = await Promise.all([
      run(file, [...prefix, '-p', '/usage', '--output-format', 'json', '--no-session-persistence', '--strict-mcp-config', '--setting-sources', 'user'], { env, cwd, timeoutMs: 40000 }),
      fixed ?? claudeModels(command, env)]);
    let windows = [];
    try { windows = readClaudeUsage(JSON.parse(u.stdout).result); } catch { /* shown as unknown */ }
    return { signedIn: true, email: info.email, plan: info.subscriptionType, windows, models };
  }
  const { account, limits, models } = await askCodex(command, env);
  if (!account) return { signedIn: false };
  return {
    signedIn: true, email: account.email, plan: account.planType, windows: readCodexUsage(limits),
    models: fixed ?? models.filter((m) => !m.hidden).map((m) => ({ id: m.id, name: m.displayName, about: m.description || undefined, efforts: (m.supportedReasoningEfforts ?? []).map((e) => e.reasoningEffort ?? e) })),
  };
}

/** Open a program in its own terminal window, for sign-ins the user completes themselves. */
export function openWindow(file, args, env) {
  if (process.platform !== 'win32') throw new UserError(`Run this in a terminal to sign in: ${file} ${args.join(' ')}`);
  spawn('cmd.exe', ['/d', '/s', '/c', `"start "Sign in" "${file}" ${args.map((a) => `"${a}"`).join(' ')}"`], { env, windowsVerbatimArguments: true, windowsHide: true, stdio: 'ignore' }).on('error', () => {}).unref();
}

/** Run the user's own command in a new terminal window that stays open. `script` is where the command is written down. */
export function openTerminal(dir, command, script) {
  if (process.platform !== 'win32') throw new UserError(`Run this in a terminal: cd "${dir}" && ${command}`);
  fs.writeFileSync(script, `@echo off\r\nchcp 65001 >nul\r\ncd /d "${dir.replaceAll('%', '%%')}"\r\necho ${dir.replaceAll('%', '%%')}\r\necho on\r\n${command}\r\n`);
  spawn('cmd.exe', ['/d', '/s', '/c', `"start "Try it" cmd /k ""${script}"""`], { env: agentEnv(), windowsVerbatimArguments: true, windowsHide: true, stdio: 'ignore' }).on('error', () => {}).unref();
}

/** Open a file in the user's editor. */
export function openFile(file) {
  const [cmd, args] = process.platform === 'win32' ? ['notepad.exe', [file]] : process.platform === 'darwin' ? ['open', ['-t', file]] : ['xdg-open', [file]];
  spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
}
