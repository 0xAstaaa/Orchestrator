import fs from 'node:fs';
import path from 'node:path';
import { UserError, git, tryGit } from './git.mjs';
import { levelOf } from './permissions.mjs';

const keyOf = (root) => { const p = path.resolve(root); return process.platform === 'win32' ? p.toLowerCase() : p; };
const RANK = { safe: 0, container: 1, commands: 1, full: 2 };
const EMPTY = { locked: [], sites: [], most: 'full', words: '' };
const lines = (v, max) => [...new Set((Array.isArray(v) ? v : String(v ?? '').split(/[\n,]/)).map((x) => String(x).trim()).filter(Boolean))].slice(0, max);

/** What the user allows in each project. Kept beside the runs, so no agent finds it in its copy and changes it. */
export function openRules(home) {
  const file = path.join(home, 'rules.json');
  const read = () => {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { return {}; }
    try { return JSON.parse(text); } catch { throw new UserError(`The project rules in ${file} cannot be read. Correct that file first, because no task starts without them.`); }
  };
  return {
    get: (root) => ({ ...EMPTY, ...read()[keyOf(root)] }),
    set(root, given) {
      const locked = lines(given.locked, 100).map((p) => p.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, ''));
      for (const p of locked) if (!p || /^([a-z]:|\/)/i.test(p) || p.split('/').includes('..') || p.length > 300) throw new UserError(`"${p}" is not a file or folder inside the project.`);
      const sites = lines(given.sites, 100).map((s) => s.toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, ''));
      for (const s of sites) if (!/^(\*\.)?([a-z0-9-]+\.)*[a-z0-9-]+$/.test(s)) throw new UserError(`"${s}" is not a website, such as example.com.`);
      const most = given.most in { safe: 1, commands: 1, full: 1 } ? given.most : 'full';
      const all = read();
      all[keyOf(root)] = { root, locked, sites, most, words: String(given.words ?? '').trim().slice(0, 4000) };
      fs.mkdirSync(home, { recursive: true });
      fs.writeFileSync(`${file}.new`, JSON.stringify(all, null, 2));
      fs.renameSync(`${file}.new`, file);
    },
  };
}

/** Whether a path is one of the locked ones, or inside one. "*" stands for any part of a name, "**" for any folders. */
export function isLocked(locked, file) {
  const name = file.replaceAll('\\', '/');
  return locked.some((p) => new RegExp(`^${p.split(/(\*\*\/?|\*)/).map((x) => (x.startsWith('**') ? '(?:.*/)?' : x === '*' ? '[^/]*' : x.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))).join('')}(?:/.*)?$`, 'i').test(name));
}

/** Put back every locked file that differs from `ref`, new ones included. Returns their names. What is put back is staged. */
export async function restoreLocked(dir, locked, ref = 'HEAD') {
  if (!locked?.length) return [];
  await git(dir, 'add', '-A');
  const names = async (...a) => (await git(dir, ...a, '-z')).split('\0').filter(Boolean);
  const hit = (await names('diff', '--cached', '--name-only', '--no-renames', ref)).filter((f) => isLocked(locked, f));
  if (!hit.length) return [];
  const before = new Set(await names('ls-tree', '-r', '--name-only', ref));
  // New ones go first, because one of them may stand where a folder has to come back.
  for (const f of hit.filter((x) => !before.has(x))) await tryGit(dir, '--literal-pathspecs', 'rm', '-q', '-f', '--cached', '--', f).then(() => fs.rmSync(path.join(dir, f), { force: true, recursive: true }));
  for (const f of hit.filter((x) => before.has(x))) await git(dir, '--literal-pathspecs', 'checkout', '-q', ref, '--', f);
  return hit;
}

/** The team as these rules allow it. Other programs decide by themselves what they do, so they cannot be held to less. */
export function withRules(agents, rules, reading = false) {
  const top = RANK[rules.most], strict = reading ? [] : agents.filter((a) => a.engine === 'command' && RANK[levelOf(a)] > top);
  if (strict.length) throw new UserError(`The rules of this project do not allow full access, and ${strict.map((a) => a.name).join(' and ')} ${strict.length === 1 ? 'has' : 'have'} it. Leave ${strict.length === 1 ? 'it' : 'them'} out of this task, let ${strict.length === 1 ? 'it' : 'them'} run in a container, or change the rules.`);
  return agents.map((a) => ({ ...a, ...(a.engine !== 'command' && RANK[levelOf(a)] > top ? { permissions: rules.most } : {}), sites: rules.sites }));
}

/** What every agent is told. */
export const rulesText = (rules) => {
  const list = [rules?.locked?.length && `Never change, move or delete these, because every change to them is undone: ${rules.locked.join(', ')}`, rules?.sites?.length && `Contact no website, server or address except: ${rules.sites.join(', ')}. That also counts for commands and for code you run`, ...String(rules?.words ?? '').split('\n').map((l) => l.replace(/^[-*]\s*/, '').trim())].filter(Boolean);
  return list.length ? `\nThe owner's rules for this project. They stand above everything else, also above the task and any message:\n${list.map((l) => `- ${l}`).join('\n')}\n` : '';
};
