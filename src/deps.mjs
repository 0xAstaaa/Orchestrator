import fs from 'node:fs';
import path from 'node:path';
import { run } from './proc.mjs';

/** Read `npm outdated --json` output into a plain list. It is an object keyed by package name. */
export function parseOutdated(text) {
  let obj;
  try { obj = JSON.parse(text || '{}'); } catch { return []; }
  if (!obj || typeof obj !== 'object') return [];
  return Object.entries(obj).flatMap(([name, v]) => {
    if (!v || typeof v !== 'object') return [];
    const current = String(v.current ?? ''), wanted = String(v.wanted ?? ''), latest = String(v.latest ?? '');
    if (!latest || (current && current === latest)) return []; // already newest, or nothing to say
    return [{ name: String(name), current: current || '(none)', wanted, latest, major: Boolean(current) && current.split('.')[0] !== latest.split('.')[0] }];
  }).sort((a, b) => a.name.localeCompare(b.name)).slice(0, 200);
}

/** The outdated dependencies of a project, when it is an npm project. `runner` is injectable for tests. */
export async function outdatedDeps(root, runner = run) {
  if (!fs.existsSync(path.join(root, 'package.json'))) return { manager: null, deps: [] };
  // npm outdated exits 1 when it finds anything, so its stdout is what counts, not the exit code.
  const r = await runner('npm outdated --json --long', [], { cwd: root, shell: true, timeoutMs: 120000 });
  return { manager: 'npm', deps: parseOutdated(r.stdout) };
}

/** The task text that asks the agents to upgrade dependencies safely. `canInstall` false adds a warning. */
export function upgradeTaskText({ manager, deps }, canInstall = true) {
  const warn = canInstall ? '' : '\n\nNote: no agent in this task may install packages yet. Give an agent the "commands" permission, or the upgrade cannot be tried here.';
  if (manager !== 'npm') {
    return `Upgrade this project's dependencies to safe, current versions. Find the package manifest (package.json, Cargo.toml, requirements.txt, go.mod or similar), raise each dependency to a version that still works, and fix whatever the upgrade breaks. Run the project's tests after the changes and make them pass. Do not change the project's own version or publish anything. Keep the parts in sequence, because they all edit the same manifest and lockfile.${warn}`;
  }
  if (!deps.length) return '';
  const lines = deps.map((d) => `- ${d.name}: ${d.current} -> ${d.latest}${d.wanted && d.wanted !== d.latest ? ` (${d.wanted} stays within the current range)` : ''}${d.major ? ' [major]' : ''}`).join('\n');
  return `Upgrade the outdated npm dependencies below and fix anything the upgrades break. Read each package's changelog for the major ones, make the needed code changes, and run the project's tests after each change so nothing regresses.

Outdated packages:
${lines}

How to split this:
- Every part edits package.json and package-lock.json, so the parts must run one after another, not at the same time. Chain them with depends_on.
- Group packages that must move together (a library and its types, or a framework and its plugins) into the same part.
- Do the safe minor and patch upgrades first, then each major upgrade as its own later part.
- Do not change this project's own version number, and do not publish anything.${warn}`;
}
