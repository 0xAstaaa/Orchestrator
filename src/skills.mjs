import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { atHome } from './config.mjs';
import { UserError } from './git.mjs';

const folders = (dir) => { try { return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() || e.isSymbolicLink()).map((e) => path.join(dir, e.name)); } catch { return []; } };

/** The few lines at the top of a SKILL.md: name and description, on one line or folded over several. */
export function readHead(text) {
  const head = String(text).replace(/^\uFEFF/, '').match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1];
  if (!head) return {};
  const get = (key) => {
    const m = head.match(new RegExp(`^${key}:[ \\t]*(.*(?:\\r?\\n[ \\t]+.*)*)`, 'm'));
    if (!m) return undefined;
    const value = m[1].replace(/^[|>][+-]?[ \t]*\r?\n/, '').replace(/\s+/g, ' ').trim();
    if (/^".*"$/.test(value)) try { return JSON.parse(value); } catch { /* used as it is */ }
    return value.replace(/^(["'])(.*)\1$/, '$2');
  };
  return { name: get('name'), description: get('description') };
}

/** Where agents keep the user's skills, and what to call that place. */
const PLACES = [
  ['Claude', ['.claude/skills', '.claude/skills/synced/*']], ['Codex', ['.codex/skills', '.codex/skills/.system']], ['Kimi', ['.kimi-code/skills', '.kimi/skills']],
  ['OpenCode', ['.config/opencode/skills', '.config/opencode/skill', '.opencode/skills']], ['Gemini', ['.gemini/skills']], ['Qwen Code', ['.qwen/skills']],
  ['Copilot', ['.copilot/skills']], ['Cursor', ['.cursor/skills', '.cursor/skills-cursor']], ['Shared', ['.agents/skills']],
];
const IN_PROJECT = ['.claude', '.agents', '.codex', '.kimi-code', '.opencode', '.gemini', '.qwen', '.github', '.cursor'];

/**
 * Every skill on this computer: { id, name, description, dir, from }. When two share a name the first place wins,
 * so the user's own skills come before the project's, and those before the ones installed for an agent.
 */
export function listSkills({ home, root, userHome = os.homedir(), agents = [] }) {
  const inside = (base, p) => (p.endsWith('/*') ? folders(path.join(base, p.slice(0, -2))).flatMap(folders) : folders(path.join(base, p)));
  let plugins = [];
  try {
    const { plugins: all } = JSON.parse(fs.readFileSync(path.join(userHome, '.claude', 'plugins', 'installed_plugins.json'), 'utf8'));
    plugins = Object.values(all).flat().map((p) => p.installPath).filter(Boolean);
  } catch { /* no plugins */ }
  const places = [
    ['Yours', folders(path.join(home, 'skills'))],
    ...(root ? [['This project', IN_PROJECT.flatMap((d) => folders(path.join(root, d, 'skills')))]] : []),
    ...agents.filter((a) => a.skills).map((a) => [a.name, a.skills.flatMap((p) => folders(path.resolve(atHome(p, userHome))))]),
    ...PLACES.map(([from, paths]) => [from, paths.flatMap((p) => inside(userHome, p))]),
    ['Claude plugins', plugins.flatMap((p) => folders(path.join(p, 'skills')).flatMap((d) => [d, ...folders(d)]))],
  ];
  const found = new Map();
  for (const [from, dirs] of places) for (const dir of dirs) {
    let text;
    try { text = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8'); } catch { continue; }
    const head = readHead(text);
    const id = (head.name || path.basename(dir)).trim().toLowerCase();
    if (!found.has(id)) found.set(id, { id, name: head.name || path.basename(dir), description: (head.description ?? '').slice(0, 600), dir, from });
  }
  return [...found.values()];
}

const ownDir = (home, id) => {
  if (!/^[a-z0-9][a-z0-9-]{0,59}$/.test(id ?? '')) throw new UserError('That is not one of your skills.');
  return path.join(home, 'skills', id);
};

/** Write one of the user's own skills. `id` is given when changing an existing one. */
export function saveSkill(home, { id, name, description, text }) {
  const slug = String(name ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  const about = String(description ?? '').replace(/\s+/g, ' ').trim();
  if (!slug) throw new UserError('Give the skill a name, using letters or numbers.');
  if (!about) throw new UserError('Say when this skill should be used.');
  if (!String(text ?? '').trim()) throw new UserError('Write the instructions first.');
  const dir = ownDir(home, slug);
  if (slug !== id && fs.existsSync(dir)) throw new UserError(`You already have a skill called ${slug}.`);
  if (id && id !== slug) fs.renameSync(ownDir(home, id), dir);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${slug}\ndescription: ${JSON.stringify(about)}\n---\n\n${String(text).trim()}\n`);
  return { id: slug };
}
export function readSkill(home, id) {
  const file = path.join(ownDir(home, id), 'SKILL.md');
  if (!fs.existsSync(file)) throw new UserError('That is not one of your skills.');
  const text = fs.readFileSync(file, 'utf8');
  return { id, ...readHead(text), text: text.replace(/^---\r?\n[\s\S]*?\r?\n---\s*/, '') };
}
export function removeSkill(home, id) {
  readSkill(home, id);
  fs.rmSync(ownDir(home, id), { recursive: true, force: true });
}
