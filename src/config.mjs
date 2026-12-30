import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { UserError } from './git.mjs';
import { LEVELS, levelOf } from './permissions.mjs';

/**
 * Agents that work with just their name in the config. Every setting here can also be written in the config,
 * for these agents or for any other program. README.md explains each one.
 */
export const PRESETS = {
  claude: { name: 'Claude', engine: 'claude' },
  codex: { name: 'Codex', engine: 'codex' },
  // Both services offer the interface Claude's program speaks, so it can work with their models.
  deepseek: {
    name: 'DeepSeek', engine: 'claude', key: '${DEEPSEEK_API_KEY}', modelsUrl: 'https://api.deepseek.com/models',
    env: { ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic', ANTHROPIC_MODEL: 'deepseek-flash[1m]', ANTHROPIC_DEFAULT_OPUS_MODEL: 'deepseek-flash[1m]', ANTHROPIC_DEFAULT_SONNET_MODEL: 'deepseek-flash[1m]', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'deepseek-flash', CLAUDE_CODE_SUBAGENT_MODEL: 'deepseek-flash', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '786432' },
  },
  'kimi-api': {
    name: 'Kimi API', engine: 'claude', key: '${MOONSHOT_API_KEY}', modelsUrl: 'https://api.moonshot.ai/v1/models',
    env: { ANTHROPIC_BASE_URL: 'https://api.moonshot.ai/anthropic', ANTHROPIC_MODEL: 'kimi-k3[1m]', ANTHROPIC_DEFAULT_OPUS_MODEL: 'kimi-k3[1m]', ANTHROPIC_DEFAULT_SONNET_MODEL: 'kimi-k3[1m]', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'kimi-k3[1m]', ANTHROPIC_DEFAULT_FABLE_MODEL: 'kimi-k3[1m]', CLAUDE_CODE_SUBAGENT_MODEL: 'kimi-k3[1m]', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '1000000' },
  },
  kimi: { name: 'Kimi', command: 'kimi', args: ['-p', '--stdin', '--output-format', 'stream-json'], modelArgs: ['-m', '{model}'], models: { command: ['provider', 'list', '--json'] }, login: ['login'] },
  opencode: { name: 'OpenCode', command: 'opencode', args: ['run', 'Follow the instructions in the attached file.', '--file', '{promptFile}', '--dir', '{folder}', '--auto', '--format', 'json'], readArgs: ['run', 'Follow the instructions in the attached file.', '--file', '{promptFile}', '--dir', '{folder}', '--agent', 'plan', '--format', 'json'], modelArgs: ['--model', '{model}'], models: { command: ['models'] }, settings: ['debug', 'config'], login: ['auth', 'login'] },
  gemini: { name: 'Gemini', command: 'gemini', args: ['--approval-mode', 'yolo', '--skip-trust', '--output-format', 'stream-json'], readArgs: ['--approval-mode', 'plan', '--skip-trust', '--output-format', 'stream-json'], modelArgs: ['-m', '{model}'] },
  qwen: { name: 'Qwen Code', command: 'qwen', args: ['--approval-mode', 'yolo', '--output-format', 'stream-json'], readArgs: ['--approval-mode', 'plan', '--output-format', 'stream-json'], modelArgs: ['-m', '{model}'] },
};
const DEFAULT = { agents: { claude: {}, codex: {} } };
const ENGINES = ['claude', 'codex', 'command'];
const isTexts = (v) => Array.isArray(v) && v.every((x) => typeof x === 'string');

/** One agent as the rest of the app uses it, or a sentence that says what is wrong with it. */
function readAgent(id, given) {
  if (!/^[a-z][a-z0-9-]{0,29}$/.test(id)) return `"${id}" is not a usable name. Use lowercase letters, numbers and dashes.`;
  if (['combined', 'plan', 'merged'].includes(id)) return `"${id}" is a word Orchestrator uses itself. Choose another name.`;
  if (typeof given !== 'object' || given === null || Array.isArray(given)) return `"${id}" must be { } with its settings inside.`;
  const def = { ...PRESETS[given.preset ?? id], ...given, id };
  if (given.preset && !PRESETS[given.preset]) return `"${id}" uses the preset "${given.preset}", which does not exist. There are ${Object.keys(PRESETS).join(', ')}.`;
  def.env = { ...PRESETS[given.preset ?? id]?.env, ...given.env };
  def.engine ??= 'command';
  def.name ??= id[0].toUpperCase() + id.slice(1);
  if (!ENGINES.includes(def.engine)) return `"${id}": "engine" must be ${ENGINES.join(', ')}.`;
  if (def.engine === 'command') {
    def.command ??= id;
    if (!isTexts(def.args)) return `"${id}" is not an agent Orchestrator knows, so it needs "args": the words that make "${def.command}" do one task and exit.`;
  }
  for (const k of ['args', 'readArgs', 'modelArgs', 'effortArgs', 'login', 'skills', 'settings']) if (def[k] !== undefined && !isTexts(def[k])) return `"${id}": "${k}" must be a list of words, such as ["-m", "{model}"].`;
  for (const k of ['name', 'command', 'key', 'about', 'color', 'modelsUrl']) if (def[k] !== undefined && typeof def[k] !== 'string') return `"${id}": "${k}" must be text.`;
  if (def.color && !/^#[0-9a-f]{6}$/i.test(def.color)) return `"${id}": "color" must look like "#2f9e6e".`;
  if (def.models !== undefined && !isTexts(def.models) && !isTexts(def.models?.command)) return `"${id}": "models" must be a list of names, or { "command": [...] }.`;
  if (def.permissions !== undefined && !LEVELS.includes(def.permissions)) return `"${id}": "permissions" must be ${LEVELS.map((l) => `"${l}"`).join(', ')}.`;
  if (def.permissions && def.engine === 'command') return `"${id}" cannot use "permissions". Its own "args" decide what it may do, or "sandbox": true runs it in a container.`;
  if (def.sandbox !== undefined && typeof def.sandbox !== 'boolean' && typeof def.sandbox?.image !== 'string') return `"${id}": "sandbox" must be true, or { "image": "..." }.`;
  if (def.sandbox && def.engine !== 'command') return `"${id}" cannot use "sandbox". It runs through ${def.engine === 'codex' ? 'Codex, which has a sandbox of its own' : 'Claude\u2019s program, which cannot run commands here'}.`;
  if (!Object.values(def.env).every((v) => typeof v === 'string')) return `"${id}": every value in "env" must be text.`;
  return def;
}

const cache = new Map(); // file -> { stamp, value }
/**
 * The user's config. The file is made on first use and read again whenever it changes.
 * Returns { file, stamp, agents, author, problems }. A broken entry is reported and left out; the rest keeps working.
 */
export function readConfig(home) {
  const file = path.join(home, 'config.json');
  if (!fs.existsSync(file)) {
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(DEFAULT, null, 2)}\n`);
  }
  const { mtimeMs, size } = fs.statSync(file), stamp = `${mtimeMs}-${size}`;
  const known = cache.get(file);
  if (known?.stamp === stamp) return known.value;
  const problems = [];
  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch (e) {
    problems.push(`The config file cannot be read, so ${known ? 'the last working version' : 'the standard setup'} is used: ${e.message}`);
    raw = known?.raw ?? DEFAULT;
  }
  const agents = [];
  for (const [id, given] of Object.entries(raw?.agents ?? DEFAULT.agents)) {
    if (given?.enabled === false) continue;
    const def = readAgent(id, given);
    if (typeof def === 'string') problems.push(def); else agents.push(def);
  }
  if (!agents.length) {
    problems.push('The config has no usable agent, so Claude and Codex are used.');
    agents.push(...Object.keys(DEFAULT.agents).map((id) => readAgent(id, {})));
  }
  let author = raw?.commits;
  if (author !== undefined && !(typeof author?.name === 'string' && typeof author?.email === 'string')) {
    problems.push('"commits" needs both "name" and "email". Until then your git settings are used.');
    author = undefined;
  }
  const value = { file, stamp, agents, author, problems, updates: raw?.updates !== false };
  cache.set(file, { stamp, value, raw });
  return value;
}

/** Write a known agent into the config, as the user would by hand. */
export function addPreset(home, id) {
  if (!Object.hasOwn(PRESETS, id)) throw new UserError('That agent is not known. Add it in the config file.');
  changeAgent(home, id, (a) => { delete a.enabled; });
}

/** Change one agent's entry in the config file, and leave the rest as the user wrote it. */
function changeAgent(home, id, change) {
  const { file } = readConfig(home);
  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { throw new UserError('Fix the config file first. It cannot be read.'); }
  raw.agents = { ...raw.agents ?? DEFAULT.agents, [id]: { ...raw.agents?.[id] } };
  change(raw.agents[id]);
  fs.writeFileSync(file, `${JSON.stringify(raw, null, 2)}\n`);
}

/** Set what an agent may do from now on. For other programs that is whether they run in a container. */
export function setPermissions(home, id, level) {
  const def = readConfig(home).agents.find((a) => a.id === id);
  if (!def) throw new UserError('That agent is not in the config.');
  if (def.engine === 'command') {
    if (!['container', 'full'].includes(level)) throw new UserError('That is not a permission this agent has.');
    changeAgent(home, id, (a) => { if (level === 'full') delete a.sandbox; else a.sandbox ||= true; });
  } else {
    if (!LEVELS.includes(level)) throw new UserError('That is not a permission this agent has.');
    changeAgent(home, id, (a) => { if (level === 'safe') delete a.permissions; else a.permissions = level; });
  }
}

export const builtIn = () => ['claude', 'codex'].map((id) => readAgent(id, {}));
/** "${NAME}" becomes the value of that environment variable, or nothing. */
export const fillIn = (text) => String(text).replace(/\$\{(\w+)\}/g, (_, name) => process.env[name] ?? '');
export const atHome = (p, userHome = os.homedir()) => p.replace(/^~(?=[\\/]|$)/, userHome);
/** The variable the user still has to set, if any. */
export const missingKey = (def) => (def.key && !fillIn(def.key) ? def.key.match(/\$\{(\w+)\}/)?.[1] ?? 'the key' : null);
/** Planning and reading must not change files. Other programs can only promise that with their own read-only setting. */
export const canPlan = (def) => def.engine !== 'command' || Boolean(def.readArgs) || Boolean(def.sandbox);
export const canRunCommands = (def) => def.engine !== 'claude' || levelOf(def) !== 'safe';
